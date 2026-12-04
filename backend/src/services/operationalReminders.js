import { createHash } from "node:crypto";
import { adaptLegacyCalendarForDisplay } from "../calendar-runtime/frontend/lib/calendarDataAdapter.js";
import { CALENDAR_ROOMS, addCalendarDays, expandCalendar, timeMinutes } from "../calendar-runtime/frontend/lib/calendarView.js";
import { readRoomUseToday } from "../resource-status/resourceStatus.js";
import { RESOURCE_STATUS_INDEX_PATH, RESOURCE_STATUS_INDEX_VERSION } from "../resource-status/resourceStatusIndex.js";
import { roomOpeningLeadMinutes, roomOpeningNeeded, scheduledRoomPeriods } from "../resource-status/roomOperationalRules.js";
import { effectiveDutyWindow, reminderClock } from "./reminderSchedule.js";

const hash = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const dataRows = snapshot => snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
const weekDays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const fullWeekDays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const roles = ["staff", "admin", "superadmin"];
const roomWorklogUrl = profile => (profile.role === "staff" ? "/worklogs/new" : "/admin/record") + "?focus=rooms";
const notifyToken = profile => profile?.active === true && roles.includes(profile.role) &&
  typeof profile.fcmToken === "string" ? profile.fcmToken.trim() : "";

async function profilesFor(db, ids) {
  if (!ids.length) return new Map();
  const snapshots = await db.getAll(...ids.map(id => db.collection("users").doc(id)));
  return new Map(snapshots.map(doc => [doc.id, doc.data()]));
}

async function deliver(refs, tokens, sendToTokens, title, body, data) {
  if (!tokens.length) return;
  let status = "unknown";
  try {
    const result = await sendToTokens([...new Set(tokens)], title, body, data);
    status = result.failureCount > 0 ? result.successCount > 0 ? "partial" : "failed" : "accepted";
  } catch {
    // Leave the claims in place when acceptance cannot be determined.
  }
  await Promise.all(refs.map(ref => ref.update({ status })));
  return status;
}

const roomNumber = value => typeof value === "string" ? value.trim().replace(/^ห้อง\s*/, "") : "";
const outsideRoomScope = value => /^[1-9]\d{2}$/.test(roomNumber(value)) && !roomNumber(value).startsWith("4");

function roomExamRows(records) {
  return records.flatMap(record => {
    if (!Array.isArray(record.locations) || !record.locations.length) {
      return record.locations == null && outsideRoomScope(record.location) ? [] : [record];
    }
    const locations = record.locations.filter(room => !outsideRoomScope(room));
    // Preserve ambiguity if the legacy field points to an unaccounted-for room.
    if (record.location != null && !outsideRoomScope(record.location) &&
        !locations.some(room => roomNumber(room) === roomNumber(record.location))) {
      return [{ ...record, locations: [] }];
    }
    return locations.length ? [{ ...record, locations }] : [];
  });
}

function activeAt(duty, clock) {
  return duty && clock.date === duty.date && clock.time >= duty.start && clock.time < duty.end;
}

function openingDue(period, clock) {
  const minute = timeMinutes(clock.time);
  return period && minute >= period.start - roomOpeningLeadMinutes && minute < Math.min(period.start + 15, period.end);
}

function closingDue(final, clock, date) {
  // The minute immediately before the end belongs to the shift responsible for the period.
  const cutoff = final.endTime <= "16:00" ? "16:00" : "21:00";
  return clock.date === date && clock.time >= final.endTime && clock.time < cutoff;
}

async function roomContext({ db, clock, now, roomEnabled, closingEnabled }) {
  if (clock.time < "08:00" || clock.time >= "21:00") return null;
  const [index, schedule] = await Promise.all([
    db.doc(RESOURCE_STATUS_INDEX_PATH).get(), db.doc("settings/pushShiftSchedule").get(),
  ]);
  if (index.data()?.ready !== true || index.data()?.version !== RESOURCE_STATUS_INDEX_VERSION) return null;
  const roster = schedule.data();
  if (!["term", "break"].includes(roster?.mode)) return null;
  const candidates = new Set([...Object.keys(roster.weekly ?? {}), ...Object.keys(roster.overrides?.[clock.date]?.shifts ?? {})]);
  const duties = new Map([...candidates].map(uid => [uid, effectiveDutyWindow(roster, clock, uid)])
    .filter(([, duty]) => activeAt(duty, clock)));
  if (!duties.size) return null;
  const [classrooms, exams] = await Promise.all([
    db.collection("classroomSchedules").where("isActive", "==", true)
      .where("dayOfWeek", "==", fullWeekDays[weekDays.indexOf(clock.day)]).get(),
    db.collection("dlExamSchedules").where("date", "==", clock.date).get(),
  ]);
  const { data, unavailable } = adaptLegacyCalendarForDisplay({
    classroomSchedules: dataRows(classrooms).filter(row => !outsideRoomScope(row.room)),
    dlExamSchedules: roomExamRows(dataRows(exams)),
    users: [],
  });
  if (unavailable) return null;
  const events = expandCalendar(data, { start: clock.date, end: clock.date });
  const minute = timeMinutes(clock.time);
  const plans = new Map();
  for (const room of CALENDAR_ROOMS) {
    const periods = scheduledRoomPeriods(events, room, timeMinutes);
    const next = periods.find(period => period.end > minute);
    const final = periods.at(-1);
    const opening = roomEnabled && openingDue(next, clock)
      ? [...duties].filter(([, duty]) => next.startTime < duty.end).map(([uid]) => uid) : [];
    const closing = closingEnabled && final && closingDue(final, clock, clock.date)
      ? [...duties].filter(([, duty]) => duty.start < final.endTime && final.endTime <= duty.end).map(([uid]) => uid) : [];
    if (opening.length || closing.length) plans.set(room, { next, final, opening, closing });
  }
  if (!plans.size) return null;
  const { rooms } = await readRoomUseToday(db, clock.date, now, [...plans.keys()]);
  for (const [room, plan] of plans) {
    const history = rooms[room];
    if (plan.opening.length && !roomOpeningNeeded(history, plan.next, { date: clock.date, minute })) plan.opening = [];
    if (!history?.intervals.some(interval => interval.closedAt === null)) plan.closing = [];
  }
  const ids = new Set([...plans.values()].flatMap(({ opening, closing }) => [...opening, ...closing]));
  const profiles = await profilesFor(db, [...ids]);
  const recipients = uids => uids.flatMap(uid => {
    const profile = profiles.get(uid);
    const token = notifyToken(profile);
    return token ? [{ token, url: roomWorklogUrl(profile), duty: duties.get(uid) }] : [];
  });
  return [...plans].map(([room, { next, final, opening, closing }]) => ({
    room, next, final, opening: recipients(opening), closing: recipients(closing),
  }));
}

async function roomPush({ db, clock, dispatches, sendToTokens, timestamp, dispatchNow }, context) {
  if (!context) return 0;
  let claimed = 0;
  for (const { room, next: period, opening } of context) {
    if (!opening.length) continue;
    const ref = dispatches.doc("room-" + hash(clock.date, room, period.startTime));
    const claimedNow = await db.runTransaction(async tx => {
      if ((await tx.get(ref)).exists) return false;
      tx.create(ref, { type: "room", date: clock.date, room, start: period.startTime, status: "started", timestamp: timestamp() });
      return true;
    });
    if (!claimedNow) continue;
    const dispatch = reminderClock(dispatchNow());
    const eligible = opening.filter(({ duty }) => activeAt(duty, dispatch) && openingDue(period, dispatch));
    if (!eligible.length) {
      // No provider call occurred. A later tick may still prepare the room for the new shift.
      await ref.delete();
      continue;
    }
    claimed++;
    // Resolve multiple accounts with the same device token to one notification.
    const byToken = new Map(eligible.map(row => [row.token, row.url]));
    const outcomes = await Promise.allSettled([...new Set(byToken.values())].map(url => deliver([], [...byToken].flatMap(([token, target]) =>
      url === target ? [token] : []), sendToTokens, `เตรียมเปิดห้อง ${room}`, `เริ่มใช้ห้อง ${period.startTime} น.`, {
      url, type: "room_preparation", tag: ref.id,
    })));
    const statuses = outcomes.map(outcome => outcome.status === "fulfilled" ? outcome.value : "unknown");
    const status = statuses.every(value => value === "accepted") ? "accepted"
      : statuses.includes("unknown") ? "unknown" : statuses.every(value => value === "failed") ? "failed" : "partial";
    await ref.update({ status });
  }
  return claimed;
}

// Freeze the intended devices at the first dispatch for a room and Bangkok day.
// Retry confirmed temporary failures only while the original device is still eligible.
async function roomClosingPush({ db, now, clock, dispatches, sendToTokens, timestamp, dispatchNow }, context) {
  if (!context) return 0;
  let claimed = 0;
  for (const { room, final, closing } of context) {
    if (!closing.length) continue;
    const recipients = new Map(closing.map(recipient => [recipient.token, recipient]));
    const ref = dispatches.doc("room-close-" + hash(clock.date, room));
    const initial = Object.fromEntries([...recipients.keys()].map(token => [hash(token), { status: "pending", attempts: 0 }]));
    for (const [token, { url, duty }] of recipients) {
      const device = hash(token);
      const field = "devices." + device;
      const attempt = await db.runTransaction(async tx => {
        const current = await tx.get(ref);
        const previous = (current.exists ? current.data().devices : initial)?.[device];
        if (previous?.status !== "pending" &&
            (previous?.status !== "retryable" || now.getTime() < previous.retryAfter)) return 0;
        const claim = { status: "started", attempts: previous.attempts + 1 };
        if (current.exists) tx.update(ref, { [field]: claim });
        else tx.create(ref, { type: "room-close", date: clock.date, room, end: final.endTime,
          devices: { ...initial, [device]: claim }, timestamp: timestamp() });
        return claim.attempts;
      });
      if (!attempt) continue;
      const dispatch = reminderClock(dispatchNow());
      if (!closingDue(final, dispatch, clock.date) || !activeAt(duty, dispatch)) {
        await ref.update({ [field]: { status: "expired", attempts: attempt } });
        continue;
      }
      claimed++;

      let status = "unknown";
      try {
        const response = await sendToTokens([token], `ปิดห้อง ${room}`, `ตารางใช้ห้องสิ้นสุด ${final.endTime} น. ห้องยังเปิดอยู่`, {
          url, type: "room_closing", tag: ref.id,
        });
        const result = response.responses?.[0];
        if (result?.success === true) status = "accepted";
        if (result?.success === false) {
          status = result.error?.code === "messaging/server-unavailable" && attempt < 3 ? "retryable" : "failed";
        }
      } catch {
        // Keep an ambiguous provider outcome claimed to avoid duplicate sends.
      }
      const outcome = { status, attempts: attempt };
      if (status === "retryable") outcome.retryAfter = now.getTime() + 60_000 * 2 ** (attempt - 1);
      await ref.update({ [field]: outcome });
    }
  }
  return claimed;
}

export function dlAssignments(events, source) {
  const assignments = new Map();
  for (const event of events) {
    const proctors = source.get(event.id)?.proctors;
    if (!Array.isArray(proctors)) continue;
    const ids = new Set(proctors.map(person => typeof person === "string" ? person : person?.id ?? person?.userId ?? person?.uid));
    for (const uid of ids) {
      if (typeof uid !== "string" || !uid || uid.length > 128 || uid.includes("/") || [".", ".."].includes(uid)) continue;
      const rounds = assignments.get(uid) ?? [];
      rounds.push(event);
      assignments.set(uid, rounds);
    }
  }
  return assignments;
}

function dlRoundText(event) {
  return `${event.start}–${event.end} ห้อง ${event.rooms.join("+")}${event.participants ? ` ผู้สอบ ${event.participants} คน` : ""}`;
}

async function examPush({ db, clock, dispatches, sendToTokens, timestamp }) {
  const previousDaySlot = clock.time >= "16:00" && clock.time <= "16:05";
  const morningSlot = clock.time >= "08:00" && clock.time <= "08:05";
  if (!previousDaySlot && !morningSlot) return 0;
  const date = previousDaySlot ? addCalendarDays(clock.date, 1) : clock.date;
  const records = dataRows(await db.collection("dlExamSchedules").where("date", "==", date).get());
  const { data, unavailable } = adaptLegacyCalendarForDisplay({ classroomSchedules: [], dlExamSchedules: records, users: [] });
  if (unavailable) return 0;
  const events = data.events.sort((a, b) => a.start.localeCompare(b.start));
  const assignments = dlAssignments(events, new Map(records.map(row => ["dlExamSchedules:" + row.id, row])));
  const baselineRef = dispatches.doc("dl-baseline-" + date);
  const key = (uid, event) => hash(date, uid, event.id);
  let baseline;
  if (previousDaySlot) {
    const original = [...assignments].flatMap(([uid, rounds]) => rounds.map(event => key(uid, event)));
    const recorded = await db.runTransaction(async tx => {
      const snapshot = await tx.get(baselineRef);
      if (snapshot.exists) return snapshot.data().assignments;
      tx.create(baselineRef, { type: "dl-baseline", date, assignments: original, timestamp: timestamp() });
      return original;
    });
    if (!Array.isArray(recorded)) return 0;
    baseline = new Set(recorded);
  } else {
    const saved = (await baselineRef.get()).data();
    if (!Array.isArray(saved?.assignments)) return 0;
    baseline = new Set(saved.assignments);
  }
  const profiles = await profilesFor(db, [...assignments.keys()]);
  let claimed = 0;
  for (const [uid, rounds] of assignments) {
    const token = notifyToken(profiles.get(uid));
    if (!token) continue;
    const due = rounds.filter(event => previousDaySlot ? baseline.has(key(uid, event))
      : event.start > clock.time && event.start < "12:00" && !baseline.has(key(uid, event)));
    const refs = due.map(event => dispatches.doc("dl-" + key(uid, event)));
    if (!refs.length) continue;
    const pending = await db.runTransaction(async tx => {
      const records = await tx.getAll(...refs);
      const indices = records.flatMap((record, index) => record.exists ? [] : [index]);
      for (const index of indices) tx.create(refs[index], { type: "dl", date, recipientId: uid, status: "started", timestamp: timestamp() });
      return indices;
    });
    if (!pending.length) continue;
    claimed++;
    const text = pending.slice(0, 4).map(index => dlRoundText(due[index]));
    if (pending.length > text.length) text.push(`อีก ${pending.length - text.length} รอบในปฏิทิน`);
    await deliver(pending.map(index => refs[index]), [token], sendToTokens,
      `${previousDaySlot ? "พรุ่งนี้" : "วันนี้"}คุณคุมสอบ DL ${pending.length} รอบ`, text.join(" · "),
      { type: "dl_duty", url: "/calendar?date=" + date, tag: "dl-" + hash(date, uid, morningSlot) });
  }
  return claimed;
}

export async function runOperationalReminders({
  db, sendToTokens, timestamp, now, dispatchNow = now === undefined ? () => new Date() : () => now,
  roomEnabled, examEnabled, closingEnabled = false,
}) {
  if (!roomEnabled && !examEnabled && !closingEnabled) {
    return Promise.allSettled([0, 0, 0]);
  }
  now ??= dispatchNow();
  const clock = reminderClock(now);
  const dispatches = db.collection("operatorNotificationDispatches");
  const args = { db, now, clock, dispatches, sendToTokens, timestamp, dispatchNow, roomEnabled, closingEnabled };
  const rooms = roomEnabled || closingEnabled ? roomContext(args) : null;
  return Promise.allSettled([
    roomEnabled ? rooms.then(context => roomPush(args, context)) : 0,
    examEnabled ? examPush(args) : 0,
    closingEnabled ? rooms.then(context => roomClosingPush(args, context)) : 0,
  ]);
}
