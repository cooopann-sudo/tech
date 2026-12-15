import { onCall, HttpsError } from "firebase-functions/v2/https";
import { db, Timestamp, FieldValue, UserDoc, ShareSettingsDoc, LatestLocationDoc, ActiveSession } from "../lib/db";
import { COL, POLICY, REGION, ENFORCE_APP_CHECK, LOCATION_ENC_KEY } from "../config";
import { wrap, requireActiveUser } from "../lib/guard";
import { checkLocation, requireString, requireStringArray, InputError } from "../lib/validation";
import { evaluateSchedule } from "../lib/schedule";
import { encryptJson, decryptJson } from "../lib/crypto";
import { endSharing, EndReason, loadSchedule, activeGroupIdsOf, activeMemberUids, isActiveMember } from "../lib/sharing";

const base = { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK };

function hasConsent(s: ShareSettingsDoc | undefined): boolean {
  return Boolean(
    s &&
      s.enabled &&
      s.consentVersion === POLICY.CONSENT_VERSION &&
      s.collectionConsentAt &&
      s.useConsentAt &&
      s.provisionConsentAt,
  );
}

async function blockedPairs(uid: string): Promise<Set<string>> {
  const [a, b] = await Promise.all([
    db.collection(COL.blocks).where("blocker", "==", uid).get(),
    db.collection(COL.blocks).where("blocked", "==", uid).get(),
  ]);
  const set = new Set<string>();
  a.docs.forEach((d) => set.add(d.data().blocked));
  b.docs.forEach((d) => set.add(d.data().blocker));
  return set;
}

/**
 * 공유 시작 / 공유 대상 재확인.
 * 입력: groupIds, confirmedRecipients: { [groupId]: publicId[] } — 사용자가 화면에서 확인한 멤버.
 * 서버는 현재 그룹 멤버와 교집합만 수신자로 저장한다 → 이후 새로 들어온 멤버는 재확인 전까지 볼 수 없다.
 */
export const startSharing = onCall(
  base,
  wrap("startSharing", async (req) => {
    const user = await requireActiveUser(req);
    const d = (req.data ?? {}) as Record<string, unknown>;
    const groupIds = requireStringArray(d.groupIds, "groupIds", 20);
    if (groupIds.length === 0) throw new InputError("공유 대상 그룹을 1개 이상 선택해 주세요.");
    const confirmed = (d.confirmedRecipients ?? {}) as Record<string, unknown>;

    const settingsRef = db.collection(COL.shareSettings).doc(user.uid);
    const settings = (await settingsRef.get()).data() as ShareSettingsDoc | undefined;
    if (!hasConsent(settings)) {
      throw new HttpsError("failed-precondition", "위치정보 수집·이용·제공 동의가 필요합니다.", { code: "CONSENT_REQUIRED" });
    }
    const now = Date.now();
    const sched = evaluateSchedule(await loadSchedule(user.uid), now);
    if (!sched.allowed) {
      throw new HttpsError("failed-precondition", "지금은 설정한 공유 가능 시간이 아닙니다.", {
        code: "OUTSIDE_SCHEDULE",
        reason: sched.reason,
      });
    }
    const myGroups = new Set(await activeGroupIdsOf(user.uid));
    const blocked = await blockedPairs(user.uid);
    const recipients: Record<string, string[]> = {};
    for (const gid of groupIds) {
      if (!myGroups.has(gid)) throw new HttpsError("permission-denied", "참여하지 않은 그룹이 포함되어 있습니다.");
      const pubIds = new Set(requireStringArray(confirmed[gid] ?? [], "confirmedRecipients", 500));
      const memberUids = (await activeMemberUids(gid)).filter((u) => u !== user.uid && !blocked.has(u));
      const memberDocs = memberUids.length ? await db.getAll(...memberUids.map((u) => db.collection(COL.users).doc(u))) : [];
      recipients[gid] = memberDocs
        .filter((m) => m.exists && (m.data() as UserDoc).status === "ACTIVE" && pubIds.has((m.data() as UserDoc).publicId))
        .map((m) => m.id);
    }

    const ts = Timestamp.fromMillis(now);
    const result = await db.runTransaction(async (tx) => {
      const cur = ((await tx.get(settingsRef)).data() as ShareSettingsDoc | undefined)?.activeSession ?? null;
      if (cur) {
        // 이미 공유 중: 수신자만 재확인
        tx.update(settingsRef, { "activeSession.recipients": recipients, selectedGroupIds: groupIds });
        tx.set(db.collection(COL.shareSessions).doc(cur.sessionId), { groupIds, recipientsUpdatedAt: ts }, { merge: true });
        return { sessionId: cur.sessionId, restarted: false };
      }
      const sessionRef = db.collection(COL.shareSessions).doc();
      const session: ActiveSession = {
        sessionId: sessionRef.id,
        startedAt: ts,
        recipients,
        lastHeartbeatAt: ts,
        lastStatus: "WAITING_FIRST_FIX",
        lastStatusAt: ts,
      };
      tx.set(sessionRef, { sessionId: sessionRef.id, uid: user.uid, groupIds, status: "ACTIVE", startedAt: ts, endedAt: null, endReason: null });
      tx.update(settingsRef, { activeSession: session, sharingActive: true, selectedGroupIds: groupIds });
      return { sessionId: sessionRef.id, restarted: true };
    });
    return {
      ...result,
      allowedUntil: sched.allowedUntil,
      recipientCount: Object.values(recipients).reduce((n, l) => n + l.length, 0),
      serverNow: now,
    };
  }),
);

const CLIENT_END_REASONS: EndReason[] = ["USER_STOP", "PERMISSION_REVOKED", "LOCATION_OFF"];

export const stopSharing = onCall(
  base,
  wrap("stopSharing", async (req) => {
    // 정지된 사용자도 스스로 중지할 수 있어야 하므로 ACTIVE 검사 대신 인증만 확인
    const uid = req.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "인증이 필요합니다.");
    const reason = CLIENT_END_REASONS.includes(req.data?.reason) ? (req.data.reason as EndReason) : "USER_STOP";
    const ended = await endSharing(uid, reason);
    return { ok: true, ended };
  }),
);

/**
 * 최신 위치 갱신 (명세서 9.4).
 * 입력: { latitude, longitude, accuracyMeters } 또는 { status: "LOW_ACCURACY" | "NO_FIX", accuracyMeters? }
 * 응답의 sharing=false 이면 앱은 Foreground Service 를 종료해야 한다.
 */
export const updateLocation = onCall(
  { ...base, secrets: [LOCATION_ENC_KEY] },
  wrap("updateLocation", async (req) => {
    const uid = req.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "인증이 필요합니다.");
    const userSnap = await db.collection(COL.users).doc(uid).get();
    const user = userSnap.data() as UserDoc | undefined;
    if (!user || user.status !== "ACTIVE") {
      await endSharing(uid, "ADMIN_SUSPEND");
      return { sharing: false, reason: "ACCOUNT_INACTIVE" };
    }
    const settingsRef = db.collection(COL.shareSettings).doc(uid);
    const settings = (await settingsRef.get()).data() as ShareSettingsDoc | undefined;
    const session = settings?.activeSession;
    if (!session) {
      await db.collection(COL.latestLocations).doc(uid).delete();
      return { sharing: false, reason: "NO_SESSION" };
    }
    if (!hasConsent(settings)) {
      await endSharing(uid, "CONSENT_WITHDRAWN");
      return { sharing: false, reason: "CONSENT_REQUIRED" };
    }
    const now = Date.now();
    const sched = evaluateSchedule(await loadSchedule(uid), now);
    if (!sched.allowed) {
      await endSharing(uid, "SCHEDULE_END");
      return { sharing: false, reason: "SCHEDULE_END" };
    }
    // 공유 대상 그룹 중 아직 유효한 그룹이 있는지
    const validGroups: string[] = [];
    for (const gid of Object.keys(session.recipients)) if (await isActiveMember(gid, uid)) validGroups.push(gid);
    if (validGroups.length === 0) {
      await endSharing(uid, "NO_RECIPIENT_GROUP");
      return { sharing: false, reason: "NO_RECIPIENT_GROUP" };
    }

    const nowTs = Timestamp.fromMillis(now);
    const d = (req.data ?? {}) as Record<string, unknown>;
    if (d.status === "LOW_ACCURACY" || d.status === "NO_FIX") {
      await settingsRef.update({
        "activeSession.lastHeartbeatAt": nowTs,
        "activeSession.lastStatus": d.status,
        "activeSession.lastStatusAt": nowTs,
      });
      return { sharing: true, stored: false, status: d.status, allowedUntil: sched.allowedUntil, serverNow: now };
    }

    const check = checkLocation(d, POLICY.MAX_ACCURACY_METERS);
    if (!check.ok) {
      if (check.reason === "LOW_ACCURACY") {
        await settingsRef.update({
          "activeSession.lastHeartbeatAt": nowTs,
          "activeSession.lastStatus": "LOW_ACCURACY",
          "activeSession.lastStatusAt": nowTs,
        });
        return { sharing: true, stored: false, status: "LOW_ACCURACY", allowedUntil: sched.allowedUntil, serverNow: now };
      }
      throw new HttpsError("invalid-argument", "위치 값이 올바르지 않습니다.", { code: check.reason });
    }

    const last = settings?.lastLocationUpdateAt?.toMillis() ?? 0;
    if (now - last < POLICY.MIN_UPDATE_INTERVAL_MS) {
      throw new HttpsError("resource-exhausted", "위치 갱신이 너무 잦습니다.", { code: "TOO_FREQUENT" });
    }

    const { latitude, longitude, accuracyMeters } = check.value;
    const loc: LatestLocationDoc = {
      uid,
      sessionId: session.sessionId,
      enc: encryptJson(LOCATION_ENC_KEY.value(), uid, { latitude, longitude }),
      accuracyMeters,
      updatedAt: nowTs,
      expiresAt: Timestamp.fromMillis(now + POLICY.LOCATION_TTL_MS),
    };
    const batch = db.batch();
    // 사용자별 1건만 유지: 같은 문서를 덮어쓴다. 이력 컬렉션 없음.
    batch.set(db.collection(COL.latestLocations).doc(uid), loc);
    batch.update(settingsRef, {
      lastLocationUpdateAt: nowTs,
      "activeSession.lastHeartbeatAt": nowTs,
      "activeSession.lastStatus": "OK",
      "activeSession.lastStatusAt": nowTs,
    });
    await batch.commit();
    return {
      sharing: true,
      stored: true,
      status: "OK",
      updatedAt: now,
      expiresAt: now + POLICY.LOCATION_TTL_MS,
      allowedUntil: sched.allowedUntil,
      serverNow: now,
    };
  }),
);

/**
 * 그룹 내 최신 위치 조회 (명세서 9.5).
 * 그룹 소속만으로는 반환하지 않는다: 위치 소유자가 요청자를 수신자로 확인한 경우에만 반환.
 */
export const getGroupLocations = onCall(
  { ...base, secrets: [LOCATION_ENC_KEY] },
  wrap("getGroupLocations", async (req) => {
    const me = await requireActiveUser(req);
    const groupId = requireString(req.data?.groupId, "groupId", 128);
    if (!(await isActiveMember(groupId, me.uid))) throw new HttpsError("permission-denied", "그룹 멤버가 아닙니다.");

    const now = Date.now();
    const memberUids = await activeMemberUids(groupId);
    const blocked = await blockedPairs(me.uid);
    const refs = memberUids.flatMap((u) => [
      db.collection(COL.users).doc(u),
      db.collection(COL.shareSettings).doc(u),
      db.collection(COL.latestLocations).doc(u),
    ]);
    const snaps = refs.length ? await db.getAll(...refs) : [];
    const key = LOCATION_ENC_KEY.value();
    const audit = db.batch();
    let auditCount = 0;

    const members = memberUids.map((uid, i) => {
      const u = snaps[i * 3].data() as UserDoc | undefined;
      const s = snaps[i * 3 + 1].data() as ShareSettingsDoc | undefined;
      const l = snaps[i * 3 + 2].data() as LatestLocationDoc | undefined;
      const isMe = uid === me.uid;
      const session = s?.activeSession;
      const permitted =
        u?.status === "ACTIVE" &&
        !!session &&
        !blocked.has(uid) &&
        (isMe || (session.recipients[groupId] ?? []).includes(me.uid));
      let state: "SHARING" | "NOT_SHARING" | "LOW_ACCURACY" | "WAITING" = "NOT_SHARING";
      let location: null | { latitude: number; longitude: number; accuracyMeters: number; updatedAt: number } = null;
      if (permitted && session) {
        state = session.lastStatus === "LOW_ACCURACY" ? "LOW_ACCURACY" : "WAITING";
        // 논리적 만료: expiresAt > serverNow 인 좌표만, 그리고 현재 세션의 좌표만
        if (l && l.sessionId === session.sessionId && l.expiresAt.toMillis() > now) {
          const c = decryptJson<{ latitude: number; longitude: number }>(key, uid, l.enc);
          location = { ...c, accuracyMeters: l.accuracyMeters, updatedAt: l.updatedAt.toMillis() };
          if (state === "WAITING") state = "SHARING";
          if (!isMe) {
            // 제공 사실 확인자료: 좌표 없이, 같은 좌표·같은 수신자는 한 번만 기록
            const eventId = `${uid}_${me.uid}_${l.updatedAt.toMillis()}`;
            audit.set(db.collection(COL.locationProvisionAudit).doc(eventId), {
              eventId,
              ownerUid: uid,
              recipientUid: me.uid,
              groupId,
              providedAt: FieldValue.serverTimestamp(),
              locationUpdatedAt: l.updatedAt,
              purpose: "FRIEND_LOCATION_SHARING",
              noticeMode: s?.notificationBatchConsent ? "BATCH" : "IMMEDIATE",
              batchId: null,
              locationCoordinateStored: false,
            });
            auditCount++;
          }
        }
      }
      return {
        publicId: u?.publicId ?? null,
        displayName: u?.displayName ?? "",
        isMe,
        state,
        location,
      };
    });
    if (auditCount > 0) await audit.commit();
    return {
      groupId,
      serverNow: now,
      members: members.filter((m) => m.publicId),
    };
  }),
);

/** 내 공유 상태 (앱 재시작 시 서비스 상태 동기화용) */
export const getMySharingState = onCall(
  base,
  wrap("getMySharingState", async (req) => {
    const me = await requireActiveUser(req);
    const s = (await db.collection(COL.shareSettings).doc(me.uid).get()).data() as ShareSettingsDoc | undefined;
    const now = Date.now();
    const sched = evaluateSchedule(await loadSchedule(me.uid), now);
    const session = s?.activeSession;
    let pendingNewMembers = 0;
    if (session) {
      for (const [gid, list] of Object.entries(session.recipients)) {
        const members = (await activeMemberUids(gid)).filter((u) => u !== me.uid);
        pendingNewMembers += members.filter((u) => !list.includes(u)).length;
      }
    }
    return {
      sharing: Boolean(session),
      sessionId: session?.sessionId ?? null,
      groupIds: session ? Object.keys(session.recipients) : s?.selectedGroupIds ?? [],
      lastStatus: session?.lastStatus ?? null,
      consentOk: hasConsent(s),
      schedule: sched,
      pendingNewMembers,
      serverNow: now,
    };
  }),
);
