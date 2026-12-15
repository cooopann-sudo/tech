import { logger } from "firebase-functions";
import { db, Timestamp, FieldValue, ShareSettingsDoc, GroupMemberDoc, memberDocId } from "./db";
import { COL } from "../config";
import { ShareSchedule } from "./schedule";

export type EndReason =
  | "USER_STOP"
  | "SCHEDULE_END"
  | "PERMISSION_REVOKED"
  | "LOCATION_OFF"
  | "ADMIN_SUSPEND"
  | "GROUP_LEFT"
  | "CONSENT_WITHDRAWN"
  | "ACCOUNT_DELETED"
  | "HEARTBEAT_TIMEOUT"
  | "NO_RECIPIENT_GROUP";

/**
 * 공유 종료: 세션 종료 기록 + 최신 좌표 즉시 삭제.
 * 10분을 기다리지 않는다 (명세서 4.3, 6.2).
 */
export async function endSharing(uid: string, reason: EndReason): Promise<boolean> {
  const settingsRef = db.collection(COL.shareSettings).doc(uid);
  const locRef = db.collection(COL.latestLocations).doc(uid);
  const ended = await db.runTransaction(async (tx) => {
    const snap = await tx.get(settingsRef);
    const s = snap.data() as ShareSettingsDoc | undefined;
    const session = s?.activeSession;
    tx.delete(locRef);
    if (!session) return false;
    tx.update(settingsRef, { activeSession: null, sharingActive: false });
    tx.set(
      db.collection(COL.shareSessions).doc(session.sessionId),
      {
        status: reason === "HEARTBEAT_TIMEOUT" ? "EXPIRED" : "ENDED",
        endedAt: FieldValue.serverTimestamp(),
        endReason: reason,
      },
      { merge: true },
    );
    return true;
  });
  // 좌표는 로그에 남기지 않는다
  if (ended) logger.info("sharing ended", { reason });
  return ended;
}

export async function loadSchedule(uid: string): Promise<ShareSchedule | null> {
  const snap = await db.collection(COL.shareSchedules).doc(uid).get();
  if (!snap.exists) return null;
  const d = snap.data()!;
  return {
    timezone: d.timezone,
    enabled: d.enabled,
    weeklyWindows: d.weeklyWindows ?? [],
    pausedUntil: d.pausedUntil ? (d.pausedUntil as Timestamp).toMillis() : null,
  };
}

/** uid 가 현재 ACTIVE 멤버인 그룹 ID 목록 (그룹 자체도 ACTIVE 여야 함) */
export async function activeGroupIdsOf(uid: string): Promise<string[]> {
  const q = await db.collection(COL.groupMembers).where("uid", "==", uid).where("status", "==", "ACTIVE").get();
  const ids = q.docs.map((d) => (d.data() as GroupMemberDoc).groupId);
  if (ids.length === 0) return [];
  const groups = await db.getAll(...ids.map((id) => db.collection(COL.groups).doc(id)));
  return groups.filter((g) => g.exists && g.data()!.status === "ACTIVE").map((g) => g.id);
}

export async function activeMemberUids(groupId: string): Promise<string[]> {
  const q = await db.collection(COL.groupMembers).where("groupId", "==", groupId).where("status", "==", "ACTIVE").get();
  return q.docs.map((d) => (d.data() as GroupMemberDoc).uid);
}

export async function isActiveMember(groupId: string, uid: string): Promise<boolean> {
  const [m, g] = await db.getAll(
    db.collection(COL.groupMembers).doc(memberDocId(groupId, uid)),
    db.collection(COL.groups).doc(groupId),
  );
  return m.exists && m.data()!.status === "ACTIVE" && g.exists && g.data()!.status === "ACTIVE";
}

/**
 * 그룹에서 빠진 사용자를 정리:
 *  - 그 사용자가 해당 그룹에 공유 중이면 그 그룹을 공유 대상에서 제거 (대상 그룹이 없으면 공유 종료)
 *  - 다른 사람 세션의 수신자 목록에서도 제거 (조회 시점에도 멤버십을 재검증하므로 이중 안전장치)
 */
export async function onMemberRemoved(groupId: string, uid: string): Promise<void> {
  const settingsRef = db.collection(COL.shareSettings).doc(uid);
  let shouldEnd = false;
  await db.runTransaction(async (tx) => {
    const s = (await tx.get(settingsRef)).data() as ShareSettingsDoc | undefined;
    if (!s) return;
    const selected = (s.selectedGroupIds ?? []).filter((g) => g !== groupId);
    const update: Record<string, unknown> = { selectedGroupIds: selected };
    if (s.activeSession && s.activeSession.recipients[groupId]) {
      const recipients = { ...s.activeSession.recipients };
      delete recipients[groupId];
      if (Object.keys(recipients).length === 0) shouldEnd = true;
      else update["activeSession.recipients"] = recipients;
    }
    tx.update(settingsRef, update);
  });
  if (shouldEnd) await endSharing(uid, "NO_RECIPIENT_GROUP");

  const others = await db.collection(COL.shareSettings).where("sharingActive", "==", true).get();
  const batch = db.batch();
  let n = 0;
  for (const doc of others.docs) {
    const s = doc.data() as ShareSettingsDoc;
    const list = s.activeSession?.recipients?.[groupId];
    if (list && list.includes(uid)) {
      batch.update(doc.ref, { [`activeSession.recipients.${groupId}`]: list.filter((u) => u !== uid) });
      n++;
    }
  }
  if (n > 0) await batch.commit();
}
