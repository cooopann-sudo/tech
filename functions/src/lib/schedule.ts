/**
 * 개인별 위치 공유 가능 시간표 (명세서 5장).
 *
 * - day: 1=월 … 7=일 (ISO 요일)
 * - start: 0~1439 (자정 기준 분)
 * - end: 1~1440 (1440 = 24:00)
 * - end < start 이면 자정을 넘어 다음 날 end 까지 이어지는 구간
 * - end == start 는 유효하지 않음
 *
 * 이 모듈은 순수 함수만 포함하며 서버 시각(nowMs)을 인자로 받는다.
 */

export interface WeeklyWindow {
  day: number;
  start: number;
  end: number;
}

export interface ShareSchedule {
  timezone: string;
  enabled: boolean;
  weeklyWindows: WeeklyWindow[];
  /** 임시 공유 불가: 이 시각(ms)까지 공유 불가. null 이면 해제 */
  pausedUntil: number | null;
}

const WEEK_MIN = 7 * 1440;

export class ScheduleValidationError extends Error {}

export function validateWindows(raw: unknown): WeeklyWindow[] {
  if (!Array.isArray(raw)) throw new ScheduleValidationError("시간표 형식이 올바르지 않습니다.");
  if (raw.length > 70) throw new ScheduleValidationError("시간 구간이 너무 많습니다.");
  const windows: WeeklyWindow[] = raw.map((w, i) => {
    const day = Number((w as WeeklyWindow)?.day);
    const start = Number((w as WeeklyWindow)?.start);
    const end = Number((w as WeeklyWindow)?.end);
    if (![day, start, end].every(Number.isInteger)) {
      throw new ScheduleValidationError(`${i + 1}번째 구간의 값이 올바르지 않습니다.`);
    }
    if (day < 1 || day > 7) throw new ScheduleValidationError(`${i + 1}번째 구간의 요일이 올바르지 않습니다.`);
    if (start < 0 || start > 1439 || end < 1 || end > 1440) {
      throw new ScheduleValidationError(`${i + 1}번째 구간의 시각이 올바르지 않습니다.`);
    }
    if (start === end || (start === 0 && end === 0)) {
      throw new ScheduleValidationError(`${i + 1}번째 구간의 시작과 종료 시각이 같습니다.`);
    }
    return { day, start, end };
  });
  const intervals = windows.flatMap(toWeekIntervals).sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < intervals.length; i++) {
    if (intervals[i][0] < intervals[i - 1][1]) {
      throw new ScheduleValidationError("겹치는 시간 구간이 있습니다. 구간을 합치거나 조정해 주세요.");
    }
  }
  return windows.sort((a, b) => a.day - b.day || a.start - b.start);
}

/** 한 구간을 주(週) 기준 분 구간 [s, e) 들로 변환. 일요일→월요일로 넘어가면 둘로 나눈다. */
export function toWeekIntervals(w: WeeklyWindow): Array<[number, number]> {
  const base = (w.day - 1) * 1440;
  const s = base + w.start;
  const e = base + (w.end > w.start ? w.end : w.end + 1440);
  if (e <= WEEK_MIN) return [[s, e]];
  return [
    [s, WEEK_MIN],
    [0, e - WEEK_MIN],
  ];
}

/** 주어진 시간대에서 nowMs 의 (ISO 요일, 자정 이후 분, 초) */
export function localParts(nowMs: number, timezone: string): { day: number; minute: number; second: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]));
  const dayMap: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  return {
    day: dayMap[parts.weekday],
    minute: Number(parts.hour) * 60 + Number(parts.minute),
    second: Number(parts.second),
  };
}

export interface ScheduleStatus {
  allowed: boolean;
  /** 허용 중이면 현재 허용 구간이 끝나는 시각(ms). 시간표가 끊김없이 계속되면 null */
  allowedUntil: number | null;
  reason: "OK" | "DISABLED" | "PAUSED" | "OUTSIDE_WINDOW" | "NO_SCHEDULE";
}

export function evaluateSchedule(schedule: ShareSchedule | null | undefined, nowMs: number): ScheduleStatus {
  if (!schedule || schedule.weeklyWindows.length === 0) {
    return { allowed: false, allowedUntil: null, reason: "NO_SCHEDULE" };
  }
  if (!schedule.enabled) return { allowed: false, allowedUntil: null, reason: "DISABLED" };
  if (schedule.pausedUntil && schedule.pausedUntil > nowMs) {
    return { allowed: false, allowedUntil: null, reason: "PAUSED" };
  }
  const { day, minute, second } = localParts(nowMs, schedule.timezone);
  const weekMinute = (day - 1) * 1440 + minute;
  const intervals = mergeIntervals(schedule.weeklyWindows.flatMap(toWeekIntervals));
  const hit = intervals.find(([s, e]) => s <= weekMinute && weekMinute < e);
  if (!hit) return { allowed: false, allowedUntil: null, reason: "OUTSIDE_WINDOW" };

  // 구간 끝을 따라가며 주 경계(일→월)를 넘어 이어지는 구간까지 연결
  let endWeekMinute = hit[1];
  let total = hit[1] - weekMinute;
  let guard = 0;
  while (endWeekMinute === WEEK_MIN && guard++ < 2) {
    const next = intervals.find(([s]) => s === 0);
    if (!next) break;
    if (next[1] >= WEEK_MIN) return { allowed: true, allowedUntil: null, reason: "OK" };
    total += next[1];
    endWeekMinute = next[1];
  }
  if (total >= WEEK_MIN) return { allowed: true, allowedUntil: null, reason: "OK" };
  const allowedUntil = nowMs - second * 1000 - (nowMs % 1000) + total * 60_000;
  return { allowed: true, allowedUntil, reason: "OK" };
}

export function mergeIntervals(list: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...list].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}
