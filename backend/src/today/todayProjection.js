import { effectiveShiftFor, effectiveDutyWindow, isValidReminderTime, reminderClock } from "./reminderSchedule.js";

const rosterObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
function ownRosterScope(schedule, clock, uid) {
 if(!rosterObject(schedule) || !["term","break"].includes(schedule.mode) ||
   !rosterObject(schedule.weekly) || !rosterObject(schedule.overrides)) return {status:"unavailable",shifts:[]};
 const person = Object.hasOwn(schedule.weekly,uid) ? schedule.weekly[uid] : undefined;
 const override = Object.hasOwn(schedule.overrides,clock.date) ? schedule.overrides[clock.date] : undefined;
 if((person!==undefined && !rosterObject(person)) || (override!==undefined &&
    (!rosterObject(override) || typeof override.closed!=="boolean" || !rosterObject(override.shifts))))
   return {status:"unavailable",shifts:[]};
 if(override?.closed===true) return {status:"confirmed",shifts:[]};
 const ownOverride = override && Object.hasOwn(override.shifts,uid);
 const source = ownOverride ? override.shifts : person ?? {};
 const key = ownOverride ? uid : clock.day;
 const value = Object.hasOwn(source,key) ? source[key] : undefined;
 const permitted = clock.day==="sat" ? ["morning","off"] : ["morning","evening","both","off"];
 if(Object.hasOwn(source,key) && !permitted.includes(value)) return {status:"unavailable",shifts:[]};
 const shift=effectiveShiftFor(schedule,clock,uid);
 if(!shift) return {status:"confirmed",shifts:[]};
 const window=effectiveDutyWindow(schedule,clock,uid);
 if(!window) return {status:"unavailable",shifts:[]};
 if(clock.day==="sat") return {status:"confirmed",shifts:[{kind:"saturday",label:"เวรวันเสาร์ (ทีมกะบ่าย)",start:window.start,end:window.end}]};
 if(schedule.mode==="break") return {status:"confirmed",shifts:[{kind:"break",label:"เวรช่วงปิดเทอม",start:window.start,end:window.end}]};
 const shifts=[];
 if(shift==="morning" || shift==="both") shifts.push({kind:"morning",label:"กะเช้า",start:"08:30",end:"16:00"});
 if(shift==="evening" || shift==="both") shifts.push({kind:"evening",label:"กะบ่าย",start:"16:00",end:"21:00"});
 return {status:"confirmed",shifts};
}

/**
 * Pure QA presenter, not an auth boundary or Firestore reader. Call only after
 * server-side campus/access checks, using the verified actor UID and bounded
 * already-authorized normalized exam records. No crew or cohort may be inferred.
 * Null sources mean unavailable, not empty. Scheduled exams remain separate
 * from daily duty even when clocks overlap or the regular roster is closed.
 */
export function projectOwnToday({ actorUid, campus, roster, exams, now }) {
  if (typeof actorUid !== "string" || !actorUid || campus !== "bangkok") {
    return { status: "unavailable" };
  }
  const clock = reminderClock(now);
  const duty=ownRosterScope(roster, clock, actorUid);
  let ownExams = [];
  let examStatus = Array.isArray(exams) ? "confirmed" : "unavailable";
  if (examStatus === "confirmed") for (const exam of exams) {
    if (exam?.date !== clock.date || exam?.campus !== "bangkok" || exam?.active === false ||
      !Array.isArray(exam?.proctorUids) || !exam.proctorUids.includes(actorUid)) continue;
    if (!isValidReminderTime(exam.start) || !isValidReminderTime(exam.end) || exam.start >= exam.end) {
      examStatus = "unavailable";
      ownExams = [];
      break;
    }
    ownExams.push({ start: exam.start, end: exam.end });
  }
  return {
    status: "ready", date: clock.date, timeZone: "Asia/Bangkok",
    duty,
    exams: { status: examStatus, assignments: ownExams.sort((a,b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end)) },
  };
}
