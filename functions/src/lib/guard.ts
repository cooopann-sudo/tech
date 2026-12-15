import { HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { logger } from "firebase-functions";
import { db, UserDoc, Timestamp } from "./db";
import { COL, ADMIN_SESSION_MAX_HOURS } from "../config";
import { InputError } from "./validation";
import { ScheduleValidationError } from "./schedule";

/** 핸들러 감싸기: 입력 오류를 사용자에게 보여줄 메시지로 바꾸고, 예상치 못한 오류는 좌표 없이 기록 */
export function wrap<T>(name: string, fn: (req: CallableRequest) => Promise<T>) {
  return async (req: CallableRequest): Promise<T> => {
    try {
      return await fn(req);
    } catch (e) {
      if (e instanceof HttpsError) throw e;
      if (e instanceof InputError || e instanceof ScheduleValidationError) {
        throw new HttpsError("invalid-argument", e.message);
      }
      // 요청 본문(좌표 포함 가능)은 절대 로그에 남기지 않는다
      logger.error(`${name} failed`, { error: (e as Error)?.message });
      throw new HttpsError("internal", "일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.");
    }
  };
}

export function requireAuthUid(req: CallableRequest): string {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "인증이 필요합니다.");
  return uid;
}

/** 클라이언트가 보낸 ID 가 아니라 검증된 토큰의 UID 로 사용자 조회 */
export async function loadUser(uid: string): Promise<UserDoc | null> {
  const snap = await db.collection(COL.users).doc(uid).get();
  return snap.exists ? (snap.data() as UserDoc) : null;
}

export async function requireActiveUser(req: CallableRequest): Promise<UserDoc> {
  const uid = requireAuthUid(req);
  if (req.auth?.token?.firebase?.sign_in_provider !== "anonymous") {
    // 앱 사용자는 익명 인증만 허용
    throw new HttpsError("permission-denied", "앱 계정으로만 이용할 수 있습니다.");
  }
  const user = await loadUser(uid);
  if (!user) throw new HttpsError("failed-precondition", "가입이 필요합니다.", { code: "NOT_REGISTERED" });
  if (user.status !== "ACTIVE") {
    throw new HttpsError("permission-denied", statusMessage(user.status), { code: user.status });
  }
  return user;
}

export function statusMessage(status: UserDoc["status"]): string {
  switch (status) {
    case "PENDING":
      return "관리자 승인 대기 중입니다.";
    case "REJECTED":
      return "가입이 거절되었습니다.";
    case "SUSPENDED":
      return "이용이 정지된 계정입니다.";
    case "WITHDRAWN":
    case "DELETED":
      return "탈퇴한 계정입니다.";
    default:
      return "이용할 수 없는 계정입니다.";
  }
}

/** 관리자: Custom Claim admin=true, 이메일 인증 계정, 최근 로그인 */
export function requireAdmin(req: CallableRequest): string {
  const uid = requireAuthUid(req);
  const token = req.auth!.token;
  if (token.admin !== true) throw new HttpsError("permission-denied", "관리자 권한이 없습니다.");
  if (token.firebase?.sign_in_provider === "anonymous") {
    throw new HttpsError("permission-denied", "관리자 권한이 없습니다.");
  }
  const authTime = Number(token.auth_time) * 1000;
  const maxAge = ADMIN_SESSION_MAX_HOURS.value() * 3600 * 1000;
  if (!authTime || Date.now() - authTime > maxAge) {
    throw new HttpsError("unauthenticated", "관리자 세션이 만료되었습니다. 다시 로그인해 주세요.", { code: "REAUTH" });
  }
  return uid;
}

/**
 * 고정 창 속도 제한. limit 초과 시 resource-exhausted.
 * key 에는 원문 IP·연락처를 넣지 말고 해시를 넣는다.
 */
export async function consumeRateLimit(key: string, limit: number, windowMs: number): Promise<void> {
  const ref = db.collection(COL.rateLimits).doc(key);
  const now = Date.now();
  const allowed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const d = snap.data() as { count: number; windowStart: number } | undefined;
    if (!d || now - d.windowStart >= windowMs) {
      tx.set(ref, { count: 1, windowStart: now, expiresAt: Timestamp.fromMillis(now + windowMs) });
      return true;
    }
    if (d.count >= limit) return false;
    tx.update(ref, { count: d.count + 1 });
    return true;
  });
  if (!allowed) throw new HttpsError("resource-exhausted", "시도 횟수가 너무 많습니다. 잠시 후 다시 시도해 주세요.");
}

export function clientIp(req: { rawRequest?: { ip?: string; headers?: Record<string, unknown> } }): string {
  const fwd = req.rawRequest?.headers?.["x-forwarded-for"];
  const first = typeof fwd === "string" ? fwd.split(",")[0].trim() : undefined;
  return first || req.rawRequest?.ip || "unknown";
}
