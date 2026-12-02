import { createHash } from "node:crypto";

const roles = ["staff", "admin", "superadmin"];
const kinds = ["quick-log", "advice", "message"];
const destinationFor = role => role === "staff" ? "/worklogs/new" : "/admin/record";
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function parseDraft(value) {
  const { requestId, recipientId, kind, push, title, message } = value ?? {};
  if (typeof requestId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId) ||
      typeof recipientId !== "string" || !recipientId || recipientId.length > 128 ||
      recipientId.includes("/") || [".", "..", "all", ...roles].includes(recipientId) ||
      !kinds.includes(kind) || typeof push !== "boolean" ||
      typeof title !== "string" || !title.trim() || title.trim().length > 80 ||
      typeof message !== "string" || !message.trim() || message.trim().length > 500) return null;
  return { requestId, recipientId, kind, push, title: title.trim(), message: message.trim() };
}

export function createDirectNotification({ getFirebase, sendToTokens, timestamp, pushEnabled }) {
  return async function sendDirectNotification(req, res) {
    res.set("Cache-Control", "private, no-store");
    const header = req.get("Authorization");
    const token = header?.length <= 8192 ? header.match(/^Bearer ([^\s]+)$/i)?.[1] : null;
    if (!token) return res.sendStatus(401);
    let firebase;
    let identity;
    try { firebase = await getFirebase(); }
    catch { return res.sendStatus(503); }
    try { identity = await firebase.auth().verifyIdToken(token, true); }
    catch { return res.sendStatus(401); }
    if (!identity.email || identity.email_verified !== true) return res.sendStatus(403);
    const draft = parseDraft(req.body);
    if (!draft) return res.sendStatus(400);

    const db = firebase.firestore();
    const key = hash([identity.uid, draft.requestId]);
    const receipt = db.collection("operatorNotificationDispatches").doc(key);
    const users = db.collection("users");
    let result;
    try {
      result = await db.runTransaction(async tx => {
        const actor = (await tx.get(users.doc(identity.uid))).data();
        if (actor?.active !== true || !["admin", "superadmin"].includes(actor.role) ||
            (actor.role === "superadmin" && actor.email !== identity.email)) return { error: 403 };
        const saved = (await tx.get(receipt)).data();
        const digest = hash(draft);
        if (saved) return saved.digest === digest ? { push: saved.push, replay: true } : { error: 409 };
        const target = (await tx.get(users.doc(draft.recipientId))).data();
        if (target?.active !== true || !roles.includes(target.role)) return { error: 422 };
        const push = !draft.push ? "not_requested" : !pushEnabled() ? "disabled"
          : typeof target.fcmToken === "string" && target.fcmToken.trim() ? "sending" : "not_enabled";
        const url = draft.kind === "quick-log" ? destinationFor(target.role) : null;
        tx.create(db.collection("notifications").doc("direct-" + key), {
          userId: draft.recipientId, title: draft.title, message: draft.message, type: "direct",
          kind: draft.kind, ...(url ? { url } : {}), read: false, timestamp: timestamp(),
        });
        tx.create(receipt, { actorId: identity.uid, recipientId: draft.recipientId, kind: draft.kind, digest, push, timestamp: timestamp() });
        return { push, url, token: push === "sending" ? target.fcmToken.trim() : null };
      });
    } catch {
      return res.sendStatus(503);
    }
    if (result.error) return res.sendStatus(result.error);

    let push = result.push;
    if (result.token) {
      push = "unknown";
      try {
        const delivery = await sendToTokens([result.token], "ข้อความใหม่จาก labboy", "เปิดแอปเพื่ออ่านข้อความ", {
          type: "direct", tag: "direct-" + key, url: result.url || "/",
        });
        push = delivery.successCount === 1 ? "accepted" : "failed";
      } catch {
        // A timeout can occur after the push provider has accepted the message.
      }
      try { await receipt.update({ push }); }
      catch { push = "unknown"; }
    }

    return res.json({ inApp: true, push: push === "sending" ? "unknown" : push, repeated: Boolean(result.replay) });
  };
}
