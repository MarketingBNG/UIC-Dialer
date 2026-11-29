package com.usaindiacfo.uicdialer.dialer

import com.usaindiacfo.uicdialer.data.api.ContactDto
import com.usaindiacfo.uicdialer.data.api.CreateActivityRequest
import com.usaindiacfo.uicdialer.data.api.ActivityType
import com.usaindiacfo.uicdialer.data.api.DeviceConfig
import com.usaindiacfo.uicdialer.data.db.PendingActivityEntity
import com.usaindiacfo.uicdialer.data.db.toRequest
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LeadFieldsTest {
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true }

    @Test fun defaultsWhenServerSendsNothing() {
        assertEquals(10, LeadFields.statuses(DeviceConfig()).size)
        assertEquals(LeadFields.DEFAULT_TAGS, LeadFields.allowedTags(null))
        assertEquals(listOf("A"), LeadFields.allowedTags(DeviceConfig(allowedTags = listOf("A"))))
    }

    @Test fun oldServerPayloadsDecode() {
        val cfg = json.decodeFromString<DeviceConfig>("{}")
        assertTrue(cfg.allowedTags.isEmpty())
        val c = json.decodeFromString<ContactDto>("""{"id":"1","phoneE164":"+1"}""")
        assertNull(c.leadStatus); assertTrue(c.tags.isEmpty()); assertNull(c.crm)
        val n = json.decodeFromString<ContactDto>(
            """{"id":"1","phoneE164":"+1","leadStatus":"Qualified","tags":["CNR"],"crm":{"status":"ERROR","error":"x","syncedAt":null,"queued":true}}""",
        )
        assertEquals("Qualified", n.leadStatus); assertEquals(listOf("CNR"), n.tags); assertEquals("ERROR", n.crm?.status)
    }

    @Test fun toggleAndPick() {
        assertEquals(listOf("A"), LeadFields.toggle(emptyList(), "A"))
        assertEquals(emptyList<String>(), LeadFields.toggle(listOf("A"), "A"))
        val full = (1..30).map { "t$it" }
        assertEquals(full, LeadFields.toggle(full, "x"))
        assertEquals(emptyList<String>(), LeadFields.toggle(emptyList(), "x".repeat(51)))
        assertNull(LeadFields.pickStatus("Qualified", "Qualified"))
        assertEquals("Dead Lead", LeadFields.pickStatus("Qualified", "Dead Lead"))
    }

    @Test fun choicesKeepRemovedTagsOnContact() {
        assertEquals(listOf("A", "B", "Old"), LeadFields.tagChoices(listOf("A", "B"), listOf("B", "Old")))
        assertTrue(LeadFields.sameTags(listOf("A", "B"), listOf("B", "A")))
        assertFalse(LeadFields.sameTags(listOf("A"), listOf("A", "B")))
    }

    private fun row(leadStatus: String? = null, set: Boolean = false, tags: List<String>? = null) = PendingActivityEntity(
        clientId = "c", phone = "+1", type = ActivityType.CALL, outcome = null, note = null, followUpAt = null,
        durationS = null, occurredAt = "2026-01-01T00:00:00Z", name = null, company = null,
        leadStatus = leadStatus, leadStatusSet = set, tags = LeadFields.encodeTags(tags),
    )

    private fun wire(r: PendingActivityEntity) = json.encodeToString(CreateActivityRequest.serializer(), r.toRequest())

    @Test fun queuedRowWireFormat() {
        val unchanged = wire(row())
        assertFalse(unchanged.contains("leadStatus")); assertFalse(unchanged.contains("tags"))
        assertTrue(wire(row(null, set = true)).contains("\"leadStatus\":null"))
        val set = wire(row("Qualified", set = true, tags = listOf("Prospect/Hot", "CNR")))
        assertTrue(set, set.contains("\"leadStatus\":\"Qualified\""))
        assertTrue(set, set.contains("\"tags\":[\"Prospect/Hot\",\"CNR\"]"))
        assertTrue(wire(row(tags = emptyList())).contains("\"tags\":[]"))
    }
}
