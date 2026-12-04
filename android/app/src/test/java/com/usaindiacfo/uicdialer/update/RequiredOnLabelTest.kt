package com.usaindiacfo.uicdialer.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.ZoneId

class RequiredOnLabelTest {
    private val ist = ZoneId.of("Asia/Kolkata")

    @Test fun formatsInThePhonesZone() {
        assertEquals("7 Dec", requiredOnLabel("2026-12-07T05:00:00.000Z", ist))
        assertEquals("8 Dec", requiredOnLabel("2026-12-07T20:00:00Z", ist)) // after midnight in India
    }

    @Test fun unknownOrBadIsNull() {
        assertNull(requiredOnLabel(null, ist))
        assertNull(requiredOnLabel("soon", ist))
    }
}
