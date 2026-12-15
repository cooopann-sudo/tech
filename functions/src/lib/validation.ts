/** 입력값 검증·정규화 — 순수 함수 */

export class InputError extends Error {}

export function normalizeDisplayName(raw: unknown): string {
  if (typeof raw !== "string") throw new InputError("이름을 입력해 주세요.");
  const name = raw.normalize("NFC").replace(/\s+/g, " ").trim();
  if (name.length < 1 || name.length > 20) throw new InputError("이름은 1~20자로 입력해 주세요.");
  // 제어 문자 차단
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new InputError("이름에 사용할 수 없는 문자가 있습니다.");
  return name;
}

/** 한국 휴대전화 번호를 숫자만 남긴 형태(01012345678)로 정규화. +82 표기도 허용. */
export function normalizePhone(raw: unknown): string {
  if (typeof raw !== "string") throw new InputError("연락처를 입력해 주세요.");
  let digits = raw.replace(/[^0-9+]/g, "");
  if (digits.startsWith("+82")) digits = "0" + digits.slice(3);
  digits = digits.replace(/\+/g, "");
  if (!/^01[016789][0-9]{7,8}$/.test(digits)) throw new InputError("휴대전화 번호 형식이 올바르지 않습니다.");
  return digits;
}

/** 관리자 화면 표시용 마스킹: 010-****-5678 */
export function maskPhone(digits: string): string {
  const last4 = digits.slice(-4);
  return `${digits.slice(0, 3)}-****-${last4}`;
}

export interface LocationInput {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
}

export type LocationCheck =
  | { ok: true; value: LocationInput }
  | { ok: false; reason: "INVALID_COORDINATE" | "INVALID_ACCURACY" | "LOW_ACCURACY" };

export function checkLocation(raw: unknown, maxAccuracy: number): LocationCheck {
  const r = raw as Partial<LocationInput> | null;
  const lat = Number(r?.latitude);
  const lng = Number(r?.longitude);
  const acc = Number(r?.accuracyMeters);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { ok: false, reason: "INVALID_COORDINATE" };
  }
  // (0,0) 은 위치 미확정 기기에서 흔히 나오는 값이므로 거부
  if (lat === 0 && lng === 0) return { ok: false, reason: "INVALID_COORDINATE" };
  if (!Number.isFinite(acc) || acc <= 0) return { ok: false, reason: "INVALID_ACCURACY" };
  if (acc > maxAccuracy) return { ok: false, reason: "LOW_ACCURACY" };
  return { ok: true, value: { latitude: lat, longitude: lng, accuracyMeters: Math.round(acc) } };
}

export function requireString(raw: unknown, field: string, max = 200): string {
  if (typeof raw !== "string" || raw.trim().length === 0 || raw.length > max) {
    throw new InputError(`${field} 값이 올바르지 않습니다.`);
  }
  return raw.trim();
}

export function requireStringArray(raw: unknown, field: string, max = 50): string[] {
  if (!Array.isArray(raw) || raw.length > max || !raw.every((v) => typeof v === "string" && v.length > 0 && v.length < 200)) {
    throw new InputError(`${field} 값이 올바르지 않습니다.`);
  }
  return [...new Set(raw as string[])];
}
