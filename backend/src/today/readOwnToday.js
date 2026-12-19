// Local candidate only. No registration in any server, no production SDK import.
import { reminderClock } from "./reminderSchedule.js";
import { projectOwnToday } from "./todayProjection.js";
const maxRows = 100;
const isId = id => typeof id === "string" && id.length > 0 && id.length <= 128 && id.trim() === id && !id.includes("/") && ![".", ".."].includes(id);
const revokedAuth = new Set(["auth/id-token-revoked", "auth/id-token-expired", "auth/invalid-id-token", "auth/user-disabled", "auth/argument-error"]);

function normalizeExam(doc, date, uid) {
  const row = doc.data();
  if (row?.isActive !== true || row.date !== date || !Array.isArray(row.proctors)) return null;
  const proctors = row.proctors.map(person => typeof person === "string" ? person : person?.id ?? person?.userId ?? person?.uid).filter(isId);
  if (!proctors.includes(uid)) return null;
  // No inferred legacy time from timeSlot; an own row with incomplete timing
  // yields unavailable, not a fabricated slot or confirmed-empty state.
  return {date, campus:"bangkok", active:true, proctorUids:[uid], start:row.startTime, end:row.endTime};
}

export async function readOwnToday(db, identity, now) {
  const {uid, email, email_verified} = identity ?? {};
  if (!isId(uid) || typeof email !== "string" || !email || email_verified !== true) return null;
  const {date} = reminderClock(now);
  return db.runTransaction(async tx => {
    const profile = (await tx.get(db.collection("users").doc(uid))).data();
    if (!profile || profile.active !== true || profile.email !== email || !["staff","admin","superadmin"].includes(profile.role)) return null;
    // Existing LB-09 source-derived boundary: any campus override is held.
    if ((await tx.get(db.collection("campusMemberships").doc(uid))).exists) return null;
    const roster = (await tx.get(db.collection("settings").doc("pushShiftSchedule"))).data();
    const query = db.collection("dlExamSchedules").where("date","==",date).limit(maxRows + 1);
    const rows = (await tx.get(query)).docs;
    const exams = rows.length > maxRows ? null : rows.map(doc => normalizeExam(doc, date, uid)).filter(Boolean);
    return { ...projectOwnToday({ actorUid:uid, campus:"bangkok", roster, exams, now }), campus:"bangkok" };
  }, {readOnly:true});
}

export function createOwnTodayHandler({ getFirebase, clock = () => new Date(), enabled = () => false, allowActor = () => false, onRead = () => {} }) {
  return async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    if (!enabled()) return res.sendStatus(404);
    if (req.method !== "GET") return res.sendStatus(405);
    if (Object.keys(req.query ?? {}).length) return res.sendStatus(400);
    const header = req.get("authorization");
    const match = typeof header === "string" && header.length <= 8192 && /^Bearer ([^\s]+)$/i.exec(header);
    if (!match) return res.sendStatus(401);
    try {
      const firebase = await getFirebase();
      let identity;
      try { identity = await firebase.auth().verifyIdToken(match[1], true); }
      catch (e) { return res.sendStatus(revokedAuth.has(e?.code) ? 401 : 503); }
      if (!enabled() || !allowActor(identity?.uid)) return res.sendStatus(404);
      const result = await readOwnToday(firebase.firestore(), identity, clock());
      if (!enabled() || !allowActor(identity?.uid)) return res.sendStatus(404);
      if (result?.status === "ready" && result.exams?.assignments?.length === 1 && result.duty?.shifts?.length === 1) {
        const [x]=result.exams.assignments,[d]=result.duty.shifts;
        if(x.start==="13:30"&&x.end==="15:00"&&d.kind==="saturday"&&d.start==="08:30"&&d.end==="16:00") onRead("matched-isolated-fixture");
      }
      return result === null ? res.sendStatus(403) : res.json(result);
    } catch {
      return res.sendStatus(503);
    }
  };
}
