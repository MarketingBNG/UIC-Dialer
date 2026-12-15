package com.usaindiacfo.uicdialer.detect

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Company recording folders can't be switched off on the phone; only extra folders found by setup can. */
class RecorderFoldersTest {
    private val company = listOf("Recordings/Call", "MIUI/sound_recorder/call_rec")

    @Test fun companyFoldersParentsAndChildrenAreCompany() {
        assertTrue(RecorderScanner.isCompanyFolder("Recordings/Call", company))
        assertTrue(RecorderScanner.isCompanyFolder("/recordings/call/", company))
        assertTrue(RecorderScanner.isCompanyFolder("Recordings", company)) // above: unticking it would hide Recordings/Call
        assertTrue(RecorderScanner.isCompanyFolder("Recordings/Call/Old", company)) // inside
        assertFalse(RecorderScanner.isCompanyFolder("Recordings/Voice Recorder", company))
        assertFalse(RecorderScanner.isCompanyFolder("Recordings/Callback", company))
    }

    @Test fun untickedCompanyFoldersAreIgnored() {
        val off = RecorderScanner.effectiveExcluded(company, setOf("Recordings/Call", "Recordings", "Music/Voice notes"))
        assertEquals(listOf("music/voice notes"), off)
    }

    @Test fun defaultsCountAsCompanyFoldersUntilTheListArrives() {
        assertTrue(RecorderScanner.isCompanyFolder("Recordings/Call", emptyList()))
        assertEquals(emptyList<String>(), RecorderScanner.effectiveExcluded(emptyList(), setOf("Recordings/Call")))
    }
}
