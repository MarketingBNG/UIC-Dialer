package com.usaindiacfo.uicdialer.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateFallbackTest {
    @Test fun `a version whose session Android refused goes to the installer screen`() {
        assertTrue(AppUpdater.useInstallerScreen(372, 372))
    }

    @Test fun `a newer version tries the session again`() {
        assertFalse(AppUpdater.useInstallerScreen(373, 372))
        assertFalse(AppUpdater.useInstallerScreen(372, 0))
        assertFalse(AppUpdater.useInstallerScreen(0, 0)) // unknown file name: never judged
    }

    @Test fun `no answer from Android within the wait counts as ignored`() {
        val start = 1_000_000L
        assertTrue(AppUpdater.sessionUnanswered(start, answeredAt = 0, now = start + AppUpdater.SESSION_WAIT_MS))
        assertTrue(AppUpdater.sessionUnanswered(start, answeredAt = start - 5, now = start + AppUpdater.SESSION_WAIT_MS))
    }

    @Test fun `an answer or too little time is not a failure`() {
        val start = 1_000_000L
        assertFalse(AppUpdater.sessionUnanswered(start, answeredAt = start + 500, now = start + AppUpdater.SESSION_WAIT_MS))
        assertFalse(AppUpdater.sessionUnanswered(start, answeredAt = 0, now = start + AppUpdater.SESSION_WAIT_MS - 1))
    }

    @Test fun `download page sits on the server address`() {
        assertEquals("https://calls.example/download", AppUpdater.downloadPageUrl("https://calls.example/"))
        assertEquals("https://calls.example/download", AppUpdater.downloadPageUrl("https://calls.example"))
    }
}
