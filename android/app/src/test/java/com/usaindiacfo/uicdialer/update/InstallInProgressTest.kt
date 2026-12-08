package com.usaindiacfo.uicdialer.update

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class InstallInProgressTest {
    private val now = 1_000_000_000L

    @Test fun `no sessions means nothing in progress`() = assertFalse(installInProgress(emptyList(), now))

    @Test fun `a session handed to Android a minute ago blocks a second install`() =
        assertTrue(installInProgress(listOf(Triple(true, true, now - 60_000)), now))

    @Test fun `a session never handed over does not block`() =
        assertFalse(installInProgress(listOf(Triple(false, true, now - 60_000)), now))

    @Test fun `a finished session does not block`() =
        assertFalse(installInProgress(listOf(Triple(true, false, now - 60_000)), now))

    @Test fun `a session stuck for an hour does not block for good`() =
        assertFalse(installInProgress(listOf(Triple(true, true, now - 3_600_000)), now))

    @Test
    fun aBlockedOrUnseenCancelledInstallStopsBackgroundInstalls() {
        val blocked = android.content.pm.PackageInstaller.STATUS_FAILURE_BLOCKED
        val aborted = android.content.pm.PackageInstaller.STATUS_FAILURE_ABORTED
        val storage = android.content.pm.PackageInstaller.STATUS_FAILURE_STORAGE
        assertTrue(stopsBackgroundInstalls(blocked, silent = true))
        assertTrue(stopsBackgroundInstalls(blocked, silent = false))
        assertTrue(stopsBackgroundInstalls(aborted, silent = true))
        assertFalse(stopsBackgroundInstalls(aborted, silent = false)) // the person cancelled Android's own prompt
        assertFalse(stopsBackgroundInstalls(storage, silent = true))
    }
}
