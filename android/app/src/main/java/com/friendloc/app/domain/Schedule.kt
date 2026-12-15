package com.friendloc.app.domain

/**
 * 개인별 공유 가능 시간표. 서버(functions/src/lib/schedule.ts)와 같은 표현을 쓴다.
 * day: 1=월 … 7=일, start: 0~1439분, end: 1~1440분, end < start 이면 자정 넘김.
 */
data class TimeWindow(val day: Int, val start: Int, val end: Int) {
    val crossesMidnight: Boolean get() = end < start
}

data class ScheduleState(
    val enabled: Boolean = true,
    val windows: List<TimeWindow> = emptyList(),
    val pausedUntil: Long? = null,
)

object ScheduleRules {
    val DAY_NAMES = listOf("월", "화", "수", "목", "금", "토", "일")

    fun dayName(day: Int) = DAY_NAMES[(day - 1).coerceIn(0, 6)]

    fun formatMinute(m: Int): String = "%02d:%02d".format(m / 60, m % 60)

    fun formatWindow(w: TimeWindow): String =
        "${formatMinute(w.start)}~${formatMinute(w.end)}" + if (w.crossesMidnight) " (다음 날)" else ""

    /** 저장 전 검증. 문제가 없으면 null, 있으면 사용자에게 보여줄 메시지 */
    fun validate(windows: List<TimeWindow>): String? {
        windows.forEachIndexed { i, w ->
            if (w.day !in 1..7) return "${i + 1}번째 구간의 요일이 올바르지 않습니다."
            if (w.start !in 0..1439 || w.end !in 1..1440) return "${i + 1}번째 구간의 시각이 올바르지 않습니다."
            if (w.start == w.end) return "${dayName(w.day)}요일 구간의 시작과 종료 시각이 같습니다."
        }
        val intervals = windows.flatMap(::toWeekIntervals).sortedBy { it.first }
        for (i in 1 until intervals.size) {
            if (intervals[i].first < intervals[i - 1].second) return "겹치는 시간 구간이 있습니다. 구간을 조정해 주세요."
        }
        return null
    }

    fun toWeekIntervals(w: TimeWindow): List<Pair<Int, Int>> {
        val week = 7 * 1440
        val base = (w.day - 1) * 1440
        val s = base + w.start
        val e = base + if (w.end > w.start) w.end else w.end + 1440
        return if (e <= week) listOf(s to e) else listOf(s to week, 0 to (e - week))
    }

    /** 한 요일의 구간을 모든 요일에 복사 */
    fun copyToAllDays(windows: List<TimeWindow>, fromDay: Int): List<TimeWindow> {
        val src = windows.filter { it.day == fromDay }
        return (1..7).flatMap { d -> src.map { it.copy(day = d) } }
    }
}
