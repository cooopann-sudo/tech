import { describe, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { checkLocation, normalizePhone, maskPhone, normalizeDisplayName } from "../src/lib/validation";
import {
  generateInviteCode,
  normalizeInviteCode,
  formatInviteCode,
  INVITE_ALPHABET,
  hmac,
  encryptJson,
  decryptJson,
} from "../src/lib/crypto";

describe("checkLocation", () => {
  it("정확도 1,000m 이하만 허용", () => {
    expect(checkLocation({ latitude: 37.5, longitude: 127, accuracyMeters: 35 }, 1000).ok).toBe(true);
    expect(checkLocation({ latitude: 37.5, longitude: 127, accuracyMeters: 1000 }, 1000).ok).toBe(true);
    expect(checkLocation({ latitude: 37.5, longitude: 127, accuracyMeters: 1000.5 }, 1000)).toEqual({ ok: false, reason: "LOW_ACCURACY" });
  });
  it("정확도 값이 없거나 비정상이면 거부", () => {
    expect(checkLocation({ latitude: 37.5, longitude: 127 }, 1000)).toEqual({ ok: false, reason: "INVALID_ACCURACY" });
    expect(checkLocation({ latitude: 37.5, longitude: 127, accuracyMeters: 0 }, 1000).ok).toBe(false);
    expect(checkLocation({ latitude: 37.5, longitude: 127, accuracyMeters: -5 }, 1000).ok).toBe(false);
    expect(checkLocation({ latitude: 37.5, longitude: 127, accuracyMeters: NaN }, 1000).ok).toBe(false);
  });
  it("위도·경도 범위 검증", () => {
    expect(checkLocation({ latitude: 91, longitude: 127, accuracyMeters: 10 }, 1000).ok).toBe(false);
    expect(checkLocation({ latitude: 37, longitude: 181, accuracyMeters: 10 }, 1000).ok).toBe(false);
    expect(checkLocation({ latitude: 0, longitude: 0, accuracyMeters: 10 }, 1000).ok).toBe(false);
    expect(checkLocation(null, 1000).ok).toBe(false);
  });
});

describe("연락처", () => {
  it("정규화와 마스킹", () => {
    expect(normalizePhone("010-1234-5678")).toBe("01012345678");
    expect(normalizePhone("+82 10 1234 5678")).toBe("01012345678");
    expect(maskPhone("01012345678")).toBe("010-****-5678");
    expect(() => normalizePhone("02-123-4567")).toThrow();
  });
  it("이름 검증", () => {
    expect(normalizeDisplayName("  민수  ")).toBe("민수");
    expect(() => normalizeDisplayName("")).toThrow();
    expect(() => normalizeDisplayName("가".repeat(21))).toThrow();
  });
});

describe("초대 코드", () => {
  it("12자, 허용 문자만 사용, 숫자만으로 된 짧은 코드 아님", () => {
    const codes = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const c = generateInviteCode(12);
      expect(c).toHaveLength(12);
      for (const ch of c) expect(INVITE_ALPHABET).toContain(ch);
      codes.add(c);
    }
    expect(codes.size).toBe(2000);
  });
  it("입력 정규화", () => {
    const c = generateInviteCode(12);
    expect(normalizeInviteCode(formatInviteCode(c).toLowerCase(), 12)).toBe(c);
    expect(normalizeInviteCode("1234", 12)).toBeNull();
    expect(normalizeInviteCode("ABCD-EFGH-IJK0", 12)).toBeNull(); // I, 0 은 사용하지 않는 문자
  });
  it("해시는 목적별로 분리되고 원문을 포함하지 않음", () => {
    const h1 = hmac("pepper", "invite", "ABCDEFGHJKLM");
    expect(h1).not.toContain("ABCDEFGHJKLM");
    expect(h1).not.toBe(hmac("pepper", "phone", "ABCDEFGHJKLM"));
    expect(h1).not.toBe(hmac("pepper2", "invite", "ABCDEFGHJKLM"));
  });
});

describe("좌표 암호화", () => {
  const key = randomBytes(32).toString("base64");
  it("암복호화 왕복", () => {
    const blob = encryptJson(key, "uid1", { latitude: 37.1, longitude: 127.2 });
    expect(blob.data).not.toContain("37.1");
    expect(decryptJson(key, "uid1", blob)).toEqual({ latitude: 37.1, longitude: 127.2 });
  });
  it("다른 사용자 문서로 옮기면 복호화 실패", () => {
    const blob = encryptJson(key, "uid1", { latitude: 37.1, longitude: 127.2 });
    expect(() => decryptJson(key, "uid2", blob)).toThrow();
  });
});
