package com.usaindiacfo.uicdialer.dialer

import com.usaindiacfo.uicdialer.data.db.DncHashDao
import com.usaindiacfo.uicdialer.sync.PrivacyFilter

/** Local do-not-call check against the hashed list (same key and hash as the client list and the server). */
class DncCheck(private val dao: DncHashDao) {
    suspend fun isDnc(number: String?): Boolean {
        val h = hashFor(number) ?: return false
        return runCatching { dao.contains(h) }.getOrDefault(false)
    }

    companion object {
        /** Before a dial the list is fetched when a quick check is due: never downloaded, or last confirmed over 5 min ago. */
        const val DIAL_MAX_AGE_MS = 5 * 60_000L
        /** In the background (sync runs after each call and periodically) it is refreshed every 30 min. */
        const val BACKGROUND_MAX_AGE_MS = 30 * 60_000L
        /** The longest a dial waits for that check; the download carries on in the background. */
        const val DIAL_WAIT_MS = 2_500L

        /** True when the list should be fetched: never downloaded, never confirmed, or confirmed too long ago. */
        fun needsSync(loaded: Boolean, checkedAtMs: Long, nowMs: Long, maxAgeMs: Long): Boolean =
            !loaded || nowMs - checkedAtMs !in 0..maxAgeMs

        /** sha256 hex of PrivacyFilter.key(number); null for numbers too short to be a phone number. */
        fun hashFor(number: String?): String? {
            if (number.isNullOrBlank()) return null
            val k = PrivacyFilter.key(number)
            if (k.length < 6) return null
            return PrivacyFilter.hashKey(k)
        }
    }
}
