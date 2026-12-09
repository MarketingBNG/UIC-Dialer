package com.usaindiacfo.uicdialer.update

import android.content.Context
import com.usaindiacfo.uicdialer.BuildConfig
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * What auto-update last did, so Settings can show it. Auto-update runs in the background,
 * so without this nobody can tell whether it is working.
 */
object UpdateStatus {
    private const val PREFS = "update_status"

    data class Snapshot(val lastCheckAt: Long, val lastResult: String?, val updatedTo: String?, val updatedAt: Long)

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** Why Android refused the last install (shown on the update banner); null when there is nothing to show. */
    val installError = kotlinx.coroutines.flow.MutableStateFlow<String?>(null)

    /** Called from every branch of the worker, including failures. */
    fun record(context: Context, result: String) {
        prefs(context).edit().putLong("lastCheckAt", System.currentTimeMillis()).putString("lastResult", result).apply()
        log(context, result)
    }

    /**
     * The update log: every step the updater took, newest last, sent with the heartbeat and shown on the Health
     * page. Only the last result used to be kept, so nobody could see where an update had stopped.
     */
    fun log(context: Context, text: String, now: Long = System.currentTimeMillis()) = synchronized(this) {
        val p = prefs(context)
        p.edit().putString("log", appendLog(p.getString("log", null), text, now)).apply()
    }

    /** "2026-12-08T10:03:13Z Installing v1.0.19", oldest first. */
    fun logLines(context: Context): List<String> =
        prefs(context).getString("log", null).orEmpty().lines().mapNotNull { line ->
            val ms = line.substringBefore('\t').toLongOrNull() ?: return@mapNotNull null
            "${java.time.Instant.ofEpochMilli(ms / 1000 * 1000)} ${line.substringAfter('\t')}"
        }

    internal const val LOG_LINES = 30

    /** Adds a line to the stored log ("millis<TAB>text" per line). A repeat of the last line only moves its time. */
    internal fun appendLog(stored: String?, text: String, now: Long): String {
        val lines = stored.orEmpty().lines().filter { it.isNotBlank() }.toMutableList()
        val clean = text.replace('\n', ' ').replace('\t', ' ').take(200)
        if (lines.lastOrNull()?.substringAfter('\t') == clean) lines.removeAt(lines.lastIndex)
        lines += "$now\t$clean"
        return lines.takeLast(LOG_LINES).joinToString("\n")
    }

    /** First run of a newer build: remember when this phone got it. */
    fun noteCurrentVersion(context: Context) {
        val p = prefs(context)
        val seen = p.getInt("lastSeenVersionCode", 0)
        if (BuildConfig.VERSION_CODE <= seen) return
        val e = p.edit().putInt("lastSeenVersionCode", BuildConfig.VERSION_CODE)
        // The very first install isn't an update, so only stamp a date once we had an older version on record.
        if (seen > 0) e.putString("updatedTo", BuildConfig.VERSION_NAME).putLong("updatedAt", System.currentTimeMillis())
        e.apply()
        // Also replaces a left-over "Installing v..." as the last result.
        if (seen > 0) record(context, "Updated to v${BuildConfig.VERSION_NAME}")
    }

    /** Admin requires a newer version than this one (from the last check). */
    fun setRequired(context: Context, required: Boolean) {
        if (isRequired(context) != required) prefs(context).edit().putBoolean("required", required).apply()
    }

    fun isRequired(context: Context): Boolean = prefs(context).getBoolean("required", false)

    /** The version code whose session install Android refused or ignored (0 = none): it goes to the installer screen. */
    fun sessionFailed(context: Context): Int = prefs(context).getInt("sessionFailedCode", 0)

    fun setSessionFailed(context: Context, versionCode: Int) {
        if (versionCode > 0) prefs(context).edit().putInt("sessionFailedCode", versionCode).apply()
    }

    /** When Android last answered an install of ours (a prompt, a refusal or success); 0 = never. */
    @Volatile var answeredAt = 0L

    /** The version code whose silent install the phone refused (0 = none); that version is installed by a tap only. */
    fun silentRefused(context: Context): Int = prefs(context).getInt("silentRefusedCode", 0)

    fun setSilentRefused(context: Context, versionCode: Int) {
        prefs(context).edit().putInt("silentRefusedCode", versionCode).apply()
    }

    /**
     * This phone's protection (Play Protect, Auto Blocker) stops installs that start in the background. Once seen,
     * updates are never started unseen again: each try put a "Harmful app blocked" box over whatever the person was
     * doing, once for every new version. They get the notification and the banner, and install with a tap.
     */
    fun silentBlocked(context: Context): Boolean = prefs(context).getBoolean("silentBlocked", false)

    fun setSilentBlocked(context: Context) {
        if (!silentBlocked(context)) prefs(context).edit().putBoolean("silentBlocked", true).apply()
    }

    fun read(context: Context): Snapshot {
        noteCurrentVersion(context)
        val p = prefs(context)
        return Snapshot(p.getLong("lastCheckAt", 0), p.getString("lastResult", null), p.getString("updatedTo", null), p.getLong("updatedAt", 0))
    }

    fun date(ms: Long): String = SimpleDateFormat("d MMM", Locale.getDefault()).format(Date(ms))

    fun ago(ms: Long, now: Long = System.currentTimeMillis()): String {
        val min = (now - ms) / 60_000
        return when {
            min < 1 -> "just now"
            min < 60 -> "${min}m ago"
            min < 24 * 60 -> "${min / 60}h ago"
            else -> "${min / (24 * 60)}d ago"
        }
    }
}
