import { describe, expect, it, vi } from "vitest";

const { sendEachForMulticast, collection, runTransaction } = vi.hoisted(() => ({
  sendEachForMulticast: vi.fn(async () => ({ successCount: 1, failureCount: 0, responses: [] })),
  collection: vi.fn(),
  runTransaction: vi.fn(),
}));

vi.mock("firebase-admin", () => ({
  default: {
    credential: { cert: vi.fn() },
    initializeApp: vi.fn(() => ({})),
    firestore: () => ({ collection, runTransaction }),
    messaging: () => ({ sendEachForMulticast }),
  },
}));
vi.mock("../config/env.js", () => ({ env: { firebaseServiceAccountJson: "{}" } }));

import { claimShiftReminders, getReminderSettings, getUsersWithoutTodayLog, sendToTokens } from "./fcm.js";

describe("web push payload", () => {
  it("leaves the web display to the service worker and preserves native notifications", async () => {
    collection.mockReturnValueOnce({ limit: limit => ({ collection: "campusMemberships", limit }) });
    runTransaction.mockImplementationOnce((callback, options) => {
      expect(options).toEqual({ readOnly: true });
      return callback({ get: async query => {
        expect(query).toEqual({ collection: "campusMemberships", limit: 33 });
        return { docs: [] };
      } });
    });
    await sendToTokens(["synthetic-fcm-device"], "QA title", "QA body", {
      title: "ignored duplicate title",
      url: "/worklogs/new",
      taskCount: 3,
    });
    expect(sendEachForMulticast).toHaveBeenCalledTimes(1);
    const [message] = sendEachForMulticast.mock.calls[0];
    expect(message).not.toHaveProperty("notification");
    expect(message.data).toEqual({ title: "QA title", body: "QA body", url: "/worklogs/new", taskCount: "3" });
    expect(message.android.notification).toMatchObject({ title: "QA title", body: "QA body", defaultSound: true });
    expect(message.apns.payload.aps).toMatchObject({ alert: { title: "QA title", body: "QA body" }, sound: "default" });
  });
});

it("notifies only active profiles with a usable token and no worklog that day", async () => {
  const record = (id, data) => ({ id, data: () => data });
  const users = [
    record("active", { active: true, fcmToken: " synthetic-active-token " }),
    record("logged", { active: true, fcmToken: "synthetic-logged-token" }),
    record("disabled", { active: false, fcmToken: "synthetic-disabled-token" }),
    record("incomplete", { fcmToken: "synthetic-missing-active-token" }),
    record("invalid", { active: true, fcmToken: 123 }),
    record("unassigned", { active: true, fcmToken: "synthetic-unassigned-token" }),
  ];
  const userFilter = vi.fn(() => ({ get: async () => users }));
  const logFilter = vi.fn(() => ({
    get: async () => [record("worklog", { employeeId: "logged" })],
  }));
  collection.mockReturnValueOnce({ where: userFilter }).mockReturnValueOnce({ where: logFilter });

  expect(await getUsersWithoutTodayLog("2026-11-29", ["active", "logged", "disabled", "incomplete", "invalid"])).toEqual([
    { uid: "active", token: "synthetic-active-token", displayName: "" },
  ]);
  expect(logFilter).toHaveBeenCalledWith("date", "==", "2026-11-29");
});

it("claims people transactionally across slots and skips a previous legacy dispatch", async () => {
  const ref = {};
  const doc = vi.fn(() => ref);
  collection.mockReturnValue({ doc });
  let state;
  const transaction = {
    get: vi.fn(async () => ({ exists: Boolean(state), data: () => state })),
    set: vi.fn((_ref, values) => { state = { ...state, ...values }; }),
  };
  runTransaction.mockImplementation(callback => callback(transaction));
  const first = { uid: "qa-first", token: "qa-token-1" };
  const second = { uid: "qa-second", token: "qa-token-2" };

  expect(await claimShiftReminders("2026-11-30", [first])).toEqual([first]);
  expect(await claimShiftReminders("2026-11-30", [first, second])).toEqual([second]);
  expect(await claimShiftReminders("2026-11-30", [first, second])).toEqual([]);
  expect(state).toEqual({ mode: "shifts", claimedUsers: [first.uid, second.uid] });
  state = { status: "completed" };
  expect(await claimShiftReminders("2026-11-30", [first])).toEqual([]);
  expect(transaction.set).toHaveBeenCalledTimes(2);
  expect(doc).toHaveBeenLastCalledWith("2026-11-30");
  collection.mockReset();
  runTransaction.mockReset();
});

it.each([
  [undefined, { enabled: true, reminderTime: "17:00", reminderDays: ["mon", "tue", "wed", "thu", "fri"] }],
  [{ reminderTime: "22:30" }, { enabled: true, reminderTime: "17:00" }],
  [{ enablePushNotifications: false, pushReminderTime: "18:20", reminderTime: "22:30", reminderDays: [] },
    { enabled: false, reminderTime: "18:20", reminderDays: [] }],
  [{ pushReminderTime: "17:73", reminderDays: ["sun", "mon", "sun", "invalid"] },
    { enabled: true, reminderTime: "17:00", reminderDays: ["mon", "sun"] }],
])("reads only the Push schedule fields from %j", async (stored, expected) => {
  const doc = vi.fn(() => ({ get: async () => ({ data: () => stored }) }));
  collection.mockReturnValueOnce({ doc });
  expect(await getReminderSettings()).toMatchObject(expected);
  expect(collection).toHaveBeenLastCalledWith("settings");
  expect(doc).toHaveBeenCalledExactlyOnceWith("system");
});
