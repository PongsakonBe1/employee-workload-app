import { timeMinutes } from "../calendar-runtime/frontend/lib/calendarView.js";

// These are query hints. Every use is checked against the current Firestore
// snapshot before the scheduler may rely on the range or report missing starts.
const hintsByDb = new WeakMap();
const maxDates = 4;
const maxInvalidRows = 8;
const refreshIntervalMs = 10 * 60_000;
const validStart = row => typeof row?.startTime === "string" && Number.isFinite(timeMinutes(row.startTime));
const canceledWithoutProctors = row => row?.isActive === false &&
  Array.isArray(row.proctors) && row.proctors.length === 0;

const rowLimitError = "DL schedules exceed the per-date read limit";
const invalidTimeError = "DL date exceeds the invalid-time verification limit";

export async function readPriorDateSchedule(byDate, maxRows) {
  // Only the previous date of a split window takes this bounded snapshot.
  // It proves canceled rows directly without trusting metadata from an older tick.
  const snapshot = await byDate.get();
  if (snapshot.docs.length > maxRows) throw Error(rowLimitError);
  const invalid = snapshot.docs.map(doc => doc.data()).filter(row => !validStart(row));
  if (invalid.length > maxInvalidRows && invalid.some(row => !canceledWithoutProctors(row))) {
    throw Error(invalidTimeError);
  }
  return snapshot;
}

function dateState(db, date) {
  let entries = hintsByDb.get(db);
  if (!entries) hintsByDb.set(db, entries = new Map());
  if (!entries.has(date)) {
    if (entries.size === maxDates) entries.delete(entries.keys().next().value);
    entries.set(date, { pending: Promise.resolve(), refreshAt: -Infinity });
  }
  return entries.get(date);
}

function makeHint(snapshot) {
  const times = new Set();
  const invalidIds = [];
  for (const record of snapshot.docs) {
    const row = record.data();
    if (validStart(row)) times.add(row.startTime);
    else invalidIds.push(record.id);
  }
  return { times, invalidIds };
}

function groupTimes(times) {
  const values = [...times];
  const groups = [];
  for (let i = 0; i < values.length; i += 30) groups.push(values.slice(i, i + 30));
  return groups;
}

function rangeDocs(snapshot) {
  return snapshot.docs.filter(doc => validStart(doc.data()));
}

export async function readDueSchedule({ db, schedule, byDate, date, min, max, tick, maxRows }) {
  const state = dateState(db, date);
  // Serialize snapshot validation per date, so an overlapping cold tick can
  // reuse the first hint and a cohort of ticks cannot all trigger a rescan.
  const read = state.pending.then(async () => {
    const result = await db.runTransaction(async tx => {
      const range = byDate.where("startTime", ">=", min).where("startTime", "<=", max);
      let due;
      if (state.hint) {
        const { invalidIds } = state.hint;
        const [totalResult, snapshot, probes] = await Promise.all([
          tx.get(byDate.count()),
          tx.get(range),
          Promise.all(invalidIds.map(id => tx.get(schedule.doc(id)))),
        ]);
        const { count: total } = totalResult.data();
        if (total > maxRows) throw Error(rowLimitError);
        due = rangeDocs(snapshot);
        // A newly introduced in-window start can be proven without a full scan.
        const times = new Set([...state.hint.times, ...due.map(doc => doc.data().startTime)]);
        if (times.size <= maxRows) {
          const groups = await Promise.all(groupTimes(times).map(group =>
            tx.get(byDate.where("startTime", "in", group).count()),
          ));
          const invalid = probes.filter(doc => {
            const row = doc.data();
            return row?.date === date && !validStart(row);
          });
          const known = groups.reduce((sum, result) => sum + result.data().count, invalid.length);
          if (known === total) return { hint: { times, invalidIds }, docs: [...due, ...invalid] };
        }
      }

      if (tick < state.refreshAt) throw Error("DL date needs new schedule validation before dispatch");
      // Check the index before the full scan. Only a completed audit may update
      // the cooldown, so an unavailable index cannot consume the recovery window.
      if (!due) {
        const inRange = await tx.get(range);
        if (inRange.docs.length > maxRows) return { auditError: rowLimitError };
        due = rangeDocs(inRange);
      }
      const snapshot = await tx.get(byDate);
      if (snapshot.docs.length > maxRows) return { auditError: rowLimitError };
      const hint = makeHint(snapshot);
      if (hint.invalidIds.length > maxInvalidRows) return { auditError: invalidTimeError };
      const invalid = new Set(hint.invalidIds);
      return { audited: true, hint, docs: [...due, ...snapshot.docs.filter(doc => invalid.has(doc.id))] };
    }, { readOnly: true });
    if (result.auditError) {
      state.refreshAt = tick + refreshIntervalMs;
      throw Error(result.auditError);
    }
    if (result.audited) {
      // The first successful seed leaves one immediate refresh for a schedule edit.
      state.refreshAt = state.hint ? tick + refreshIntervalMs : -Infinity;
    }
    state.hint = result.hint;
    return { docs: result.docs };
  });
  state.pending = read.catch(() => {});
  return read;
}
