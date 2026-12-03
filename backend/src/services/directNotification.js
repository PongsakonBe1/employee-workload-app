import { createHash } from "node:crypto";
import { matchesNotificationGroup, notificationAudiences, notificationRoles, notificationToken } from "./notificationAudience.js";

const kinds = ["quick-log", "advice", "message"];
const destinationFor = role => role === "staff" ? "/worklogs/new" : "/admin/record";
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function parseDraft(value, group) {
  const { requestId, recipientId, audience, kind, inApp, push, title, message, templateId } = value ?? {};
  if (typeof requestId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId) ||
      !kinds.includes(kind) || typeof push !== "boolean" ||
      typeof title !== "string" || !title.trim() || title.trim().length > 80 ||
      typeof message !== "string" || !message.trim() || message.trim().length > 500) return null;
  if (templateId !== undefined && (!group || kind !== "quick-log" || audience !== "all" || inApp !== false || !push ||
      typeof templateId !== "string" || !/^[a-f0-9]{64}$/.test(templateId))) return null;
  if (group) return notificationAudiences.includes(audience) && typeof inApp === "boolean" && (inApp || push)
    ? { requestId, audience, kind, inApp, push, ...(templateId ? { templateId } : {}), title: title.trim(), message: message.trim() } : null;
  if (typeof recipientId !== "string" || !recipientId || recipientId.length > 128 ||
      recipientId.includes("/") || [".", "..", "all", ...notificationRoles].includes(recipientId)) return null;
  return { requestId, recipientId, kind, push, title: title.trim(), message: message.trim() };
}

function createOperatorNotification({ getFirebase, sendToTokens, timestamp, pushEnabled }, group) {
  return async function sendOperatorNotification(req, res) {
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
    const draft = parseDraft(req.body, group);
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
            (group && actor.role !== "superadmin") ||
            (actor.role === "superadmin" && actor.email !== identity.email)) return { error: 403 };
        const saved = (await tx.get(receipt)).data();
        const digest = hash(draft);
        if (saved) return saved.digest === digest ? { ...saved, replay: true } : { error: 409 };
        const template = draft.templateId
          ? (await tx.get(db.collection("globalTemplates").doc(draft.templateId))).data() : null;
        if (draft.templateId && (!template?.publishedAt || template.isActive !== true)) return { error: 404 };

        const targets = group
          ? (await tx.get(users.where("active", "==", true))).docs.map(doc => doc.data())
            .filter(profile => matchesNotificationGroup(profile, draft.audience) &&
              (!template?.department || profile.department === template.department))
          : [(await tx.get(users.doc(draft.recipientId))).data()].filter(profile => matchesNotificationGroup(profile, "all"));
        if (!targets.length) return { error: 422 };
        const tokens = draft.push ? [...new Set(targets.map(notificationToken).filter(Boolean))] : [];
        const push = !draft.push ? "not_requested" : !group && !pushEnabled() ? "disabled" : tokens.length ? "sending" : "not_enabled";
        const url = draft.templateId ? "/worklogs/new?quickLog=" + draft.templateId
          : !group && draft.kind === "quick-log" ? destinationFor(targets[0].role) : null;
        const inApp = !group || draft.inApp;
        const type = group ? "broadcast" : "direct";
        if (inApp) tx.create(db.collection("notifications").doc(type + "-" + key), {
          userId: group ? draft.audience : draft.recipientId, title: draft.title, message: draft.message, type,
          kind: draft.kind, ...(url ? { url } : {}), read: false, timestamp: timestamp(),
        });
        tx.create(receipt, {
          actorId: identity.uid, ...(group ? { audience: draft.audience, inApp, recipientCount: targets.length } : { recipientId: draft.recipientId }),
          kind: draft.kind, digest, push, timestamp: timestamp(),
        });
        return { push, url, inApp, recipientCount: targets.length, tokens: push === "sending" ? tokens : [] };
      });
    } catch {
      return res.sendStatus(503);
    }
    if (result.error) return res.sendStatus(result.error);

    let push = result.push;
    let acceptedCount = result.acceptedCount ?? 0;
    let failedCount = result.failedCount ?? 0;
    if (result.tokens?.length) {
      push = "unknown";
      let expiredToken;
      try {
        for (let index = 0; index < result.tokens.length; index += 500) {
          const batch = result.tokens.slice(index, index + 500);
          const delivery = group
            ? await sendToTokens(batch, draft.title, draft.message, {
              type: result.url ? "direct" : "announcement", tag: "broadcast-" + key, ...(result.url ? { url: result.url } : {}),
            })
            : await sendToTokens(batch, "ข้อความใหม่จาก labboy", "เปิดแอปเพื่ออ่านข้อความ", { type: "direct", tag: "direct-" + key, url: result.url || "/" });
          acceptedCount += delivery.successCount ?? 0;
          failedCount += delivery.failureCount ?? 0;
          const failure = delivery.responses?.[0];
          if (!group && failure?.success === false && failure.error?.code === "messaging/registration-token-not-registered") {
            expiredToken = batch[0];
          }
        }
        push = expiredToken ? "registration_expired" : acceptedCount ? failedCount ? "partial" : "accepted" : "failed";
      } catch {
        // A timeout can occur after the push provider has accepted the message.
      }
      try {
        if (expiredToken) {
          const recipient = users.doc(draft.recipientId);
          await db.runTransaction(async tx => {
            const profile = (await tx.get(recipient)).data();
            if (notificationToken(profile) === expiredToken) tx.update(recipient, { fcmToken: null });
            tx.update(receipt, { push });
          });
        } else {
          await receipt.update(group ? { push, acceptedCount, failedCount } : { push });
        }
      } catch { push = "unknown"; }
    }

    return res.json({
      inApp: group ? result.inApp : true, push: push === "sending" ? "unknown" : push, repeated: Boolean(result.replay),
      ...(group ? { recipientCount: result.recipientCount, acceptedCount, failedCount } : {}),
    });
  };
}

export const createDirectNotification = options => createOperatorNotification(options, false);
export const createGroupNotification = options => createOperatorNotification(options, true);
