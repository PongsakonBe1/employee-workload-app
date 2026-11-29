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

export function isReminderTime(scheduled, localTime) {
  const toMinutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
  return Math.abs(toMinutes(localTime) - toMinutes(scheduled)) <= 5;
}

export function shiftReminderSlot(mode, { day, time }) {
  const weekday = defaultPushReminderDays.includes(day);
  if (!weekday && !(mode === "term" && day === "sat")) return null;
  if (time >= "15:45" && time <= "15:50") return "15:45";
  if (mode === "term" && weekday && time >= "20:45" && time <= "20:50") return "20:45";
  return null;
}

export function shiftRecipientIds(schedule, { date, day }, slot) {
  const override = schedule.overrides?.[date];
  if (override?.closed === true) return [];

  const weekly = schedule.weekly ?? {};
  const daily = override?.shifts ?? {};
  return [...new Set([...Object.keys(weekly), ...Object.keys(daily)])].filter(uid => {
    const shift = Object.hasOwn(daily, uid) ? daily[uid] : weekly[uid]?.[day];
    if (!["morning", "evening", "both"].includes(shift)) return false;
    if (day === "sat" && shift !== "morning") return false;
    const endsAtNight = schedule.mode === "term" && day !== "sat" && shift !== "morning";
    return slot === (endsAtNight ? "20:45" : "15:45");
  });
}
