import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RESOURCE_STATUS_INDEX_PATH, RESOURCE_STATUS_INDEX_VERSION } from "../resource-status/resourceStatusIndex.js";
import { runDlProctorReminders } from "./dlProctorReminders.js";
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
  const examReads = [];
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
    get: async () => snapshot(id, path === "operatorNotificationDispatches" ? dispatches.get(id) : collections[path]?.[id]),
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
        if (path === "dlExamSchedules") examReads.push(Math.max(1, Math.min(rows.length, limit)));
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
      return Promise.all(refs.map(ref => ref.get()));
    },
    runTransaction: (operation, options) => {
      if (options?.readOnly) return operation({ get: ref => ref.get() });
      const result = pending.then(() => operation({
        get: ref => ref.get(),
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
  return { db, dispatches, historyReads, profileReads, examReads };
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
  const { db, dispatches, historyReads, profileReads, examReads } = firestoreFixture(rows);
  const send = vi.fn().mockResolvedValue(accepted);
  const run = (time, flags = { closingEnabled: true }, date = monday) => runOperationalReminders({
    db, sendToTokens: send, timestamp: () => "fixture-clock", now: at(time, date), ...flags,
  });
  return { ...rows, db, send, dispatches, historyReads, profileReads, examReads, run };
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

const tuesday = "2026-12-01";
const dlRound = (start, proctors, fields) => exam(["401"], start, "23:59", { proctors, ...fields });
const runDl = (qa, time, date = monday, dispatchNow) => runDlProctorReminders({
  db: qa.db, sendToTokens: qa.send, timestamp: () => "fixture-clock", now: at(time, date), dispatchNow,
});

describe("DL proctor reminders", () => {
  it("sends a next-calendar-day summary of only each active proctor's own rounds", async () => {
    const qa = fixture({ exams: {
      morning: dlRound("09:00", ["am", { uid: "am" }, "inactive"], { date: tuesday }),
      afternoon: dlRound("13:30", [{ userId: "pm" }], { date: tuesday }),
      unknown: dlRound(undefined, ["am"], { date: tuesday, timeSlot: "afternoon" }),
      cancelled: dlRound("17:00", ["am"], { date: tuesday, isActive: false }),
    }, users: { am: profile("synthetic-am"), pm: profile("synthetic-pm"), inactive: profile("no-send", { active: false }) } });
    expect((await runDl(qa, "15:59")).exam).toBe(0);
    expect(await runDl(qa, "16:00")).toEqual({ exam: 2, missingStart: 1 });
    expect((await runDl(qa, "16:01")).exam).toBe(0);
    expect(qa.send.mock.calls.map(([tokens, title, body, data]) => [tokens, title, body, data.url])).toEqual([
      [["synthetic-am"], "พรุ่งนี้คุณคุมสอบ DL 2 รอบ", "เริ่ม 09:00 น. 401 · ยังไม่ระบุเวลาเริ่ม 401", "/calendar?date=" + tuesday],
      [["synthetic-pm"], "พรุ่งนี้คุณคุมสอบ DL 1 รอบ", "เริ่ม 13:30 น. 401", "/calendar?date=" + tuesday],
    ]);
    expect(qa.historyReads).toEqual([]);
  });

  it.each([
    ["09:00", "06:59", "07:00", "07:30"], ["13:30", "11:29", "11:30", "12:00"], ["17:00", "14:59", "15:00", "15:30"],
  ])("alerts from the actual start %s, independent of the 16:00 summary", async (start, before, due, arrival) => {
    const qa = fixture({ exams: { round: dlRound(start, ["am", { id: "am" }, "unassigned"]), noTime: dlRound(undefined, ["pm"], { timeSlot: "afternoon" }) } });
    expect((await runDl(qa, before)).exam).toBe(0);
    expect(await runDl(qa, due)).toEqual({ exam: 1, missingStart: 1 });
    expect((await runDl(qa, arrival)).exam).toBe(0);
    expect(qa.send).toHaveBeenCalledExactlyOnceWith(["synthetic-am"], expect.any(String), expect.stringContaining(arrival),
      expect.objectContaining({ type: "dl_duty", url: "/calendar?date=" + monday }));
  });

  it("uses Bangkok boundaries for midnight-adjacent starts and the next year summary", async () => {
    const examDate = "2027-01-01";
    const qa = fixture({ exams: { round: dlRound("00:45", ["am"], { date: examDate }) } });
    expect((await runDl(qa, "16:00", "2026-12-31")).exam).toBe(1);
    expect((await runDl(qa, "22:44", "2026-12-31")).exam).toBe(0);
    expect((await runDl(qa, "22:45", "2026-12-31")).exam).toBe(1);
    expect(qa.send.mock.calls[1][2]).toContain("23:15");
    expect(qa.send.mock.calls[1][3].url).toBe("/calendar?date=" + examDate);
  });

  it("honors reschedules and changes to proctors and cancellations between tick and claim", async () => {
    const qa = fixture({ exams: {
      moved: dlRound("09:00", ["am"]), cancelled: dlRound("09:00", ["am"]),
    } });
    const original = qa.db.runTransaction;
    qa.db.runTransaction = (...args) => {
      qa.exams.moved = dlRound("13:30", ["pm"]);
      qa.exams.cancelled.isActive = false;
      return original(...args);
    };
    expect((await runDl(qa, "07:00")).exam).toBe(0);
    expect((await runDl(qa, "11:30")).exam).toBe(1);
    expect((await runDl(qa, "15:00")).exam).toBe(0);
    expect(qa.send.mock.calls.map(([tokens]) => tokens)).toEqual([["synthetic-pm"]]);
  });

  it("deduplicates overlapping ticks but allows separate same-start rounds and changed start times", async () => {
    const qa = fixture({ exams: { a: dlRound("09:00", ["am", "pm"]), b: dlRound("09:00", ["am"]) } });
    const counts = await Promise.all([runDl(qa, "07:00"), runDl(qa, "07:00")]);
    expect(counts.reduce((sum, row) => sum + row.exam, 0)).toBe(3);
    expect(new Set(qa.send.mock.calls.map(call => call[3].tag)).size).toBe(3);
    qa.exams.a.startTime = "17:00";
    expect((await runDl(qa, "15:00")).exam).toBe(2);
    expect((await runDl(qa, "15:01")).exam).toBe(0);
    expect(qa.send).toHaveBeenCalledTimes(5);
  });

  it("runs the prior-day summary and the two-hour reminder independently at 16:00", async () => {
    const qa = fixture({ exams: { today: dlRound("18:00", ["am", "muted"]), tomorrow: dlRound("09:00", ["pm"], { date: tuesday }) },
      users: { am: profile("synthetic-am"), pm: profile("synthetic-pm"), muted: profile("") } });
    expect((await runDl(qa, "16:00")).exam).toBe(2);
    expect(qa.send.mock.calls.map(([tokens, , body]) => [tokens, body])).toEqual([
      [["synthetic-am"], "เริ่ม 18:00 น. 401 · กรุณามาถึง 16:30 น."],
      [["synthetic-pm"], "เริ่ม 09:00 น. 401"],
    ]);
  });

  it("bounds retries to confirmed temporary failure and the delivery window", async () => {
    const qa = fixture({ exams: { retry: dlRound("09:00", ["am"]), unknown: dlRound("09:00", ["pm"]) } });
    qa.send.mockResolvedValueOnce(transient).mockRejectedValueOnce(Error("synthetic timeout"));
    expect((await runDl(qa, "07:00")).exam).toBe(2);
    expect((await runDl(qa, "07:00")).exam).toBe(0);
    expect((await runDl(qa, "07:05")).exam).toBe(1);
    expect((await runDl(qa, "07:06")).exam).toBe(0);
    expect(qa.send.mock.calls.map(call => call[0])).toEqual([["synthetic-am"], ["synthetic-pm"], ["synthetic-am"]]);
    const expired = fixture({ exams: { late: dlRound("09:00", ["am"]) } });
    expect((await runDl(expired, "07:00", monday, dispatchClockAfterClaim(expired, "07:00", "07:30"))).exam).toBe(0);
    expect(expired.send).not.toHaveBeenCalled();
  });


  function afterDlClaim(qa, edit) {
    const original = qa.db.runTransaction;
    qa.db.runTransaction = async (operation, options) => {
      const claim = await original(operation, options);
      if (!options?.readOnly && claim) {
        qa.db.runTransaction = original;
        await edit();
      }
      return claim;
    };
  }

  it.each([
    ["reassignment", round => { round.proctors = ["pm"]; }],
    ["cancellation", round => { round.isActive = false; }],
    ["reschedule", round => { round.startTime = "13:30"; }],
  ])("suppresses a same-day %s after the claim and allows legitimate recovery", async (_label, edit) => {
    const qa = fixture({ exams: { round: dlRound("09:00", ["am"]) } });
    afterDlClaim(qa, () => edit(qa.exams.round));
    expect((await runDl(qa, "07:00")).exam).toBe(0);
    expect(qa.send).not.toHaveBeenCalled();
    expect([...qa.dispatches.values()]).toEqual([expect.objectContaining({ status: "unattempted", attempts: 0 })]);
    qa.exams.round = dlRound("09:00", ["am"]);
    expect((await runDl(qa, "07:01")).exam).toBe(1);
    expect((await runDl(qa, "07:02")).exam).toBe(0);
    expect(qa.send).toHaveBeenCalledExactlyOnceWith(["synthetic-am"], expect.any(String),
      expect.stringContaining("07:30"), expect.any(Object));
  });

  it("rebuilds the next-day summary from authoritative rounds and the current token", async () => {
    const qa = fixture({ exams: {
      moved: dlRound("09:00", ["am"], { date: tuesday }),
      staying: dlRound("13:30", ["am"], { date: tuesday }),
    } });
    afterDlClaim(qa, () => {
      qa.exams.moved.proctors = ["pm"];
      qa.exams.staying.startTime = "14:00";
      qa.users.am.fcmToken = "synthetic-rotated";
    });
    expect((await runDl(qa, "16:00")).exam).toBe(1);
    expect(qa.send).toHaveBeenCalledExactlyOnceWith(["synthetic-rotated"],
      "พรุ่งนี้คุณคุมสอบ DL 1 รอบ", "เริ่ม 14:00 น. 401", expect.any(Object));
    expect((await runDl(qa, "16:01")).exam).toBe(1);
    expect(qa.send.mock.calls.at(-1)[0]).toEqual(["synthetic-pm"]);
  });

  it("includes a newly assigned round in the summary after claim and refreshes it on retry", async () => {
    const qa = fixture({ exams: {
      morning: dlRound("09:00", ["am"], { date: tuesday }),
      evening: dlRound("17:00", ["pm"], { date: tuesday }),
    } });
    qa.send.mockResolvedValueOnce(transient);
    afterDlClaim(qa, () => { qa.exams.evening.proctors = ["am"]; });
    expect((await runDl(qa, "16:00")).exam).toBe(1);
    expect(qa.send).toHaveBeenCalledExactlyOnceWith(["synthetic-am"],
      "พรุ่งนี้คุณคุมสอบ DL 2 รอบ", "เริ่ม 09:00 น. 401 · เริ่ม 17:00 น. 401", expect.any(Object));

    afterDlClaim(qa, () => { qa.exams.morning.startTime = "09:30"; });
    expect((await runDl(qa, "16:01")).exam).toBe(1);
    expect(qa.send).toHaveBeenNthCalledWith(2, ["synthetic-am"],
      "พรุ่งนี้คุณคุมสอบ DL 2 รอบ", "เริ่ม 09:30 น. 401 · เริ่ม 17:00 น. 401", expect.any(Object));
    expect((await runDl(qa, "16:02")).exam).toBe(0);
    expect(qa.send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["inactive", users => { users.am.active = false; }],
    ["missing profile", users => { delete users.am; }],
    ["revoked token", users => { users.am.fcmToken = ""; }],
  ])("suppresses the summary if the authorized profile becomes %s after claim", async (_label, edit) => {
    const qa = fixture({ exams: { round: dlRound("09:00", ["am"], { date: tuesday }) } });
    afterDlClaim(qa, () => edit(qa.users));
    expect((await runDl(qa, "16:00")).exam).toBe(0);
    expect(qa.send).not.toHaveBeenCalled();
  });

  it("fails closed on an unreadable authority snapshot and preserves a confirmed retry's attempt count", async () => {
    const qa = fixture({ exams: { round: dlRound("09:00", ["am"]) } });
    qa.send.mockResolvedValueOnce(transient).mockResolvedValueOnce(transient);
    expect((await runDl(qa, "07:00")).exam).toBe(1);
    afterDlClaim(qa, () => {
      const original = qa.db.runTransaction;
      qa.db.runTransaction = async (operation, options) => {
        if (options?.readOnly) {
          qa.db.runTransaction = original;
          throw Error("synthetic authority read unavailable");
        }
        return original(operation, options);
      };
    });
    await expect(runDl(qa, "07:01")).rejects.toThrow("synthetic authority read unavailable");
    expect(qa.send).toHaveBeenCalledTimes(1);
    expect([...qa.dispatches.values()]).toEqual([expect.objectContaining({ status: "retryable", attempts: 1, retryAfter: at("07:01").getTime() })]);
    expect((await runDl(qa, "07:02")).exam).toBe(1);
    expect((await runDl(qa, "07:03")).exam).toBe(0);
    expect(qa.send).toHaveBeenCalledTimes(2);
  });

  it("bounds the date scans on five-minute ticks and makes no claims on an empty schedule", async () => {
    const qa = fixture({ exams: {} });
    qa.db.runTransaction = vi.fn();
    for (let step = 0; step < 1440; step += 5) {
      const split = [Math.floor(step / 60), step % 60].map(value => String(value).padStart(2, "0")).join(":");
      expect(await runDl(qa, split)).toEqual({ exam: 0, missingStart: 0 });
    }
    expect(qa.examReads).toHaveLength(291);
    expect(qa.db.runTransaction).not.toHaveBeenCalled();
    expect(qa.send).not.toHaveBeenCalled();
  });

  it("dry-runs with the dedicated key and isolates DL and room HTTP invocations", async () => {
    const qa = fixture({ exams: { round: dlRound("13:30", ["am"]) } });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at("11:32"));
    provider.initFirebase.mockClear().mockReturnValue({ firestore: () => qa.db });
    provider.sendToTokens.mockClear().mockResolvedValue(accepted);
    vi.stubEnv("ENABLE_DL_DUTY_PUSH", undefined);
    vi.stubEnv("DL_DUTY_CRON_SECRET", "synthetic-dl");
    vi.stubEnv("ROOM_OPERATIONS_CRON_SECRET", "synthetic-room");
    vi.stubEnv("ENABLE_ROOM_PREPARATION_PUSH", "");
    vi.stubEnv("ENABLE_ROOM_CLOSING_PUSH", "");
    const { notifyRouter } = await import("../routes/notify.js");
    const server = express().use("/api/notify", notifyRouter).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const post = (route, key) => fetch(`http://127.0.0.1:${server.address().port}/api/notify/${route}`, {
      method: "POST", headers: { "x-cron-secret": key },
    });
    try {
      expect((await post("dl-proctor-reminders", "synthetic-only")).status).toBe(401);
      expect((await post("dl-proctor-reminders", "synthetic-room")).status).toBe(401);
      vi.stubEnv("DL_DUTY_CRON_SECRET", "synthetic-only000");
      expect((await post("dl-proctor-reminders", "synthetic-only000")).status).toBe(401);
      vi.stubEnv("DL_DUTY_CRON_SECRET", "synthetic-dl");
      expect(await (await post("dl-proctor-reminders", "synthetic-dl")).json()).toEqual({ exam: 0, missingStart: 0 });
      vi.stubEnv("ENABLE_DL_DUTY_PUSH", "true");
      expect(await (await post("operational-reminders", "synthetic-room")).json()).toEqual({ room: 0, exam: 0 });
      expect((await post("operational-reminders", "synthetic-dl")).status).toBe(401);
      expect(provider.initFirebase).not.toHaveBeenCalled();
      vi.stubEnv("ENABLE_ROOM_PREPARATION_PUSH", "true");
      expect(await (await post("dl-proctor-reminders", "synthetic-dl")).json()).toEqual({ exam: 1, missingStart: 0 });
      expect(provider.sendToTokens).toHaveBeenCalledTimes(1);
      expect(qa.historyReads).toEqual([]);
    } finally {
      await new Promise(resolve => server.close(resolve));
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});
