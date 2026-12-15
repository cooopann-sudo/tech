package com.friendloc.app.domain

/**
 * 지도 표시 기준 (명세서 4.4)
 *  0~90초      정상
 *  90초~3분    갱신 지연
 *  3분~10분    오래된 위치 경고
 *  10분 이상   표시 금지 (서버도 반환하지 않음)
 */
enum class Freshness { FRESH, DELAYED, STALE, EXPIRED }

object FreshnessRules {
    const val FRESH_MS = 90_000L
    const val DELAYED_MS = 3 * 60_000L
    const val EXPIRE_MS = 10 * 60_000L

    fun of(updatedAtMs: Long, serverNowMs: Long): Freshness {
        val age = (serverNowMs - updatedAtMs).coerceAtLeast(0)
        return when {
            age < FRESH_MS -> Freshness.FRESH
            age <= DELAYED_MS -> Freshness.DELAYED
            age < EXPIRE_MS -> Freshness.STALE
            else -> Freshness.EXPIRED
        }
    }

    /** "방금 업데이트", "3분 전 업데이트" */
    fun relativeLabel(updatedAtMs: Long, serverNowMs: Long): String {
        val sec = ((serverNowMs - updatedAtMs) / 1000).coerceAtLeast(0)
        return if (sec < 60) "방금 업데이트" else "${sec / 60}분 전 업데이트"
    }

    fun statusLabel(f: Freshness): String = when (f) {
        Freshness.FRESH -> "위치 공유 중"
        Freshness.DELAYED -> "위치 갱신 지연"
        Freshness.STALE -> "오래된 위치"
        Freshness.EXPIRED -> "위치 공유 중지"
    }
}

/** 정확도 판단 (명세서 4.2) — 1,000m 이하만 좌표 전송 */
object AccuracyRules {
    const val MAX_ACCURACY_M = 1000f

    sealed interface Decision {
        data object Send : Decision
        data object LowAccuracy : Decision
        data object Invalid : Decision
    }

    fun decide(hasAccuracy: Boolean, accuracyM: Float, lat: Double, lng: Double): Decision {
        if (lat.isNaN() || lng.isNaN() || lat !in -90.0..90.0 || lng !in -180.0..180.0) return Decision.Invalid
        if (lat == 0.0 && lng == 0.0) return Decision.Invalid
        if (!hasAccuracy || accuracyM.isNaN() || accuracyM <= 0f) return Decision.Invalid
        return if (accuracyM <= MAX_ACCURACY_M) Decision.Send else Decision.LowAccuracy
    }
}
