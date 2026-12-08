package com.usaindiacfo.uicdialer.detect

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.provider.CallLog
import com.usaindiacfo.uicdialer.data.api.Direction
import kotlin.math.abs

data class CallLogEntry(
    val number: String?, val type: Int, val dateMs: Long, val durationS: Int, val cachedName: String?,
    /** PHONE_ACCOUNT_ID: which SIM the call used (see SimInfo.match). */
    val accountId: String? = null,
) {
    val direction get() = when (type) {
        CallLog.Calls.INCOMING_TYPE, CallLog.Calls.ANSWERED_EXTERNALLY_TYPE -> Direction.INCOMING
        CallLog.Calls.OUTGOING_TYPE -> Direction.OUTGOING
        CallLog.Calls.MISSED_TYPE, CallLog.Calls.REJECTED_TYPE -> Direction.MISSED
        else -> Direction.UNKNOWN
    }
    val endMs get() = dateMs + durationS * 1000L
}

/** What we know about a recording's call, from CallLog or (fallback) its file name. */
data class CallMatch(
    val phone: String?,
    val contactName: String?,
    val direction: Direction,
    /** Epoch millis. */
    val startedAt: Long,
    val durationS: Int?,
    val accountId: String? = null,
)

object CallLogMatcher {
    /** Max gap between the file's time and the call's start or end. */
    const val TOLERANCE_MS = 120_000L
    private const val WINDOW_BEFORE_MS = 6 * 3600_000L
    /** Clock skew allowed between a file name's start time and the call log. */
    const val NAME_SLACK_MS = 30_000L
    /**
     * CallLog DATE is when the phone started ringing (incoming) or dialling (outgoing), but DURATION counts only talk
     * time, while the recorder starts (and names the file) when the call is answered. So the file starts up to a ring
     * later than DATE and ends a ring later than DATE + DURATION. Prod (Samsung, 854 outgoing calls): the file name is
     * a median 13 s and up to 44 s after DATE for outgoing calls too. Without this, a short answered call after a long
     * ring was rejected, and an outgoing call's file looked like it belonged to the next number dialled.
     */
    const val RING_MS = 90_000L

    /**
     * Pure matching. Recorders name files with the call start and write the file until the call ends,
     * so [nameStartMs] is compared with the call start and [fileModifiedMs] with the call end.
     * [namePhone]: the number in the file name, when it has one. A call to another number is never this file's call:
     * the file then waits for its own call (or the server links it by number).
     * Answered calls win over unanswered ones (0 s): a call nobody picked up has no recording, but it often starts
     * right as the previous call's file is last written, so by time alone it looked like the better match.
     */
    fun bestMatch(entries: List<CallLogEntry>, fileModifiedMs: Long, nameStartMs: Long?, namePhone: String? = null): CallLogEntry? {
        val want = last10(namePhone).takeIf { it.length >= 7 }
        val scored = entries.asSequence()
            .filter { it.type != CallLog.Calls.MISSED_TYPE && it.type != CallLog.Calls.REJECTED_TYPE }
            .filter { e -> want == null || last10(e.number).let { it.isEmpty() || it == want } }
            // A recording can't start well before its call or after it ended: without this, the previous call's
            // file (finished just as this call started) matched this call and became a duplicate row.
            .filter { e -> nameStartMs == null || nameStartMs in (e.dateMs - NAME_SLACK_MS)..(e.endMs + ring(e) + NAME_SLACK_MS) }
            .map { e ->
                val r = ring(e)
                val gaps = buildList {
                    add(gap(fileModifiedMs, e.endMs, e.endMs + r))
                    nameStartMs?.let { add(gap(it, e.dateMs, e.dateMs + r)) }
                    // Some recorders stamp the file at call start.
                    add(abs(e.dateMs - fileModifiedMs))
                }
                e to gaps.min()
            }
            .filter { it.second <= TOLERANCE_MS }
            .toList()
        return (scored.filter { it.first.durationS > 0 }.ifEmpty { scored }).minByOrNull { it.second }?.first
    }

    private fun ring(e: CallLogEntry) = if (e.direction == Direction.INCOMING || e.direction == Direction.OUTGOING) RING_MS else 0L

    private fun last10(n: String?) = n.orEmpty().filter(Char::isDigit).takeLast(10)

    /** Distance from [t] to the range [from]..[to] (0 inside it). */
    private fun gap(t: Long, from: Long, to: Long) = if (t in from..to) 0L else minOf(abs(t - from), abs(t - to))

    /** Combines a CallLog match with the file-name fallback. */
    fun resolve(entry: CallLogEntry?, parsed: ParsedName, fileModifiedMs: Long): CallMatch =
        if (entry != null) CallMatch(
            phone = entry.number?.takeIf { it.isNotBlank() } ?: parsed.phone,
            contactName = entry.cachedName?.takeIf { it.isNotBlank() } ?: parsed.contactName,
            direction = entry.direction,
            startedAt = entry.dateMs,
            durationS = entry.durationS,
            accountId = entry.accountId,
        ) else CallMatch(
            phone = parsed.phone,
            contactName = parsed.contactName,
            direction = parsed.direction ?: Direction.UNKNOWN,
            startedAt = parsed.startedAt ?: fileModifiedMs,
            durationS = null,
        )

    fun hasPermission(context: Context) =
        context.checkSelfPermission(Manifest.permission.READ_CALL_LOG) == PackageManager.PERMISSION_GRANTED

    /** CallLog rows around [fromMs]..[toMs]; empty without permission. */
    fun query(context: Context, fromMs: Long, toMs: Long): List<CallLogEntry> {
        if (!hasPermission(context)) return emptyList()
        val cols = arrayOf(CallLog.Calls.NUMBER, CallLog.Calls.TYPE, CallLog.Calls.DATE, CallLog.Calls.DURATION, CallLog.Calls.CACHED_NAME, CallLog.Calls.PHONE_ACCOUNT_ID)
        val out = ArrayList<CallLogEntry>()
        runCatching {
            context.contentResolver.query(
                CallLog.Calls.CONTENT_URI, cols, "${CallLog.Calls.DATE} BETWEEN ? AND ?",
                arrayOf((fromMs - WINDOW_BEFORE_MS).toString(), (toMs + TOLERANCE_MS).toString()),
                "${CallLog.Calls.DATE} DESC",
            )?.use { c ->
                while (c.moveToNext()) {
                    out += CallLogEntry(c.getString(0), c.getInt(1), c.getLong(2), c.getInt(3), c.getString(4), c.getString(5))
                }
            }
        }
        return out
    }
}
