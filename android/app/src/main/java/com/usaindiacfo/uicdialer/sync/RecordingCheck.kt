package com.usaindiacfo.uicdialer.sync

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import androidx.core.app.NotificationCompat
import com.usaindiacfo.uicdialer.R
import com.usaindiacfo.uicdialer.container
import com.usaindiacfo.uicdialer.data.api.RecordingCheckConfig
import com.usaindiacfo.uicdialer.detect.CallLogEntry
import com.usaindiacfo.uicdialer.detect.CallLogMatcher
import com.usaindiacfo.uicdialer.reminders.Notifications

/**
 * Warns the rep when the phone's call recording looks switched off: the last nagCalls connected calls
 * (minCallSec+, within nagDays) produced no recording file at all. Faster than the dashboard's 7-day check.
 * Thresholds come from deviceConfig.recordingCheck (defaults 3 calls, 2 days, 30 s).
 */
object RecordingCheck {
    /** Give the recorder time to save the file after a call ends. */
    private const val GRACE_MS = 10 * 60_000L
    private const val NOTIFY_EVERY_MS = 24 * 3600_000L
    private const val CHANNEL = "recording_off"
    private const val NOTIF_ID = 9102
    private const val PREFS = "recording_check"

    private fun windowMs(rc: RecordingCheckConfig) = rc.nagDays.coerceIn(1, 14) * 24 * 3600_000L

    /** Start time of the oldest of the last nagCalls qualifying calls, or null if there aren't enough yet. */
    fun windowStart(entries: List<CallLogEntry>, now: Long, rc: RecordingCheckConfig = RecordingCheckConfig()): Long? {
        val n = rc.nagCalls.coerceIn(1, 50)
        val calls = entries
            .filter { it.durationS >= rc.minCallSec && it.dateMs >= now - windowMs(rc) }
            .filter { it.dateMs + it.durationS * 1000L + GRACE_MS <= now }
            .sortedByDescending { it.dateMs }
            .take(n)
        return if (calls.size < n) null else calls.last().dateMs
    }

    /** True when recording looks off. [found] counts recording files newer than a time. */
    fun looksOff(entries: List<CallLogEntry>, now: Long, rc: RecordingCheckConfig = RecordingCheckConfig(), found: (Long) -> Int): Boolean {
        val since = windowStart(entries, now, rc) ?: return false
        return found(since) == 0
    }

    /** Last result, for the Today banner. */
    fun isOff(context: Context): Boolean = prefs(context).getBoolean("off", false)

    /** Re-checks, stores the result and notifies at most once a day while it stays off. */
    suspend fun run(context: Context): Boolean {
        if (!CallLogMatcher.hasPermission(context)) return false
        val now = System.currentTimeMillis()
        val rc = runCatching { context.container.deviceConfigRepository.current().recordingCheck }.getOrDefault(RecordingCheckConfig())
        val entries = runCatching { CallLogMatcher.query(context, now - windowMs(rc), now) }.getOrElse { return isOff(context) }
        val dao = context.container.db.recordings()
        val since = windowStart(entries, now, rc)
        val off = since != null && dao.foundSince(since) == 0
        val p = prefs(context)
        p.edit().putBoolean("off", off).apply()
        if (!off) {
            Notifications.cancel(context, NOTIF_ID)
        } else if (now - p.getLong("notifiedAt", 0) > NOTIFY_EVERY_MS) {
            p.edit().putLong("notifiedAt", now).apply()
            notify(context)
        }
        return off
    }

    private fun notify(context: Context) {
        if (Build.VERSION.SDK_INT >= 26) {
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, "Call recording off", NotificationManager.IMPORTANCE_HIGH)
                    .apply { description = "When your recent calls weren't recorded" },
            )
        }
        val n = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle("Call recording is off")
            .setContentText(TEXT)
            .setStyle(NotificationCompat.BigTextStyle().bigText(TEXT))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(Notifications.openApp(context, "today", null, "recording-off"))
            .build()
        Notifications.notify(context, NOTIF_ID, n)
    }

    const val TEXT = "Turn on Auto record calls in Phone settings."

    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
