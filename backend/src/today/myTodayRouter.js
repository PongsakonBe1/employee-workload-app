import { Router } from "express";
import cors from "cors";
import { createOwnerCanaryPolicy } from "./ownerCanaryPolicy.js";
import { createOwnTodayHandler } from "./readOwnToday.js";

const hostingOrigins = Object.freeze(["https://labboy-workload-app.web.app", "https://labboy-workload-app.firebaseapp.com"]);

export function createMyTodayRouter(initFirebase, {
  policy = createOwnerCanaryPolicy(() => process.env),
  expectedProject = "labboy-workload-app",
  allowedOrigins = hostingOrigins,
  clock = () => new Date(),
} = {}) {
  const router = Router({ caseSensitive: true, strict: true });
  const handle = createOwnTodayHandler({
    enabled: policy.enabled, allowActor: policy.allowActor, displayLeaseFor: policy.displayLeaseFor, clock,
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
    next();
  });
  router.use(cors({ origin: allowedOrigins, methods: ["GET", "OPTIONS"], allowedHeaders: ["Authorization"] }));
  router.get("/", handle);
  return router;
}
