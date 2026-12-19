const maxWindowMs = 15 * 60 * 1000;
const exact = (x) => typeof x === "string" && /^[0-9]{13}$/.test(x) ? Number(x) : NaN;
const cleanUid = (x) => typeof x === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(x);
export function createOwnerCanaryPolicy(readEnv, now = Date.now) {
  function activeUid() {
    const env = readEnv();
    const start = exact(env.MY_TODAY_CANARY_START_MS);
    const expiry = exact(env.MY_TODAY_CANARY_EXPIRY_MS);
    const time = now();
    const uid = env.MY_TODAY_CANARY_UID;
    if (env.ENABLE_MY_TODAY_READ !== "true" || !cleanUid(uid)
      || !Number.isSafeInteger(start) || !Number.isSafeInteger(expiry)
      || !Number.isSafeInteger(time) || expiry <= start || expiry - start > maxWindowMs
      || time < start || time >= expiry) return null;
    return uid;
  }
  return Object.freeze({
    enabled: () => activeUid() !== null,
    allowActor: (uid) => cleanUid(uid) && activeUid() === uid,
  });
}
