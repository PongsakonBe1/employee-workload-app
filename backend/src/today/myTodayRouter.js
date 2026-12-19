import { Router } from "express";
import { createOwnerCanaryPolicy } from "./ownerCanaryPolicy.js";
import { createOwnTodayHandler } from "./readOwnToday.js";

const hostingOrigins = Object.freeze(["https://labboy-workload-app.web.app", "https://labboy-workload-app.firebaseapp.com"]);

export function createMyTodayRouter(initFirebase, {
  policy = createOwnerCanaryPolicy(() => process.env),
  expectedProject = "labboy-workload-app",
  allowedOrigins = hostingOrigins,
  onRead = () => {},
  clock = () => new Date(),
} = {}) {
  const router = Router({ caseSensitive: true, strict: true });
  const handle = createOwnTodayHandler({
    enabled: policy.enabled, allowActor: policy.allowActor, clock, onRead,
    getFirebase: async () => {
      const firebase = await initFirebase();
      const options = firebase?.options;
      const project = options?.projectId ?? options?.credential?.projectId;
      if (project !== expectedProject) throw new Error("Wrong Firebase project for Today");
      return firebase;
    },
  });
  router.use((req, res, next) => {
    res.vary("Origin");
    res.set("Cache-Control", "private, no-store");
    if (!policy.enabled() || req.path !== "/") return res.sendStatus(404);
    if (!["GET","OPTIONS"].includes(req.method)) return res.sendStatus(405);
    const origin = req.get("Origin");
    if (origin && !allowedOrigins.includes(origin)) return res.sendStatus(403);
    if (origin) res.set("Access-Control-Allow-Origin", origin);
    if (req.method === "OPTIONS") {
      const headers = (req.get("Access-Control-Request-Headers") ?? "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean);
      if (req.get("Access-Control-Request-Method") !== "GET" || headers.some(x => x !== "authorization")) return res.sendStatus(400);
      res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Authorization");
      return res.sendStatus(204);
    }
    next();
  });

  router.get("/", handle);
  return router;
}

