import { describe, expect, it } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { projectIndexedResourceStatus } from "./resourceStatus.js";

const id = "ICIT01";
const asset = { id, kind: "headphones", active: true, location: "จุดทดสอบ" };
const loan = { minorTask: "ยืมหูฟัง", equipment: id, recipient: "QA Synthetic", time: "09:30" };
const statusFor = log => projectIndexedResourceStatus(new Map([[id, log]]), new Map(), [asset]);

describe("resource status active loan start time", () => {
  it.each([
    [Timestamp.fromDate(new Date("2026-11-30T17:00:00Z")), "2026-11-30T17:00:00.000Z"],
    [new Date("2026-11-30T16:59:00Z"), "2026-11-30T16:59:00.000Z"],
    ["2026-12-01T00:00:00+07:00", "2026-11-30T17:00:00.000Z"],
  ])("preserves an explicit recorded instant (%s)", (createdAt, loanStartedAt) => {
    const { details } = statusFor({ ...loan, createdAt, date: "2026-11-29" });
    expect(details[id]).toEqual({ user: loan.recipient, time: "09:30", action: "ยืม", loanStartedAt });
  });

  it.each([
    ["2026-11-30", "23:59", "2026-11-30T16:59:00.000Z"],
    ["2026-12-01", "00:00", "2026-11-30T17:00:00.000Z"],
  ])("uses the legacy Bangkok date and time (%s %s)", (date, time, loanStartedAt) => {
    expect(statusFor({ ...loan, date, time }).details[id].loanStartedAt).toBe(loanStartedAt);
  });

  it.each([
    {}, { date: "2026-02-30" }, { date: "2026-11-30", time: undefined }, { date: "2026-11-30", time: "24:01" },
  ])("keeps the old response shape when an exact instant is unavailable (%j)", fields => {
    const log = { ...loan, ...fields };
    const result = statusFor(log);
    expect(result.equipmentStatus.headphones[id]).toBe("in_use");
    expect(result.details[id]).toEqual({ user: loan.recipient, time: log.time ?? "", action: "ยืม" });
  });

  it("omits the entire loan detail after return", () => {
    const result = statusFor({ ...loan, minorTask: "คืนหูฟัง", equipmentCondition: "damaged", createdAt: new Date() });
    expect(result.equipmentStatus.headphones[id]).toBe("available");
    expect(result.equipmentConditions[id]).toBe("damaged");
    expect(result.details).toEqual({});
  });
});

it("exposes the opening time only for rooms that are still open and have a known instant", () => {
  const opened = { minorTask: "เปิดห้องเรียนชั้น 4", createdAt: Timestamp.fromDate(new Date("2026-11-30T10:10:00Z")) };
  const latest = new Map([
    ["402", { ...opened, room: "402" }],
    ["406", { ...opened, room: "406", createdAt: undefined, time: "17:10" }],
    ["407", { ...opened, room: "407", minorTask: "ปิดห้องเรียนชั้น 4" }],
  ]);
  const result = projectIndexedResourceStatus(latest, new Map(), []);
  expect(result.roomStatus).toMatchObject({ 402: "in_use", 406: "in_use", 407: "available" });
  expect(result.roomOpenedAt).toEqual({ 402: "2026-11-30T10:10:00.000Z" });
});
