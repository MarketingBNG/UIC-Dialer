package com.usaindiacfo.uicdialer.sync

import android.content.Context
import com.usaindiacfo.uicdialer.BuildConfig
import com.usaindiacfo.uicdialer.container
import com.usaindiacfo.uicdialer.data.api.DiagReport
import com.usaindiacfo.uicdialer.data.db.RecordingSource
import com.usaindiacfo.uicdialer.detect.RecorderScanner
import com.usaindiacfo.uicdialer.update.UpdateStatus
import java.time.Instant

/**
 * Facts the phone sends with its heartbeat so a problem can be read on the Health page instead of asking the rep
 * for a screenshot: the Today tiles as last loaded, what is waiting, what was skipped and why, what the updater
 * last did, and the last request the server refused.
 */
object Diag {
    private const val PREFS = "diag"
    private const val SKIP_WINDOW_MS = 7 * 24 * 3600_000L

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** The Today tiles were just loaded with these numbers. */
    fun noteShown(context: Context, calls: Int, talkS: Int, now: Long = System.currentTimeMillis()) {
        prefs(context).edit().putInt("shownCalls", calls).putInt("shownTalkS", talkS).putLong("shownAt", now).apply()
    }

    /** The rep tapped "Send report": kept and sent with every heartbeat for [REPORT_KEEP_MS], as each one replaces the last. */
    fun noteReport(context: Context, note: String, now: Long = System.currentTimeMillis()) {
        prefs(context).edit().putLong("reportAt", now).putString("reportNote", note.trim().take(300)).apply()
    }

    /** Undo [noteReport] when the report could not be sent, so it isn't delivered later as if just written. */
    fun clearReport(context: Context) {
        prefs(context).edit().remove("reportAt").remove("reportNote").apply()
    }

    private const val REPORT_KEEP_MS = 24 * 3600_000L

    /** The last request the server refused; kept in memory (a restart starts clean). */
    @Volatile private var apiError: Pair<String, Long>? = null

    /** Called for every refused request. Not signed in (401) and "not on this server" (404) are normal. */
    fun noteApiError(method: String, path: String, code: Int, now: Long = System.currentTimeMillis()) {
        if (code == 401 || code == 404) return
        apiError = apiErrorText(method, path, code) to now
    }

    /** "GET /v1/calls/:id: 500": ids are cut out so the text names the request, not a customer or a call. */
    internal fun apiErrorText(method: String, path: String, code: Int): String =
        "$method ${path.substringBefore('?').replace(ID, ":id")}: $code".take(200)

    private val ID = Regex("(?<=/)([0-9a-fA-F-]{16,}|[0-9]+)(?=/|$)")

    suspend fun report(context: Context, now: Long = System.currentTimeMillis()): DiagReport {
        val p = prefs(context)
        val dao = context.container.db.recordings()
        val update = UpdateStatus.read(context)
        val shownAt = p.getLong("shownAt", 0)
        val err = apiError
        val reportAt = p.getLong("reportAt", 0).takeIf { it > 0 && now - it < REPORT_KEEP_MS } ?: 0
        val sync = SyncPrefs(context)
        val scanner = RecorderScanner(context)
        val weekAgo = now - SKIP_WINDOW_MS
        val folders = runCatching { context.container.deviceConfigRepository.current().recorderFolders }.getOrNull()
        val seen = folders?.let { f ->
            runCatching { scanner.scan(f, weekAgo, sync.safTreeUri, sync.discoveredFolders, sync.excludedFolders).size }.getOrNull()
        }
        return DiagReport(
            // Only unticks that take effect: company folders can't be switched off on the phone.
            excludedFolders = sync.excludedFolders.filter { folders == null || !RecorderScanner.isCompanyFolder(it, folders) }
                .map { it.take(200) }.sorted().take(50).takeIf { it.isNotEmpty() },
            foundFolders = sync.discoveredFolders.map { it.take(200) }.sorted().take(50).takeIf { it.isNotEmpty() },
            seen7d = seen,
            audioFolders7d = runCatching { scanner.recentAudioFolders(weekAgo) }.getOrNull()?.takeIf { it.isNotEmpty() },
            reportAt = iso(reportAt),
            reportNote = if (reportAt > 0) p.getString("reportNote", null) else null,
            versionCode = BuildConfig.VERSION_CODE,
            shownCalls = if (shownAt > 0) p.getInt("shownCalls", 0) else null,
            shownTalkS = if (shownAt > 0) p.getInt("shownTalkS", 0) else null,
            shownAt = iso(shownAt),
            pendingNew = dao.pendingCount(RecordingSource.LIVE),
            pendingOld = dao.pendingCount(RecordingSource.BACKLOG),
            skipped7d = dao.skippedSince(now - SKIP_WINDOW_MS).associate { it.reason.take(120) to it.count }.takeIf { it.isNotEmpty() },
            updateResult = update.lastResult?.take(200),
            updateCheckAt = iso(update.lastCheckAt),
            updateLog = UpdateStatus.logLines(context).takeIf { it.isNotEmpty() },
            apiError = err?.first,
            apiErrorAt = err?.let { iso(it.second) },
        )
    }

    private fun iso(ms: Long): String? = if (ms > 0) Instant.ofEpochMilli(ms).toString() else null
}
