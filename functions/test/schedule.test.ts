import { describe, it, expect } from "vitest";
import { evaluateSchedule, validateWindows, ShareSchedule, localParts } from "../src/lib/schedule";

const TZ = "Asia/Seoul";
/** 서울 현지 시각 → epoch ms (KST = UTC+9, 서머타임 없음) */
const kst = (iso: string) => Date.parse(`${iso}+09:00`);
const sched = (weeklyWindows: ShareSchedule["weeklyWindows"], extra: Partial<ShareSchedule> = {}): ShareSchedule => ({
  timezone: TZ,
  enabled: true,
  weeklyWindows,
  pausedUntil: null,
  ...extra,
});
// 2026-12-14 = 월요일
const MON = "2026-12-14";

describe("localParts", () => {
  it("서울 시간 기준 요일·분 계산", () => {
    expect(localParts(kst(`${MON}T08:30:15`), TZ)).toEqual({ day: 1, minute: 510, second: 15 });
    expect(localParts(kst("2026-12-20T23:59:00"), TZ).day).toBe(7);
  });
});

describe("validateWindows", () => {
  it("정상 구간 허용 및 정렬", () => {
    const w = validateWindows([
      { day: 2, start: 600, end: 700 },
      { day: 1, start: 480, end: 1320 },
    ]);
    expect(w[0].day).toBe(1);
  });
  it("시작=종료는 거부", () => {
    expect(() => validateWindows([{ day: 1, start: 600, end: 600 }])).toThrow(/같습니다/);
  });
  it("겹치는 구간 거부", () => {
    expect(() =>
      validateWindows([
        { day: 1, start: 480, end: 720 },
        { day: 1, start: 700, end: 800 },
      ]),
    ).toThrow(/겹치는/);
  });
  it("자정을 넘는 구간이 다음 날 구간과 겹치면 거부", () => {
    expect(() =>
      validateWindows([
        { day: 1, start: 1320, end: 120 }, // 월 22:00 ~ 화 02:00
        { day: 2, start: 60, end: 300 }, // 화 01:00 ~
      ]),
    ).toThrow(/겹치는/);
  });
  it("인접 구간은 허용", () => {
    expect(() =>
      validateWindows([
        { day: 1, start: 480, end: 720 },
        { day: 1, start: 720, end: 800 },
      ]),
    ).not.toThrow();
  });
  it("범위를 벗어난 값 거부", () => {
    expect(() => validateWindows([{ day: 8, start: 0, end: 10 }])).toThrow();
    expect(() => validateWindows([{ day: 1, start: -1, end: 10 }])).toThrow();
    expect(() => validateWindows([{ day: 1, start: 0, end: 1441 }])).toThrow();
  });
});

describe("evaluateSchedule", () => {
  const weekday = [1, 2, 3, 4, 5].map((day) => ({ day, start: 8 * 60, end: 22 * 60 }));
  const s = sched([...weekday, { day: 6, start: 600, end: 1440 }]);

  it("시간표 안이면 허용, 종료 시각 반환", () => {
    const now = kst(`${MON}T09:00:30`);
    const r = evaluateSchedule(s, now);
    expect(r.allowed).toBe(true);
    expect(r.allowedUntil).toBe(kst(`${MON}T22:00:00`));
  });
  it("시간표 밖이면 거부", () => {
    expect(evaluateSchedule(s, kst(`${MON}T07:59:59`)).allowed).toBe(false);
    expect(evaluateSchedule(s, kst(`${MON}T22:00:00`)).allowed).toBe(false);
    expect(evaluateSchedule(s, kst("2026-12-20T12:00:00")).reason).toBe("OUTSIDE_WINDOW"); // 일요일
  });
  it("토요일 10:00~24:00", () => {
    expect(evaluateSchedule(s, kst("2026-12-19T23:59:00")).allowed).toBe(true);
    expect(evaluateSchedule(s, kst("2026-12-20T00:00:00")).allowed).toBe(false);
  });
  it("자정을 넘는 구간: 월 22:00 ~ 화 02:00", () => {
    const n = sched([{ day: 1, start: 1320, end: 120 }]);
    expect(evaluateSchedule(n, kst(`${MON}T23:30:00`)).allowed).toBe(true);
    const r = evaluateSchedule(n, kst("2026-12-15T01:00:00"));
    expect(r.allowed).toBe(true);
    expect(r.allowedUntil).toBe(kst("2026-12-15T02:00:00"));
    expect(evaluateSchedule(n, kst("2026-12-15T02:00:00")).allowed).toBe(false);
    expect(evaluateSchedule(n, kst(`${MON}T21:59:00`)).allowed).toBe(false);
  });
  it("일요일 → 월요일로 넘어가는 구간", () => {
    const n = sched([{ day: 7, start: 1380, end: 60 }]);
    expect(evaluateSchedule(n, kst("2026-12-20T23:30:00")).allowed).toBe(true);
    const r = evaluateSchedule(n, kst("2026-12-21T00:30:00"));
    expect(r.allowed).toBe(true);
    expect(r.allowedUntil).toBe(kst("2026-12-21T01:00:00"));
  });
  it("연속된 구간은 하나로 이어서 종료 시각 계산", () => {
    const n = sched([
      { day: 1, start: 1200, end: 1440 },
      { day: 2, start: 0, end: 180 },
    ]);
    expect(evaluateSchedule(n, kst(`${MON}T21:00:00`)).allowedUntil).toBe(kst("2026-12-15T03:00:00"));
  });
  it("매일 24시간이면 종료 시각 없음", () => {
    const all = sched([1, 2, 3, 4, 5, 6, 7].map((day) => ({ day, start: 0, end: 1440 })));
    const r = evaluateSchedule(all, kst(`${MON}T12:00:00`));
    expect(r.allowed).toBe(true);
    expect(r.allowedUntil).toBeNull();
  });
  it("비활성·임시 공유 불가·시간표 없음", () => {
    const now = kst(`${MON}T09:00:00`);
    expect(evaluateSchedule({ ...s, enabled: false }, now).reason).toBe("DISABLED");
    expect(evaluateSchedule({ ...s, pausedUntil: now + 1000 }, now).reason).toBe("PAUSED");
    expect(evaluateSchedule({ ...s, pausedUntil: now - 1000 }, now).allowed).toBe(true);
    expect(evaluateSchedule(null, now).reason).toBe("NO_SCHEDULE");
  });
});
