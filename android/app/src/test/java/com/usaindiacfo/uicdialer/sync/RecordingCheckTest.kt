package com.usaindiacfo.uicdialer.sync

import com.usaindiacfo.uicdialer.detect.CallLogEntry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RecordingCheckTest {
    @Test fun thresholdsFromConfig() {
        val rc = com.usaindiacfo.uicdialer.data.api.RecordingCheckConfig(nagCalls = 2, nagDays = 1, minCallSec = 90)
        // 60 s calls are ignored at minCallSec 90; two 120 s calls are enough at nagCalls 2.
        val calls = listOf(call(60), call(120), call(180, dur = 120), call(240, dur = 120))
        assertEquals(now - 240 * min, RecordingCheck.windowStart(calls, now, rc))
        assertTrue(RecordingCheck.looksOff(calls, now, rc) { 0 })
        // Outside nagDays (1 day) they don't count.
        val old = listOf(call(26 * 60, dur = 120), call(27 * 60, dur = 120))
        assertNull(RecordingCheck.windowStart(old, now, rc))
        // Default needs 3 calls.
        assertNull(RecordingCheck.windowStart(listOf(call(180, dur = 120), call(240, dur = 120)), now))
    }

    @Test fun noRecordingFlagThreshold() {
        assertTrue(DeviceHealth.callsWithoutRecordings(3, 0, noRecCalls = 2))
        assertFalse(DeviceHealth.callsWithoutRecordings(3, 0))
    }

    private val now = 1_000_000_000_000L
    private val min = 60_000L
    private fun call(agoMin: Long, dur: Int = 60) = CallLogEntry("9876543210", 2, now - agoMin * min, dur, null)

    @Test fun needsThreeConnectedCalls() {
        assertNull(RecordingCheck.windowStart(listOf(call(60), call(120)), now))
        // Short calls (under 30 s) don't count.
        assertNull(RecordingCheck.windowStart(listOf(call(60), call(120), call(180, dur = 5)), now))
    }

    @Test fun ignoresCallsJustEnded() {
        assertNull(RecordingCheck.windowStart(listOf(call(2), call(120), call(180)), now))
    }

    @Test fun windowStartsAtThirdNewestCall() {
        assertEquals(now - 180 * min, RecordingCheck.windowStart(listOf(call(60), call(120), call(180), call(600)), now))
    }

    @Test fun offOnlyWhenNoRecordingsInWindow() {
        val calls = listOf(call(60), call(120), call(180))
        assertTrue(RecordingCheck.looksOff(calls, now) { 0 })
        assertFalse(RecordingCheck.looksOff(calls, now) { 1 })
        assertFalse(RecordingCheck.looksOff(calls.take(2), now) { 0 })
    }
}
