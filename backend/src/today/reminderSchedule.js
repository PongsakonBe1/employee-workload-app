import { getPushPublicHoliday } from "./pushPublicHolidays.js";

const formatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Bangkok", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export const defaultPushReminderTime = "17:00";
export const defaultPushReminderDays = ["mon", "tue", "wed", "thu", "fri"];
const pushReminderDays = [...defaultPushReminderDays, "sat", "sun"];

export function readPushReminderSettings(data = {}) {
  return {
    enabled: data.enablePushNotifications == null || data.enablePushNotifications === true,
    reminderTime: isValidReminderTime(data.pushReminderTime) ? data.pushReminderTime : defaultPushReminderTime,
    reminderDays: Array.isArray(data.reminderDays)
      ? pushReminderDays.filter(day => data.reminderDays.includes(day))
      : defaultPushReminderDays,
  };
}

export function reminderClock(now = new Date()) {
  const parts = Object.fromEntries(formatter.formatToParts(now).map(({ type, value }) => [type, value]));
  return {
    date: parts.year + "-" + parts.month + "-" + parts.day,
    time: parts.hour + ":" + parts.minute,
    day: parts.weekday.toLowerCase(),
  };
}

export function isValidReminderTime(value) {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

const toMinutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));

export function isReminderTime(scheduled, localTime) {
  return Math.abs(toMinutes(localTime) - toMinutes(scheduled)) <= 5;
}

export function shiftReminderTimes(mode, day) {
  const weekday = defaultPushReminderDays.includes(day);
  if (!weekday && !(mode === "term" && day === "sat")) return [];
  return mode === "term" && weekday ? ["15:45", "20:45"] : ["15:45"];
}

export function shiftReminderSlot(mode, { day, time }) {
  return shiftReminderTimes(mode, day).find(slot => {
    const delay = toMinutes(time) - toMinutes(slot);
    return delay >= 0 && delay <= 5;
  }) ?? null;
}

export function effectiveShiftFor(schedule, { date, day }, uid) {
  const override = schedule.overrides?.[date];
  if (getPushPublicHoliday(date) || override?.closed === true || !shiftReminderTimes(schedule.mode, day).length) return null;
  const daily = override?.shifts ?? {};
  const shift = Object.hasOwn(daily, uid) ? daily[uid] : schedule.weekly?.[uid]?.[day];
  if (day === "sat") return shift === "morning" ? shift : null;
  return ["morning", "evening", "both"].includes(shift) ? shift : null;
}

export function effectiveDutyWindow(schedule, clock, uid) {
  if (schedule?.mode !== "term" && schedule?.mode !== "break") return null;
  const shift = effectiveShiftFor(schedule, clock, uid);
  if (!shift) return null;
  const night = schedule.mode === "term" && clock.day !== "sat";
  return {
    date: clock.date,
    start: night && shift === "evening" ? "16:00" : "08:30",
    end: night && shift !== "morning" ? "21:00" : "16:00",
  };
}

export function shiftRecipientIds(schedule, { date, day }, slot) {
  const override = schedule.overrides?.[date];
  if (override?.closed === true) return [];

  const weekly = schedule.weekly ?? {};
  const daily = override?.shifts ?? {};
  return [...new Set([...Object.keys(weekly), ...Object.keys(daily)])].filter(uid => {
    const shift = effectiveShiftFor(schedule, { date, day }, uid);
    if (!shift) return false;
    const endsAtNight = schedule.mode === "term" && day !== "sat" && shift !== "morning";
    return slot === (endsAtNight ? "20:45" : "15:45");
  });
}
