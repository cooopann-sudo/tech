/**
 * 첫 관리자 권한 부여 스크립트 (로컬 1회 실행).
 *
 *   1) Firebase Console > Authentication 에서 이메일/비밀번호 관리자 계정을 만든다.
 *   2) 서비스 계정 키는 저장소 밖에 두고 환경변수로 경로를 지정한다.
 *        GOOGLE_APPLICATION_CREDENTIALS=/안전한/경로/key.json
 *   3) npm run build && npm run set-admin -- admin@example.com
 *
 * 서비스 계정 키 파일을 Git 이나 APK 에 절대 포함하지 않는다.
 */
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

async function main() {
  const email = process.argv[2];
  if (!email) {
    console.error("사용법: npm run set-admin -- <관리자 이메일>");
    process.exit(1);
  }
  initializeApp();
  const auth = getAuth();
  const user = await auth.getUserByEmail(email);
  await auth.setCustomUserClaims(user.uid, { ...(user.customClaims ?? {}), admin: true });
  await getFirestore().collection("adminAudit").add({
    adminUid: "BOOTSTRAP_SCRIPT",
    action: "GRANT_ADMIN",
    targetUid: user.uid,
    metadata: {},
    createdAt: FieldValue.serverTimestamp(),
  });
  console.log(`관리자 권한 부여 완료: ${email}. 관리자 웹에서 다시 로그인하세요.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
