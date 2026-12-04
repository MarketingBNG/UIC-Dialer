package com.usaindiacfo.uicdialer.ui.dialer

import com.usaindiacfo.uicdialer.callercard.CallerLookup
import com.usaindiacfo.uicdialer.data.api.ApiClient
import com.usaindiacfo.uicdialer.data.api.ApiException
import com.usaindiacfo.uicdialer.data.api.BriefRefreshResponse
import com.usaindiacfo.uicdialer.data.api.BriefResponse
import com.usaindiacfo.uicdialer.data.api.ContactBrief
import com.usaindiacfo.uicdialer.data.api.ContactByPhone
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class NextCallBriefTest {
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true }

    @Test fun oldServerByPhoneParsesWithoutBrief() {
        val r = json.decodeFromString<ContactByPhone>("""{"contact":null,"activities":[],"lastSummary":"hi"}""")
        assertNull(r.brief)
        assertNull(r.lastCoaching)
    }

    @Test fun briefResponseParsesFullAndPartial() {
        val full = json.decodeFromString<BriefResponse>(
            """{"enabled":true,"pending":false,"brief":{"recap":"r","openItems":[{"text":"price","kind":"objection"}],
            "opener":"Hi","talkingPoints":["a","b","c"],"avoid":[],"goal":"Book","callsUsed":2,"basedOnCallId":"c1",
            "updatedAt":"2026-12-03T10:00:00Z","stale":true,"extra":1},
            "lastCoaching":{"callId":"c1","startedAt":"2026-12-03T09:00:00Z","overall":70,"strengths":["x"],"improvements":["y"],"nextStep":null}}""",
        )
        assertTrue(full.brief!!.stale)
        assertEquals("objection", full.brief!!.openItems.single().kind)
        assertEquals(70, full.lastCoaching!!.overall)
        // Missing fields fall back to defaults.
        val partial = json.decodeFromString<BriefResponse>("""{"brief":{"goal":"g"}}""")
        assertFalse(partial.enabled)
        assertEquals(emptyList<String>(), partial.brief!!.talkingPoints)
    }

    @Test fun loadingThenLoaded() {
        var s = BriefStates.loading(BriefUiState())
        assertTrue(s.loading)
        s = BriefStates.loaded(s, BriefResponse(enabled = true, pending = true, brief = ContactBrief(goal = "g")))
        assertFalse(s.loading)
        assertTrue(s.enabled)
        assertTrue(s.pending)
        assertEquals("g", s.brief!!.goal)
    }

    @Test fun disabledHidesCard() {
        val s = BriefStates.loaded(BriefUiState(enabled = true), BriefResponse(enabled = false))
        assertFalse(s.enabled)
    }

    @Test fun refreshPendingAndRateLimited() {
        val base = BriefUiState(enabled = true)
        assertTrue(BriefStates.refreshed(base, BriefRefreshResponse(pending = true)).pending)
        val limited = BriefStates.refreshed(base, BriefRefreshResponse(pending = false))
        assertFalse(limited.pending)
        assertTrue(limited.message!!.contains("5 minutes"))
    }

    @Test fun refreshErrors() {
        val base = BriefUiState(enabled = true)
        assertEquals("No summarized calls yet", BriefStates.refreshFailed(base, ApiException(409, "No summarized calls yet")).message)
        assertFalse(BriefStates.refreshFailed(base, ApiException(404, "off")).enabled)
        assertEquals("offline", BriefStates.refreshFailed(base, IOException("offline")).message)
    }

    @Test fun byPhoneBriefShowsCompactPlan() {
        val s = BriefStates.fromByPhone(BriefUiState(), ContactBrief(goal = "g"), null)
        assertTrue(s.enabled)
        assertEquals(BriefUiState(), BriefStates.fromByPhone(BriefUiState(), null, null))
        val text = CallerLookup.planText(ContactBrief(goal = "Book", opener = "Hi", talkingPoints = listOf("a", "b", "c", "d")))
        assertEquals("Goal: Book\nSay: Hi\n1. a\n2. b\n3. c", text)
        assertNull(CallerLookup.planText(null))
    }

    @Test
    fun networkAnswerClearsCachedPlan() {
        val cached = BriefStates.fromByPhone(BriefUiState(), ContactBrief(goal = "old"), null)
        val s = BriefStates.fromNetwork(cached, null, null)
        assertFalse(s.enabled)
        assertEquals(null, s.brief)
    }
}
