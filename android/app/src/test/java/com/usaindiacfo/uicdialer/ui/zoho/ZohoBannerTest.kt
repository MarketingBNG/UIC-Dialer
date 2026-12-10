package com.usaindiacfo.uicdialer.ui.zoho

import com.usaindiacfo.uicdialer.data.api.ZohoStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlinx.serialization.json.Json

class ZohoBannerTest {
    @Test fun hiddenWhenOffConnectedOrUnknown() {
        assertNull(zohoBannerText(null))
        assertNull(zohoBannerText(ZohoStatus(available = false)))
        assertNull(zohoBannerText(ZohoStatus(available = true, connected = true)))
    }

    @Test fun asksToConnectOrReconnect() {
        assertNotNull(zohoBannerText(ZohoStatus(available = true)))
        assertTrue(zohoBannerText(ZohoStatus(available = true, needsReconnect = true))!!.contains("again"))
    }

    @Test fun parsesServerAnswer() {
        val s = Json { ignoreUnknownKeys = true; explicitNulls = false; coerceInputValues = true }.decodeFromString(ZohoStatus.serializer(), """{"available":true,"connected":false,"zohoEmail":null,"needsReconnect":true,"lastError":"x","connectedAt":null}""")
        assertEquals(ZohoStatus(available = true, needsReconnect = true), s)
    }
}
