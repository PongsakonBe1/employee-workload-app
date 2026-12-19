// Route-scoped origin policy; the signed assignments handler still authorizes reads.
export const ASSIGNMENTS_PATH = "/api/notify/my-assignments";
export const ASSIGNMENTS_ORIGINS = [
  "https://labboy-workload-app.web.app",
  "https://labboy-workload-app.firebaseapp.com",
];

export function assignmentOriginPolicy(req,res,next) {
  res.vary("Origin");
  res.set("Cache-Control","private, no-store");
  const origin=req.get("Origin");
  if (origin && !ASSIGNMENTS_ORIGINS.includes(origin)) return res.sendStatus(403);
  if (req.method!=="GET" && req.method!=="OPTIONS") {
    res.set("Allow","GET, OPTIONS");
    return res.sendStatus(405);
  }
  if (req.method==="OPTIONS") {
    res.vary("Access-Control-Request-Method");
    res.vary("Access-Control-Request-Headers");
    if (req.get("Access-Control-Request-Method")!=="GET") return res.sendStatus(403);
    const want=(req.get("Access-Control-Request-Headers")||"").split(",").map(h=>h.trim().toLowerCase()).filter(Boolean);
    if (want.some(h=>h!=="authorization")) return res.sendStatus(403);
    if (!origin) return res.sendStatus(403);
    res.set("Access-Control-Allow-Origin",origin);
    res.set("Access-Control-Allow-Methods","GET, OPTIONS");
    res.set("Access-Control-Allow-Headers","Authorization");
    res.set("Access-Control-Max-Age","0");
    return res.status(204).end();
  }
  if (origin) res.set("Access-Control-Allow-Origin",origin);
  return next();
}
