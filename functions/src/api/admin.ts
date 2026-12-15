import { onCall, HttpsError } from "firebase-functions/v2/https";
import { db, auth, Timestamp, FieldValue, UserDoc, GroupDoc, AccessMode, memberDocId } from "../lib/db";
import { COL, POLICY, REGION, HASH_PEPPER } from "../config";
import { wrap, requireAdmin } from "../lib/guard";
import { requireString, InputError, normalizeDisplayName } from "../lib/validation";
import { generateInviteCode, formatInviteCode, hmac } from "../lib/crypto";
import { endSharing, onMemberRemoved } from "../lib/sharing";
import { deleteAccountData } from "./user";

/**
 * 관리자 API. 관리자 웹은 이메일 로그인 계정 + Custom Claim(admin=true) 로만 호출 가능.
 * 관리자 API 어디에서도 위치 좌표를 반환하지 않는다 (명세서 3.3, 11).
 * 관리자 웹은 App Check 를 붙이기 어려울 수 있어 enforceAppCheck 대신 관리자 인증·세션 만료로 보호한다.
 */
const opts = { region: REGION };

async function audit(adminUid: string, action: string, targetUid: string | null, metadata: Record<string, unknown> = {}) {
  await db.collection(COL.adminAudit).add({
    adminUid,
    action,
    targetUid,
    metadata,
    createdAt: FieldValue.serverTimestamp(),
  });
}

function userView(u: UserDoc, sharing: boolean, consentAt: number | null, groups: string[]) {
  return {
    uid: u.uid,
    displayName: u.displayName ?? null,
    phoneMasked: u.phoneMasked ?? null,
    status: u.status,
    createdAt: u.createdAt?.toMillis?.() ?? null,
    approvedAt: u.approvedAt?.toMillis?.() ?? null,
    lastLoginAt: u.lastLoginAt?.toMillis?.() ?? null,
    pendingGroupId: u.pendingGroupId ?? null,
    groups,
    sharing,
    locationConsentAt: consentAt,
  };
}

export const adminGetDashboard = onCall(
  opts,
  wrap("adminGetDashboard", async (req) => {
    requireAdmin(req);
    const users = db.collection(COL.users);
    const count = async (q: FirebaseFirestore.Query) => (await q.count().get()).data().count;
    const [total, pending, active, suspended, codes, sharing] = await Promise.all([
      count(users.where("status", "in", ["PENDING", "ACTIVE", "SUSPENDED", "REJECTED", "WITHDRAWN"])),
      count(users.where("status", "==", "PENDING")),
      count(users.where("status", "==", "ACTIVE")),
      count(users.where("status", "==", "SUSPENDED")),
      count(db.collection(COL.inviteCodes).where("status", "==", "ACTIVE")),
      count(db.collection(COL.shareSettings).where("sharingActive", "==", true)),
    ]);
    const cfg = (await db.collection(COL.config).doc("app").get()).data();
    return {
      totalUsers: total,
      pendingUsers: pending,
      activeUsers: active,
      suspendedUsers: suspended,
      activeInviteCodes: codes,
      sharingUsers: sharing,
      accessMode: (cfg?.accessMode as AccessMode) ?? "INVITE_CODE",
    };
  }),
);

export const adminListUsers = onCall(
  opts,
  wrap("adminListUsers", async (req) => {
    requireAdmin(req);
    const status = req.data?.status as string | undefined;
    let q: FirebaseFirestore.Query = db.collection(COL.users);
    if (status) q = q.where("status", "==", status);
    const snap = await q.orderBy("createdAt", "desc").limit(200).get();
    const users = snap.docs.map((d) => d.data() as UserDoc).filter((u) => u.status !== "DELETED");
    const out = [];
    for (const u of users) {
      const [settings, memberships] = await Promise.all([
        db.collection(COL.shareSettings).doc(u.uid).get(),
        db.collection(COL.groupMembers).where("uid", "==", u.uid).where("status", "==", "ACTIVE").get(),
      ]);
      const s = settings.data();
      out.push(
        userView(
          u,
          Boolean(s?.activeSession),
          s?.provisionConsentAt ? (s.provisionConsentAt as Timestamp).toMillis() : null,
          memberships.docs.map((m) => m.data().groupId),
        ),
      );
    }
    return { users: out };
  }),
);

export const adminApproveUser = onCall(
  opts,
  wrap("adminApproveUser", async (req) => {
    const adminUid = requireAdmin(req);
    const uid = requireString(req.data?.uid, "uid", 128);
    const groupIdInput = req.data?.groupId as string | undefined;
    await db.runTransaction(async (tx) => {
      const ref = db.collection(COL.users).doc(uid);
      const u = (await tx.get(ref)).data() as UserDoc | undefined;
      if (!u || u.status !== "PENDING") throw new HttpsError("failed-precondition", "승인 대기 사용자가 아닙니다.");
      const groupId = groupIdInput || u.pendingGroupId;
      if (!groupId) throw new InputError("연결할 그룹을 지정해 주세요.");
      const g = await tx.get(db.collection(COL.groups).doc(groupId));
      if (!g.exists || (g.data() as GroupDoc).status !== "ACTIVE") throw new InputError("유효한 그룹이 아닙니다.");
      tx.update(ref, { status: "ACTIVE", approvedAt: FieldValue.serverTimestamp(), approvedBy: adminUid, pendingGroupId: null });
      tx.set(db.collection(COL.groupMembers).doc(memberDocId(groupId, uid)), {
        groupId,
        uid,
        role: "MEMBER",
        joinedAt: FieldValue.serverTimestamp(),
        status: "ACTIVE",
      });
    });
    await audit(adminUid, "APPROVE_USER", uid, { groupId: groupIdInput ?? null });
    return { ok: true };
  }),
);

export const adminRejectUser = onCall(
  opts,
  wrap("adminRejectUser", async (req) => {
    const adminUid = requireAdmin(req);
    const uid = requireString(req.data?.uid, "uid", 128);
    const ref = db.collection(COL.users).doc(uid);
    const u = (await ref.get()).data() as UserDoc | undefined;
    if (!u || u.status !== "PENDING") throw new HttpsError("failed-precondition", "승인 대기 사용자가 아닙니다.");
    await ref.update({ status: "REJECTED", rejectedAt: FieldValue.serverTimestamp(), rejectedBy: adminUid });
    // 거절된 연락처는 재신청할 수 있도록 연락처 색인 해제
    if (u.phoneHash) await db.collection(COL.phoneIndex).doc(u.phoneHash).delete();
    await audit(adminUid, "REJECT_USER", uid);
    return { ok: true };
  }),
);

export const adminSuspendUser = onCall(
  opts,
  wrap("adminSuspendUser", async (req) => {
    const adminUid = requireAdmin(req);
    const uid = requireString(req.data?.uid, "uid", 128);
    const suspend = req.data?.suspend !== false;
    const ref = db.collection(COL.users).doc(uid);
    const u = (await ref.get()).data() as UserDoc | undefined;
    if (!u) throw new HttpsError("not-found", "사용자를 찾을 수 없습니다.");
    if (suspend) {
      if (u.status !== "ACTIVE") throw new HttpsError("failed-precondition", "정상 이용 중인 사용자만 정지할 수 있습니다.");
      await ref.update({ status: "SUSPENDED", suspendedAt: FieldValue.serverTimestamp() });
      await endSharing(uid, "ADMIN_SUSPEND"); // 좌표 즉시 삭제
      await audit(adminUid, "SUSPEND_USER", uid);
    } else {
      if (u.status !== "SUSPENDED") throw new HttpsError("failed-precondition", "정지된 사용자가 아닙니다.");
      await ref.update({ status: "ACTIVE", suspendedAt: null });
      await audit(adminUid, "UNSUSPEND_USER", uid);
    }
    return { ok: true };
  }),
);

/** 사용자 삭제 (삭제 요청 처리·기기 변경으로 인한 기존 계정 정리) */
export const adminDeleteUser = onCall(
  opts,
  wrap("adminDeleteUser", async (req) => {
    const adminUid = requireAdmin(req);
    const uid = requireString(req.data?.uid, "uid", 128);
    await deleteAccountData(uid, `ADMIN:${adminUid}`);
    await audit(adminUid, "DELETE_USER", uid);
    return { ok: true };
  }),
);

export const adminListGroups = onCall(
  opts,
  wrap("adminListGroups", async (req) => {
    requireAdmin(req);
    const snap = await db.collection(COL.groups).orderBy("createdAt", "desc").limit(200).get();
    const groups = [];
    for (const d of snap.docs) {
      const g = d.data() as GroupDoc;
      const members = await db.collection(COL.groupMembers).where("groupId", "==", g.groupId).where("status", "==", "ACTIVE").get();
      const uids = members.docs.map((m) => m.data().uid as string);
      const us = uids.length ? await db.getAll(...uids.map((u) => db.collection(COL.users).doc(u))) : [];
      groups.push({
        groupId: g.groupId,
        groupName: g.groupName,
        status: g.status,
        createdAt: g.createdAt?.toMillis() ?? null,
        members: us.filter((u) => u.exists).map((u) => ({ uid: u.id, displayName: (u.data() as UserDoc).displayName })),
      });
    }
    return { groups };
  }),
);

export const adminCreateGroup = onCall(
  opts,
  wrap("adminCreateGroup", async (req) => {
    const adminUid = requireAdmin(req);
    const groupName = normalizeDisplayName(req.data?.groupName);
    const ref = db.collection(COL.groups).doc();
    await ref.set({ groupId: ref.id, groupName, status: "ACTIVE", createdAt: FieldValue.serverTimestamp(), createdBy: adminUid });
    await audit(adminUid, "CREATE_GROUP", null, { groupId: ref.id });
    return { groupId: ref.id };
  }),
);

export const adminSetGroupStatus = onCall(
  opts,
  wrap("adminSetGroupStatus", async (req) => {
    const adminUid = requireAdmin(req);
    const groupId = requireString(req.data?.groupId, "groupId", 128);
    const disabled = req.data?.disabled === true;
    await db.collection(COL.groups).doc(groupId).update({ status: disabled ? "DISABLED" : "ACTIVE" });
    if (disabled) {
      const members = await db.collection(COL.groupMembers).where("groupId", "==", groupId).where("status", "==", "ACTIVE").get();
      for (const m of members.docs) await onMemberRemoved(groupId, m.data().uid);
    }
    await audit(adminUid, disabled ? "DISABLE_GROUP" : "ENABLE_GROUP", null, { groupId });
    return { ok: true };
  }),
);

export const adminSetMembership = onCall(
  opts,
  wrap("adminSetMembership", async (req) => {
    const adminUid = requireAdmin(req);
    const groupId = requireString(req.data?.groupId, "groupId", 128);
    const uid = requireString(req.data?.uid, "uid", 128);
    const add = req.data?.add !== false;
    const ref = db.collection(COL.groupMembers).doc(memberDocId(groupId, uid));
    if (add) {
      const u = (await db.collection(COL.users).doc(uid).get()).data() as UserDoc | undefined;
      if (!u || u.status !== "ACTIVE") throw new HttpsError("failed-precondition", "정상 이용 중인 사용자만 추가할 수 있습니다.");
      // 새 멤버 추가: 기존 공유자의 수신자 목록은 건드리지 않는다 → 기존 공유자가 재확인해야 위치가 보인다
      await ref.set({ groupId, uid, role: "MEMBER", joinedAt: FieldValue.serverTimestamp(), status: "ACTIVE" });
    } else {
      await ref.set({ status: "LEFT", leftAt: FieldValue.serverTimestamp() }, { merge: true });
      await onMemberRemoved(groupId, uid);
    }
    await audit(adminUid, add ? "ADD_MEMBER" : "REMOVE_MEMBER", uid, { groupId });
    return { ok: true };
  }),
);

export const adminIssueCode = onCall(
  { ...opts, secrets: [HASH_PEPPER] },
  wrap("adminIssueCode", async (req) => {
    const adminUid = requireAdmin(req);
    const groupId = requireString(req.data?.groupId, "groupId", 128);
    const maxUses = Number(req.data?.maxUses ?? 1);
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 500) throw new InputError("최대 사용 횟수는 1~500 입니다.");
    const expiresInDays = Number(req.data?.expiresInDays ?? 7);
    if (!Number.isFinite(expiresInDays) || expiresInDays <= 0 || expiresInDays > 365) {
      throw new InputError("만료 기간은 1~365일 입니다.");
    }
    const g = await db.collection(COL.groups).doc(groupId).get();
    if (!g.exists || (g.data() as GroupDoc).status !== "ACTIVE") throw new InputError("유효한 그룹이 아닙니다.");
    const code = generateInviteCode(POLICY.INVITE_CODE_LENGTH);
    const codeHash = hmac(HASH_PEPPER.value(), "invite", code);
    const expiresAt = Timestamp.fromMillis(Date.now() + expiresInDays * 86400_000);
    await db.collection(COL.inviteCodes).doc(codeHash).create({
      codeHash,
      /** 관리 화면 식별용: 마지막 4자리만 보관 */
      codeHint: code.slice(-4),
      note: typeof req.data?.note === "string" ? req.data.note.slice(0, 100) : "",
      groupId,
      maxUses,
      usedCount: 0,
      expiresAt,
      status: "ACTIVE",
      createdBy: adminUid,
      createdAt: FieldValue.serverTimestamp(),
    });
    await audit(adminUid, "ISSUE_CODE", null, { groupId, maxUses, codeHint: code.slice(-4) });
    // 코드 원문은 이 응답에서 한 번만 보여준다 (DB 에는 해시만 저장)
    return { code: formatInviteCode(code), codeHash, expiresAt: expiresAt.toMillis() };
  }),
);

export const adminListCodes = onCall(
  opts,
  wrap("adminListCodes", async (req) => {
    requireAdmin(req);
    const snap = await db.collection(COL.inviteCodes).orderBy("createdAt", "desc").limit(200).get();
    const now = Date.now();
    return {
      codes: snap.docs.map((d) => {
        const c = d.data();
        const expired = c.expiresAt && (c.expiresAt as Timestamp).toMillis() <= now;
        return {
          codeHash: c.codeHash,
          codeHint: c.codeHint,
          note: c.note ?? "",
          groupId: c.groupId,
          maxUses: c.maxUses,
          usedCount: c.usedCount,
          expiresAt: c.expiresAt ? (c.expiresAt as Timestamp).toMillis() : null,
          status: c.status === "ACTIVE" && expired ? "EXPIRED" : c.status,
          createdAt: c.createdAt ? (c.createdAt as Timestamp).toMillis() : null,
        };
      }),
    };
  }),
);

export const adminRevokeCode = onCall(
  opts,
  wrap("adminRevokeCode", async (req) => {
    const adminUid = requireAdmin(req);
    const codeHash = requireString(req.data?.codeHash, "codeHash", 128);
    await db.collection(COL.inviteCodes).doc(codeHash).update({ status: "REVOKED", revokedAt: FieldValue.serverTimestamp() });
    await audit(adminUid, "REVOKE_CODE", null, { codeHash: codeHash.slice(0, 8) });
    return { ok: true };
  }),
);

export const adminSetAccessMode = onCall(
  opts,
  wrap("adminSetAccessMode", async (req) => {
    const adminUid = requireAdmin(req);
    const mode = req.data?.accessMode as AccessMode;
    if (!["INVITE_CODE", "MANUAL_APPROVAL", "BOTH"].includes(mode)) throw new InputError("접근 방식 값이 올바르지 않습니다.");
    await db.collection(COL.config).doc("app").set({ accessMode: mode, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    await audit(adminUid, "SET_ACCESS_MODE", null, { accessMode: mode });
    return { ok: true };
  }),
);

export const adminListDeletionRequests = onCall(
  opts,
  wrap("adminListDeletionRequests", async (req) => {
    requireAdmin(req);
    const snap = await db.collection(COL.deletionRequests).orderBy("createdAt", "desc").limit(100).get();
    return {
      requests: snap.docs.map((d) => {
        const r = d.data();
        return {
          id: d.id,
          displayName: r.displayName,
          phoneMasked: r.phoneMasked,
          matchedUid: r.matchedUid ?? null,
          status: r.status,
          createdAt: r.createdAt ? (r.createdAt as Timestamp).toMillis() : null,
        };
      }),
    };
  }),
);

export const adminResolveDeletionRequest = onCall(
  opts,
  wrap("adminResolveDeletionRequest", async (req) => {
    const adminUid = requireAdmin(req);
    const id = requireString(req.data?.id, "id", 128);
    const action = req.data?.action === "DELETE" ? "DELETE" : "REJECT";
    const ref = db.collection(COL.deletionRequests).doc(id);
    const r = (await ref.get()).data();
    if (!r) throw new HttpsError("not-found", "요청을 찾을 수 없습니다.");
    if (action === "DELETE" && r.matchedUid) await deleteAccountData(r.matchedUid, `ADMIN:${adminUid}`);
    await ref.update({ status: action === "DELETE" ? "DONE" : "REJECTED", resolvedAt: FieldValue.serverTimestamp(), resolvedBy: adminUid });
    await audit(adminUid, "RESOLVE_DELETION_REQUEST", r.matchedUid ?? null, { action });
    return { ok: true };
  }),
);

export const adminListAudit = onCall(
  opts,
  wrap("adminListAudit", async (req) => {
    requireAdmin(req);
    const snap = await db.collection(COL.adminAudit).orderBy("createdAt", "desc").limit(200).get();
    return {
      events: snap.docs.map((d) => {
        const a = d.data();
        return {
          adminUid: a.adminUid,
          action: a.action,
          targetUid: a.targetUid,
          metadata: a.metadata,
          createdAt: a.createdAt ? (a.createdAt as Timestamp).toMillis() : null,
        };
      }),
    };
  }),
);

/** 관리자 권한 부여/회수 — 기존 관리자만 가능. 첫 관리자는 scripts/setAdmin 으로 부여 */
export const adminSetAdminRole = onCall(
  opts,
  wrap("adminSetAdminRole", async (req) => {
    const adminUid = requireAdmin(req);
    const email = requireString(req.data?.email, "email", 200);
    const grant = req.data?.grant !== false;
    const target = await auth.getUserByEmail(email);
    if (target.uid === adminUid && !grant) throw new InputError("자기 자신의 관리자 권한은 회수할 수 없습니다.");
    await auth.setCustomUserClaims(target.uid, { ...(target.customClaims ?? {}), admin: grant });
    await auth.revokeRefreshTokens(target.uid);
    await audit(adminUid, grant ? "GRANT_ADMIN" : "REVOKE_ADMIN", target.uid);
    return { ok: true };
  }),
);
