import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore, Timestamp, FieldValue, Firestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";

if (getApps().length === 0) initializeApp();

export const db: Firestore = getFirestore();
export const auth = getAuth();
export { Timestamp, FieldValue };

export type UserStatus = "PENDING" | "ACTIVE" | "REJECTED" | "SUSPENDED" | "WITHDRAWN" | "DELETED";
export type AccessMode = "INVITE_CODE" | "MANUAL_APPROVAL" | "BOTH";

export interface UserDoc {
  uid: string;
  publicId: string;
  displayName: string;
  phoneHash: string;
  phoneMasked: string;
  status: UserStatus;
  createdAt: Timestamp;
  approvedAt?: Timestamp | null;
  approvedBy?: string | null;
  rejectedAt?: Timestamp | null;
  lastLoginAt?: Timestamp | null;
  /** BOTH / MANUAL_APPROVAL 모드에서 승인 시 연결할 그룹 */
  pendingGroupId?: string | null;
  deviceBindingId?: string | null;
  ageConfirmed14: boolean;
}

export interface GroupDoc {
  groupId: string;
  groupName: string;
  status: "ACTIVE" | "DISABLED";
  createdAt: Timestamp;
  createdBy: string;
}

export interface GroupMemberDoc {
  groupId: string;
  uid: string;
  role: "MEMBER";
  joinedAt: Timestamp;
  status: "ACTIVE" | "LEFT" | "BLOCKED";
}

export interface ActiveSession {
  sessionId: string;
  startedAt: Timestamp;
  /** groupId → 위치를 볼 수 있는 수신자 UID 목록. 시작(또는 재확인) 시점에 사용자가 확인한 멤버만 포함 */
  recipients: Record<string, string[]>;
  lastHeartbeatAt: Timestamp;
  lastStatus: "WAITING_FIRST_FIX" | "OK" | "LOW_ACCURACY" | "NO_FIX";
  lastStatusAt: Timestamp;
}

export interface ShareSettingsDoc {
  uid: string;
  selectedGroupIds: string[];
  consentVersion: string | null;
  collectionConsentAt: Timestamp | null;
  useConsentAt: Timestamp | null;
  provisionConsentAt: Timestamp | null;
  notificationBatchConsent: boolean;
  notificationBatchRule: string | null;
  enabled: boolean;
  activeSession: ActiveSession | null;
  /** 쿼리용 플래그: activeSession != null */
  sharingActive: boolean;
  lastLocationUpdateAt?: Timestamp | null;
}

export interface LatestLocationDoc {
  uid: string;
  sessionId: string;
  enc: { iv: string; tag: string; data: string };
  accuracyMeters: number;
  updatedAt: Timestamp;
  expiresAt: Timestamp;
}

export const memberDocId = (groupId: string, uid: string) => `${groupId}_${uid}`;
export const blockDocId = (blocker: string, blocked: string) => `${blocker}_${blocked}`;
