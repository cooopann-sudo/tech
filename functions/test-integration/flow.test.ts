/**
 * Firebase 에뮬레이터(Auth·Firestore·Functions) 통합 테스트 — 명세서 17장 체크리스트를 서버 관점에서 검증.
 * 실행: npm run test:integration   (firebase emulators:exec 로 감싸서 실행됨)
 */
import { describe, it, expect, beforeAll } from "vitest";
import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";

const PROJECT = process.env.GCLOUD_PROJECT ?? "demo-friendloc";
const FN = `http://127.0.0.1:5001/${PROJECT}/asia-northeast3`;
const AUTH = "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1";

if (getApps().length === 0) initializeApp({ projectId: PROJECT });
const db = getFirestore();
const adminAuth = getAuth();

type Res = { result?: any; error?: { status: string; message: string; details?: any } };

async function call(name: string, token: string | null, data: unknown = {}): Promise<Res> {
  const r = await fetch(`${FN}/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ data }),
  });
  return (await r.json()) as Res;
}
async function ok(name: string, token: string | null, data: unknown = {}) {
  const r = await call(name, token, data);
  if (r.error) throw new Error(`${name}: ${r.error.status} ${r.error.message}`);
  return r.result;
}
async function anon(): Promise<{ uid: string; token: string }> {
  const r = (await (await fetch(`${AUTH}/accounts:signUp?key=fake`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ returnSecureToken: true }),
  })).json()) as any;
  return { uid: r.localId, token: r.idToken };
}
async function adminToken(): Promise<string> {
  const email = `admin${Date.now()}@example.com`;
  const u = await adminAuth.createUser({ email, password: "pw-123456!" });
  await adminAuth.setCustomUserClaims(u.uid, { admin: true });
  const r = (await (await fetch(`${AUTH}/accounts:signInWithPassword?key=fake`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "pw-123456!", returnSecureToken: true }),
  })).json()) as any;
  return r.idToken;
}

const ALL_DAY = [1, 2, 3, 4, 5, 6, 7].map((day) => ({ day, start: 0, end: 1440 }));
const CONSENT = { version: "2026-12-15", collection: true, use: true, provision: true, batchNotice: false };
let phoneSeq = 10000000;
const nextPhone = () => `010${phoneSeq++}`;

let admin: string;
let groupId: string;

async function newMember(name: string, code?: string) {
  const u = await anon();
  const c = code ?? (await ok("adminIssueCode", admin, { groupId, maxUses: 1, expiresInDays: 1 })).code;
  const r = await ok("registerWithCode", u.token, { displayName: name, phone: nextPhone(), code: c, ageConfirmed14: true });
  expect(r.status).toBe("ACTIVE");
  return u;
}
async function readyToShare(u: { token: string }) {
  await ok("acceptLocationConsent", u.token, CONSENT);
  await ok("setShareSchedule", u.token, { weeklyWindows: ALL_DAY, enabled: true });
}
async function startTo(u: { token: string }, gid = groupId) {
  const groups = await ok("getMyGroups", u.token);
  const g = groups.groups.find((x: any) => x.groupId === gid);
  const recipients = g.members.filter((m: any) => !m.isMe).map((m: any) => m.publicId);
  return ok("startSharing", u.token, { groupIds: [gid], confirmedRecipients: { [gid]: recipients } });
}
const SEOUL = { latitude: 37.5665, longitude: 126.978, accuracyMeters: 35 };
const memberOf = (res: any, name: string) => res.members.find((m: any) => m.displayName === name);

beforeAll(async () => {
  admin = await adminToken();
  groupId = (await ok("adminCreateGroup", admin, { groupName: "테스트그룹" })).groupId;
});

describe("17.1 가입", () => {
  it("유효한 코드 가입, 잘못된·폐기·초과·만료 코드 거부", async () => {
    const issued = await ok("adminIssueCode", admin, { groupId, maxUses: 1, expiresInDays: 1 });
    expect(issued.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    // DB 에 원문이 없어야 함
    const stored = await db.collection("inviteCodes").doc(issued.codeHash).get();
    expect(JSON.stringify(stored.data())).not.toContain(issued.code.replace(/-/g, ""));

    const a = await anon();
    expect((await call("registerWithCode", a.token, { displayName: "A", phone: nextPhone(), code: "AAAA-BBBB-CCCC", ageConfirmed14: true })).error?.details?.code).toBe("CODE_INVALID");
    await ok("registerWithCode", a.token, { displayName: "A", phone: nextPhone(), code: issued.code, ageConfirmed14: true });

    const b = await anon();
    expect((await call("registerWithCode", b.token, { displayName: "B", phone: nextPhone(), code: issued.code, ageConfirmed14: true })).error?.details?.code).toBe("CODE_EXHAUSTED");

    const revoked = await ok("adminIssueCode", admin, { groupId, maxUses: 5, expiresInDays: 1 });
    await ok("adminRevokeCode", admin, { codeHash: revoked.codeHash });
    const c = await anon();
    expect((await call("registerWithCode", c.token, { displayName: "C", phone: nextPhone(), code: revoked.code, ageConfirmed14: true })).error?.details?.code).toBe("CODE_REVOKED");

    const expiring = await ok("adminIssueCode", admin, { groupId, maxUses: 5, expiresInDays: 1 });
    await db.collection("inviteCodes").doc(expiring.codeHash).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    const d = await anon();
    expect((await call("registerWithCode", d.token, { displayName: "D", phone: nextPhone(), code: expiring.code, ageConfirmed14: true })).error?.details?.code).toBe("CODE_EXPIRED");
  });

  it("같은 연락처 중복 가입 거부", async () => {
    const phone = nextPhone();
    const c1 = (await ok("adminIssueCode", admin, { groupId, maxUses: 2, expiresInDays: 1 })).code;
    const a = await anon();
    await ok("registerWithCode", a.token, { displayName: "중복1", phone, code: c1, ageConfirmed14: true });
    const b = await anon();
    expect((await call("registerWithCode", b.token, { displayName: "중복2", phone, code: c1, ageConfirmed14: true })).error?.details?.code).toBe("PHONE_EXISTS");
  });

  it("초대 코드 무작위 대입 속도 제한", async () => {
    const u = await anon();
    const codes: (string | undefined)[] = [];
    for (let i = 0; i < 7; i++) {
      const r = await call("registerWithCode", u.token, { displayName: "X", phone: nextPhone(), code: "ZZZZ-ZZZZ-ZZZZ", ageConfirmed14: true });
      codes.push(r.error?.status);
    }
    expect(codes).toContain("RESOURCE_EXHAUSTED");
  });

  it("승인 모드: 승인 전에는 이용 불가, 승인 후 이용", async () => {
    await ok("adminSetAccessMode", admin, { accessMode: "MANUAL_APPROVAL" });
    const u = await anon();
    const r = await ok("requestApproval", u.token, { displayName: "대기자", phone: nextPhone(), ageConfirmed14: true });
    expect(r.status).toBe("PENDING");
    expect((await call("getMyGroups", u.token)).error?.status).toBe("PERMISSION_DENIED");
    await ok("adminApproveUser", admin, { uid: u.uid, groupId });
    expect((await ok("getMyStatus", u.token)).status).toBe("ACTIVE");
    await ok("adminSetAccessMode", admin, { accessMode: "INVITE_CODE" });
  });

  it("관리자 화면에 연락처는 마스킹, 친구 화면에는 연락처·UID 미노출", async () => {
    const a = await newMember("노출확인");
    const users = await ok("adminListUsers", admin, {});
    const me = users.users.find((x: any) => x.uid === a.uid);
    expect(me.phoneMasked).toMatch(/^010-\*\*\*\*-\d{4}$/);
    const groups = JSON.stringify(await ok("getMyGroups", a.token));
    expect(groups).not.toContain(a.uid);
    expect(groups).not.toMatch(/010\d{8}/);
  });
});

describe("17.2·17.4·17.5 위치 공유·만료·권한", () => {
  it("전체 흐름", async () => {
    const minsu = await newMember("민수");
    const jiyoung = await newMember("지영");
    const outsider = await anon();
    const otherGroup = (await ok("adminCreateGroup", admin, { groupName: "다른그룹" })).groupId;
    const outCode = (await ok("adminIssueCode", admin, { groupId: otherGroup, maxUses: 1, expiresInDays: 1 })).code;
    await ok("registerWithCode", outsider.token, { displayName: "외부인", phone: nextPhone(), code: outCode, ageConfirmed14: true });

    // 동의 없이 시작 불가
    expect((await call("startSharing", minsu.token, { groupIds: [groupId], confirmedRecipients: {} })).error?.details?.code).toBe("CONSENT_REQUIRED");
    await ok("acceptLocationConsent", minsu.token, CONSENT);
    // 시간표 없이 시작 불가
    expect((await call("startSharing", minsu.token, { groupIds: [groupId], confirmedRecipients: {} })).error?.details?.code).toBe("OUTSIDE_SCHEDULE");
    await ok("setShareSchedule", minsu.token, { weeklyWindows: ALL_DAY, enabled: true });

    // 공유 시작 전: 그룹에 있어도 위치 안 보임
    let view = await ok("getGroupLocations", jiyoung.token, { groupId });
    expect(memberOf(view, "민수").state).toBe("NOT_SHARING");

    await startTo(minsu);
    // 정확도 1km 초과는 저장하지 않음
    const low = await ok("updateLocation", minsu.token, { latitude: 37.5, longitude: 127, accuracyMeters: 1500 });
    expect(low.stored).toBe(false);
    expect((await db.collection("latestLocations").doc(minsu.uid).get()).exists).toBe(false);
    view = await ok("getGroupLocations", jiyoung.token, { groupId });
    expect(memberOf(view, "민수").state).toBe("LOW_ACCURACY");
    expect(memberOf(view, "민수").location).toBeNull();

    // 비정상 좌표 거부
    expect((await call("updateLocation", minsu.token, { latitude: 120, longitude: 127, accuracyMeters: 10 })).error?.status).toBe("INVALID_ARGUMENT");

    const up = await ok("updateLocation", minsu.token, SEOUL);
    expect(up.stored).toBe(true);
    expect(up.expiresAt - up.updatedAt).toBe(10 * 60 * 1000); // 서버 시각 + 10분
    // 저장된 좌표는 암호화되어 있고 이력 문서 없음
    const raw = (await db.collection("latestLocations").doc(minsu.uid).get()).data()!;
    expect(JSON.stringify(raw)).not.toContain("37.5665");
    expect((await db.collection("latestLocations").where("uid", "==", minsu.uid).get()).size).toBe(1);

    view = await ok("getGroupLocations", jiyoung.token, { groupId });
    const m = memberOf(view, "민수");
    expect(m.state).toBe("SHARING");
    expect(m.location.latitude).toBeCloseTo(37.5665);
    expect(m.location.updatedAt).toBe(up.updatedAt);
    expect(JSON.stringify(view)).not.toContain(minsu.uid);

    // 제공 사실 확인자료: 좌표 없이 기록
    const audits = await db.collection("locationProvisionAudit").where("ownerUid", "==", minsu.uid).get();
    expect(audits.size).toBe(1);
    expect(audits.docs[0].data().locationCoordinateStored).toBe(false);
    expect(JSON.stringify(audits.docs[0].data())).not.toContain("37.5665");

    // 너무 잦은 갱신 제한
    expect((await call("updateLocation", minsu.token, SEOUL)).error?.details?.code).toBe("TOO_FREQUENT");

    // 그룹 밖 사용자는 조회 불가
    expect((await call("getGroupLocations", outsider.token, { groupId })).error?.status).toBe("PERMISSION_DENIED");
    // 인증 없이 조회 불가
    expect((await call("getGroupLocations", null, { groupId })).error).toBeTruthy();
    // 일반 사용자는 관리자 API 호출 불가
    expect((await call("adminListUsers", jiyoung.token, {})).error?.status).toBe("PERMISSION_DENIED");
    // 관리자 API 응답에 좌표 없음
    expect(JSON.stringify(await ok("adminListUsers", admin, {}))).not.toContain("37.5665");

    // 새 멤버는 기존 공유자의 재확인 전까지 위치를 볼 수 없음
    const newbie = await newMember("새멤버");
    view = await ok("getGroupLocations", newbie.token, { groupId });
    expect(memberOf(view, "민수").location).toBeNull();
    expect((await ok("getMySharingState", minsu.token)).pendingNewMembers).toBeGreaterThan(0);
    await startTo(minsu); // 재확인
    view = await ok("getGroupLocations", newbie.token, { groupId });
    expect(memberOf(view, "민수").location).not.toBeNull();

    // 차단하면 서로 볼 수 없음
    const newbiePub = memberOf(view, "새멤버").publicId;
    await ok("blockMember", minsu.token, { publicId: newbiePub, block: true });
    view = await ok("getGroupLocations", newbie.token, { groupId });
    expect(memberOf(view, "민수").location).toBeNull();

    // 10분 만료: 물리 삭제 전이라도 API 에서 제외
    await db.collection("latestLocations").doc(minsu.uid).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) });
    view = await ok("getGroupLocations", jiyoung.token, { groupId });
    expect(memberOf(view, "민수").location).toBeNull();
    // 1분 주기 정리 작업이 물리 삭제
    const { runCleanup } = await import("../src/jobs/cleanup");
    const res = await runCleanup();
    expect(res.expiredDeleted).toBeGreaterThanOrEqual(1);
    expect((await db.collection("latestLocations").doc(minsu.uid).get()).exists).toBe(false);

    // 공유 중지 시 즉시 삭제
    await db.collection("shareSettings").doc(minsu.uid).update({ lastLocationUpdateAt: null });
    await ok("updateLocation", minsu.token, SEOUL);
    expect((await db.collection("latestLocations").doc(minsu.uid).get()).exists).toBe(true);
    await ok("stopSharing", minsu.token, { reason: "USER_STOP" });
    expect((await db.collection("latestLocations").doc(minsu.uid).get()).exists).toBe(false);
    view = await ok("getGroupLocations", jiyoung.token, { groupId });
    expect(memberOf(view, "민수").state).toBe("NOT_SHARING");
    // 중지 후에는 위치 업데이트가 저장되지 않음
    expect((await ok("updateLocation", minsu.token, SEOUL)).sharing).toBe(false);
  });

  it("17.3 시간표 종료 시 자동 종료·즉시 삭제, 시간표 밖 시작 불가", async () => {
    const u = await newMember("시간표");
    await readyToShare(u);
    await startTo(u);
    await ok("updateLocation", u.token, SEOUL);
    // 지금을 포함하지 않는 시간표로 변경 → 즉시 종료
    const r = await ok("setShareSchedule", u.token, { weeklyWindows: [], enabled: true });
    expect(r.ended).toBe(true);
    expect((await db.collection("latestLocations").doc(u.uid).get()).exists).toBe(false);
    expect((await call("startSharing", u.token, { groupIds: [groupId], confirmedRecipients: {} })).error?.details?.code).toBe("OUTSIDE_SCHEDULE");

    // 정리 작업 경로: DB 상 시간표를 지금 밖으로 바꾸면 정리 작업이 종료 처리
    await ok("setShareSchedule", u.token, { weeklyWindows: ALL_DAY, enabled: true });
    await startTo(u);
    await db.collection("shareSchedules").doc(u.uid).update({ enabled: false });
    const { runCleanup } = await import("../src/jobs/cleanup");
    const res = await runCleanup();
    expect(res.ended.SCHEDULE_END).toBeGreaterThanOrEqual(1);
    expect((await ok("getMySharingState", u.token)).sharing).toBe(false);
  });

  it("정지·그룹 탈퇴·계정 삭제 시 즉시 차단·삭제", async () => {
    const a = await newMember("정지대상");
    const b = await newMember("관찰자");
    await readyToShare(a);
    await startTo(a);
    await ok("updateLocation", a.token, SEOUL);
    await ok("adminSuspendUser", admin, { uid: a.uid, suspend: true });
    expect((await db.collection("latestLocations").doc(a.uid).get()).exists).toBe(false);
    expect((await call("getGroupLocations", a.token, { groupId })).error?.status).toBe("PERMISSION_DENIED");
    await ok("adminSuspendUser", admin, { uid: a.uid, suspend: false });

    await startTo(a);
    await db.collection("shareSettings").doc(a.uid).update({ lastLocationUpdateAt: null });
    await ok("updateLocation", a.token, SEOUL);
    await ok("leaveGroup", b.token, { groupId });
    expect((await call("getGroupLocations", b.token, { groupId })).error?.status).toBe("PERMISSION_DENIED");

    await ok("deleteMyAccount", a.token, { confirm: true });
    expect((await db.collection("latestLocations").doc(a.uid).get()).exists).toBe(false);
    const doc = (await db.collection("users").doc(a.uid).get()).data()!;
    expect(doc.status).toBe("DELETED");
    expect(doc.displayName).toBeUndefined();
  });

  it("공개 계정 삭제 요청 접수", async () => {
    const r = await fetch(`${FN}/requestAccountDeletion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ displayName: "홍길동", phone: "010-9999-0000" }),
    });
    expect(((await r.json()) as any).ok).toBe(true);
    const list = await ok("adminListDeletionRequests", admin, {});
    expect(list.requests[0].phoneMasked).toBe("010-****-0000");
  });
});
