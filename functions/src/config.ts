import { defineBoolean, defineInt, defineSecret } from "firebase-functions/params";

/** 서울 리전. Firestore 도 같은 리전(asia-northeast3)으로 생성하는 것을 권장한다. */
export const REGION = "asia-northeast3";

/** 초대 코드·연락처 해시에 쓰는 서버 전용 비밀값 (Secret Manager). */
export const HASH_PEPPER = defineSecret("HASH_PEPPER");
/** 위치 좌표 저장 시 AES-256-GCM 암호화 키 (base64 32바이트, Secret Manager). */
export const LOCATION_ENC_KEY = defineSecret("LOCATION_ENC_KEY");

export const ENFORCE_APP_CHECK = defineBoolean("ENFORCE_APP_CHECK", { default: true });
export const ADMIN_SESSION_MAX_HOURS = defineInt("ADMIN_SESSION_MAX_HOURS", { default: 12 });

/** 정책 상수 — 명세서 0.1, 4, 6장 */
export const POLICY = {
  /** 좌표 보관: 마지막 갱신 후 10분 */
  LOCATION_TTL_MS: 10 * 60 * 1000,
  /** 정확도 기준 1,000m */
  MAX_ACCURACY_METERS: 1000,
  /** 같은 사용자의 위치 업데이트 최소 간격 (남용 방지, 목표 주기 60초) */
  MIN_UPDATE_INTERVAL_MS: 20 * 1000,
  /** 공유 세션 하트비트가 이 시간 이상 없으면 세션을 EXPIRED 처리 */
  SESSION_HEARTBEAT_TIMEOUT_MS: 10 * 60 * 1000,
  /** 초대 코드 길이 */
  INVITE_CODE_LENGTH: 12,
  /** 초대 코드 시도 제한 */
  CODE_ATTEMPTS_PER_UID: { limit: 5, windowMs: 15 * 60 * 1000 },
  CODE_ATTEMPTS_PER_IP: { limit: Number(process.env.CODE_ATTEMPTS_PER_IP_LIMIT ?? 20), windowMs: 15 * 60 * 1000 },
  /** 공개 계정 삭제 요청 폼 제한 */
  DELETION_FORM_PER_IP: { limit: 5, windowMs: 60 * 60 * 1000 },
  DEFAULT_TIMEZONE: "Asia/Seoul",
  /** 현재 동의 문안 버전 — 문안이 바뀌면 올리고 앱의 CONSENT_VERSION 도 같이 올린다 */
  CONSENT_VERSION: "2026-12-15",
} as const;

export const COL = {
  users: "users",
  phoneIndex: "phoneIndex",
  groups: "groups",
  groupMembers: "groupMembers",
  inviteCodes: "inviteCodes",
  shareSchedules: "shareSchedules",
  shareSettings: "shareSettings",
  shareSessions: "shareSessions",
  latestLocations: "latestLocations",
  locationProvisionAudit: "locationProvisionAudit",
  adminAudit: "adminAudit",
  rateLimits: "rateLimits",
  blocks: "blocks",
  deletionRequests: "deletionRequests",
  config: "config",
} as const;
