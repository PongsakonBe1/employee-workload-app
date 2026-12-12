import { createHash } from "node:crypto";
import { addCalendarDays, timeMinutes } from "../calendar-runtime/frontend/lib/calendarView.js";
import { notifyToken } from "./operationalReminders.js";
import { reminderClock } from "./reminderSchedule.js";
import { readDueSchedule, readPriorDateSchedule } from "./dlScheduleReads.js";

const minute = 60_000;
const lead = 120 * minute;
const arrivalLead = 90 * minute;
const tolerance = 5 * minute;
const maxRoundsPerDate = 100;
const instant = (date, time) => Date.parse(`${date}T${time}:00+07:00`);
const inWindow = (now, due) => now >= due && now <= due + tolerance;

function examRound(record, date) {
  const row = record.data();
  if (row?.isActive !== true || row.date !== date || !Array.isArray(row.proctors)) return null;
  const proctors = [...new Set(row.proctors.map(person =>
    typeof person === "string" ? person : person?.id ?? person?.userId ?? person?.uid,
  ))].filter(uid => typeof uid === "string" && uid.trim() === uid && uid.length > 0 &&
    uid.length <= 128 && !uid.includes("/") && ![".", ".."].includes(uid));
  if (!proctors.length) return null;
  const start = typeof row.startTime === "string" && Number.isFinite(timeMinutes(row.startTime)) ? row.startTime : null;
  const locations = row.locations ?? [row.location];
  const rooms = Array.isArray(locations)
    ? locations.filter(room => typeof room === "string" && /^(?:ห้อง *| *)\d{3}$/.test(room.trim()))
      .slice(0, 4).map(room => room.trim().replace(/^ห้อง */, "")).join("+")
    : "";
  return { id: record.id, proctors, start, rooms };
}

const roundsForDate = (schedule, date) => schedule.where("date", "==", date).limit(maxRoundsPerDate + 1);

function readRounds(snapshot, date) {
  if (snapshot.docs.length > maxRoundsPerDate) throw Error("DL schedules exceed the per-date read limit");
  return snapshot.docs.map(record => examRound(record, date)).filter(Boolean);
}

const dueFor = (date, round) => round.start ? instant(date, round.start) - lead : NaN;
const hash = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

// Return only a bounded current view for the verified principal, in one server snapshot.
export async function currentAssignments(db, identity, now = new Date()) {
  const {uid, email, email_verified} = identity;
  if (typeof uid !== "string" || !uid || uid.includes("/") || !email || email_verified !== true) return null;
  const today = reminderClock(now).date;
  const dates = [today, addCalendarDays(today, 1)];
  return db.runTransaction(async tx => {
    const profile = (await tx.get(db.collection("users").doc(uid))).data();
    if (profile?.active !== true || !["staff", "admin", "superadmin"].includes(profile.role) ||
        profile.email !== email || (await tx.get(db.collection("campusMemberships").doc(uid))).exists) return null;
    const result = [];
    for (const date of dates) {
      const snapshot = await tx.get(roundsForDate(db.collection("dlExamSchedules"), date));
      for (const round of readRounds(snapshot, date)) {
        if (!round.proctors.includes(uid)) continue;
        const start = instant(date, round.start);
        if (!Number.isFinite(start) || start <= now.getTime()) continue;
        const arrival = reminderClock(new Date(start - arrivalLead));
        result.push({date, start: round.start, rooms: round.rooms, arrivalDate: arrival.date, arrival: arrival.time});
      }
    }
    return result.sort((a,b) => (a.date+a.start).localeCompare(b.date+b.start));
  }, {readOnly:true});
}

async function dispatch({ db, rounds, uid, date, summaryDue, due, dispatchNow, sendToTokens, timestamp }) {
  const summary = summaryDue !== undefined;
  const dispatchDue = summary ? summaryDue : due;
  const id = summary
    ? hash("dl-summary-v2", date, uid)
    : hash("dl-round-v2", date, rounds[0].id, uid, due);
  const claimRef = db.collection("operatorNotificationDispatches").doc("dl-" + id);
  const profileRef = db.collection("users").doc(uid);
  const schedule = db.collection("dlExamSchedules");
  const roundRefs = rounds.map(round => schedule.doc(round.id));
  async function readAuthority(tx, refreshSummary = false) {
    // Match the assignments view: an existing campus membership (including
    // inactive assignments) excludes the account from this Bangkok DL flow.
    // Read at claim time and again in the final authority transaction.
    const membership = await tx.get(db.collection("campusMemberships").doc(uid));
    if (membership.exists !== false) return { eligible: [], token: null };
    if (refreshSummary) {
      const [profile, snapshot] = await Promise.all([
        tx.get(profileRef), tx.get(roundsForDate(schedule, date)),
      ]);
      return {
        eligible: readRounds(snapshot, date).filter(round => round.proctors.includes(uid)),
        token: notifyToken(profile.data()),
      };
    }
    const [profile, ...records] = await Promise.all([
      tx.get(profileRef), ...roundRefs.map(ref => tx.get(ref)),
    ]);
    const eligible = records.map(record => examRound(record, date)).filter(round =>
      round?.proctors.includes(uid) && (summary || dueFor(date, round) === due),
    );
    return { eligible, token: notifyToken(profile.data()) };
  }

  const claim = await db.runTransaction(async tx => {
    const previous = (await tx.get(claimRef)).data();
    if (previous && previous.status !== "unattempted" &&
        (previous.status !== "retryable" || dispatchNow().getTime() < previous.retryAfter)) return null;
    const { eligible, token } = await readAuthority(tx);
    if (!token || !eligible.length || !inWindow(dispatchNow().getTime(), dispatchDue)) return null;
    const attempts = (previous?.attempts ?? 0) + 1;
    const update = { status: "started", attempts, timestamp: timestamp() };
    if (previous) tx.update(claimRef, update);
    else tx.create(claimRef, { ...update, type: summary ? "dl-summary-v2" : "dl-round-v2", date, recipientId: uid });
    return { attempts, previous };
  });
  if (!claim) return 0;

  // Only this worker can advance its started claim. Restore the prior retry state
  // when no provider call occurred, without resetting a confirmed attempt's budget.
  const releaseUnsentClaim = () => claimRef.update({
    status: claim.previous?.status ?? "unattempted",
    attempts: claim.previous?.attempts ?? 0,
  });
  const arrival = due + lead - arrivalLead;
  const canSend = now => inWindow(now, dispatchDue) && (summary || now < arrival);
  if (!canSend(dispatchNow().getTime())) {
    await claimRef.update({ status: "expired" });
    return 0;
  }

  // Read current authority as one snapshot after the claim has committed. An edit
  // after this snapshot can still race delivery across Firestore and FCM.
  let authority;
  try {
    authority = await db.runTransaction(tx => readAuthority(tx, summary), { readOnly: true });
  } catch (error) {
    await releaseUnsentClaim();
    throw error;
  }
  const now = dispatchNow().getTime();
  if (!canSend(now)) {
    await claimRef.update({ status: "expired" });
    return 0;
  }
  const { eligible, token } = authority;
  if (!token || !eligible.length) {
    await releaseUnsentClaim();
    return 0;
  }

  let status = "unknown";
  try {
    const result = (await sendToTokens([token], "Labboy", "เปิด Labboy เพื่อตรวจตารางล่าสุด", {
      type: "dl_duty", url: "/my-assignments",
    })).responses?.[0];
    if (result?.success === true) status = "accepted";
    if (result?.success === false) {
      status = result.error?.code === "messaging/server-unavailable" && claim.attempts < 2 ? "retryable" : "failed";
    }
  } catch {
    // Provider acceptance is uncertain. Keep the claim to prevent duplicate sends.
  }
  const retryAfter = dispatchNow().getTime() + minute;
  if (status === "retryable" && !inWindow(retryAfter, dispatchDue)) status = "expired";
  await claimRef.update(status === "retryable" ? { status, retryAfter } : { status });
  return 1;
}

export async function runDlProctorReminders({
  db, sendToTokens, timestamp, now, dispatchNow = now === undefined ? () => new Date() : () => now,
}) {
  const tick = (now ?? dispatchNow()).getTime();
  const local = reminderClock(new Date(tick));
  const summaryDue = instant(local.date, "16:00");
  const summaryDate = inWindow(tick, summaryDue) ? addCalendarDays(local.date, 1) : null;
  const first = reminderClock(new Date(tick + lead - tolerance));
  const last = reminderClock(new Date(tick + lead));
  const splitWindow = first.date !== last.date;
  const dueDates = new Map(!splitWindow
    ? [[first.date, [first.time, last.time]]]
    : [[first.date, [first.time, "23:59"]], [last.date, ["00:00", last.time]]]);
  const dates = new Set([...dueDates.keys(), ...(summaryDate ? [summaryDate] : [])]);
  const schedule = db.collection("dlExamSchedules");
  const schedules = await Promise.all([...dates].map(async date => {
    const byDate = roundsForDate(schedule, date);
    const bounds = dueDates.get(date);
    // Preserve the original bounded snapshots during the summary window.
    const snapshot = summaryDate !== null
      ? await byDate.get()
      : splitWindow && date === first.date
        ? await readPriorDateSchedule(byDate, maxRoundsPerDate)
        : await readDueSchedule({ db, schedule, byDate, date, min: bounds[0], max: bounds[1],
          tick, maxRows: maxRoundsPerDate });
    return [date, readRounds(snapshot, date)];
  }));
  const common = { db, dispatchNow, sendToTokens, timestamp };
  let exam = 0;
  let missingStart = 0;
  for (const [date, rounds] of schedules) {
    missingStart += rounds.filter(round => !round.start).length;
    if (date === summaryDate) {
      const byProctor = new Map();
      for (const round of rounds) {
        for (const uid of round.proctors) {
          if (!byProctor.has(uid)) byProctor.set(uid, []);
          byProctor.get(uid).push(round);
        }
      }
      for (const [uid, assigned] of byProctor) {
        exam += await dispatch({ ...common, date, uid, rounds: assigned, summaryDue });
      }
    }
    for (const round of rounds) {
      const due = dueFor(date, round);
      if (dueDates.has(date) && inWindow(tick, due)) {
        for (const uid of round.proctors) {
          exam += await dispatch({ ...common, date, uid, rounds: [round], due });
        }
      }
    }
  }
  return { exam, missingStart };
}
