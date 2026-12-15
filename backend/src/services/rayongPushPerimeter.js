// Sole FCM boundary for this Bangkok-only pilot. Do not send outside this function.
const membershipLimit = 32;
const blockedResponse = () => ({
  success: false,
  error: { code: "messaging/campus-policy", message: "Excluded by campus policy" },
});

export async function sendBangkokMulticast(db, message, send) {
  if (!Array.isArray(message?.tokens) || !message.tokens.length ||
      message.tokens.some(token => typeof token !== "string" || !token.trim())) {
    throw Error("Invalid notification recipient batch");
  }
  const denied = await db.runTransaction(async tx => {
    // The document's existence is the existing scope rule; include inactive
    // tombstones. Match against current profile tokens, not only caller UIDs,
    // so a duplicate Bangkok profile's shared token cannot escape.
    const members = (await tx.get(db.collection("campusMemberships").limit(membershipLimit + 1))).docs;
    if (!Array.isArray(members) || members.length > membershipLimit) {
      throw Error("Notification campus scope unavailable");
    }
    if (!members.length) return new Set();
    const ids = new Set(members.map(member => member.id));
    if (ids.size !== members.length || [...ids].some(id => typeof id !== "string" ||
        !id || id.includes("/") || id === "." || id === "..")) {
      throw Error("Notification campus scope unavailable");
    }
    const profiles = await tx.getAll(...[...ids].map(uid => db.collection("users").doc(uid)));
    if (!Array.isArray(profiles) || profiles.length !== ids.size ||
        new Set(profiles.map(profile => profile.id)).size !== ids.size ||
        profiles.some(profile => !ids.has(profile.id) || profile.exists !== true)) {
      // A lost member profile prevents proving its previous registration.
      throw Error("Notification campus scope unavailable");
    }
    const exclusions = new Set();
    for (const profile of profiles) {
      const data = profile.data();
      if (!data || typeof data !== "object" || (data.fcmToken != null && typeof data.fcmToken !== "string")) {
        throw Error("Notification campus scope unavailable");
      }
      const token = data.fcmToken?.trim();
      if (token) exclusions.add(token);
    }
    return exclusions;
  }, { readOnly: true });
  if (!(denied instanceof Set)) throw Error("Notification campus scope unavailable");

  const positions = [];
  const forwarded = [];
  const responses = Array.from(message.tokens, blockedResponse);
  for (let index = 0; index < message.tokens.length; index++) {
    const token = message.tokens[index];
    if (denied.has(token.trim())) continue;
    positions.push(index);
    forwarded.push(token);
  }
  if (forwarded.length === message.tokens.length) return send(message);
  if (!forwarded.length) return {successCount:0,failureCount:responses.length,responses};

  // The read snapshot cannot fence a changeset after acceptance by FCM.
  const delivered = await send({ ...message, tokens: forwarded });
  if (!Array.isArray(delivered?.responses) || delivered.responses.length !== positions.length ||
      delivered.responses.some(response => typeof response?.success !== "boolean")) {
    throw Error("Notification provider outcome unavailable");
  }
  positions.forEach((position,index) => { responses[position] = delivered.responses[index]; });
  const successCount = responses.filter(response => response.success).length;
  return { successCount, failureCount:responses.length-successCount, responses };
}
