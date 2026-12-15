import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "firebase-functions";
import { db, Timestamp, ShareSettingsDoc, UserDoc } from "../lib/db";
import { COL, POLICY, REGION } from "../config";
import { evaluateSchedule } from "../lib/schedule";
import { endSharing, loadSchedule } from "../lib/sharing";

/**
 * 1분 주기 정리 작업 (명세서 6.3, 9.6)
 *  1) expiresAt <= now 인 최신 좌표 물리 삭제
 *  2) 활성 세션 점검: 계정 비활성·동의 철회·시간표 종료·하트비트 끊김 → 종료 + 좌표 즉시 삭제
 *  3) 세션 없는 잔여 좌표 삭제
 * 결과는 건수만 기록하고 좌표·이름은 기록하지 않는다.
 * Firestore TTL(latestLocations.expiresAt)은 보조 안전장치로만 설정한다.
 */
export async function runCleanup(now = Date.now()) {
  const nowTs = Timestamp.fromMillis(now);
  let expiredDeleted = 0;
  // 1) 만료 좌표
  for (;;) {
    const snap = await db.collection(COL.latestLocations).where("expiresAt", "<=", nowTs).limit(400).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    expiredDeleted += snap.size;
    if (snap.size < 400) break;
  }

  // 2) 활성 세션 점검
  const sessions = await db.collection(COL.shareSettings).where("sharingActive", "==", true).get();
  const ended: Record<string, number> = {};
  const activeUids = new Set<string>();
  for (const doc of sessions.docs) {
    const s = doc.data() as ShareSettingsDoc;
    const uid = doc.id;
    if (!s.activeSession) continue;
    const user = (await db.collection(COL.users).doc(uid).get()).data() as UserDoc | undefined;
    let reason: Parameters<typeof endSharing>[1] | null = null;
    if (!user || user.status !== "ACTIVE") reason = "ADMIN_SUSPEND";
    else if (!s.collectionConsentAt || !s.provisionConsentAt || s.consentVersion !== POLICY.CONSENT_VERSION) {
      reason = "CONSENT_WITHDRAWN";
    } else if (!evaluateSchedule(await loadSchedule(uid), now).allowed) reason = "SCHEDULE_END";
    else if (now - s.activeSession.lastHeartbeatAt.toMillis() > POLICY.SESSION_HEARTBEAT_TIMEOUT_MS) {
      reason = "HEARTBEAT_TIMEOUT";
    }
    if (reason) {
      await endSharing(uid, reason);
      ended[reason] = (ended[reason] ?? 0) + 1;
    } else activeUids.add(uid);
  }

  // 3) 세션 없는 잔여 좌표
  let orphanDeleted = 0;
  const remaining = await db.collection(COL.latestLocations).select("uid").get();
  const batch = db.batch();
  for (const d of remaining.docs) {
    if (!activeUids.has(d.id)) {
      batch.delete(d.ref);
      orphanDeleted++;
    }
  }
  if (orphanDeleted > 0) await batch.commit();

  // 4) 만료된 속도 제한 카운터 정리
  const rl = await db.collection(COL.rateLimits).where("expiresAt", "<=", nowTs).limit(400).get();
  if (!rl.empty) {
    const b = db.batch();
    rl.docs.forEach((d) => b.delete(d.ref));
    await b.commit();
  }

  const result = { expiredDeleted, orphanDeleted, ended, activeSessions: activeUids.size };
  logger.info("location cleanup", result);
  return result;
}

export const cleanupExpiredLocations = onSchedule(
  {
    schedule: "every 1 minutes",
    region: REGION,
    timeZone: POLICY.DEFAULT_TIMEZONE,
    retryCount: 3,
    timeoutSeconds: 50,
  },
  async () => {
    await runCleanup();
  },
);
