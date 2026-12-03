const { test, expect } = require("@playwright/test");
const { calendarTestPassword } = require("../lib/calendarEmulatorConfig.js");

const project = "demo-calendar-trusted";
const appOrigin = "http://127.0.0.1:4313";
const authOrigin = "http://127.0.0.1:19199";
const dbOrigin = "http://127.0.0.1:18180";
const apiOrigin = "http://127.0.0.1:4321";
const createUrl = apiOrigin + "/api/calendar/create";
const documentsUrl = dbOrigin + "/v1/projects/" + project + "/databases/(default)/documents";
const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Bangkok" }).format(new Date());
const [year, month, day] = date.split("-");
const accounts = [
  { role: "admin", uid: "lb04-qa-admin", displayName: "QA Roster A", calendarWriter: true },
  { role: "staff", uid: "lb04-qa-staff", displayName: "QA Roster B", calendarWriter: false },
  { role: "superadmin", uid: "lb04-qa-superadmin", displayName: "QA Roster C", calendarWriter: false },
];
const collections = ["users", "classroomSchedules", "dlExamSchedules", "calendarWriteState", "calendarWriteOperations"];

function localFetch(url, options) {
  expect([authOrigin, dbOrigin, apiOrigin]).toContain(new URL(url).origin);
  return fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(15_000) });
}

async function localJson(url, options) {
  const response = await localFetch(url, options);
  expect(response.ok, "Local request returned HTTP " + response.status + " for " + new URL(url).pathname).toBe(true);
  return response.json();
}

async function seedDocument(path, record) {
  const fields = Object.fromEntries(Object.entries(record).map(([key, value]) => [
    key, typeof value === "boolean" ? { booleanValue: value } :
      typeof value === "number" ? { integerValue: String(value) } : { stringValue: value },
  ]));
  await localJson(documentsUrl + "/" + path + "?currentDocument.exists=false", {
    method: "PATCH", headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
}

async function list(collection) {
  const result = await localJson(documentsUrl + "/" + collection, {
    headers: { Authorization: "Bearer owner" },
  });
  return result.documents || [];
}

function authRequest(action, role, uid) {
  return localJson(authOrigin + "/identitytoolkit.googleapis.com/v1/accounts:" + action + "?key=demo-trusted-emulator-key", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(uid ? { Authorization: "Bearer owner" } : {}) },
    body: JSON.stringify({
      email: "mutation-ui-" + role + "@example.test",
      password: calendarTestPassword,
      returnSecureToken: !uid,
      ...(uid ? { localId: uid, targetProjectId: project } : {}),
    }),
  });
}

test.beforeAll(async () => {
  expect(await localJson(apiOrigin + "/health")).toMatchObject({
    projectId: project, mode: "emulator", writesEnabled: true,
  });
  for (const collection of collections) expect(await list(collection)).toEqual([]);
  for (const { uid, role, ...profile } of accounts) {
    expect((await authRequest("signUp", role, uid)).localId).toBe(uid);
    await seedDocument("users/" + uid, { role, ...profile, active: true });
  }
  await seedDocument("calendarWriteState/main", { revision: 0 });
});

// A PNG is generated in Chromium. Geometry, image decoding, cropping and
// time parsing run in the application. Only recognized cell text is stubbed.
async function syntheticPng(page, tables) {
  const data = await page.evaluate(tables => {
    const canvas = document.createElement("canvas");
    canvas.width = 440;
    canvas.height = tables.length * 155 + 20;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "black";
    ctx.font = "14px sans-serif";
    for (const [index, table] of tables.entries()) {
      const top = 30 + index * 155;
      const columns = table.names.length === 2 ? [20, 190, 295, 420] : [20, 190, 267, 342, 420];
      ctx.fillText(table.heading, 20, top - 7);
      for (const y of [top, top + 24, top + 84]) ctx.fillRect(20, y, 401, 1);
      for (const x of columns) {
        const start = [20, 190, 420].includes(x) ? top : top + 24;
        ctx.fillRect(x, start, 1, top + 85 - start);
      }
      ctx.fillText("Date / time", 27, top + 17);
      ctx.fillText("Proctors", 197, top + 17);
      [table.time, ...table.names].forEach((text, i) => ctx.fillText(text, columns[i] + 7, top + 49));
    }
    return canvas.toDataURL("image/png").split(",")[1];
  }, tables);
  return Buffer.from(data, "base64");
}

async function signIn(page, baseURL, role, writes) {
  expect(baseURL).toBe(appOrigin);
  await page.context().route("**/*", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === appOrigin && url.pathname === "/dev-ocr/tesseract.esm.min.js") {
      return route.fulfill({ contentType: "text/javascript", body: `
        export default {
          PSM: { SINGLE_BLOCK: "6", SINGLE_LINE: "7" },
          async createWorker() {
            return {
              async setParameters() {},
              async recognize() {
                const text = window.__lb04Cells.shift();
                if (typeof text !== "string") throw new Error("Unexpected OCR cell");
                return { data: { text, confidence: 99 } };
              },
              async terminate() {},
            };
          },
        };
      ` });
    }
    if ([appOrigin, authOrigin, dbOrigin, apiOrigin].includes(url.origin) ||
        ["about:", "blob:", "data:"].includes(url.protocol)) return route.continue();
    return route.abort();
  });
  page.on("request", request => {
    if (request.url() === createUrl && request.method() === "POST") writes.push(request.postDataJSON());
  });
  await page.goto("/calendar");
  await page.getByLabel("บทบาททดสอบ").selectOption(role);
  await page.getByRole("button", { name: "เข้าสู่ Emulator", exact: true }).click();
  await expect(page.getByRole("heading", { name: "ตารางและการใช้ห้อง", exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "อ่าน staging สำเร็จ" })).toBeVisible({ timeout: 25_000 });
}

const table = (heading, hours, slots) => ({
  heading, hours, time: day + "/" + month + "/" + year + " " + hours.join("-"),
  names: ["Source A", "Source B", "Source C"].slice(0, slots),
});

async function uploadFixture(page, buffer, cellTexts) {
  await page.getByRole("button", { name: "นำเข้าตาราง", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "ตารางสอบ DL · รูปภาพ" }).click();
  await page.evaluate(cells => { window.__lb04Cells = cells; }, cellTexts);
  await dialog.getByLabel("เลือกรูปตารางสอบ DL").setInputFiles({
    name: "lb04-synthetic.png", mimeType: "image/png", buffer,
  });
  return dialog;
}

async function readTable(page, tables, selected = 0) {
  const dialog = await uploadFixture(page, await syntheticPng(page, tables), [tables[selected].time, ...tables[selected].names]);
  const read = dialog.getByRole("button", { name: "อ่านตารางจากภาพ" });
  await read.click();
  if (tables.length > 1) {
    const chooser = dialog.getByLabel("เลือกตารางที่จะอ่านจากภาพ");
    await expect(chooser.getByRole("option")).toHaveText([
      "เลือกตาราง",
      ...tables.map((item, index) => "ตาราง " + (index + 1) + " จากบนลงล่าง · 1 แถว · ผู้คุม " + item.names.length + " ช่อง"),
    ]);
    await expect(read).toBeDisabled();
    await chooser.selectOption(String(selected));
    await read.click();
  }
  await expect(dialog.getByRole("status").filter({ hasText: "อ่านได้ 1 แถวต้นฉบับ · 1 รอบสอบ" })).toBeVisible();
  await expect(dialog.locator("[data-dl-map]")).toHaveCount(tables[selected].names.length);
  await expect(dialog.getByLabel("วันที่", { exact: true })).toHaveValue(date);
  await expect(dialog.getByLabel("เริ่ม", { exact: true })).toHaveValue(tables[selected].hours[0]);
  expect(await page.evaluate(() => window.__lb04Cells)).toEqual([]);
  return dialog;
}

async function matchNames(dialog, count) {
  for (const [index, account] of accounts.slice(0, count).entries()) {
    await dialog.getByLabel("จับคู่ผู้คุมจากภาพ " + (index + 1), { exact: true }).selectOption(account.uid);
  }
}

function confirm(dialog) {
  return dialog.getByRole("checkbox", { name: "ตรวจเทียบภาพ วัน เวลา จำนวนคน และผู้คุมสอบครบแล้ว" }).check();
}

function submit(dialog, count = 1) {
  return dialog.getByRole("button", { name: "เพิ่ม " + count + " รอบสอบ", exact: true });
}

async function save(page, dialog, count = 1) {
  await confirm(dialog);
  const response = page.waitForResponse(result => result.url() === createUrl && result.request().method() === "POST");
  await submit(dialog, count).click();
  const result = await response;
  expect(result.status()).toBe(200);
  expect(await result.json()).toMatchObject({ created: count, skipped: 0, repeated: false });
  await expect(dialog).toBeHidden();
  await expect(page.locator('[data-staging-write-status="committed"]')).toContainText("อ่านกลับจาก staging แล้ว");
}

test("Calendar DL image review, persistence, duplicate/conflict and Staff access", async ({ page, browser, baseURL }) => {
  const writes = [];
  const two = table("Student", ["09:00", "10:00"], 2);
  const three = table("Staff", ["11:00", "12:00"], 3);
  const student = table("Student", ["13:00", "14:00"], 2);
  const staff = table("Staff", ["15:00", "16:00"], 3);
  await signIn(page, baseURL, "admin", writes);

  await test.step("two proctors: block missing names and exam type before the first write", async () => {
    const dialog = await readTable(page, [two]);
    await confirm(dialog);
    await expect(submit(dialog)).toHaveCount(0);
    await expect(dialog.locator("#dl-import-help")).toContainText("ผู้คุม");
    await matchNames(dialog, 2);
    await confirm(dialog);
    await submit(dialog).click();
    await expect(dialog.getByRole("alert")).toHaveText("เลือกประเภทผู้เข้าสอบก่อนบันทึก");
    expect(writes).toHaveLength(0);
    await dialog.getByLabel("ประเภทผู้เข้าสอบ").selectOption("student");
    await save(page, dialog);
  });

  await test.step("legacy three-proctor image and each table of the same mixed image", async () => {
    for (const item of [
      { tables: [three], choice: 0, type: "staff" },
      { tables: [student, staff], choice: 0, type: "student" },
      { tables: [student, staff], choice: 1, type: "staff" },
    ]) {
      const dialog = await readTable(page, item.tables, item.choice);
      await dialog.getByLabel("ประเภทผู้เข้าสอบ").selectOption(item.type);
      await matchNames(dialog, item.tables[item.choice].names.length);
      await save(page, dialog);
    }
    expect(writes).toHaveLength(4);
    const records = (await list("dlExamSchedules")).map(record => record.fields)
      .sort((a, b) => a.startTime.stringValue.localeCompare(b.startTime.stringValue));
    expect(records.map(fields => ({
      date: fields.date.stringValue,
      hours: [fields.startTime.stringValue, fields.endTime.stringValue],
      type: fields.examType.stringValue,
      proctors: fields.proctors.arrayValue.values.map(field => field.stringValue),
      rooms: fields.locations.arrayValue.values.map(field => field.stringValue),
    }))).toEqual([two, three, student, staff].map((item, index) => ({
      date, hours: item.hours, type: index % 2 ? "staff" : "student",
      proctors: accounts.slice(0, item.names.length).map(account => account.uid).sort(),
      rooms: ["ห้อง 406", "ห้อง 407"],
    })));
    expect(JSON.stringify(writes)).not.toMatch(/Source [ABC]|data:image|sourceTime/);
    expect(await list("calendarWriteOperations")).toHaveLength(4);
    expect((await list("calendarWriteState"))[0].fields.revision.integerValue).toBe("4");
  });

  await test.step("block exact duplicate and overlapping rooms without another write", async () => {
    for (const item of [two, table("Student", ["09:30", "10:30"], 2)]) {
      const dialog = await readTable(page, [item]);
      await dialog.getByLabel("ประเภทผู้เข้าสอบ").selectOption("student");
      await matchNames(dialog, 2);
      await confirm(dialog);
      await expect(dialog.locator("#dl-import-help")).toContainText("ห้อง 406 + 407 ซ้ำหรือชน");
      await expect(submit(dialog)).toHaveCount(0);
      await dialog.getByRole("button", { name: "ยกเลิก", exact: true }).click();
      await expect(dialog).toBeHidden();
    }
    expect(writes).toHaveLength(4);
  });

  await test.step("Staff can read, has no enabled write controls and API returns 403", async () => {
    const staffWrites = [];
    const context = await browser.newContext({ baseURL, serviceWorkers: "block" });
    try {
      const staffPage = await context.newPage();
      await signIn(staffPage, baseURL, "staff", staffWrites);
      await expect(staffPage.getByRole("button", { name: "นำเข้าตาราง", exact: true })).toBeDisabled();
      await expect(staffPage.getByRole("button", { name: "เพิ่มตาราง", exact: true })).toBeDisabled();
      expect(staffWrites).toHaveLength(0);
      const { idToken } = await authRequest("signInWithPassword", "staff");
      const response = await localFetch(createUrl, {
        method: "POST", headers: { Authorization: "Bearer " + idToken, "Content-Type": "application/json" },
        body: JSON.stringify(writes[0]),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "permission-denied" });
      expect(await list("dlExamSchedules")).toHaveLength(4);
      expect(await list("calendarWriteOperations")).toHaveLength(4);
      expect((await list("calendarWriteState"))[0].fields.revision.integerValue).toBe("4");
    } finally {
      await context.close();
    }
  });

  await test.step("review and correct the first row of an uneven headerless grid before saving all three", async () => {
    const entries = [
      table("Staff", ["17:00", "18:00"], 2),
      table("Staff", ["18:00", "19:00"], 2),
      table("Staff", ["19:00", "20:00"], 2),
    ];
    const encoded = await page.evaluate(entries => {
      const canvas = document.createElement("canvas");
      canvas.width = 480;
      canvas.height = 260;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "black";
      ctx.font = "14px sans-serif";
      const lines = [32, 112, 152, 192], columns = [20, 220, 350, 460];
      for (const y of lines) ctx.fillRect(20, y, 441, 1);
      for (const x of columns) ctx.fillRect(x, lines[0], 1, lines.at(-1) - lines[0] + 1);
      entries.forEach((entry, row) => [entry.time, ...entry.names].forEach((value, col) =>
        ctx.fillText(value, columns[col] + 8, lines[row] + 20)));
      return canvas.toDataURL("image/png").split(",")[1];
    }, entries);
    const dialog = await uploadFixture(page, Buffer.from(encoded, "base64"), [
      "", entries[1].time, entries[2].time, "", ...entries.flatMap(entry => entry.names),
    ]);
    await dialog.getByRole("button", { name: "อ่านตารางจากภาพ" }).click();
    await expect(dialog.getByRole("status").filter({ hasText: "อ่านได้ 3 แถวต้นฉบับ · 3 รอบสอบ" })).toBeVisible();
    await expect(dialog.getByText("แยกหัวตารางจากแถวแรกไม่ได้ด้วยเส้นตาราง", { exact: false })).toBeVisible();
    const rows = dialog.locator("[data-dl-row]");
    await expect(rows).toHaveCount(3);
    const first = rows.first();
    await expect(first.getByRole("img", { name: "แถววันและเวลาต้นฉบับสำหรับตรวจแก้" })).toBeVisible();
    await expect(first.getByLabel("วันที่", { exact: true })).toHaveValue("");
    await expect(rows.nth(1).getByLabel("เริ่ม", { exact: true })).toHaveValue(entries[1].hours[0]);
    await expect(rows.nth(2).getByLabel("เริ่ม", { exact: true })).toHaveValue(entries[2].hours[0]);
    await dialog.getByLabel("ประเภทผู้เข้าสอบ").selectOption("staff");
    await matchNames(dialog, 2);
    await confirm(dialog);
    await expect(submit(dialog, 3)).toHaveCount(0);
    expect(writes).toHaveLength(4);
    await first.getByLabel("วันที่", { exact: true }).fill(date);
    await first.getByLabel("เริ่ม", { exact: true }).fill(entries[0].hours[0]);
    await first.getByLabel("สิ้นสุด", { exact: true }).fill(entries[0].hours[1]);
    await expect(submit(dialog, 3)).toHaveCount(0);
    await save(page, dialog, 3);

    expect(writes).toHaveLength(5);
    const records = (await list("dlExamSchedules")).map(record => record.fields);
    expect(records).toHaveLength(7);
    const newRecords = records.filter(fields => fields.startTime.stringValue >= "17:00");
    expect(newRecords.map(fields => [fields.startTime.stringValue, fields.endTime.stringValue]).sort())
      .toEqual(entries.map(entry => entry.hours));
    expect(await list("calendarWriteOperations")).toHaveLength(5);
    expect((await list("calendarWriteState"))[0].fields.revision.integerValue).toBe("5");
  });
});

// Run this check in a fresh Emulator session when Chromium is unavailable.
test("Trusted API persists an import and guards against replay, conflict and Staff", async () => {
  const { idToken: admin } = await authRequest("signInWithPassword", "admin");
  const { idToken: staff } = await authRequest("signInWithPassword", "staff");
  const entries = [
    { start: "09:00", end: "10:00", examType: "student", proctors: accounts.slice(0, 2).map(account => account.uid) },
    { start: "11:00", end: "12:00", examType: "staff", proctors: accounts.map(account => account.uid) },
  ].map(entry => ({
    ...entry, kind: "dl", title: "สอบ Digital Literacy", date, rooms: ["406", "407"],
    participants: 75, semester: "2/2569", repeat: "none",
  }));
  const send = (token, events) => localFetch(createUrl, {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ rules: [], events }),
  });

  const denied = await send(staff, entries);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ code: "permission-denied" });
  expect(await list("dlExamSchedules")).toEqual([]);

  const missingType = await send(admin, [{ ...entries[0], examType: "" }]);
  expect(missingType.status).toBe(400);
  const unknownProctor = await send(admin, [{ ...entries[0], proctors: ["lb04-unknown"] }]);
  expect(unknownProctor.status).toBe(400);
  expect(await list("calendarWriteOperations")).toEqual([]);
  expect((await list("calendarWriteState"))[0].fields.revision.integerValue).toBe("0");

  const saved = await send(admin, entries);
  const receipt = await saved.json();
  expect(saved.status, JSON.stringify(receipt)).toBe(200);
  expect(receipt).toMatchObject({ created: 2, skipped: 0, repeated: false });
  const replay = await send(admin, entries);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({
    operationId: receipt.operationId, created: 0, skipped: 2, repeated: true,
  });
  const overlap = await send(admin, [{ ...entries[0], start: "09:30", end: "10:30" }]);
  expect(overlap.status).toBe(400);
  expect(await overlap.json()).toMatchObject({ code: "calendar-write-validation", message: expect.stringContaining("ชน") });

  const records = (await list("dlExamSchedules")).map(record => record.fields)
    .sort((a, b) => a.startTime.stringValue.localeCompare(b.startTime.stringValue));
  expect(records.map(record => ({
    date: record.date.stringValue,
    start: record.startTime.stringValue,
    end: record.endTime.stringValue,
    rooms: record.locations.arrayValue.values.map(room => room.stringValue),
    proctors: record.proctors.arrayValue.values.map(proctor => proctor.stringValue),
    examType: record.examType.stringValue,
    studentCount: Number(record.studentCount.integerValue),
    operationId: record.operationId.stringValue,
  }))).toEqual(entries.map(entry => ({
    date, start: entry.start, end: entry.end, rooms: ["ห้อง 406", "ห้อง 407"],
    proctors: [...entry.proctors].sort(), examType: entry.examType, studentCount: 75,
    operationId: receipt.operationId,
  })));
  expect(await list("calendarWriteOperations")).toHaveLength(1);
  expect((await list("calendarWriteState"))[0].fields.revision.integerValue).toBe("1");
});
