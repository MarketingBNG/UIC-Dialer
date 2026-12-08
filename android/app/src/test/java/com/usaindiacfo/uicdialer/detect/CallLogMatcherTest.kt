package com.usaindiacfo.uicdialer.detect

import com.usaindiacfo.uicdialer.data.api.Direction
import com.usaindiacfo.uicdialer.sync.PrivacyFilter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

// CallLog.Calls type constants (android.jar stubs aren't usable in JVM tests; values are inlined at compile time).
private const val INCOMING = 1
private const val OUTGOING = 2
private const val MISSED = 3

class CallLogMatcherTest {
    private val t0 = 1_700_000_000_000L
    private val a = CallLogEntry("+919876543210", OUTGOING, t0, 300, "Ravi")
    private val b = CallLogEntry("+911111111111", INCOMING, t0 + 600_000, 60, null)

    @Test fun matchesFileWrittenAtCallEnd() {
        assertSame(a, CallLogMatcher.bestMatch(listOf(a, b), t0 + 300_000 + 4_000, null))
    }

    @Test fun matchesNameStartTime() {
        assertSame(b, CallLogMatcher.bestMatch(listOf(a, b), t0 + 2 * 3600_000, t0 + 600_000 + 3_000))
    }

    @Test fun picksClosest() {
        assertSame(b, CallLogMatcher.bestMatch(listOf(a, b), t0 + 660_000 + 1_000, null))
    }

    @Test fun previousCallsFileDoesNotMatchNextCall() {
        // Prod case: 129 s call at 12:40:30, file named 12:40:38 but last written as the next call began at 12:42:49.
        val prev = CallLogEntry("+916304399850", INCOMING, t0, 129, null)
        val next = CallLogEntry("+916304399850", INCOMING, t0 + 139_400, 33, null)
        assertSame(prev, CallLogMatcher.bestMatch(listOf(prev, next), t0 + 140_000, t0 + 8_000))
        // Only the next call in the log: the file still must not attach to it.
        assertNull(CallLogMatcher.bestMatch(listOf(next), t0 + 140_000, t0 + 8_000))
    }

    @Test fun incomingShortCallAfterLongRingMatches() {
        // Rang 45 s, talked 10 s: the log says start t0 / 10 s, the file is named at the answer (t0+45 s)
        // and last written at the hang-up (t0+55 s). This used to be rejected, so the recording was never linked.
        val inc = CallLogEntry("+919811111111", INCOMING, t0, 10, null)
        assertSame(inc, CallLogMatcher.bestMatch(listOf(inc), t0 + 55_000, t0 + 45_000))
    }

    @Test fun outgoingShortCallAfterLongRingMatches() {
        // Outgoing calls ring too: the log starts at the dial, the recorder at the answer (prod median 13 s, up to 44 s).
        val out = CallLogEntry("+919811111111", OUTGOING, t0, 10, null)
        assertSame(out, CallLogMatcher.bestMatch(listOf(out), t0 + 55_000, t0 + 45_000))
    }

    @Test fun recordingDoesNotGoToTheNextNumberDialled() {
        // Prod 8 Dec 16:32: dialled 9425012401 (rang 22 s, talked 13 s), then 8128669330 nobody answered.
        // File "Call 9425012401_261208_163227.m4a" was last written as the second dial started, so by time alone
        // it matched the unanswered call.
        val real = CallLogEntry("9425012401", OUTGOING, t0, 13, null)
        val next = CallLogEntry("8128669330", OUTGOING, t0 + 48_932, 0, null)
        val nameAt = t0 + 21_722
        val modified = t0 + 49_000
        assertSame(real, CallLogMatcher.bestMatch(listOf(real, next), modified, nameAt, "9425012401"))
        // Name-only file (no number): the answered call still wins over the unanswered one.
        assertSame(real, CallLogMatcher.bestMatch(listOf(real, next), modified, nameAt, null))
    }

    @Test fun recordingDoesNotGoToThePreviousUnansweredCall() {
        // Prod 5 Dec: unanswered 0 s call at 11:30:11, then the real 87 s call at 11:31:46, file named 11:31:54.
        val prev = CallLogEntry("9811111111", OUTGOING, t0, 0, null)
        val real = CallLogEntry("9822222222", OUTGOING, t0 + 95_000, 87, null)
        assertSame(real, CallLogMatcher.bestMatch(listOf(prev, real), t0 + 95_000 + 8_000 + 87_000, t0 + 103_000, "9822222222"))
    }

    @Test fun fileWithAnotherNumberNeverMatches() {
        // Its own call is not in the log yet: no match, so the file keeps its own number and time.
        val other = CallLogEntry("+918128669330", OUTGOING, t0, 30, null)
        assertNull(CallLogMatcher.bestMatch(listOf(other), t0 + 30_000, t0 + 5_000, "+919425012401"))
        // The same number written differently still matches.
        assertSame(other, CallLogMatcher.bestMatch(listOf(other), t0 + 30_000, t0 + 5_000, "08128669330"))
    }

    @Test fun unansweredCallStillMatchesWhenNothingElseFits() {
        val only = CallLogEntry("9811111111", OUTGOING, t0, 0, null)
        assertSame(only, CallLogMatcher.bestMatch(listOf(only), t0 + 5_000, t0 + 1_000, "9811111111"))
    }

    @Test fun noMatchOutsideTolerance() {
        assertNull(CallLogMatcher.bestMatch(listOf(a), t0 + 300_000 + CallLogMatcher.RING_MS + CallLogMatcher.TOLERANCE_MS + 1, null))
    }

    @Test fun ignoresMissedCalls() {
        val missed = CallLogEntry("123", MISSED, t0, 0, null)
        assertNull(CallLogMatcher.bestMatch(listOf(missed), t0, null))
    }

    @Test fun resolvePrefersCallLogThenName() {
        val parsed = ParsedName(phone = "999", contactName = "From Name", startedAt = t0 - 5)
        val m = CallLogMatcher.resolve(a, parsed, t0 + 300_000)
        assertEquals("+919876543210", m.phone)
        assertEquals("Ravi", m.contactName)
        assertEquals(Direction.OUTGOING, m.direction)
        assertEquals(t0, m.startedAt)
        assertEquals(300, m.durationS)

        val f = CallLogMatcher.resolve(null, parsed, t0 + 300_000)
        assertEquals("999", f.phone)
        assertEquals(Direction.UNKNOWN, f.direction)
        assertEquals(t0 - 5, f.startedAt)
        assertNull(f.durationS)
        assertEquals(t0 + 1, CallLogMatcher.resolve(null, ParsedName(), t0 + 1).startedAt)
    }

    @Test fun excludedNumbersCompareLastTenDigits() {
        assertTrue(PrivacyFilter.isExcluded("+91 98765 43210", listOf("098765-43210")))
        assertFalse(PrivacyFilter.isExcluded("+91 98765 43211", listOf("9876543210")))
        assertFalse(PrivacyFilter.isExcluded(null, listOf("9876543210")))
    }
}
