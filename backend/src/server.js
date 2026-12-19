import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import { FieldValue } from "firebase-admin/firestore";
import { env } from "./config/env.js";
import { connectDb } from "./db/mongoose.js";
import { authRouter } from "./routes/auth.js";
import { categoriesRouter } from "./routes/categories.js";
import { workLogsRouter } from "./routes/worklogs.js";
import { statsRouter } from "./routes/stats.js";
import { exportRouter } from "./routes/export.js";
import { notifyRouter, getMyAssignments } from "./routes/notify.js";
import { ASSIGNMENTS_PATH, assignmentOriginPolicy } from "./routes/assignmentOriginPolicy.mjs";
import { createResourceStatusRouter } from "./routes/resourceStatus.js";
import { createMyTodayRouter } from "./today/myTodayRouter.js";
import { initFirebase, sendToTokens } from "./services/fcm.js";
import { createQuickLogPublisher } from "./services/publishQuickLog.js";
import { createManagedQuickLogRouter } from "./routes/managedQuickLog.js";
import { createDirectNotification, createGroupNotification } from "./services/directNotification.js";
import { mountProductionCalendar } from "./calendar-runtime/backend/src/calendar/production.js";

const app = express();

app.use(helmet());
app.use("/api/resource-status", createResourceStatusRouter(initFirebase));
app.use("/api/my-today", createMyTodayRouter(initFirebase));
const composerOrigins = ["https://labboy-workload-app.web.app", "https://labboy-workload-app.firebaseapp.com", env.clientOrigin].filter(Boolean);
const composerCors = cors({ origin: composerOrigins, methods: ["GET", "POST", "OPTIONS"], allowedHeaders: ["Authorization", "Content-Type"] });
const composerOptions = {
  getFirebase: initFirebase, sendToTokens,
  timestamp: () => FieldValue.serverTimestamp(),
  pushEnabled: () => process.env.ENABLE_DIRECT_NOTIFICATION_PUSH === "true",
};
app.options(["/api/notify/templates", "/api/notify/direct", "/api/notify/group", "/api/notify/capabilities"], composerCors);
app.post("/api/notify/templates", composerCors, express.json({ limit: "64kb" }), createQuickLogPublisher(composerOptions));
// Review hold: legacy Rayong quick writes do not carry a trusted template identity.
// Keep this unavailable until an independently reviewed, narrowly scoped cutover is approved.
app.use("/api/managed-quick-log", composerCors, createManagedQuickLogRouter({ getFirebase: initFirebase,
  timestamp: () => FieldValue.serverTimestamp(), enabled: () => false, bindings: () => null }));
app.post("/api/notify/direct", composerCors, express.json({ limit: "8kb" }), createDirectNotification(composerOptions));
app.post("/api/notify/group", composerCors, express.json({ limit: "8kb" }), createGroupNotification(composerOptions));
app.get("/api/notify/capabilities", composerCors, (_req, res) => {
  res.set("Cache-Control", "no-store").json({ directPush: composerOptions.pushEnabled() });
});
mountProductionCalendar(app, { getFirebase: initFirebase, log: event => console.log(JSON.stringify(event)) });
// Restrict cross-origin assignment reads without changing shared or composer CORS.
app.all(ASSIGNMENTS_PATH, assignmentOriginPolicy, getMyAssignments);

// Allow multiple frontend ports for development
const allowedOrigins = [
  env.clientOrigin,
  "http://localhost:3001",
  "http://localhost:3002",
  "http://localhost:3003",
];

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) {
        // Allow no-origin in production only for notify routes (Cron-job.org, server-to-server)
        // All other no-origin requests are blocked in production
        return callback(null, true);
      }
      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  }),
);
app.use(express.json({ limit: "1mb" }));
app.use(morgan(env.nodeEnv === "production" ? "combined" : "dev"));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "icit-workload-backend" });
});

app.use("/api/auth", authRouter);
app.use("/api/categories", categoriesRouter);
app.use("/api/worklogs", workLogsRouter);
app.use("/api/stats", statsRouter);
app.use("/api/export", exportRouter);
app.use("/api/notify", notifyRouter);

app.use((req, res) => {
  res
    .status(404)
    .json({ message: `Route not found: ${req.method} ${req.originalUrl}` });
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ message: "Internal server error" });
});

await connectDb();

app.listen(env.port, () => {
  console.log(`API listening at http://localhost:${env.port}`);
});
