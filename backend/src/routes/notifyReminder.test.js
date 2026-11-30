import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fcm = vi.hoisted(() => ({
  getReminderSettings: vi.fn(),
  getPushShiftSchedule: vi.fn(),
  getUsersWithoutTodayLog: vi.fn(),
  claimDailyReminder: vi.fn(),
  claimShiftReminders: vi.fn(),
  recordDailyReminderResult: vi.fn(),
  sendToTokens: vi.fn(),
}));

vi.mock("firebase-admin", () => ({ default: {} }));
vi.mock("../services/fcm.js", () => ({
  ...fcm,
  initFirebase: vi.fn(),
  getAllFCMTokens: vi.fn(),
}));
vi.mock("../config/env.js", () => ({ env: { cronSecret: "synthetic-cron-secret" } }));

import { notifyRouter } from "./notify.js";

const handleDailyReminder = notifyRouter.stack.find(layer => layer.route?.path === "/daily-reminder").route.stack[0].handle;

async function runDailyReminder(expectedStatus = 200) {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  await handleDailyReminder({ headers: { "x-cron-secret": "synthetic-cron-secret" }, query: {} }, res);
  expect(res.status).toHaveBeenCalledWith(expectedStatus);
  return res.json.mock.calls[0][0];
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
  vi.spyOn(console, "error").mockImplementation(() => {});

  const claimedDates = new Set();
  fcm.claimDailyReminder.mockImplementation(async (date) => {
    if (claimedDates.has(date)) return false;
    claimedDates.add(date);
    return true;
  });
  fcm.recordDailyReminderResult.mockResolvedValue(undefined);
  fcm.getReminderSettings.mockResolvedValue({ enabled: true, reminderTime: "17:00", reminderDays: ["mon"] });
  fcm.getPushShiftSchedule.mockResolvedValue(undefined);
  fcm.getUsersWithoutTodayLog.mockResolvedValue([{ token: "synthetic-qa-device" }]);
  fcm.sendToTokens.mockResolvedValue({ successCount: 1, failureCount: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it("skips notification while the Push schedule has no days selected", async () => {
  fcm.getReminderSettings.mockResolvedValue({ enabled: true, reminderTime: "17:00", reminderDays: [] });
  const result = await runDailyReminder();
  expect(result.sentCount).toBe(0);
  expect(fcm.claimDailyReminder).not.toHaveBeenCalled();
  expect(fcm.sendToTokens).not.toHaveBeenCalled();
});

it("does not read recipients or claim the date when Push is switched off", async () => {
  fcm.getReminderSettings.mockResolvedValue({ enabled: false, reminderTime: "17:00", reminderDays: ["mon"] });
  expect(await runDailyReminder()).toMatchObject({ success: true, sentCount: 0 });
  expect(fcm.getUsersWithoutTodayLog).not.toHaveBeenCalled();
  expect(fcm.claimDailyReminder).not.toHaveBeenCalled();
  expect(fcm.sendToTokens).not.toHaveBeenCalled();
});

it("uses Bangkok time and date for the configured weekday and sending window", async () => {
  vi.setSystemTime(new Date("2026-11-28T17:11:00Z"));
  fcm.getReminderSettings.mockResolvedValue({ enabled: true, reminderTime: "00:10", reminderDays: ["sun"] });
  const result = await runDailyReminder();
  expect(result.sentCount).toBe(1);
  expect(fcm.getUsersWithoutTodayLog).toHaveBeenCalledWith("2026-11-29");
  expect(fcm.claimDailyReminder).toHaveBeenCalledWith("2026-11-29");
  expect(fcm.sendToTokens.mock.calls[0][3]).toEqual({ type: "daily_reminder", date: "2026-11-29" });
  vi.setSystemTime(new Date("2026-11-28T17:16:00Z"));
  expect((await runDailyReminder()).sentCount).toBe(0);
  expect(fcm.claimDailyReminder).toHaveBeenCalledTimes(1);
  expect(fcm.sendToTokens).toHaveBeenCalledTimes(1);
});

it("allows one send across concurrent calls and later calls on the same Bangkok date", async () => {
  const results = await Promise.all([runDailyReminder(), runDailyReminder()]);
  expect(results.map((result) => result.sentCount).sort()).toEqual([0, 1]);
  vi.setSystemTime(new Date("2026-11-30T10:05:00Z"));
  expect(await runDailyReminder()).toMatchObject({ alreadyAttempted: true, sentCount: 0 });
  expect(fcm.sendToTokens).toHaveBeenCalledTimes(1);
  expect(fcm.recordDailyReminderResult).toHaveBeenCalledExactlyOnceWith("2026-11-30", {
    status: "completed", sentCount: 1, failedCount: 0,
  });

  fcm.getReminderSettings.mockResolvedValue({ enabled: true, reminderTime: "18:30", reminderDays: ["tue"] });
  vi.setSystemTime(new Date("2026-12-01T11:30:00Z"));
  expect((await runDailyReminder()).sentCount).toBe(1);
  expect(fcm.claimDailyReminder).toHaveBeenLastCalledWith("2026-12-01");
});

it("does not load recipients or send when reminder settings cannot be read", async () => {
  fcm.getReminderSettings.mockRejectedValue(new Error("Synthetic settings read failure"));
  expect(await runDailyReminder(500)).toMatchObject({ success: false });
  expect(fcm.getUsersWithoutTodayLog).not.toHaveBeenCalled();
  expect(fcm.claimDailyReminder).not.toHaveBeenCalled();
  expect(fcm.sendToTokens).not.toHaveBeenCalled();
});

it("allows a retry after reading recipients fails before claiming the date", async () => {
  fcm.getUsersWithoutTodayLog.mockRejectedValueOnce(new Error("Synthetic recipient read failure"));
  await runDailyReminder(500);
  expect(fcm.claimDailyReminder).not.toHaveBeenCalled();
  expect((await runDailyReminder()).sentCount).toBe(1);
});

it("does not send if the Firestore claim fails", async () => {
  fcm.claimDailyReminder.mockRejectedValue(new Error("Synthetic Firestore claim failure"));
  await runDailyReminder(500);
  expect(fcm.sendToTokens).not.toHaveBeenCalled();
  expect(fcm.recordDailyReminderResult).not.toHaveBeenCalled();
});

it("records an uncertain FCM outcome and does not send it again", async () => {
  fcm.sendToTokens.mockRejectedValueOnce(new Error("Synthetic FCM timeout"));
  await runDailyReminder(500);
  expect(fcm.recordDailyReminderResult).toHaveBeenCalledExactlyOnceWith("2026-11-30", {
    status: "unconfirmed",
  });
  expect(await runDailyReminder()).toMatchObject({ alreadyAttempted: true, sentCount: 0 });
  expect(fcm.sendToTokens).toHaveBeenCalledTimes(1);
});

it("does not send again if FCM responds but recording the result fails", async () => {
  fcm.recordDailyReminderResult.mockRejectedValueOnce(new Error("Synthetic result write failure"));
  await runDailyReminder(500);
  expect(await runDailyReminder()).toMatchObject({ alreadyAttempted: true, sentCount: 0 });
  expect(fcm.sendToTokens).toHaveBeenCalledTimes(1);
});

const termSchedule = {
  mode: "term",
  weekly: {
    morning: { mon: "morning" },
    evening: { mon: "evening" },
    both: { mon: "both" },
    weekend: { sat: "morning" },
    leave: { mon: "morning" },
    relief: { mon: "evening" },
  },
  overrides: { "2026-11-30": { shifts: { leave: "off", relief: "morning" } } },
};

it("opens neither round early and sends to the correct recipients in each Bangkok time slot", async () => {
  fcm.getPushShiftSchedule.mockResolvedValue(termSchedule);
  fcm.getUsersWithoutTodayLog.mockImplementation(async (_date, uids) => uids.map(uid => ({ uid, token: uid })));
  fcm.claimShiftReminders.mockImplementation(async (_date, recipients) => recipients);

  vi.setSystemTime(new Date("2026-11-30T08:44:59Z"));
  expect((await runDailyReminder()).sentCount).toBe(0);
  expect(fcm.getUsersWithoutTodayLog).not.toHaveBeenCalled();

  vi.setSystemTime(new Date("2026-11-30T08:45:00Z"));
  await runDailyReminder();
  expect(fcm.getUsersWithoutTodayLog).toHaveBeenLastCalledWith("2026-11-30", ["morning", "relief"]);
  expect(fcm.sendToTokens.mock.lastCall[0]).toEqual(["morning", "relief"]);
  expect(fcm.recordDailyReminderResult).toHaveBeenLastCalledWith("2026-11-30", expect.any(Object), "15:45");

  vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
  expect((await runDailyReminder()).sentCount).toBe(0);
  vi.setSystemTime(new Date("2026-11-30T13:49:00Z"));
  await runDailyReminder();
  expect(fcm.getUsersWithoutTodayLog).toHaveBeenLastCalledWith("2026-11-30", ["evening", "both"]);
  expect(fcm.sendToTokens.mock.lastCall[0]).toEqual(["evening", "both"]);
  expect(fcm.claimDailyReminder).not.toHaveBeenCalled();
  expect(fcm.sendToTokens).toHaveBeenCalledTimes(2);
});

it.each([
  ["term", "2026-12-12T08:45:00Z", ["weekend"]],
  ["term", "2026-12-12T13:45:00Z", []],
  ["term", "2026-12-13T08:45:00Z", []],
  ["break", "2026-12-12T08:45:00Z", []],
  ["break", "2026-11-30T08:45:00Z", ["morning", "evening", "both", "relief"]],
  ["break", "2026-11-30T13:45:00Z", []],
])("applies the %s shift calendar at %s", async (mode, instant, recipients) => {
  fcm.getPushShiftSchedule.mockResolvedValue({ ...termSchedule, mode });
  fcm.getUsersWithoutTodayLog.mockResolvedValue([]);
  vi.setSystemTime(new Date(instant));

  expect((await runDailyReminder()).sentCount).toBe(0);
  if (recipients.length) {
    expect(fcm.getUsersWithoutTodayLog).toHaveBeenCalledExactlyOnceWith(instant.slice(0, 10), recipients);
  } else {
    expect(fcm.getUsersWithoutTodayLog).not.toHaveBeenCalled();
  }
  expect(fcm.sendToTokens).not.toHaveBeenCalled();
});

it.each([
  ["term", "2026-12-05T08:45:00Z"],
  ["term", "2026-12-07T13:45:00Z"],
  ["break", "2026-12-10T08:45:00Z"],
  ["legacy", "2026-12-16T10:00:00Z"],
  ["term", "2027-02-22T08:45:00Z"],
])("skips public, substitute, and official special holidays in %s mode (%s)", async (mode, instant) => {
  fcm.getPushShiftSchedule.mockResolvedValue({ ...termSchedule, mode });
  vi.setSystemTime(new Date(instant));

  expect(await runDailyReminder()).toMatchObject({ sentCount: 0, message: "No daily reminder on a public holiday" });
  expect(fcm.getUsersWithoutTodayLog).not.toHaveBeenCalled();
  expect(fcm.claimDailyReminder).not.toHaveBeenCalled();
  expect(fcm.claimShiftReminders).not.toHaveBeenCalled();
  expect(fcm.sendToTokens).not.toHaveBeenCalled();
});

it("continues the normal reminder on an observance that is not a public holiday", async () => {
  vi.setSystemTime(new Date("2026-02-17T10:00:00Z"));
  fcm.getReminderSettings.mockResolvedValue({ enabled: true, reminderTime: "17:00", reminderDays: ["tue"] });
  expect((await runDailyReminder()).sentCount).toBe(1);
});

it("skips a holiday, an empty roster, and a corrupt mode without reading recipients", async () => {
  vi.setSystemTime(new Date("2026-11-30T08:45:00Z"));
  for (const schedule of [
    { ...termSchedule, overrides: { "2026-11-30": { closed: true } } },
    { mode: "term", weekly: {} },
    { ...termSchedule, mode: "unexpected" },
  ]) {
    fcm.getPushShiftSchedule.mockResolvedValue(schedule);
    expect((await runDailyReminder()).sentCount).toBe(0);
  }
  expect(fcm.getUsersWithoutTodayLog).not.toHaveBeenCalled();
});

it("claims only eligible people and honors the claim result even when the roster changes between rounds", async () => {
  const alerted = new Set();
  fcm.claimShiftReminders.mockImplementation(async (_date, candidates) => candidates.filter(({ uid }) => {
    if (alerted.has(uid)) return false;
    alerted.add(uid);
    return true;
  }));
  fcm.getUsersWithoutTodayLog.mockImplementation(async (_date, uids) => uids.map(uid => ({ uid, token: uid })));
  fcm.getPushShiftSchedule.mockResolvedValue(termSchedule);
  vi.setSystemTime(new Date("2026-11-30T08:45:00Z"));
  const early = await Promise.all([runDailyReminder(), runDailyReminder()]);
  expect(early.map(result => result.sentCount).sort()).toEqual([0, 1]);

  fcm.getPushShiftSchedule.mockResolvedValue({
    ...termSchedule, overrides: { "2026-11-30": { shifts: { morning: "evening" } } },
  });
  vi.setSystemTime(new Date("2026-11-30T13:45:00Z"));
  await runDailyReminder();
  expect(fcm.sendToTokens.mock.lastCall[0]).toEqual(["evening", "both"]);
});
