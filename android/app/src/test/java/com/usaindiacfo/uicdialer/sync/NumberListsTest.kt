package com.usaindiacfo.uicdialer.sync

import com.usaindiacfo.uicdialer.data.db.NumberBucketDao
import com.usaindiacfo.uicdialer.data.db.NumberBucketEntity
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.IOException

class NumberListsTest {
    private class Dao : NumberBucketDao {
        val rows = mutableMapOf<String, NumberBucketEntity>()
        override suspend fun get(prefixes: List<String>) = prefixes.mapNotNull(rows::get)
        override suspend fun putAll(rows: List<NumberBucketEntity>) { rows.forEach { this.rows[it.prefix] = it } }
        override suspend fun forget(prefix: String) { rows.remove(prefix) }
        override suspend fun clear() = rows.clear()
    }

    private val client = PrivacyFilter.hashKey("9876543210")
    private val dnc = PrivacyFilter.hashKey("9000011111")
    private val other = PrivacyFilter.hashKey("9123456789")
    private var now = 1_000_000_000L
    private val asked = mutableListOf<List<String>>()
    private var offline = false
    private val server: suspend (List<String>) -> Map<String, Pair<List<String>, List<String>>> = { prefixes ->
        asked += prefixes
        if (offline) throw IOException("offline")
        prefixes.associateWith { p -> listOf(client).filter { it.startsWith(p) } to listOf(dnc).filter { it.startsWith(p) } }
    }

    @Test fun onlyTheNumbersGroupIsAskedForAndTheFullHashIsComparedOnThePhone() = runBlocking {
        val lists = NumberLists(Dao(), server) { now }
        assertEquals(NumberLists.Status(client = true, dnc = false), lists.status(client, 60_000))
        assertEquals(NumberLists.Status(client = false, dnc = true), lists.status(dnc, 60_000))
        assertEquals(NumberLists.Status(client = false, dnc = false), lists.status(other, 60_000))
        // Only 5-character prefixes ever leave the phone.
        assertEquals(true, asked.flatten().all { it.length == NumberLists.PREFIX_LEN })
    }

    @Test fun aFreshGroupIsNotAskedForAgainButAnOldOneIs() = runBlocking {
        val lists = NumberLists(Dao(), server) { now }
        lists.status(client, 60_000)
        lists.status(client, 60_000)
        assertEquals(1, asked.size)
        now += 61_000
        lists.status(client, 60_000)
        assertEquals(2, asked.size)
    }

    @Test fun offlineUsesTheOlderCopyAndOtherwiseSaysUnknown() = runBlocking {
        val lists = NumberLists(Dao(), server) { now }
        lists.status(dnc, 60_000)
        offline = true
        now += 3_600_000
        assertEquals(true, lists.status(dnc, 60_000).dnc) // stale copy still blocks the dial
        assertEquals(NumberLists.Status(null, null), lists.status(other, 60_000)) // never fetched: unknown
    }

    @Test fun prefetchAsksForManyGroupsInBatches() = runBlocking {
        val lists = NumberLists(Dao(), server) { now }
        val many = (0 until 450).map { PrivacyFilter.hashKey("9${it.toString().padStart(9, '0')}") }
        lists.prefetch(many, 60_000)
        assertEquals(true, asked.all { it.size <= NumberLists.MAX_PER_REQUEST })
        assertEquals(many.map(NumberLists::prefix).distinct().size, asked.flatten().size)
    }

    @Test fun forgetMakesTheNextCheckAskAgain() = runBlocking {
        val lists = NumberLists(Dao(), server) { now }
        lists.status(dnc, 60_000)
        lists.forget(dnc)
        lists.status(dnc, 60_000)
        assertEquals(2, asked.size)
    }
}
