import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { db, auth, Timestamp, FieldValue, UserDoc, AccessMode, GroupDoc, memberDocId, blockDocId, ShareSettingsDoc } from "../lib/db";
import { COL, POLICY, REGION, HASH_PEPPER, ENFORCE_APP_CHECK } from "../config";
import { wrap, requireAuthUid, requireActiveUser, loadUser, consumeRateLimit, clientIp, statusMessage } from "../lib/guard";
import { normalizeDisplayName, normalizePhone, maskPhone, requireString, InputError } from "../lib/validation";
import { hmac, normalizeInviteCode, randomPublicId } from "../lib/crypto";
import { validateWindows, evaluateSchedule } from "../lib/schedule";
import { endSharing, loadSchedule, activeGroupIdsOf, activeMemberUids, isActiveMember, onMemberRemoved } from "../lib/sharing";

const opts = { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK, secrets: [HASH_PEPPER] };

export async function getAccessMode(): Promise<AccessMode> {
  const snap = await db.collection(COL.config).doc("app").get();
  return (snap.data()?.accessMode as AccessMode) ?? "INVITE_CODE";
}

interface CodeDoc {
  groupId: string;
  maxUses: number;
  usedCount: number;
  expiresAt: Timestamp | null;
  status: "ACTIVE" | "REVOKED" | "EXPIRED";
}

/** 초대 코드 시도 속도 제한 (UID·IP 단위). 원문 IP 대신 해시를 키로 사용 */
async function limitCodeAttempts(req: CallableRequest, uid: string) {
  const pepper = HASH_PEPPER.value();
  await consumeRateLimit(`code_uid_${uid}`, POLICY.CODE_ATTEMPTS_PER_UID.limit, POLICY.CODE_ATTEMPTS_PER_UID.windowMs);
  const ipKey = hmac(pepper, "ip", clientIp(req)).slice(0, 32);
  await consumeRateLimit(`code_ip_${ipKey}`, POLICY.CODE_ATTEMPTS_PER_IP.limit, POLICY.CODE_ATTEMPTS_PER_IP.windowMs);
}

function codeError(reason: string): never {
  const map: Record<string, string> = {
    INVALID: "초대 코드가 올바르지 않습니다.",
    EXPIRED: "만료된 초대 코드입니다.",
    EXHAUSTED: "사용 횟수가 초과된 초대 코드입니다.",
    REVOKED: "사용할 수 없는 초대 코드입니다.",
  };
  throw new HttpsError("failed-precondition", map[reason] ?? map.INVALID, { code: `CODE_${reason}` });
}

/** 트랜잭션 안에서 코드 검증 + 사용 횟수 차감. 연결 그룹 ID 반환 */
async function consumeCode(tx: FirebaseFirestore.Transaction, code: string): Promise<string> {
  const ref = db.collection(COL.inviteCodes).doc(hmac(HASH_PEPPER.value(), "invite", code));
  const snap = await tx.get(ref);
  if (!snap.exists) codeError("INVALID");
  const c = snap.data() as CodeDoc;
  if (c.status === "REVOKED") codeError("REVOKED");
  if (c.status !== "ACTIVE") codeError("EXPIRED");
  if (c.expiresAt && c.expiresAt.toMillis() <= Date.now()) codeError("EXPIRED");
  if (c.usedCount >= c.maxUses) codeError("EXHAUSTED");
  const groupSnap = await tx.get(db.collection(COL.groups).doc(c.groupId));
  if (!groupSnap.exists || (groupSnap.data() as GroupDoc).status !== "ACTIVE") codeError("REVOKED");
  tx.update(ref, { usedCount: c.usedCount + 1, lastUsedAt: FieldValue.serverTimestamp() });
  return c.groupId;
}

function addMember(tx: FirebaseFirestore.Transaction, groupId: string, uid: string) {
  tx.set(db.collection(COL.groupMembers).doc(memberDocId(groupId, uid)), {
    groupId,
    uid,
    role: "MEMBER",
    joinedAt: FieldValue.serverTimestamp(),
    status: "ACTIVE",
  });
}

/** 가입 공통 처리. code 가 있으면 코드 검증 */
async function register(req: CallableRequest, withCode: boolean) {
  const uid = requireAuthUid(req);
  if (req.auth?.token?.firebase?.sign_in_provider !== "anonymous") {
    throw new HttpsError("permission-denied", "앱에서만 가입할 수 있습니다.");
  }
  const data = (req.data ?? {}) as Record<string, unknown>;
  const displayName = normalizeDisplayName(data.displayName);
  const phone = normalizePhone(data.phone);
  if (data.ageConfirmed14 !== true) throw new InputError("만 14세 이상만 가입할 수 있습니다.");

  const mode = await getAccessMode();
  if (withCode && mode === "MANUAL_APPROVAL") {
    throw new HttpsError("failed-precondition", "현재 초대 코드 가입을 받지 않습니다. 승인 요청을 이용해 주세요.");
  }
  if (!withCode && mode !== "MANUAL_APPROVAL") {
    throw new HttpsError("failed-precondition", "초대 코드가 필요합니다.");
  }
  let code: string | null = null;
  if (withCode) {
    await limitCodeAttempts(req, uid);
    code = normalizeInviteCode(data.code, POLICY.INVITE_CODE_LENGTH);
    if (!code) codeError("INVALID");
  }

  const pepper = HASH_PEPPER.value();
  const phoneHash = hmac(pepper, "phone", phone);
  const userRef = db.collection(COL.users).doc(uid);
  const phoneRef = db.collection(COL.phoneIndex).doc(phoneHash);

  const status = await db.runTransaction(async (tx) => {
    const [userSnap, phoneSnap] = await Promise.all([tx.get(userRef), tx.get(phoneRef)]);
    if (userSnap.exists) {
      const u = userSnap.data() as UserDoc;
      if (u.status !== "REJECTED") throw new HttpsError("already-exists", "이미 가입 절차를 진행한 기기입니다.");
    }
    if (phoneSnap.exists && phoneSnap.data()!.uid !== uid) {
      throw new HttpsError(
        "already-exists",
        "이미 등록된 연락처입니다. 기기를 바꾸셨다면 관리자에게 재승인을 요청해 주세요.",
        { code: "PHONE_EXISTS" },
      );
    }
    let groupId: string | null = null;
    if (code) groupId = await consumeCode(tx, code);

    const newStatus: UserDoc["status"] = mode === "INVITE_CODE" ? "ACTIVE" : "PENDING";
    const now = Timestamp.now();
    const user: UserDoc = {
      uid,
      publicId: randomPublicId(),
      displayName,
      phoneHash,
      phoneMasked: maskPhone(phone),
      status: newStatus,
      createdAt: now,
      approvedAt: newStatus === "ACTIVE" ? now : null,
      approvedBy: newStatus === "ACTIVE" ? "INVITE_CODE" : null,
      lastLoginAt: now,
      pendingGroupId: newStatus === "PENDING" ? groupId : null,
      deviceBindingId: typeof data.deviceBindingId === "string" ? data.deviceBindingId.slice(0, 64) : null,
      ageConfirmed14: true,
    };
    tx.set(userRef, user);
    tx.set(phoneRef, { uid, createdAt: now });
    if (newStatus === "ACTIVE" && groupId) addMember(tx, groupId, uid);
    return newStatus;
  });
  return { status, message: status === "ACTIVE" ? "가입이 완료되었습니다." : "관리자 승인을 기다리고 있습니다." };
}

export const registerWithCode = onCall(opts, wrap("registerWithCode", (req) => register(req, true)));
export const requestApproval = onCall(opts, wrap("requestApproval", (req) => register(req, false)));

/** 이미 가입된 사용자가 다른 그룹 초대 코드로 그룹 참여 */
export const joinGroupWithCode = onCall(
  opts,
  wrap("joinGroupWithCode", async (req) => {
    const user = await requireActiveUser(req);
    await limitCodeAttempts(req, user.uid);
    const code = normalizeInviteCode(req.data?.code, POLICY.INVITE_CODE_LENGTH);
    if (!code) codeError("INVALID");
    const groupId = await db.runTransaction(async (tx) => {
      const gid = await consumeCode(tx, code);
      const m = await tx.get(db.collection(COL.groupMembers).doc(memberDocId(gid, user.uid)));
      if (m.exists && m.data()!.status === "ACTIVE") throw new HttpsError("already-exists", "이미 참여한 그룹입니다.");
      if (m.exists && m.data()!.status === "BLOCKED") throw new HttpsError("permission-denied", "참여할 수 없는 그룹입니다.");
      addMember(tx, gid, user.uid);
      return gid;
    });
    return { groupId };
  }),
);

export const getMyStatus = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  wrap("getMyStatus", async (req) => {
    const uid = requireAuthUid(req);
    const user = await loadUser(uid);
    const accessMode = await getAccessMode();
    if (!user) return { registered: false, accessMode, consentVersion: POLICY.CONSENT_VERSION };
    await db.collection(COL.users).doc(uid).update({ lastLoginAt: FieldValue.serverTimestamp() });
    const settings = (await db.collection(COL.shareSettings).doc(uid).get()).data() as ShareSettingsDoc | undefined;
    return {
      registered: true,
      accessMode,
      status: user.status,
      statusMessage: user.status === "ACTIVE" ? null : statusMessage(user.status),
      displayName: user.displayName,
      publicId: user.publicId,
      consentVersion: POLICY.CONSENT_VERSION,
      consent: settings?.consentVersion
        ? {
            version: settings.consentVersion,
            collectionConsentAt: settings.collectionConsentAt?.toMillis() ?? null,
            useConsentAt: settings.useConsentAt?.toMillis() ?? null,
            provisionConsentAt: settings.provisionConsentAt?.toMillis() ?? null,
            notificationBatchConsent: settings.notificationBatchConsent ?? false,
          }
        : null,
      sharing: Boolean(settings?.activeSession),
      serverNow: Date.now(),
    };
  }),
);

/** 위치정보 수집·이용·제3자 제공 동의 — 항목별로 따로 받는다 (명세서 12.2) */
export const acceptLocationConsent = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  wrap("acceptLocationConsent", async (req) => {
    const user = await requireActiveUser(req);
    const d = (req.data ?? {}) as Record<string, unknown>;
    if (d.version !== POLICY.CONSENT_VERSION) {
      throw new HttpsError("failed-precondition", "동의 문안이 변경되었습니다. 앱을 업데이트해 주세요.", { code: "CONSENT_OUTDATED" });
    }
    if (d.collection !== true || d.use !== true || d.provision !== true) {
      throw new InputError("위치 공유를 위해 수집·이용·제공 동의가 각각 필요합니다.");
    }
    const now = Timestamp.now();
    await db.collection(COL.shareSettings).doc(user.uid).set(
      {
        uid: user.uid,
        consentVersion: POLICY.CONSENT_VERSION,
        collectionConsentAt: now,
        useConsentAt: now,
        provisionConsentAt: now,
        notificationBatchConsent: d.batchNotice === true,
        notificationBatchRule: d.batchNotice === true ? "LEGAL_REVIEW_PENDING" : null,
        enabled: true,
      },
      { merge: true },
    );
    return { ok: true };
  }),
);

export const withdrawLocationConsent = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  wrap("withdrawLocationConsent", async (req) => {
    const uid = requireAuthUid(req);
    await endSharing(uid, "CONSENT_WITHDRAWN");
    await db.collection(COL.shareSettings).doc(uid).set(
      {
        consentVersion: null,
        collectionConsentAt: null,
        useConsentAt: null,
        provisionConsentAt: null,
        notificationBatchConsent: false,
        notificationBatchRule: null,
        enabled: false,
        consentWithdrawnAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    return { ok: true };
  }),
);

export const getShareSchedule = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  wrap("getShareSchedule", async (req) => {
    const user = await requireActiveUser(req);
    const schedule = await loadSchedule(user.uid);
    const now = Date.now();
    return {
      schedule: schedule ?? { timezone: POLICY.DEFAULT_TIMEZONE, enabled: true, weeklyWindows: [], pausedUntil: null },
      status: evaluateSchedule(schedule, now),
      serverNow: now,
    };
  }),
);

export const setShareSchedule = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  wrap("setShareSchedule", async (req) => {
    const user = await requireActiveUser(req);
    const d = (req.data ?? {}) as Record<string, unknown>;
    const windows = validateWindows(d.weeklyWindows);
    const pausedUntilMs = d.pausedUntil == null ? null : Number(d.pausedUntil);
    if (pausedUntilMs !== null && (!Number.isFinite(pausedUntilMs) || pausedUntilMs > Date.now() + 90 * 86400_000)) {
      throw new InputError("임시 공유 불가 기간이 올바르지 않습니다.");
    }
    const schedule = {
      uid: user.uid,
      timezone: POLICY.DEFAULT_TIMEZONE,
      enabled: d.enabled !== false,
      weeklyWindows: windows,
      pausedUntil: pausedUntilMs ? Timestamp.fromMillis(pausedUntilMs) : null,
      updatedAt: FieldValue.serverTimestamp(),
    };
    await db.collection(COL.shareSchedules).doc(user.uid).set(schedule);
    const now = Date.now();
    const status = evaluateSchedule(
      { timezone: schedule.timezone, enabled: schedule.enabled, weeklyWindows: windows, pausedUntil: pausedUntilMs },
      now,
    );
    // 시간표 변경으로 현재 공유가 허용되지 않게 되면 즉시 종료
    let ended = false;
    if (!status.allowed) ended = await endSharing(user.uid, "SCHEDULE_END");
    return { status, ended, serverNow: now };
  }),
);

/** 내 그룹 목록 + 멤버 목록 (UID·연락처는 노출하지 않음) */
export const getMyGroups = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  wrap("getMyGroups", async (req) => {
    const user = await requireActiveUser(req);
    const groupIds = await activeGroupIdsOf(user.uid);
    const settings = (await db.collection(COL.shareSettings).doc(user.uid).get()).data() as ShareSettingsDoc | undefined;
    const groups = [];
    for (const gid of groupIds) {
      const g = (await db.collection(COL.groups).doc(gid).get()).data() as GroupDoc;
      const memberUids = await activeMemberUids(gid);
      const users = memberUids.length ? await db.getAll(...memberUids.map((u) => db.collection(COL.users).doc(u))) : [];
      const memberSettings = memberUids.length
        ? await db.getAll(...memberUids.map((u) => db.collection(COL.shareSettings).doc(u)))
        : [];
      const myRecipients = settings?.activeSession?.recipients?.[gid] ?? null;
      const members = users
        .map((u, i) => ({ u, ms: memberSettings[i]?.data() as ShareSettingsDoc | undefined }))
        .filter(({ u }) => u.exists && (u.data() as UserDoc).status === "ACTIVE")
        .map(({ u, ms }) => {
          const ud = u.data() as UserDoc;
          const theySharesToMe = Boolean(ms?.activeSession?.recipients?.[gid]?.includes(user.uid));
          return {
            publicId: ud.publicId,
            displayName: ud.displayName,
            isMe: ud.uid === user.uid,
            sharingToMe: ud.uid === user.uid ? false : theySharesToMe,
            /** 내가 공유 중일 때 이 멤버가 내 위치를 볼 수 있는지 (새 멤버는 재확인 전까지 false) */
            canSeeMe: myRecipients ? myRecipients.includes(ud.uid) : false,
          };
        });
      groups.push({ groupId: gid, groupName: g.groupName, memberCount: members.length, members });
    }
    return { groups, selectedGroupIds: settings?.selectedGroupIds ?? [] };
  }),
);

export const leaveGroup = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  wrap("leaveGroup", async (req) => {
    const user = await requireActiveUser(req);
    const groupId = requireString(req.data?.groupId, "groupId", 128);
    if (!(await isActiveMember(groupId, user.uid))) throw new HttpsError("not-found", "참여 중인 그룹이 아닙니다.");
    await db.collection(COL.groupMembers).doc(memberDocId(groupId, user.uid)).update({
      status: "LEFT",
      leftAt: FieldValue.serverTimestamp(),
    });
    await onMemberRemoved(groupId, user.uid);
    return { ok: true };
  }),
);

/** 차단: 서로의 위치를 볼 수 없게 한다 (조회 시 양방향 검사) */
export const blockMember = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  wrap("blockMember", async (req) => {
    const user = await requireActiveUser(req);
    const publicId = requireString(req.data?.publicId, "publicId", 64);
    const target = await db.collection(COL.users).where("publicId", "==", publicId).limit(1).get();
    if (target.empty) throw new HttpsError("not-found", "사용자를 찾을 수 없습니다.");
    const targetUid = target.docs[0].id;
    if (targetUid === user.uid) throw new InputError("자기 자신은 차단할 수 없습니다.");
    const block = req.data?.block !== false;
    const ref = db.collection(COL.blocks).doc(blockDocId(user.uid, targetUid));
    if (block) await ref.set({ blocker: user.uid, blocked: targetUid, createdAt: FieldValue.serverTimestamp() });
    else await ref.delete();
    return { ok: true, blocked: block };
  }),
);

/** 내 위치가 누구에게 언제 제공되었는지 (좌표 없음) */
export const getMyProvisionHistory = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  wrap("getMyProvisionHistory", async (req) => {
    const user = await requireActiveUser(req);
    const q = await db
      .collection(COL.locationProvisionAudit)
      .where("ownerUid", "==", user.uid)
      .orderBy("providedAt", "desc")
      .limit(100)
      .get();
    const recipientUids = [...new Set(q.docs.map((d) => d.data().recipientUid as string))];
    const names = new Map<string, string>();
    if (recipientUids.length) {
      const us = await db.getAll(...recipientUids.map((u) => db.collection(COL.users).doc(u)));
      us.forEach((u) => names.set(u.id, u.exists ? (u.data() as UserDoc).displayName ?? "(탈퇴)" : "(탈퇴)"));
    }
    return {
      items: q.docs.map((d) => {
        const a = d.data();
        return {
          recipientName: names.get(a.recipientUid) ?? "(알 수 없음)",
          groupId: a.groupId,
          providedAt: (a.providedAt as Timestamp).toMillis(),
          purpose: a.purpose,
        };
      }),
    };
  }),
);

/**
 * 계정 삭제 (앱 내부). 위치 공유 종료 → 좌표 삭제 → 그룹·설정·프로필 삭제 → 인증 계정 삭제.
 * 법정 보관 대상 기록(위치 제공 사실 확인자료, 좌표 없음)은 별도 보관 정책에 따른다.
 */
export async function deleteAccountData(uid: string, by: string): Promise<void> {
  await endSharing(uid, "ACCOUNT_DELETED");
  const user = await loadUser(uid);
  const memberships = await db.collection(COL.groupMembers).where("uid", "==", uid).get();
  for (const m of memberships.docs) {
    if (m.data().status === "ACTIVE") await onMemberRemoved(m.data().groupId, uid);
  }
  const blocks1 = await db.collection(COL.blocks).where("blocker", "==", uid).get();
  const blocks2 = await db.collection(COL.blocks).where("blocked", "==", uid).get();
  const batch = db.batch();
  memberships.docs.forEach((d) => batch.delete(d.ref));
  blocks1.docs.forEach((d) => batch.delete(d.ref));
  blocks2.docs.forEach((d) => batch.delete(d.ref));
  batch.delete(db.collection(COL.shareSchedules).doc(uid));
  batch.delete(db.collection(COL.shareSettings).doc(uid));
  batch.delete(db.collection(COL.latestLocations).doc(uid));
  if (user?.phoneHash) batch.delete(db.collection(COL.phoneIndex).doc(user.phoneHash));
  // 이름·연락처 등 개인정보 제거, 삭제 사실만 최소 보관
  batch.set(db.collection(COL.users).doc(uid), {
    uid,
    status: "DELETED",
    deletedAt: FieldValue.serverTimestamp(),
    deletedBy: by,
  });
  await batch.commit();
  try {
    await auth.deleteUser(uid);
  } catch {
    // 이미 삭제된 경우 무시
  }
}

export const deleteMyAccount = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  wrap("deleteMyAccount", async (req) => {
    const uid = requireAuthUid(req);
    if (req.data?.confirm !== true) throw new InputError("삭제 확인이 필요합니다.");
    await deleteAccountData(uid, "SELF");
    return { ok: true, message: "계정과 위치 정보가 삭제되었습니다." };
  }),
);
