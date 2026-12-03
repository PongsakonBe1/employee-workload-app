// Child of Firebase emulators:exec. The API, browser and tests share loopback.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { uiDevelopmentEnvironment } from "./dev-ui.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(path.join(root, "frontend/package.json"));
const mode = process.argv[2];
assert(process.argv.length === 3 && ["--api", "--browser"].includes(mode), "Select --api or --browser");
const project = "demo-calendar-trusted";
const host = "127.0.0.1";
const authHost = host + ":19199";
const firestoreHost = host + ":18180";
const apiOrigin = "http://" + host + ":4321";
const appOrigin = "http://" + host + ":4313";
assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, authHost, "Run via the dedicated demo Emulator config");
assert.equal(process.env.FIRESTORE_EMULATOR_HOST, firestoreHost, "Run via the dedicated demo Emulator config");
assert.equal(process.env.GCLOUD_PROJECT, project);

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(NEXT_PUBLIC_|CALENDAR_|FIREBASE_|GOOGLE_|GCLOUD_|FIRESTORE_|NODE_OPTIONS$)/i.test(name)
));
const children = [];
function start(script, args, settings = {}, cwd = root) {
  const child = spawn(process.execPath, [script, ...args], { cwd, env: { ...env, ...settings }, stdio: "inherit" });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  children.push(child);
  return { child, done };
}
async function ready(url, child, seconds) {
  for (let attempt = 0; attempt < seconds; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("Local service exited before " + url);
    try {
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(1500) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch { /* A development service may still be compiling. */ }
    await delay(1000);
  }
  throw new Error("Timed out waiting for " + url);
}
function stop() {
  for (const child of children.reverse()) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
}
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, stop);

try {
  const playwright = require.resolve("@playwright/test/cli");
  const api = start(path.join(root, "calendar-server/src/emulator-server.js"), [], {
    NODE_ENV: "development", GCLOUD_PROJECT: project, CALENDAR_TRUSTED_EMULATOR: "1",
    FIREBASE_AUTH_EMULATOR_HOST: authHost, FIRESTORE_EMULATOR_HOST: firestoreHost,
    CALENDAR_SERVER_WRITE: "1",
  });
  await ready(apiOrigin + "/health", api.child, 20);
  if (mode === "--browser") {
    const app = start(require.resolve("next/dist/bin/next"), ["dev", "-H", host, "-p", "4313"], {
      ...uiDevelopmentEnvironment, CALENDAR_TRUSTED_EMULATOR_RUNTIME: "1",
      NEXT_PUBLIC_CALENDAR_STAGING_ENTRY: "1", NEXT_PUBLIC_CALENDAR_STAGING_WRITE: "1",
      NEXT_PUBLIC_CALENDAR_MUTATION_EMULATOR: "1", NEXT_PUBLIC_CALENDAR_TRUSTED_SERVER: "1",
      NEXT_PUBLIC_CALENDAR_SERVER_PREFLIGHT: "1", NEXT_PUBLIC_CALENDAR_PRODUCTION_CREATE: "0",
      NEXT_PUBLIC_API_URL: apiOrigin,
    }, path.join(root, "frontend"));
    await ready(appOrigin + "/calendar", app.child, 90);
    console.log("Local /calendar ready on loopback");
  }
  const run = start(playwright, ["test", "--config", "frontend/playwright.lb04.config.cjs", "--grep",
    mode === "--browser" ? "Calendar DL" : "Trusted API"]);
  const result = await run.done;
  process.exitCode = result.code ?? 1;
} finally {
  stop();
}
