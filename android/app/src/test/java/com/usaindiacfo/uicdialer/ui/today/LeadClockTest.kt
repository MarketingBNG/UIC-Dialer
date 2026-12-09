package com.usaindiacfo.uicdialer.ui.today

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

class LeadClockTest {
    // 2026-11-18 10:00 IST
    private val now = Instant.parse("2026-11-18T04:30:00Z").toEpochMilli()

    @Test fun countsDownToTheCallByTime() {
        assertEquals("Call within 4 min" to false, LeadClock.text("2026-11-18T04:34:00Z", null, now))
        assertEquals("Call within 5 min · Sales OS reassigns at 11:00 am" to false, LeadClock.text("2026-11-18T04:35:00Z", "2026-11-18T05:30:00Z", now))
    }

    @Test fun showsHowLateOncePassed() {
        assertEquals("Call-by time passed 6 min ago" to true, LeadClock.text("2026-11-18T04:24:00Z", "2026-11-18T04:00:00Z", now))
    }

    @Test fun nothingWithoutACallByTime() {
        assertNull(LeadClock.text(null, "2026-11-18T05:30:00Z", now))
    }
}
