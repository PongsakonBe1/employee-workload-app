/**
 * Firebase Cloud Messaging Service
 * ใช้สำหรับส่ง Push Notification ไปยัง Android/iOS/Web
 * 
 * SA Note: ใช้ firebase-admin SDK ซึ่ง bypass Firestore Rules โดย default
 * ต้องตั้งค่า FIREBASE_SERVICE_ACCOUNT_JSON ใน Environment Variables
 */

import admin from "firebase-admin";
import { env } from "../config/env.js";
import { pushMessageData } from "./pushMessage.js";
import { readPushReminderSettings } from "./reminderSchedule.js";
import { matchesNotificationGroup, notificationToken } from "./notificationAudience.js";
import { sendBangkokMulticast } from "./rayongPushPerimeter.js";

let firebaseApp = null;
let firestoreDb = null;

/**
 * Initialize Firebase Admin SDK
 * เรียกครั้งเดียวตอน server start
 */
export function initFirebase() {
  if (firebaseApp) return firebaseApp;

  try {
    // Parse service account JSON จาก env var
    const serviceAccount = JSON.parse(env.firebaseServiceAccountJson);

    firebaseApp = admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });

    firestoreDb = admin.firestore();
    console.log("✅ Firebase Admin initialized successfully");

    return firebaseApp;
  } catch (error) {
    console.error("❌ Failed to initialize Firebase Admin:", error.message);
    throw error;
  }
}

/**
 * ส่ง Push Notification ไปยังหลาย tokens พร้อมกัน
 * @param {string[]} tokens - Array ของ FCM tokens
 * @param {string} title - หัวข้อ notification
 * @param {string} body - เนื้อหา notification
 * @param {Object} data - Custom data (optional)
 * @returns {Promise<admin.messaging.BatchResponse>}
 */
export async function sendToTokens(tokens, title, body, data = {}) {
  if (!tokens || tokens.length === 0) {
    throw new Error("No FCM tokens provided");
  }

  initFirebase();

  const message = {
    tokens,
    // Web notifications are displayed by the service worker from the data payload.
    data: pushMessageData(title, body, data),
    android: {
      priority: "high",
      notification: {
        title,
        body,
        channelId: "default",
        priority: "high",
        defaultSound: true,
        defaultVibrateTimings: true,
      },
    },
    apns: {
      payload: {
        aps: {
          alert: { title, body },
          sound: "default",
          badge: 1,
        },
      },
    },
  };

  try {
    const response = await sendBangkokMulticast(firestoreDb, message,
      authorized => admin.messaging().sendEachForMulticast(authorized));
    console.log(
      `📤 FCM sent: ${response.successCount} success, ${response.failureCount} failed`
    );

    // Log failures สำหรับ debug
    if (response.failureCount > 0) {
      response.responses.forEach((resp, idx) => {
        if (!resp.success) {
          console.error(`  Token ${idx} failed:`, resp.error?.message);
        }
      });
    }

    return response;
  } catch (error) {
    console.error("❌ FCM send failed:", error.message);
    throw error;
  }
}

/**
 * ดึง FCM tokens ทั้งหมดจาก users collection
 * @returns {Promise<string[]>} Array ของ tokens ที่ไม่ null/empty
 */
export async function getAllFCMTokens(audience = "all") {
  initFirebase();

  try {
    const usersSnapshot = await firestoreDb
      .collection("users")
      .where("fcmToken", "!=", null)
      .get();

    const tokens = [];
    usersSnapshot.forEach((doc) => {
      const data = doc.data();
      if (matchesNotificationGroup(data, audience) && notificationToken(data)) tokens.push(notificationToken(data));
    });

    console.log(`📱 Found ${tokens.length} FCM tokens`);
    return [...new Set(tokens)];
  } catch (error) {
    console.error("❌ Failed to get FCM tokens:", error.message);
    throw error;
  }
}

/**
 * ดึง FCM tokens เฉพาะ user ที่ยังไม่ได้ลง worklog วันนี้
 * @param {string} date - วันที่ในรูปแบบ YYYY-MM-DD
 * @returns {Promise<Array<{uid: string, token: string, displayName: string}>>}
 */
export async function getUsersWithoutTodayLog(date, eligibleIds) {
  initFirebase();

  try {
    const eligible = eligibleIds && new Set(eligibleIds);
    // Ignore tokens retained on inactive or incomplete profiles.
    const usersSnapshot = await firestoreDb
      .collection("users")
      .where("fcmToken", "!=", null)
      .get();

    const usersWithToken = [];
    usersSnapshot.forEach((doc) => {
      if (eligible && !eligible.has(doc.id)) return;
      const data = doc.data();
      if (data.active === true && typeof data.fcmToken === "string" && data.fcmToken.trim()) {
        usersWithToken.push({
          uid: doc.id,
          token: data.fcmToken.trim(),
          displayName: data.displayName || data.nickname || data.fullName || "",
        });
      }
    });

    if (usersWithToken.length === 0) {
      return [];
    }

    // 2. ดึง worklogs วันนี้
    const worklogsSnapshot = await firestoreDb
      .collection("worklogs")
      .where("date", "==", date)
      .get();

    const loggedUserIds = new Set();
    worklogsSnapshot.forEach((doc) => {
      const data = doc.data();
      if (data.employeeId) {
        loggedUserIds.add(data.employeeId);
      }
    });

    // 3. Filter เฉพาะ user ที่ยังไม่ได้ลง
    const usersWithoutLog = usersWithToken.filter(
      (user) => !loggedUserIds.has(user.uid)
    );

    console.log(
      `📊 Users: ${usersWithToken.length} total, ${usersWithoutLog.length} without logs today`
    );

    return usersWithoutLog;
  } catch (error) {
    console.error("❌ Failed to get users without logs:", error.message);
    throw error;
  }
}

function dailyReminderDispatch(date) {
  initFirebase();
  return firestoreDb.collection("dailyReminderDispatches").doc(date);
}

export async function claimDailyReminder(date) {
  const dispatch = dailyReminderDispatch(date);
  return firestoreDb.runTransaction(async (transaction) => {
    if ((await transaction.get(dispatch)).exists) return false;

    transaction.create(dispatch, {
      status: "started",
      startedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return true;
  });
}

export async function claimShiftReminders(date, recipients) {
  const dispatch = dailyReminderDispatch(date);
  return firestoreDb.runTransaction(async transaction => {
    const snapshot = await transaction.get(dispatch);
    const state = snapshot.data();
    // A legacy claim may have sent to any eligible person on this date.
    if (snapshot.exists && state.mode !== "shifts") return [];
    const claimed = new Set(state?.claimedUsers ?? []);
    const pending = recipients.filter(recipient => !claimed.has(recipient.uid));
    if (pending.length > 0) {
      transaction.set(dispatch, {
        mode: "shifts",
        claimedUsers: [...claimed, ...pending.map(recipient => recipient.uid)],
      }, { merge: true });
    }
    return pending;
  });
}

export async function recordDailyReminderResult(date, result, slot) {
  const dispatch = dailyReminderDispatch(date);
  const outcome = {
    ...result,
    finishedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (slot) {
    await dispatch.set({ outcomes: { [slot]: outcome } }, { merge: true });
  } else {
    await dispatch.update(outcome);
  }
}

export async function getPushShiftSchedule() {
  initFirebase();
  const snapshot = await firestoreDb.collection("settings").doc("pushShiftSchedule").get();
  return snapshot.data();
}

/**
 * ดึง reminder settings จาก Firestore
 * @returns {Promise<{enabled: boolean, reminderTime: string, reminderDays: string[]}>}
 */
export async function getReminderSettings() {
  initFirebase();

  try {
    const settingsDoc = await firestoreDb
      .collection("settings")
      .doc("system")
      .get();

    return readPushReminderSettings(settingsDoc.data());
  } catch (error) {
    console.error("❌ Failed to get reminder settings:", error.message);
    throw error;
  }
}
