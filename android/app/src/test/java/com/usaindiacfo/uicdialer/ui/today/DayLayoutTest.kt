package com.usaindiacfo.uicdialer.ui.today

import com.usaindiacfo.uicdialer.data.api.DayItem
import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.Instant

class DayLayoutTest {
    // 2026-12-09 16:50 IST
    private val now = Instant.parse("2026-12-09T11:20:00Z").toEpochMilli()
    private fun item(key: String, kind: String, due: String, overdue: Boolean = false) = DayItem(key = key, kind = kind, dueAt = due, overdue = overdue)

    @Test fun splitsOverdueAnytimeAndHoursInIndiaTime() {
        val l = DayLayout.build(
            listOf(
                item("old", "FOLLOW_UP", "2026-12-07T16:30:00Z", overdue = true),
                item("lead", "NEW_LEAD", "2026-12-09T05:00:00Z"),
                item("missed", "MISSED_CALL", "2026-12-09T06:00:00Z"),
                item("am", "FOLLOW_UP", "2026-12-09T05:00:00Z"), // 10:30 IST
                item("sos", "SALES_OS_CALLBACK", "2026-12-09T15:00:00Z"), // 20:30 IST: stretches the day
                item("early", "FOLLOW_UP", "2026-12-09T02:00:00Z"), // 07:30 IST
            ),
            now,
        )
        assertEquals(listOf("old"), l.overdue.map { it.key })
        assertEquals(listOf("lead", "missed"), l.anytime.map { it.key })
        assertEquals(7, l.hours.first().first)
        assertEquals(20, l.hours.last().first)
        assertEquals(listOf("am"), l.hours.first { it.first == 10 }.second.map { it.key })
        assertEquals(listOf("sos"), l.hours.first { it.first == 20 }.second.map { it.key })
        assertEquals(16, l.nowHour)
    }

    @Test fun emptyDayStillShowsWorkingHours() {
        val l = DayLayout.build(emptyList(), now)
        assertEquals((9..19).toList(), l.hours.map { it.first })
    }
}
