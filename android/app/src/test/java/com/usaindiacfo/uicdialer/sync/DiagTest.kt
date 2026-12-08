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
}
