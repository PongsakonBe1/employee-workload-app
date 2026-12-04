import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RESOURCE_STATUS_INDEX_PATH, RESOURCE_STATUS_INDEX_VERSION } from "../resource-status/resourceStatusIndex.js";
import { runOperationalReminders } from "./operationalReminders.js";

const provider = vi.hoisted(() => ({ initFirebase: vi.fn(), sendToTokens: vi.fn() }));
vi.mock("./fcm.js", () => ({
  ...provider,
  getAllFCMTokens: vi.fn(), getUsersWithoutTodayLog: vi.fn(), getReminderSettings: vi.fn(),
  getPushShiftSchedule: vi.fn(), claimDailyReminder: vi.fn(), claimShiftReminders: vi.fn(),
  recordDailyReminderResult: vi.fn(),
}));
vi.mock("../config/env.js", () => ({ env: { cronSecret: "synthetic-only" } }));

const monday = "2026-11-30";
const at = (time, date = monday) => new Date(`${date}T${time}:00+07:00`);
const lesson = (room, startTime, endTime, fields) => ({
  room, startTime, endTime, subject: "Synthetic class", dayOfWeek: "monday", isActive: true, ...fields,
});
const exam = (locations, startTime, endTime, fields) => ({
  locations, startTime, endTime, date: monday, isActive: true, ...fields,
});
const profile = (fcmToken, fields) => ({ role: "staff", active: true, fcmToken, ...fields });
const log = (room, time, closed = false, date = monday) => ({
  room, minorTask: (closed ? "ปิด" : "เปิด") + "ห้องเรียนชั้น 4",
  resourceKeys: [room], createdAt: at(time, date), resourceRecordedAt: at(time, date),
});
const accepted = { successCount: 1, failureCount: 0, responses: [{ success: true }] };
const rejected = code => ({ successCount: 0, failureCount: 1, responses: [{ success: false, error: { code } }] });
const transient = rejected("messaging/server-unavailable");
const matches = {
  "==": (actual, expected) => actual === expected,
  "array-contains": (actual, expected) => actual?.includes(expected),
  "<": (actual, expected) => actual < expected,
  "<=": (actual, expected) => actual <= expected,
  ">=": (actual, expected) => actual >= expected,
};

function firestoreFixture({ classes, exams, roster, users, logs, brokenRoom, ready }) {
  const dispatches = new Map();
  const historyReads = [];
  const profileReads = [];
  const collections = {
    users, classroomSchedules: classes, dlExamSchedules: exams, worklogs: logs,
  };
  const docs = {
    [RESOURCE_STATUS_INDEX_PATH]: { ready, version: RESOURCE_STATUS_INDEX_VERSION },
    "settings/pushShiftSchedule": roster,
  };
  const snapshot = (id, value) => ({ id, exists: value !== undefined, data: () => structuredClone(value) });
  const doc = (path, id) => ({
    id,
    read: () => snapshot(id, path === "operatorNotificationDispatches" ? dispatches.get(id) : collections[path]?.[id]),
    delete: async () => dispatches.delete(id),
    update: async fields => {
      const record = dispatches.get(id);
      for (const [key, value] of Object.entries(fields)) {
        if (key.startsWith("devices.")) record.devices[key.split(".")[1]] = value;
        else record[key] = value;
      }
    },
  });
  function query(path, rows, limit = Infinity, room) {
    return {
      doc: id => doc(path, id),
      where: (field, operator, value) => query(path, rows.filter(([, row]) => matches[operator](row[field], value)), limit, field === "resourceKeys" ? value : room),
      orderBy: field => query(path, [...rows].sort(([, a], [, b]) => b[field] - a[field]), limit, room),
      limit: count => query(path, rows, count, room),
      get: async () => {
        if (path === "worklogs") historyReads.push(room);
        if (path === "worklogs" && brokenRoom && rows.some(([, row]) => row.room === brokenRoom)) throw Error("Synthetic index failure");
        return { docs: rows.slice(0, limit).map(([id, row]) => snapshot(id, row)) };
      },
    };
  }

  let pending = Promise.resolve();
  const db = {
    doc: path => ({ get: async () => snapshot(path, docs[path]) }),
    collection: path => query(path, Object.entries(collections[path] ?? {})),
    getAll: async (...refs) => {
      profileReads.push(...refs.map(ref => ref.id));
      return refs.map(ref => ref.read());
    },
    runTransaction: (operation, options) => {
      if (options?.readOnly) return operation({ get: ref => ref.get() });
      const result = pending.then(() => operation({
        get: async ref => ref.read(),
        create: (ref, data) => {
          if (dispatches.has(ref.id)) throw Error("Duplicate synthetic Firestore document");
          dispatches.set(ref.id, structuredClone(data));
        },
        update: (ref, fields) => ref.update(fields),
      }));
      pending = result.catch(() => {});
      return result;
    },
  };
  return { db, dispatches, historyReads, profileReads };
}

function fixture(options = {}) {
  const rows = {
    classes: { a: lesson("401", "13:00", "16:01") },
    exams: {},
    roster: { mode: "term", weekly: { am: { mon: "morning", tue: "morning" }, pm: { mon: "evening", tue: "evening" } } },
    users: { am: profile("synthetic-am"), pm: profile("synthetic-pm") },
    logs: { open: log("401", "12:45") },
    ready: true,
    ...options,
  };
  const { db, dispatches, historyReads, profileReads } = firestoreFixture(rows);
  const send = vi.fn().mockResolvedValue(accepted);
  const run = (time, flags = { closingEnabled: true }, date = monday) => runOperationalReminders({
    db, sendToTokens: send, timestamp: () => "fixture-clock", now: at(time, date), ...flags,
  });
  return { ...rows, db, send, dispatches, historyReads, profileReads, run };
}
const fulfilled = value => ({ status: "fulfilled", value });

describe("room-closing dispatch from the production schedule and indexed room history", () => {
  it("waits for the later of the last class and multi-room exam for each fourth-floor classroom", async () => {
    const qa = fixture({
      classes: { a: lesson("401", "13:00", "16:00"), b: lesson("406", "17:00", "18:00") },
      exams: { after: exam(["401", "406"], "16:15", "17:00") },
      logs: { a: log("401", "12:45"), b: log("406", "12:45"), c: { ...log("303", "09:00"), minorTask: "เปิดห้องแลกเปลี่ยนความรู้" } },
    });
    expect((await qa.run("16:59"))[2]).toEqual(fulfilled(0));
    expect((await qa.run("17:00"))[2]).toEqual(fulfilled(1));
    expect((await qa.run("17:59"))[2]).toEqual(fulfilled(0));
    expect((await qa.run("18:00"))[2]).toEqual(fulfilled(1));
    expect(qa.send.mock.calls.map(([tokens, title]) => [tokens, title])).toEqual([
      [["synthetic-pm"], "ปิดห้อง 401"], [["synthetic-pm"], "ปิดห้อง 406"],
    ]);
  });

  it("honors inactive cancellations, bounds, and a replacement moved to a new time", async () => {
    const qa = fixture({
      classes: {
        original: lesson("401", "15:00", "19:00", { isActive: false }),
        replacement: lesson("401", "13:00", "14:00"),
        expired: lesson("401", "17:00", "20:00", { validTo: "2026-11-29" }),
        movedAway: lesson("401", "17:00", "20:00", { dayOfWeek: "tuesday" }),
      },
      exams: { cancelled: exam(["401"], "19:00", "20:00", { isActive: false }) },
    });
    expect((await qa.run("13:59"))[2]).toEqual(fulfilled(0));
    expect((await qa.run("14:00"))[2]).toEqual(fulfilled(1));
    expect(qa.send).toHaveBeenCalledWith(["synthetic-am"], "ปิดห้อง 401", expect.stringContaining("14:00"),
      expect.objectContaining({ type: "room_closing", url: "/worklogs/new?focus=rooms" }));
  });

  it("uses the current Bangkok day across midnight and never carries yesterday's schedule", async () => {
    const qa = fixture({ classes: { late: lesson("401", "20:00", "20:45") } });
    expect(at("00:00", "2026-12-01").toISOString()).toBe("2026-11-30T17:00:00.000Z");
    expect((await qa.run("20:45"))[2]).toEqual(fulfilled(1));
    expect((await qa.run("00:00", undefined, "2026-12-01"))[2]).toEqual(fulfilled(0));
    expect((await qa.run("13:00", undefined, "2026-12-01"))[2]).toEqual(fulfilled(0));
    expect(qa.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no schedule", { classes: {} }],
    ["already closed", { logs: { open: log("401", "12:45"), closed: log("401", "16:01", true) } }],
    ["no recorded status", { logs: {} }],
    ["room history unavailable", { brokenRoom: "401" }],
    ["status index not ready", { ready: false }],
    ["schedule data unavailable", { exams: { malformed: exam(["401"], "17:00", "invalid") } }],
    ["no duty at final end", { classes: { late: lesson("401", "20:00", "21:00") } }],
  ])("does not send for %s", async (_case, options) => {
    const qa = fixture(options);
    expect((await qa.run("16:01"))[2]).toEqual(fulfilled(0));
    expect((await qa.run("21:00"))[2]).toEqual(fulfilled(0));
    expect(qa.send).not.toHaveBeenCalled();
  });

  it("honors the 16:00 handoff, active role and token opt-in, with one send per device", async () => {
    const qa = fixture({
      roster: { mode: "term", weekly: { am: { mon: "morning" }, pm: { mon: "evening" },
        inactive: { mon: "evening" }, noPermission: { mon: "evening" }, otherRole: { mon: "evening" }, duplicate: { mon: "evening" } } },
      users: {
        am: profile("synthetic-am"), pm: profile("synthetic-pm"), duplicate: profile("synthetic-pm"),
        inactive: profile("synthetic-disabled", { active: false }), noPermission: profile("  "),
        otherRole: profile("synthetic-other", { role: "viewer" }), notRostered: profile("synthetic-unassigned"),
      },
    });
    expect((await qa.run("16:00"))[2]).toEqual(fulfilled(0));
    expect((await qa.run("16:01"))[2]).toEqual(fulfilled(1));
    expect(qa.send.mock.calls.map(([tokens]) => tokens)).toEqual([["synthetic-pm"]]);
    expect(JSON.stringify([...qa.dispatches.values()])).not.toContain("synthetic-pm");
  });

  it("deduplicates concurrent scheduler calls and does not re-alert the next shift", async () => {
    const qa = fixture({ classes: { a: lesson("401", "13:00", "15:00") } });
    const results = await Promise.all([qa.run("15:00"), qa.run("15:00"), qa.run("15:01")]);
    expect(results.map(row => row[2].value).sort()).toEqual([0, 0, 1]);
    expect((await qa.run("16:00"))[2]).toEqual(fulfilled(0));
    expect(qa.send.mock.calls.map(([tokens]) => tokens)).toEqual([["synthetic-am"]]);
  });

  it("retries only a confirmed temporary failure, without duplicating an accepted device", async () => {
    const qa = fixture({
      roster: { mode: "term", weekly: { pm: { mon: "evening" }, other: { mon: "evening" } } },
      users: { pm: profile("synthetic-pm"), other: profile("synthetic-other", { role: "admin" }) },
    });
    qa.send.mockResolvedValueOnce(transient);
    expect((await qa.run("16:01"))[2]).toEqual(fulfilled(2));
    expect((await qa.run("16:01"))[2]).toEqual(fulfilled(0));
    expect((await qa.run("16:02"))[2]).toEqual(fulfilled(1));
    expect((await qa.run("16:03"))[2]).toEqual(fulfilled(0));
    expect(qa.send.mock.calls.map(([tokens]) => tokens)).toEqual([["synthetic-pm"], ["synthetic-other"], ["synthetic-pm"]]);
    expect(qa.send.mock.calls[1][3].url).toBe("/admin/record?focus=rooms");
  });

  it.each([
    ["unknown acceptance", () => Promise.reject(Error("synthetic network timeout")), 1],
    ["permanent rejection", () => Promise.resolve(rejected("messaging/registration-token-not-registered")), 1],
    ["persistent temporary rejection", () => Promise.resolve(transient), 3],
  ])("bounds repeated calls after %s", async (_case, deliver, count) => {
    const qa = fixture();
    qa.send.mockImplementation(deliver);
    for (const time of ["16:00", "16:01", "16:02", "16:03", "16:04"]) await qa.run(time);
    expect(qa.send).toHaveBeenCalledTimes(count);
  });

  it("re-reads room status and schedule updates before a delivery retry", async () => {
    const qa = fixture();
    qa.send.mockResolvedValueOnce(transient);
    expect((await qa.run("16:01"))[2]).toEqual(fulfilled(1));
    qa.classes.later = lesson("401", "17:00", "18:00");
    expect((await qa.run("16:02"))[2]).toEqual(fulfilled(0));
    qa.logs.closed = log("401", "18:00", true);
    expect((await qa.run("18:00"))[2]).toEqual(fulfilled(0));
    expect(qa.send).toHaveBeenCalledTimes(1);
  });
});

function dispatchClockAfterClaim(qa, initial, delayed, date = monday) {
  let wall = at(initial);
  const transaction = qa.db.runTransaction;
  qa.db.runTransaction = async (operation, options) => {
    const result = await transaction(operation, options);
    if (!options?.readOnly) wall = at(delayed, date);
    return result;
  };
  return () => wall;
}

describe("room schedule scope and dispatch cutoff", () => {
  it("keeps mixed-floor exams for their fourth-floor rooms and reads only the relevant history and profiles", async () => {
    const qa = fixture({
      classes: { irrelevant: lesson("ห้อง 501", "invalid", "invalid"), later: lesson("407", "19:00", "20:00") },
      exams: { mixed: exam(["ห้อง 401", "501"], "13:00", "15:00"), other: exam(["303"], "invalid", "invalid") },
    });
    expect((await qa.run("14:59"))[2]).toEqual(fulfilled(0));
    expect(qa.historyReads).toEqual([]);
    expect(qa.profileReads).toEqual([]);
    expect((await qa.run("15:00"))[2]).toEqual(fulfilled(1));
    expect(qa.historyReads).toEqual(["401", "401"]);
    expect(qa.profileReads).toEqual(["am"]);
  });

  it.each([
    { classes: { unsupported: lesson("405", "17:00", "18:00") } },
    { exams: { unknown: exam(["401", "unconfirmed"], "17:00", "18:00") } },
    { exams: { conflict: exam(["303"], "17:00", "18:00", { location: "401" }) } },
  ])("suppresses both paths when a relevant schedule cannot be interpreted", async options => {
    const qa = fixture({ ...options });
    expect(await qa.run("16:01", { roomEnabled: true, closingEnabled: true })).toEqual([fulfilled(0), fulfilled(0), fulfilled(0)]);
    expect(qa.send).not.toHaveBeenCalled();
    expect(qa.historyReads).toEqual([]);
    expect(qa.profileReads).toEqual([]);
  });

  it.each([
    ["15:58", "15:59", "16:00", "13:00"],
    ["20:58", "20:59", "21:00", "20:00"],
  ])("closes only in the last eligible minute %s → %s → %s, including shift both", async (before, end, cutoff, start) => {
    const options = { classes: { room: lesson("401", start, end) },
      roster: { mode: "term", weekly: { am: { mon: "morning" }, pm: { mon: "evening" }, both: { mon: "both" } } },
      users: { both: profile("synthetic-both"), pm: profile("synthetic-pm") } };
    const qa = fixture(options);
    expect((await qa.run(before))[2]).toEqual(fulfilled(0));
    expect((await qa.run(end))[2]).toEqual(fulfilled(cutoff === "16:00" ? 1 : 2));
    expect(qa.send.mock.calls.map(([tokens]) => tokens).flat()).toContain("synthetic-both");
    const late = fixture(options);
    expect((await late.run(cutoff))[2]).toEqual(fulfilled(0));
    expect((await late.run(end, { closingEnabled: true, dispatchNow: dispatchClockAfterClaim(late, end, cutoff) }))[2])
      .toEqual(fulfilled(0));
    expect(late.send).not.toHaveBeenCalled();
  });

  it("skips a final period ending exactly at the responsible shift end", async () => {
    const qa = fixture({ classes: { room: lesson("401", "15:00", "16:00") } });
    expect((await qa.run("16:00"))[2]).toEqual(fulfilled(0));
    expect((await qa.run("16:59"))[2]).toEqual(fulfilled(0));
    expect(qa.send).not.toHaveBeenCalled();
  });

  it.each([
    ["15:59", "16:00", "15:55", "16:15", "morning", monday],
    ["20:59", "21:00", "20:55", "21:15", "both", monday],
    ["20:59", "08:30", "20:55", "21:15", "both", "2026-12-01"],
  ])("rechecks opening duty and day after claim at %s → %s", async (tick, cutoff, start, end, shift, date) => {
    const qa = fixture({ classes: { room: lesson("401", start, end) }, logs: {},
      roster: { mode: "term", weekly: { am: { mon: shift, tue: shift }, pm: { mon: "evening" } } } });
    expect((await qa.run(tick, { roomEnabled: true, dispatchNow: dispatchClockAfterClaim(qa, tick, cutoff, date) }))[0])
      .toEqual(fulfilled(0));
    expect(qa.send).not.toHaveBeenCalled();
    expect(qa.dispatches.size).toBe(0);
    if (cutoff === "16:00") {
      expect((await qa.run(cutoff, { roomEnabled: true }))[0]).toEqual(fulfilled(1));
      expect(qa.send.mock.calls[0][0]).toEqual(["synthetic-pm"]);
    }
  });

  it("keeps the opening recipient who is still on duty when the morning shift ends", async () => {
    const qa = fixture({ classes: { room: lesson("401", "15:55", "16:15") }, logs: {},
      roster: { mode: "term", weekly: { am: { mon: "morning" }, pm: { mon: "both" } } } });
    expect((await qa.run("15:59", { roomEnabled: true, dispatchNow: dispatchClockAfterClaim(qa, "15:59", "16:00") }))[0])
      .toEqual(fulfilled(1));
    expect(qa.send.mock.calls[0][0]).toEqual(["synthetic-pm"]);
  });
});

describe("operational reminder gates and opening regression", () => {
  it("keeps the opening window, its own opt-in roster, original message, and duplicate claim", async () => {
    const qa = fixture({ classes: { a: lesson("401", "16:30", "18:00") }, logs: {} });
    const flags = { roomEnabled: true };
    expect(await qa.run("15:59", flags)).toEqual([fulfilled(0), fulfilled(0), fulfilled(0)]);
    expect(await qa.run("16:00", flags)).toEqual([fulfilled(1), fulfilled(0), fulfilled(0)]);
    expect(await qa.run("16:01", flags)).toEqual([fulfilled(0), fulfilled(0), fulfilled(0)]);
    expect(await qa.run("18:00", flags)).toEqual([fulfilled(0), fulfilled(0), fulfilled(0)]);
    expect(qa.send).toHaveBeenCalledExactlyOnceWith(["synthetic-pm"], "เตรียมเปิดห้อง 401", "เริ่มใช้ห้อง 16:30 น.",
      expect.objectContaining({ type: "room_preparation", url: "/worklogs/new?focus=rooms" }));
  });

  it("handles both actions independently using the same schedule and no premature closing", async () => {
    const qa = fixture({ classes: { a: lesson("401", "15:00", "16:01"), b: lesson("406", "16:30", "18:00") } });
    expect(await qa.run("16:01", { roomEnabled: true, closingEnabled: true })).toEqual([fulfilled(1), fulfilled(0), fulfilled(1)]);
    expect(qa.send.mock.calls.map(call => call[3].type).sort()).toEqual(["room_closing", "room_preparation"]);
  });

  it("still suppresses opening if the room is already open or the late window has passed", async () => {
    const classes = { a: lesson("401", "16:30", "18:00") };
    const open = fixture({ classes });
    const closed = fixture({ classes, logs: {} });
    expect((await open.run("16:00", { roomEnabled: true }))[0]).toEqual(fulfilled(0));
    expect((await closed.run("16:45", { roomEnabled: true }))[0]).toEqual(fulfilled(0));
    expect(open.send).not.toHaveBeenCalled();
    expect(closed.send).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("keeps the local POST auth and response stable, and allows the closing gate independently", async () => {
    const qa = fixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at("16:01"));
    provider.initFirebase.mockClear().mockReturnValue({ firestore: () => qa.db });
    provider.sendToTokens.mockClear().mockResolvedValue(accepted);
    const { notifyRouter } = await import("../routes/notify.js");
    vi.stubEnv("ENABLE_ROOM_PREPARATION_PUSH", "");
    vi.stubEnv("ENABLE_DL_DUTY_PUSH", "");
    vi.stubEnv("ENABLE_ROOM_CLOSING_PUSH", "");
    vi.stubEnv("ROOM_OPERATIONS_CRON_SECRET", undefined);
    vi.stubEnv("ALLOW_LEGACY_OPERATIONAL_CRON_SECRET", undefined);
    const app = express().use("/api/notify", notifyRouter);
    const server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}/api/notify/operational-reminders`;
      const post = headers => fetch(url, { method: "POST", headers });
      expect((await post()).status).toBe(401);
      const legacy = { "x-cron-secret": "synthetic-only" };
      const dedicated = { "x-cron-secret": "synthetic-room-only" };
      expect((await post(legacy)).status).toBe(401);
      vi.stubEnv("ALLOW_LEGACY_OPERATIONAL_CRON_SECRET", "true");
      expect(await (await post(legacy)).json()).toEqual({ room: 0, exam: 0 });
      vi.stubEnv("ROOM_OPERATIONS_CRON_SECRET", "synthetic-only");
      expect((await post(legacy)).status).toBe(401);
      vi.stubEnv("ROOM_OPERATIONS_CRON_SECRET", "synthetic-only000");
      expect((await post({ "x-cron-secret": "synthetic-only000" })).status).toBe(401);
      vi.stubEnv("ROOM_OPERATIONS_CRON_SECRET", "synthetic-room-only");
      expect((await post(legacy)).status).toBe(401);
      expect(await (await post(dedicated)).json()).toEqual({ room: 0, exam: 0 });
      expect(provider.initFirebase).not.toHaveBeenCalled();
      expect(provider.sendToTokens).not.toHaveBeenCalled();
      vi.stubEnv("ENABLE_ROOM_CLOSING_PUSH", "true");
      vi.stubEnv("ROOM_OPERATIONS_CRON_SECRET", undefined);
      expect((await post(legacy)).status).toBe(401);
      vi.stubEnv("ROOM_OPERATIONS_CRON_SECRET", "synthetic-room-only");
      expect((await post(legacy)).status).toBe(401);
      const enabled = await post(dedicated);
      expect(enabled.status).toBe(200);
      expect(await enabled.json()).toEqual({ room: 0, exam: 0, closing: 1 });
      expect(provider.sendToTokens).toHaveBeenCalledExactlyOnceWith(["synthetic-pm"], "ปิดห้อง 401",
        expect.stringContaining("16:01"), expect.objectContaining({ type: "room_closing" }));
      expect(await (await post(dedicated)).json()).toEqual({ room: 0, exam: 0, closing: 0 });
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
