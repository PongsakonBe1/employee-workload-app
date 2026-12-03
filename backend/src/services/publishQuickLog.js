import { createHash } from "node:crypto";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function cleanText(object, keys) {
  if (!keys.every(key => typeof object?.[key] === "string" && object[key].length <= 4000)) return null;
  return Object.fromEntries(keys.map(key => [key, object[key]]));
}
function templateFields(input) {
  const fields = cleanText(input, ["name", "minorTask", "mainDuty", "dutyGroup", "comment"]);
  if (!fields || !fields.name.trim() || fields.name.length > 160) return null;
  if (input.department !== null && (typeof input.department !== "string" || !input.department.trim() || input.department.length > 128)) return null;
  fields.department = input.department;
  for (const key of ["isSmart", "requireRecipient", "requireComment", "requireCheckbox", "isCombo"]) {
    if (typeof input[key] !== "boolean") return null;
    fields[key] = input[key];
  }
  if (!Array.isArray(input.comboItems) || input.comboItems.length > 100) return null;
  fields.comboItems = input.comboItems.map(item => cleanText(item, ["name", "minorTask", "mainDuty", "comment"]));
  return fields.comboItems.includes(null) ? null : fields;
}

export function createQuickLogPublisher({ getFirebase, timestamp }) {
  return async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const token = req.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token) return res.sendStatus(401);
    let firebase, identity;
    try { firebase = await getFirebase(); } catch { return res.sendStatus(503); }
    try { identity = await firebase.auth().verifyIdToken(token, true); } catch { return res.sendStatus(401); }
    if (!identity.email_verified || !identity.email) return res.sendStatus(403);
    const { requestId, template } = req.body ?? {};
    const fields = templateFields(template);
    if (typeof requestId !== "string" || !uuid.test(requestId) || !fields) return res.sendStatus(400);
    const db = firebase.firestore();
    const templateId = hash([identity.uid, requestId]);
    try {
      const status = await db.runTransaction(async tx => {
        const actor = (await tx.get(db.collection("users").doc(identity.uid))).data();
        if (actor?.active !== true || !["admin", "superadmin"].includes(actor.role) || actor.email !== identity.email) return 403;
        const receipt = db.collection("operatorNotificationDispatches").doc("publish-" + templateId);
        const prior = (await tx.get(receipt)).data();
        const digest = hash(fields);
        if (prior) return prior.digest === digest ? 200 : 409;
        tx.create(db.collection("globalTemplates").doc(templateId), { ...fields, isActive: true, usageCount: 0,
          createdBy: identity.uid, createdAt: timestamp(), publishedAt: timestamp() });
        tx.create(db.collection("notifications").doc("quick-log-" + templateId), {
          userId: fields.department ? "department:" + fields.department : "all", type: "broadcast", kind: "quick-log",
          templateId, title: "Quick Log ใหม่ · " + fields.name, message: "แตะเพื่อดูการ์ดในหน้าบันทึกงาน", timestamp: timestamp(), read: false,
        });
        tx.create(receipt, { digest, templateId, timestamp: timestamp() });
        return 201;
      });
      return status >= 400 ? res.sendStatus(status) : res.status(status).json({ templateId });
    } catch { return res.sendStatus(503); }
  };
}
