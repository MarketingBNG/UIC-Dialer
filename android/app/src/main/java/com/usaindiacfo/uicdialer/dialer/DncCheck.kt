package com.usaindiacfo.uicdialer.dialer

import com.usaindiacfo.uicdialer.sync.NumberLists
import com.usaindiacfo.uicdialer.sync.PrivacyFilter
import kotlinx.coroutines.CancellationException

/**
 * Do-not-call check for one number (same key and hash as the client list and the server). The list isn't on the
 * phone: the number's group is asked for when the copy on the phone is older than the caller allows (see NumberLists).
 */
class DncCheck(private val lists: NumberLists) {
    /**
     * True / false, or null when it can't be known (offline and the number's group was never fetched).
     * Waits at most [waitMs] for the server.
     */
    suspend fun check(number: String?, maxAgeMs: Long = BACKGROUND_MAX_AGE_MS, waitMs: Long = DIAL_WAIT_MS): Boolean? {
        val h = hashFor(number) ?: return false
        return try {
            lists.status(h, maxAgeMs, waitMs).dnc
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        }
    }

    /** For screens that only warn: unknown counts as not do-not-call. */
    suspend fun isDnc(number: String?): Boolean = check(number) == true

    /**
     * Only what's on the phone already (no waiting), for places that can't wait for the network: true / false, or
     * null when this number's group was never fetched (callers must treat that as "not known", not as safe).
     */
    suspend fun cachedStatus(number: String?): Boolean? {
        val h = hashFor(number) ?: return false
        return try {
            lists.cached(h).dnc
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        }
    }

    /** Fetches the groups of [numbers] ahead (e.g. before posting reminders with a "Call now" button). */
    suspend fun prefetch(numbers: List<String?>) {
        val hashes = numbers.mapNotNull(::hashFor).distinct()
        if (hashes.isEmpty()) return
        try {
            lists.prefetch(hashes, BACKGROUND_MAX_AGE_MS)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
        }
    }

    /** After marking a number do-not-call: the next check asks the server instead of the old copy. */
    suspend fun forget(number: String?) {
        val h = hashFor(number) ?: return
        try {
            lists.forget(h)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
        }
    }

    companion object {
        /** Before a dial the number's group is re-checked when the copy on the phone is older than this. */
        const val DIAL_MAX_AGE_MS = 5 * 60_000L
        /** Elsewhere (contact screen, reminders) a 30-minute-old copy is fine. */
        const val BACKGROUND_MAX_AGE_MS = 30 * 60_000L
        /** The longest a dial waits for that check. */
        const val DIAL_WAIT_MS = 2_500L

        /** True when a copy fetched at [checkedAtMs] is too old (or from a clock that went backwards). */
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
