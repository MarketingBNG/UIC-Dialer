package com.usaindiacfo.uicdialer.sync

import android.content.Context
import android.os.StatFs
import com.usaindiacfo.uicdialer.BuildConfig
import com.usaindiacfo.uicdialer.container
import com.usaindiacfo.uicdialer.data.api.HeartbeatRequest
import com.usaindiacfo.uicdialer.detect.CallLogMatcher
import com.usaindiacfo.uicdialer.detect.RecorderScanner
import com.usaindiacfo.uicdialer.detect.SimInfo
import com.usaindiacfo.uicdialer.ui.setup.SetupChecks
import java.time.Instant
import java.util.concurrent.atomic.AtomicLong

/** Reports sync health to the server after each sync (best effort, at most every 5 minutes unless forced). */
object HeartbeatReporter {
    private const val MIN_INTERVAL_MS = 5 * 60_000L
    private val lastSent = AtomicLong(0)

    fun permissionsOk(context: Context) =
        RecorderScanner.hasAudioPermission(context) && CallLogMatcher.hasPermission(context)

    /** True when the server received it. */
    suspend fun report(context: Context, force: Boolean = false): Boolean {
        val now = System.currentTimeMillis()
        val prev = lastSent.get()
        if (!force && now - prev < MIN_INTERVAL_MS) return false
        if (!force && !lastSent.compareAndSet(prev, now)) return false
        if (force) lastSent.set(now)
        val c = context.container
        if (c.tokenStore.user.value == null) return false
        return runCatching {
            val prefs = SyncPrefs(context)
            val last = prefs.lastSyncAt
            val minCallS = runCatching { c.deviceConfigRepository.current().recordingCheck.minCallSec }.getOrDefault(DeviceHealth.MIN_CALL_S)
            val calls = DeviceHealth.longCalls(context, now, minCallS)
            val gaveUp = c.db.recordings().gaveUpCount()
            c.apiClient.heartbeat(
                HeartbeatRequest(
                    appVersion = BuildConfig.VERSION_NAME,
                    pendingCount = (c.db.recordings().pendingCount() - gaveUp).coerceAtLeast(0),
                    gaveUpCount = gaveUp,
                    uploadError = c.db.recordings().topUploadError()?.take(200),
                    permissionsOk = permissionsOk(context),
                    freeBytes = runCatching { StatFs(context.filesDir.path).availableBytes }.getOrNull(),
                    lastSyncAt = if (last > 0) Instant.ofEpochMilli(last).toString() else null,
                    standbyBucket = DeviceHealth.standbyBucket(context),
                    lastStopReason = prefs.lastStopReason,
                    calls7d = calls,
                    recordings7d = if (calls != null) c.db.recordings().foundSince(now - DeviceHealth.WINDOW_MS) else null,
                    autostartIntent = SetupChecks.resolvedAutostart(context),
                    defaultDialer = DeviceHealth.defaultDialer(context),
                    sims = SimInfo.reports(context).takeIf { it.isNotEmpty() },
                    backlogFgsError = prefs.backlogForegroundError,
                    diag = runCatching { Diag.report(context, now) }.getOrNull(),
                ),
            )
        }.onFailure { lastSent.set(prev) }.isSuccess
    }
}
