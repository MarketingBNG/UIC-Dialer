package com.usaindiacfo.uicdialer.sync

import org.junit.Assert.assertEquals
import org.junit.Test

class DiagTest {
    @Test fun `names the request without ids or query`() {
        assertEquals("GET /v1/me/today: 500", Diag.apiErrorText("GET", "/v1/me/today", 500))
        assertEquals(
            "POST /v1/calls/:id/audio: 413",
            Diag.apiErrorText("POST", "/v1/calls/019a24a6-2787-70ed-964b-326b86095424/audio", 413),
        )
        assertEquals("GET /v1/contacts/:id: 403", Diag.apiErrorText("GET", "/v1/contacts/12345?x=98765", 403))
        assertEquals("GET /v1/followups/today: 429", Diag.apiErrorText("GET", "/v1/followups/today?v=2", 429))
    }

    @Test fun `update log keeps the last lines and folds repeats`() {
        val u = com.usaindiacfo.uicdialer.update.UpdateStatus
        var log: String? = null
        log = u.appendLog(log, "Up to date", 1_000)
        log = u.appendLog(log, "Up to date", 2_000) // same again: only the time moves
        log = u.appendLog(log, "Downloading v1.0.20\n(required)", 3_000)
        assertEquals("2000\tUp to date\n3000\tDownloading v1.0.20 (required)", log)
        repeat(50) { log = u.appendLog(log, "step $it", 4_000L + it) }
        assertEquals(u.LOG_LINES, log!!.lines().size)
        assertEquals("4049\tstep 49", log!!.lines().last())
    }
}
