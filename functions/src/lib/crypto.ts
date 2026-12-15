import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt } from "node:crypto";

/** 혼동되는 문자(I, O, 0, 1)를 뺀 영문 대문자 + 숫자 32자 */
export const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** 암호학적으로 안전한 난수로 초대 코드 생성 (12자 ≈ 60비트) */
export function generateInviteCode(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)];
  return out;
}

/** 사용자 표시용: ABCD-EFGH-JKLM */
export function formatInviteCode(code: string): string {
  return code.match(/.{1,4}/g)!.join("-");
}

/** 입력 정규화: 공백·하이픈 제거, 대문자. 형식이 맞지 않으면 null */
export function normalizeInviteCode(raw: unknown, length: number): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.replace(/[\s-]/g, "").toUpperCase();
  if (code.length !== length) return null;
  for (const c of code) if (!INVITE_ALPHABET.includes(c)) return null;
  return code;
}

/** HMAC-SHA256(pepper, purpose:value) — 초대 코드·연락처 원문을 저장하지 않기 위해 사용 */
export function hmac(pepper: string, purpose: string, value: string): string {
  return createHmac("sha256", pepper).update(`${purpose}:${value}`).digest("hex");
}

/** 외부에 노출 가능한 임의 ID (Firebase UID 대신 사용) */
export function randomPublicId(): string {
  return randomBytes(12).toString("base64url");
}

export interface EncryptedBlob {
  iv: string;
  tag: string;
  data: string;
}

function keyFrom(base64Key: string): Buffer {
  const key = Buffer.from(base64Key, "base64");
  if (key.length !== 32) throw new Error("LOCATION_ENC_KEY must be 32 bytes (base64)");
  return key;
}

/** 좌표를 AES-256-GCM 으로 암호화. aad 로 uid 를 묶어 다른 문서로 옮겨 붙이는 것을 막는다. */
export function encryptJson(base64Key: string, aad: string, value: unknown): EncryptedBlob {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(base64Key), iv);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

export function decryptJson<T>(base64Key: string, aad: string, blob: EncryptedBlob): T {
  const decipher = createDecipheriv("aes-256-gcm", keyFrom(base64Key), Buffer.from(blob.iv, "base64"));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
  const out = Buffer.concat([decipher.update(Buffer.from(blob.data, "base64")), decipher.final()]);
  return JSON.parse(out.toString("utf8")) as T;
}
