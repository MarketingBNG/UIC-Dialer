package com.usaindiacfo.uicdialer.data.api

import com.usaindiacfo.uicdialer.reminders.MorningHour
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Test

class DeviceConfigCallingTest {
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true }

    @Test fun oldConfigWithoutNewFieldsGetsTodaysDefaults() {
        val c = json.decodeFromString<DeviceConfig>("""{"recorderFolders":["Recordings/Call"],"liveNetwork":"wifi","businessOnly":false}""")
        assertEquals(11, c.callbackDefaultHour)
        assertEquals(CallbackSlotHours(10, 15, 18), c.callbackSlotHours)
        assertEquals(9, c.morningReminderHour)
        assertEquals(RecordingCheckConfig(5, 10, 50, 3, 2, 30), c.recordingCheck)
        assertEquals("wifi", c.liveNetwork)
    }

    @Test fun serverValuesParse() {
        val c = json.decodeFromString<DeviceConfig>(
            """{"callbackDefaultHour":19,"callbackSlotHours":{"morning":8,"afternoon":13,"evening":20},"morningReminderHour":7,""" +
                """"recordingCheck":{"flagNoRecCalls":4,"flagLowRecMinCalls":10,"flagLowRecPct":40,"nagCalls":2,"nagDays":3,"minCallSec":45,"future":1}}""",
        )
        assertEquals(19, c.callbackDefaultHour)
        assertEquals(CallbackSlotHours(8, 13, 20), c.callbackSlotHours)
        assertEquals(7, c.morningReminderHour)
        assertEquals(45, c.recordingCheck.minCallSec)
        // Cached config round-trips.
        assertEquals(c, json.decodeFromString<DeviceConfig>(json.encodeToString(DeviceConfig.serializer(), c)))
    }

    @Test fun morningHourServerDefaultUnlessRepSetOwn() {
        assertEquals(9, MorningHour.effective(null, null))
        assertEquals(7, MorningHour.effective(null, 7))
        assertEquals(10, MorningHour.effective(10, 7))
    }
}
