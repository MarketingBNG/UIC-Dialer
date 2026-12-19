package com.usaindiacfo.uicdialer.sync

import com.usaindiacfo.uicdialer.data.db.NumberBucketDao
import com.usaindiacfo.uicdialer.data.db.NumberBucketEntity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Client-list and do-not-call checks without the lists on the phone. The server used to send sha256 of every listed
 * number, which anyone could turn back into numbers. Now the phone asks for the group of a number's hash (its first
 * [PREFIX_LEN] characters, shared by ~10,000 possible numbers) and compares the full hashes in it itself; the server
 * never learns which number it was. Groups are kept on the phone and asked again when older than the caller allows.
 */
class NumberLists(
    private val dao: NumberBucketDao,
    /** POST /v1/device/number-lookup: prefix -> (client hashes, dnc hashes). Throws on network / server errors. */
    private val fetch: suspend (List<String>) -> Map<String, Pair<List<String>, List<String>>>,
    private val now: () -> Long = System::currentTimeMillis,
) {
    /** What the phone knows about one number: null fields = the group couldn't be fetched and isn't on the phone. */
    data class Status(val client: Boolean?, val dnc: Boolean?)

    /**
     * Makes sure the groups of [hashes] are on the phone and no older than [maxAgeMs], asking the server for the rest
     * in batches (waits at most [waitMs] in all). Groups that can't be fetched keep their older copy, if any.
     */
    suspend fun prefetch(hashes: Collection<String>, maxAgeMs: Long, waitMs: Long = DEFAULT_WAIT_MS) {
        val prefixes = hashes.map(::prefix).distinct()
        if (prefixes.isEmpty()) return
        val have = dao.get(prefixes).associateBy { it.prefix }
        val due = prefixes.filter { p -> have[p]?.let { now() - it.fetchedAt !in 0..maxAgeMs } ?: true }
        if (due.isEmpty()) return
        withTimeoutOrNull(waitMs) {
            for (batch in due.chunked(MAX_PER_REQUEST)) {
                val got = try {
                    fetch(batch)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    return@withTimeoutOrNull // offline or refused: older copies stay in use
                }
                val at = now()
                dao.putAll(batch.map { p ->
                    val (c, d) = got[p] ?: (emptyList<String>() to emptyList())
                    NumberBucketEntity(p, c.joinToString(","), d.joinToString(","), at)
                })
            }
        }
    }

    /** Status of one number's hash after making its group fresh enough (see [prefetch]). */
    suspend fun status(hash: String, maxAgeMs: Long, waitMs: Long = DEFAULT_WAIT_MS): Status {
        prefetch(listOf(hash), maxAgeMs, waitMs)
        return cached(hash)
    }

    /** What's already on the phone (any age), without asking the server. */
    suspend fun cached(hash: String): Status {
        val b = dao.get(listOf(prefix(hash))).firstOrNull() ?: return Status(null, null)
        return Status(hash in b.client.split(','), hash in b.dnc.split(','))
    }

    /** Drops the number's group so the next check asks the server (after marking it do-not-call). */
    suspend fun forget(hash: String) = dao.forget(prefix(hash))

    companion object {
        /** Must match the server's PREFIX_LEN (server/src/routes/numberLookup.ts). */
        const val PREFIX_LEN = 5
        const val MAX_PER_REQUEST = 200
        const val DEFAULT_WAIT_MS = 10_000L
        /** Client-list groups: the list changes rarely; a day-old group is fine for upload decisions. */
        const val CLIENT_MAX_AGE_MS = 6 * 3600_000L

        fun prefix(hash: String) = hash.take(PREFIX_LEN)
    }
}
