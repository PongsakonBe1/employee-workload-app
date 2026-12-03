# LB-04 · ทดสอบนำเข้าตารางสอบ DL ในเครื่อง

ฐานอ้างอิง `origin/main` คือ `c50da5d8d039ad29e42fe304edc073c1cf3fd6b6` ใช้ checkout ที่มีแพตช์นำเข้าผู้คุมสองช่องและไฟล์ทดสอบ LB-04 แล้ว การทดสอบใช้ Auth และ Firestore Emulator กับโครงการจำลอง `demo-calendar-trusted` ที่สร้างใหม่ต่อการรันหนึ่งครั้ง เว็บและ Calendar API ใช้ loopback ทั้งหมด ใช้เฉพาะบัญชีและภาพสังเคราะห์

## เตรียมเครื่องและตรวจพื้นฐาน

ต้องมี Node.js 24, Java 21 และพื้นที่สำหรับ Firebase Emulator กับ Chromium ติดตั้งเครื่องมือ QA แยกจาก dependencies ของ repo ใน root ของ checkout

```bash
npm ci
QA_TOOLS="$(mktemp -d)"
npm install --prefix "$QA_TOOLS" --no-audit --no-fund @playwright/test@1.65.2 firebase-tools@15.38.0
export NODE_PATH="$QA_TOOLS/node_modules"
npm test
npm run build:production-hosting -- --verify --mobile-tab-scrub
```

คำสั่ง build ต้องใช้ checkout ที่ commit งานแล้ว ผลอยู่ใน `.tools/production-hosting/verify-*` และ manifest ต้องมี `verificationOnly: true`

## เปิด Calendar และทดสอบจนอ่านรายการที่บันทึกกลับ

```bash
"$QA_TOOLS/node_modules/.bin/playwright" install chromium
(
  cd firebase/calendar-emulator
  CI=1 "$QA_TOOLS/node_modules/.bin/firebase" emulators:exec \
    --only auth,firestore --project demo-calendar-trusted --config lb04.firebase.json \
    'node ../../scripts/verify-calendar-lb04.mjs --browser'
)
```

ถ้ามี Chromium ที่เข้ากันได้อยู่แล้ว ให้กำหนด `LB04_CHROMIUM_EXECUTABLE` เป็น absolute path ของ executable และข้ามคำสั่ง install chromium ชุดทดสอบเปิด Chromium sandbox เสมอ

Playwright เปิด `/calendar` และนำเข้า PNG ที่วาดขึ้นในการทดสอบ ตรวจภาพสองช่อง สามช่อง และภาพเดียวที่มีตารางนักศึกษากับบุคลากรโดยเลือกทีละตาราง การถอดข้อความในแต่ละช่องใช้ OCR mock ส่วนการถอด PNG ตรวจเส้นตาราง ครอป และแปลวันเวลาใช้โค้ดจริง ชุดทดสอบยังเปิดภาพแบบไม่มีหัวตารางที่มี 3 แถวสูงไม่เท่ากัน ตรวจแถวแรกจากภาพ แก้วันเวลา ยืนยันใหม่ และอ่านรายการครบทั้งสามกลับจาก Emulator ตรวจว่ากรอกประเภทและจับคู่ชื่อก่อนส่ง ตารางซ้ำและห้องชนหยุดที่ฟอร์ม และ Staff กดปุ่มเขียนไม่ได้

การบันทึกใช้ endpoint จริงของ Calendar API บน loopback ผ่าน Auth และ Firestore Emulator แล้วตรวจข้อมูลที่อ่านกลับ เอกสารสอบ receipt และ revision ใน Emulator ชุดนี้ยังไม่วัดความแม่นยำของโมเดล OCR และใช้เส้นทางพัฒนาแบบ Emulator ของหน้า Calendar

## ตรวจ API และ Firestore เมื่อ Chromium ใช้ไม่ได้

```bash
(
  cd firebase/calendar-emulator
  CI=1 "$QA_TOOLS/node_modules/.bin/firebase" emulators:exec \
    --only auth,firestore --project demo-calendar-trusted --config lb04.firebase.json \
    'node ../../scripts/verify-calendar-lb04.mjs --api'
)
```

ส่ง payload สังเคราะห์เข้า API โดยตรง ตรวจว่าบันทึกสองรอบที่มีผู้คุมสองและสามคนได้ ตรวจซ้ำผ่าน receipt เดิม ตรวจข้อผิดพลาดจากห้องชน ประเภทว่าง และรหัสผู้คุมไม่อยู่ในรายชื่อ รวมถึง Staff ได้ HTTP 403 ตรวจจำนวนรายการ receipt และ revision หลังทุกกลุ่มคำขอ กรณีนี้ยืนยันการบันทึกใน Firestore Emulator ส่วนการคลิกฟอร์มและตัวเลือกตารางอยู่ในชุด `--browser`
