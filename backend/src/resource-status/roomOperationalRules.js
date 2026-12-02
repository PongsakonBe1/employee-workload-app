export const roomOpeningLeadMinutes = 30;

export function scheduledRoomPeriods(items, room, timeMinutes) {
  const periods = items.filter(item => ["classroom", "dl", "exam"].includes(item.kind) && item.rooms.includes(room))
    .map(item => ({ start: timeMinutes(item.start), end: timeMinutes(item.end), startTime: item.start, endTime: item.end }))
    .filter(period => period.end > period.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const period of periods) {
    const last = merged.at(-1);
    if (!last || period.start > last.end) merged.push(period);
    else if (period.end > last.end) Object.assign(last, { end: period.end, endTime: period.endTime });
  }
  return merged;
}

export function roomOpeningNeeded(history, period, clock) {
  if (!history || clock.minute < period.start - roomOpeningLeadMinutes || clock.minute >= period.end) return false;
  const midnight = Date.parse(clock.date + "T00:00:00+07:00");
  const start = midnight + period.start * 60_000;
  const end = midnight + period.end * 60_000;
  return !history.intervals.some(({ openedAt, closedAt }) =>
    Date.parse(openedAt) < end && (closedAt === null || Date.parse(closedAt) > start)
  );
}
