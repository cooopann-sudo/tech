// 에뮬레이터 전용 설정 파일 생성 (Git 제외 파일). 운영 비밀값이 아니다.
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const dir = path.join(__dirname, "..");
const envLocal = path.join(dir, ".env.local");
const secretLocal = path.join(dir, ".secret.local");
fs.writeFileSync(envLocal, "ENFORCE_APP_CHECK=false\nADMIN_SESSION_MAX_HOURS=12\nCODE_ATTEMPTS_PER_IP_LIMIT=1000\n");
if (!fs.existsSync(secretLocal)) {
  fs.writeFileSync(
    secretLocal,
    `HASH_PEPPER=${crypto.randomBytes(32).toString("hex")}\nLOCATION_ENC_KEY=${crypto.randomBytes(32).toString("base64")}\n`,
  );
}
console.log("emulator env ready");
