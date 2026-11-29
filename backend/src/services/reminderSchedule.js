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
