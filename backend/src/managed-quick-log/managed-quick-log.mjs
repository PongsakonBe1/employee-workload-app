// Isolated review contract. No Firebase imports or runtime flag wiring.
export const MANAGED_IDS = Object.freeze(["account-issue", "software-install", "software-access-request", "account-onboarding"]);
export const SCOPES = Object.freeze(["bangkok", "rayong", "both"]);
const campuses = Object.freeze(["bangkok", "rayong"]);
const NEW = Object.freeze({revision: 0, active: false, scope: "bangkok"});
const validRevision = (n) => Number.isSafeInteger(n) && n >= 1;
const allowedId = (id) => MANAGED_IDS.includes(id);
const validRecord = (record, id) => record?.id === id && allowedId(id) &&
  validRevision(record.revision) && SCOPES.includes(record.scope) && typeof record.active === "boolean";
const validSettings = (record) => record && SCOPES.includes(record.scope) && typeof record.active === "boolean";
const inCampus = (record, campus) => record.active === true && (record.scope === "both" || record.scope === campus);
const deny = (code) => ({kind: "denied", code});

function canView(actor) {
  return actor?.verified === true && actor.active === true && actor.role === "staff" &&
    typeof actor.uid === "string" && actor.uid.trim().length > 0 && campuses.includes(actor.campus);
}

function canManage(actor) {
  return actor?.verified === true && actor.active === true && typeof actor.uid === "string" &&
    actor.uid.trim().length > 0 && (actor.role === "superadmin" ||
    (actor.role === "admin" && campuses.includes(actor.campus)));
}

// Verified actor and current record must come from trusted server reads, never request fields.
// "legacy" delegates to the unchanged caller path and is NOT a grant.
export function classifyQuickLog({enabled = false, mode, templateId} = {}) {
  if (mode === "manual") return {kind: "legacy"};
  if (mode !== "quick") return deny("invalid-mode");
  if (enabled !== true || !allowedId(templateId)) return {kind: "legacy"};
  return {kind: "managed"};
}

// Pure Staff list from a complete authoritative snapshot. Ambiguous records are never shown.
export function listManagedQuickLogs({enabled = false, actor, records} = {}) {
  if (enabled !== true) return {kind: "legacy"};
  if (!canView(actor) || !Array.isArray(records)) return deny("not-available");
  const seen = new Map();
  for (const current of records) {
    if (!allowedId(current?.id)) continue;
    if (seen.has(current.id) || !validRecord(current, current.id)) seen.set(current.id, null);
    else seen.set(current.id, current);
  }
  const items = MANAGED_IDS.flatMap((id) => {
    const current = seen.get(id);
    return current && inCampus(current, actor.campus)
      ? [Object.freeze({templateId: current.id, revision: current.revision})] : [];
  });
  return {kind: "managed", items};
}


export function openManagedQuickLog({enabled = false, actor, templateId, current, mode = "quick"} = {}) {
  const route = classifyQuickLog({enabled, mode, templateId});
  if (route.kind !== "managed") return route;
  if (!canView(actor) || !validRecord(current, templateId) || !inCampus(current, actor.campus)) {
    return deny("not-available");
  }
  return {kind: "managed", selection: Object.freeze({
    templateId, revision: current.revision, actorId: actor.uid, campus: actor.campus,
  })};
}

// Check again with actor and current template read in the same transaction as the eventual write.
export function recheckManagedQuickLog({enabled = false, actor, selection, current} = {}) {
  if (enabled !== true) return deny("managed-off"); // never route an already opened managed form to a legacy write
  if (!canView(actor) || selection?.actorId !== actor.uid || selection?.campus !== actor.campus ||
      !validRevision(selection?.revision) || !validRecord(current, selection.templateId) ||
      !inCampus(current, actor.campus)) {
    return deny("not-available");
  }
  if (current.revision !== selection.revision) return deny("stale-selection");
  return {kind: "managed", writeBinding: Object.freeze({
    templateId: current.id, revision: current.revision, actorId: actor.uid, campus: actor.campus,
  })};
}

// Scope/enable mutation only. Does not grant content mutation or publishing/notifications.
export function nextManagedVisibility({enabled = false, actor, templateId, expectedRevision, current = null, desired} = {}) {
  if (enabled !== true) return deny("managed-off");
  if (!canManage(actor) || !allowedId(templateId)) return deny("not-available");
  if (!validSettings(desired) || (current !== null && !validRecord(current, templateId))) return deny("invalid-settings");
  const before = current ?? NEW;
  if (expectedRevision !== before.revision) return deny("stale-selection");
  if (actor.role === "admin") {
    const peer = campuses.find((campus) => campus !== actor.campus);
    if (inCampus(before, peer) !== inCampus(desired, peer)) return deny("out-of-scope");
  }
  if (before.scope === desired.scope && before.active === desired.active) return {kind: "unchanged"};
  const revision = before.revision + 1;
  if (!validRevision(revision)) return deny("invalid-settings");
  return {kind: "managed", next: Object.freeze({
    id: templateId, scope: desired.scope, active: desired.active, revision,
  })};
}

// Pure presentation adapter: keeps the app's existing Dialog and original template metadata.
export function modalContract(open, originalTemplate) {
  if (open?.kind !== "managed" || !open.selection || originalTemplate?.id !== open.selection.templateId ||
      typeof originalTemplate.name !== "string" || !originalTemplate.name.trim()) return null;
  return {
    title: originalTemplate.name,
    selection: open.selection,
    originalTemplate,
  };
}
