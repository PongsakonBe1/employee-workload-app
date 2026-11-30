import { describe, expect, it } from "vitest";
import { effectiveDutyWindow, reminderClock } from "./reminderSchedule.js";

const monday = reminderClock(new Date("2026-11-30T10:10:00Z"));
const weekly = {
  early: { mon: "morning", sat: "morning" },
  late: { mon: "evening", sat: "evening" },
  double: { mon: "both" },
};

describe("effective room-preparation duty window", () => {
  it("returns only the signed-in worker's Bangkok hours during term", () => {
    const schedule = { mode: "term", weekly };
    expect(effectiveDutyWindow(schedule, monday, "early")).toEqual({ date: "2026-11-30", start: "08:30", end: "16:00" });
    expect(effectiveDutyWindow(schedule, monday, "late")).toEqual({ date: "2026-11-30", start: "16:00", end: "21:00" });
    expect(effectiveDutyWindow(schedule, monday, "double")).toEqual({ date: "2026-11-30", start: "08:30", end: "21:00" });
    expect(effectiveDutyWindow(schedule, monday, "unassigned")).toBeNull();
    expect(effectiveDutyWindow({ ...schedule, mode: "legacy" }, monday, "early")).toBeNull();
  });

  it("uses overrides, term Saturdays, break hours, and team closures", () => {
    const term = { mode: "term", weekly };
    const saturday = reminderClock(new Date("2026-11-28T02:00:00Z"));
    expect(effectiveDutyWindow(term, saturday, "early")).toMatchObject({ start: "08:30", end: "16:00" });
    expect(effectiveDutyWindow(term, saturday, "late")).toBeNull();
    expect(effectiveDutyWindow({ ...term, mode: "break" }, monday, "late")).toMatchObject({ start: "08:30", end: "16:00" });
    expect(effectiveDutyWindow({ ...term, mode: "break" }, saturday, "early")).toBeNull();
    expect(effectiveDutyWindow({ ...term, overrides: { [monday.date]: { shifts: { late: "morning" } } } }, monday, "late")).toMatchObject({ end: "16:00" });
    expect(effectiveDutyWindow({ ...term, overrides: { [monday.date]: { closed: true } } }, monday, "late")).toBeNull();
    const holiday = reminderClock(new Date("2026-12-07T10:10:00Z"));
    expect(effectiveDutyWindow(term, holiday, "late")).toBeNull();
  });
});
