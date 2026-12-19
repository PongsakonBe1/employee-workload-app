/**
 * Notification Routes
 * 
 * Endpoints:
 * - POST /api/notify/broadcast - ส่ง push หาทุกคน (superadmin only)
 * - POST /api/notify/daily-reminder - ส่ง reminder เฉพาะคนที่ยังไม่ได้ลง (cron-job.org)
 * - GET /health - Health check สำหรับ Render ping
 */

import { Router } from "express";
import { timingSafeEqual } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { env } from "../config/env.js";
import {
  initFirebase,
  sendToTokens,
  getAllFCMTokens,
  getUsersWithoutTodayLog,
  getReminderSettings,
  getPushShiftSchedule,
  claimDailyReminder,
  claimShiftReminders,
  recordDailyReminderResult,
} from "../services/fcm.js";
import { isReminderTime, reminderClock, shiftRecipientIds, shiftReminderSlot } from "../services/reminderSchedule.js";
import { getPushPublicHoliday } from "../services/pushPublicHolidays.js";
import { currentAssignments, runDlProctorReminders } from "../services/dlProctorReminders.js";
import { runOperationalReminders } from "../services/operationalReminders.js";
import { notificationAudiences } from "../services/notificationAudience.js";

const router = Router();

export async function getMyAssignments(req, res) {
  res.set("Cache-Control", "private, no-store");
  if (process.env.ENABLE_DL_DUTY_READ !== "true" && process.env.ENABLE_DL_DUTY_PUSH !== "true") return res.sendStatus(404);
  const match = /^Bearer (\S+)$/.exec(req.get("authorization") || "");
  if (!match) return res.sendStatus(401);
  try {
    const admin = initFirebase();
    let identity;
    try { identity = await admin.auth().verifyIdToken(match[1], true); }
    catch { return res.sendStatus(401); }
    const rows = await currentAssignments(admin.firestore(), identity);
    return rows === null ? res.sendStatus(403) : res.json(rows);
  } catch { return res.sendStatus(503); }
}

router.get("/my-assignments", getMyAssignments);

/**
 * Health Check Endpoint
 * ใช้สำหรับ Cron-job.org ping ป้องกัน Render sleep
 * GET /api/notify/health
 */
router.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "icit-workload-backend",
    timestamp: new Date().toISOString(),
  });
});

/**
 * Broadcast Notification
 * ส่ง push notification ไปยังทุก user ที่มี FCM token
 * 
 * Auth: Firebase ID Token + Superadmin role
 * POST /api/notify/broadcast
 * Body: { title: string, body: string, data?: object }
 */
router.post("/broadcast", async (req, res) => {
  try {
    // Verify Firebase ID token + superadmin role
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized - Missing or invalid Authorization header",
      });
    }

    const idToken = authHeader.split("Bearer ")[1];
    const admin = initFirebase();
    let decodedToken;
    try { decodedToken = await admin.auth().verifyIdToken(idToken, true); }
    catch { return res.sendStatus(401); }
    
    // ดึง role จาก Firestore users collection
    const db = admin.firestore();
    if ((await db.collection("campusMemberships").doc(decodedToken.uid).get()).exists) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }
    const userDoc = await db.collection("users").doc(decodedToken.uid).get();
    const sender = userDoc.data();
    
    if (sender?.active !== true || sender.role !== "superadmin" || decodedToken.email_verified !== true ||
        !decodedToken.email || sender.email !== decodedToken.email) {
      return res.status(403).json({
        success: false,
        message: "Forbidden - Superadmin role required",
      });
    }

    const { title, body, data } = req.body ?? {};
    const target = data?.target ?? "all";

    if (typeof title !== "string" || !title.trim() || title.length > 80 ||
        typeof body !== "string" || !body.trim() || body.length > 500 || !notificationAudiences.includes(target)) {
      return res.status(400).json({
        success: false,
        message: "Invalid title, body or target",
      });
    }

    // ดึง tokens ทั้งหมด
    const tokens = await getAllFCMTokens(target);

    if (tokens.length === 0) {
      return res.status(200).json({
        success: true,
        message: "No users with FCM tokens found",
        sentCount: 0,
      });
    }

    // ส่ง notification
    const response = await sendToTokens(tokens, title, body, { target });

    return res.status(200).json({
      success: true,
      message: `Broadcast sent to ${response.successCount} users`,
      sentCount: response.successCount,
      failedCount: response.failureCount,
    });
  } catch (error) {
    console.error("❌ Broadcast failed:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to send broadcast",
    });
  }
});

/**
 * Daily Reminder Notification
 * ส่ง reminder เฉพาะ user ที่ยังไม่ได้ลง worklog วันนี้
 *
 * Auth: Cron Secret — รับจาก header "x-cron-secret" หรือ query param "?secret="
 * GET  /api/notify/daily-reminder  (สำหรับ Cron-job.org)
 * POST /api/notify/daily-reminder  (สำหรับ manual trigger)
 */
async function handleDailyReminder(req, res) {
  try {
    const cronSecret = req.headers["x-cron-secret"] || req.query.secret;
    const expectedSecret = env.cronSecret;
    
    if (!cronSecret || !expectedSecret) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized - Missing cron secret",
      });
    }
    
    // Timing-safe comparison using crypto
    const crypto = await import("crypto");
    const isValid = crypto.timingSafeEqual(
      Buffer.from(cronSecret.padEnd(64, "0").slice(0, 64)),
      Buffer.from(expectedSecret.padEnd(64, "0").slice(0, 64))
    );
    
    if (!isValid) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized - Invalid cron secret",
      });
    }

    // ดึง reminder settings
    const { enabled, reminderTime, reminderDays } = await getReminderSettings();
    if (!enabled) {
      return res.status(200).json({
        success: true,
        message: "Daily Push reminders are disabled",
        sentCount: 0,
      });
    }

    const now = new Date();
    const clock = reminderClock(now);
    const { date: today, time: currentTime, day } = clock;
    if (getPushPublicHoliday(today)) {
      return res.status(200).json({ success: true, sentCount: 0, message: "No daily reminder on a public holiday" });
    }
    const schedule = await getPushShiftSchedule();
    const usesShifts = schedule?.mode === "term" || schedule?.mode === "break";
    const slot = usesShifts ? shiftReminderSlot(schedule.mode, clock) : null;
    if (usesShifts && !slot) {
      return res.status(200).json({ success: true, sentCount: 0, message: "No shift reminder due" });
    }
    // Reject unknown stored modes so a malformed schedule cannot broaden delivery.
    if (schedule && !usesShifts && schedule.mode !== "legacy") {
      return res.status(200).json({ success: true, sentCount: 0, message: "Invalid shift reminder mode" });
    }

    // ตรวจสอบว่าวันนี้เป็น reminder day
    if (!usesShifts && !reminderDays.includes(day)) {
      return res.status(200).json({
        success: true,
        message: "Today is not a reminder day",
        sentCount: 0,
        day: now.toLocaleDateString("en-US", { timeZone: "Asia/Bangkok", weekday: "long" }),
      });
    }

    // ตรวจสอบเวลา (±5 นาที)
    if (!usesShifts && !isReminderTime(reminderTime, currentTime)) {
      return res.status(200).json({
        success: true,
        message: `Current time (${currentTime}) does not match reminder time (${reminderTime})`,
        sentCount: 0,
      });
    }

    const eligibleIds = usesShifts ? shiftRecipientIds(schedule, clock, slot) : null;
    if (eligibleIds?.length === 0) {
      return res.status(200).json({ success: true, sentCount: 0, message: "No one assigned to this reminder" });
    }
    const usersWithoutLog = usesShifts
      ? await getUsersWithoutTodayLog(today, eligibleIds)
      : await getUsersWithoutTodayLog(today);

    if (usersWithoutLog.length === 0) {
      return res.status(200).json({
        success: true,
        message: "All users have logged work today",
        sentCount: 0,
      });
    }

    const recipients = usesShifts
      ? await claimShiftReminders(today, usersWithoutLog)
      : await claimDailyReminder(today) ? usersWithoutLog : [];
    if (recipients.length === 0) {
      return res.status(200).json({
        success: true,
        message: "Daily reminder already attempted",
        sentCount: 0,
        alreadyAttempted: true,
      });
    }

    const tokens = [...new Set(recipients.map(user => user.token))];
    const recordOutcome = result => usesShifts
      ? recordDailyReminderResult(today, result, slot)
      : recordDailyReminderResult(today, result);
    const title = "⏰ อย่าลืมบันทึกงานวันนี้";
    const body = `สวัสดี! คุณยังไม่ได้บันทึกงานวันนี้ (${today}) กรุณาแวะมาบันทึกงานก่อนเลิกงานนะคะ`;

    // Keep the claim if FCM might have accepted the send or the result write fails.
    let response;
    try {
      response = await sendToTokens(tokens, title, body, {
        type: "daily_reminder",
        date: today,
      });
    } catch (sendError) {
      await recordOutcome({ status: "unconfirmed" }).catch((recordError) => {
        console.error("Failed to record unconfirmed daily reminder:", recordError.message);
      });
      throw sendError;
    }

    await recordOutcome({
      status: "completed",
      sentCount: response.successCount,
      failedCount: response.failureCount,
    });

    return res.status(200).json({
      success: true,
      message: `Daily reminder sent to ${response.successCount} users`,
      sentCount: response.successCount,
      failedCount: response.failureCount,
      targetUsers: recipients.length,
    });
  } catch (error) {
    console.error("❌ Daily reminder failed:", error.message);
    return res.status(500).json({
      success: false,
      message: "Failed to send daily reminder",
    });
  }
}

router.get("/daily-reminder", handleDailyReminder);
router.post("/daily-reminder", handleDailyReminder);

router.post("/operational-reminders", async (req, res) => {
  const roomEnabled = process.env.ENABLE_ROOM_PREPARATION_PUSH === "true";
  const closingEnabled = process.env.ENABLE_ROOM_CLOSING_PUSH === "true";
  const muted = !roomEnabled && !closingEnabled;
  const dedicatedSecret = process.env.ROOM_OPERATIONS_CRON_SECRET;
  const dailySecret = env.cronSecret;
  // A dedicated secret must also differ under Daily's legacy padded comparison.
  const dailyKey = value => value.padEnd(64, "0").slice(0, 64);
  const conflictsWithDaily = dedicatedSecret && dailySecret && dailyKey(dedicatedSecret) === dailyKey(dailySecret);
  const expected = dedicatedSecret === undefined
    ? muted && process.env.ALLOW_LEGACY_OPERATIONAL_CRON_SECRET === "true" && dailySecret
    : !conflictsWithDaily && dedicatedSecret;
  const provided = req.get("x-cron-secret");
  if (!provided || !expected || Buffer.byteLength(provided) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) return res.sendStatus(401);
  if (muted) return res.json({ room: 0, exam: 0 });
  try {
    const outcomes = await runOperationalReminders({
      db: initFirebase().firestore(), sendToTokens, timestamp: () => FieldValue.serverTimestamp(),
      roomEnabled, closingEnabled,
    });
    const [room, exam, closing] = outcomes;
    const result = {
      room: room.status === "fulfilled" ? room.value : "unavailable",
      exam: exam.status === "fulfilled" ? exam.value : "unavailable",
    };
    if (closingEnabled) result.closing = closing.status === "fulfilled" ? closing.value : "unavailable";
    return res.status(outcomes.every(outcome => outcome.status === "fulfilled") ? 200 : 503).json(result);
  } catch {
    return res.sendStatus(503);
  }
});

router.post("/dl-proctor-reminders", async (req, res) => {
  const supplied = req.get("x-cron-secret");
  const expected = process.env.DL_DUTY_CRON_SECRET;
  const roomSecret = process.env.ROOM_OPERATIONS_CRON_SECRET;
  const dailySecret = env.cronSecret;
  const dailyKey = value => value.padEnd(64, "0").slice(0, 64);
  if (!supplied || !expected || expected === roomSecret ||
      (dailySecret && dailyKey(expected) === dailyKey(dailySecret)) ||
      Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return res.sendStatus(401);
  if (process.env.ENABLE_DL_DUTY_PUSH !== "true") return res.json({ exam: 0, missingStart: 0 });
  try {
    return res.json(await runDlProctorReminders({
      db: initFirebase().firestore(), sendToTokens, timestamp: () => FieldValue.serverTimestamp(),
    }));
  } catch {
    return res.sendStatus(503);
  }
});

/**
 * Test Notification (Development only)
 * ส่ง test push ไปยังตัวเอง
 * POST /api/notify/test
 */
router.post("/test", async (req, res) => {
  if (env.nodeEnv === "production") {
    return res.status(403).json({
      success: false,
      message: "Test endpoint not available in production",
    });
  }

  try {
    const { token, title = "Test", body = "Hello from labboy!" } = req.body;

    if (!token) {
      return res.status(400).json({
        success: false,
        message: "Missing FCM token",
      });
    }

    const response = await sendToTokens([token], title, body, {
      type: "test",
      timestamp: new Date().toISOString(),
    });

    return res.status(200).json({
      success: true,
      message: "Test notification sent",
      response,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Test failed",
      error: error.message,
    });
  }
});

export { router as notifyRouter };
