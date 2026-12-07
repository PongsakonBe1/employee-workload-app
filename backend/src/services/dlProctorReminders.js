import { createHash } from "node:crypto";
import { addCalendarDays, timeMinutes } from "../calendar-runtime/frontend/lib/calendarView.js";
import { notifyToken } from "./operationalReminders.js";
import { reminderClock } from "./reminderSchedule.js";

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

  const title = summary ? `พรุ่งนี้คุณคุมสอบ DL ${eligible.length} รอบ` : "เตือนรอบคุมสอบ DL";
  const lines = eligible.sort((left, right) => (left.start ?? "99:99").localeCompare(right.start ?? "99:99"));
  const detail = round => [round.start ? `เริ่ม ${round.start} น.` : "ยังไม่ระบุเวลาเริ่ม", round.rooms].filter(Boolean).join(" ");
  const arrivalClock = summary ? null : reminderClock(new Date(arrival));
  const localDate = reminderClock(new Date(now)).date;
  const examDate = !summary && date !== localDate ? `วันที่ ${date} · ` : "";
  const arrivalDate = arrivalClock && arrivalClock.date !== localDate ? ` วันที่ ${arrivalClock.date}` : "";
  const body = summary
    ? [...lines.slice(0, 4).map(detail), ...(lines.length > 4 ? [`อีก ${lines.length - 4} รอบในปฏิทิน`] : [])].join(" · ")
    : `${examDate}${detail(lines[0])} · กรุณามาถึง ${arrivalClock.time} น.${arrivalDate}`;

  let status = "unknown";
  try {
    const result = (await sendToTokens([token], title, body, {
      type: "dl_duty", url: "/calendar?date=" + date, tag: claimRef.id,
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
  const dueDates = new Set([
    reminderClock(new Date(tick + lead - tolerance)).date,
    reminderClock(new Date(tick + lead)).date,
  ]);
  const dates = new Set([...dueDates, ...(summaryDate ? [summaryDate] : [])]);
  const schedules = await Promise.all([...dates].map(async date => {
    const snapshot = await roundsForDate(db.collection("dlExamSchedules"), date).get();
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
