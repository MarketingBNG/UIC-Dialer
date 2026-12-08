package com.usaindiacfo.uicdialer.dialer

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DncFreshnessTest {
    private val now = 10_000_000L
    private val max = DncCheck.DIAL_MAX_AGE_MS

    @Test fun `a list never downloaded is always fetched`() = assertTrue(DncCheck.needsSync(false, now, now, max))

    @Test fun `a list confirmed a moment ago is not fetched again`() = assertFalse(DncCheck.needsSync(true, now - 60_000, now, max))

    @Test fun `a list confirmed too long ago is fetched`() = assertTrue(DncCheck.needsSync(true, now - max - 1, now, max))

    @Test fun `never confirmed or a clock that went backwards counts as stale`() {
        assertTrue(DncCheck.needsSync(true, 0, now, max))
        assertTrue(DncCheck.needsSync(true, now + 60_000, now, max))
    }
}
