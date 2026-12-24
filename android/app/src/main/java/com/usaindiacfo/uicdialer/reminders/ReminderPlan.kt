package com.usaindiacfo.uicdialer.reminders

import com.usaindiacfo.uicdialer.data.api.FollowUpItem
import com.usaindiacfo.uicdialer.data.api.NotInZohoItem
import com.usaindiacfo.uicdialer.data.api.FollowUpKind
import com.usaindiacfo.uicdialer.dialer.DialLogic
import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

/** One follow-up alarm. [key] is the server item key ("contact:<id>"). */
@Serializable
data class ReminderSpec(
    val key: String,
    val atMs: Long,
    val phone: String,
    val name: String? = null,
    val company: String? = null,
    val lastNote: String? = null,
    /** Short call brief (plan / Sales OS research) shown in the notification. */
    val brief: String? = null,
    /** True for the alert [ReminderPlan.headsUpKey] some minutes before the follow-up; [dueMs] is the call time. */
    val headsUp: Boolean = false,
    val dueMs: Long = 0,
    /** True for the second alert of a new Sales OS lead still not called at its call-by time ([ReminderPlan.leadDueKey]). */
    val leadDue: Boolean = false,
    /** With [leadDue]: on a call when it fires, it waits ([ReminderPlan.HOLD_MS]) and is asked again. */
    val holdOnCall: Boolean = false,
)

/** Pure reminder rules, unit-tested in ReminderPlanTest. */
object ReminderPlan {
    const val SNOOZE_MS = 15 * 60_000L

    /** A lead alert that comes up during a call tries again after this. */
    const val HOLD_MS = 5 * 60_000L

    /**
     * How long past its time an alarm that has not fired yet is kept. Inexact (setWindow, up to 10 min) and
     * Doze-delayed alarms fire late; a re-sync in between must not cancel them.
     */
    const val GRACE_MS = 30 * 60_000L

    /** Rearm (boot): unfired alarms up to this old still show, right away. */
    const val REARM_MAX_AGE_MS = 12 * 60 * 60_000L

    /** True when an alarm at [atMs] for [key] is later than the last one that fired and is not older than the grace period. */
    fun pending(key: String, atMs: Long, fired: Map<String, Long>, nowMs: Long, graceMs: Long = GRACE_MS): Boolean =
        atMs > nowMs - graceMs && atMs > (fired[key] ?: Long.MIN_VALUE)

    /**
     * Alarms to keep: contact follow-ups due after [nowMs], or due a little earlier but not fired yet ([fired] is
     * key to the latest alarm time that fired; anything at or before it is done). A pending snooze wins over the due time, even when that has passed;
     * snoozes for items the server no longer returns are dropped.
     */
    fun plan(
        items: List<FollowUpItem>,
        snoozes: Map<String, Long>,
        nowMs: Long,
        fired: Map<String, Long> = emptyMap(),
        headsUpMin: Int = 0,
        armed: Set<String> = emptySet(),
    ): List<ReminderSpec> =
        (items.asSequence()
            .filter { it.kind == FollowUpKind.FOLLOW_UP }
            .distinctBy { it.key }
            .flatMap { item ->
                val due = DialLogic.parseInstant(item.dueAt)?.toEpochMilli() ?: return@flatMap emptySequence()
                val snoozed = snoozes[item.key]?.takeIf { pending(item.key, it, fired, nowMs) }
                val at = snoozed ?: due.takeIf { pending(item.key, it, fired, nowMs) }
                val main = at?.let { ReminderSpec(item.key, it, item.phoneE164, item.name, item.company, item.lastNote, item.brief, dueMs = due) }
                sequenceOf(main, headsUp(item, due, snoozed != null, nowMs, fired, headsUpMin, armed)).filterNotNull()
            } + leadDue(items, nowMs, fired, snoozes))
            .sortedBy { it.atMs }
            .toList()

    private const val LEAD_DUE_PREFIX = "leaddue:"

    /** Alarm key of the second alert for the new lead [key]. */
    fun leadDueKey(key: String) = "$LEAD_DUE_PREFIX$key"

    /**
     * New Sales OS leads with a remind time (the server sends one only while the lead is open and the admin has the
     * reminder on): one alarm each at that time. The server stops returning the lead once it is called, so the next
     * reschedule cancels the alarm.
     */
    private fun leadDue(items: List<FollowUpItem>, nowMs: Long, fired: Map<String, Long>, snoozes: Map<String, Long>): Sequence<ReminderSpec> =
        items.asSequence()
            .filter { it.kind == FollowUpKind.NEW_LEAD && it.remindAt != null }
            .distinctBy { it.key }
            .mapNotNull { item ->
                val due = DialLogic.parseInstant(item.remindAt!!)?.toEpochMilli() ?: return@mapNotNull null
                val key = leadDueKey(item.key)
                // Held because the rep was on a call: the later time counts.
                val at = snoozes[key]?.takeIf { pending(key, it, fired, nowMs) } ?: due
                if (!pending(key, at, fired, nowMs)) return@mapNotNull null
                ReminderSpec(key, at, item.phoneE164, item.name, item.company, item.lastNote, item.brief, dueMs = at, leadDue = true, holdOnCall = item.holdOnCall)
            }

    /**
     * Shown notices that no longer fit the server's list, keys of [fired] (their notification ids are
     * Notifications.reminderId(key)): a heads-up or reminder whose follow-up is done, dismissed or moved past the next
     * 24 h, and a heads-up whose call time moved (it was set [headsUpMin] minutes before the old time). A heads-up
     * fired at `at` was for a call at `at + headsUpMin`; one more than a minute off means the time changed.
     */
    fun staleNotices(fired: Map<String, Long>, items: List<FollowUpItem>, headsUpMin: Int): Set<String> {
        val byKey = items.filter { it.kind == FollowUpKind.FOLLOW_UP }.associateBy { it.key }
        val leads = items.filter { it.kind == FollowUpKind.NEW_LEAD }.map { it.key }.toSet()
        return fired.mapNotNull { (key, at) ->
            if (key.startsWith(LEAD_DUE_PREFIX)) {
                // The lead was called (or moved): its "still not called" alert comes down.
                key.takeIf { it.removePrefix(LEAD_DUE_PREFIX) !in leads }
            } else if (key.startsWith(HEADS_UP_PREFIX)) {
                val item = byKey[key.removePrefix(HEADS_UP_PREFIX)] ?: return@mapNotNull key
                val due = DialLogic.parseInstant(item.dueAt)?.toEpochMilli() ?: return@mapNotNull key
                key.takeIf { kotlin.math.abs(due - (at + headsUpMin * 60_000L)) > 60_000L }
            } else {
                key.takeIf { it !in byKey }
            }
        }.toSet()
    }

    private const val HEADS_UP_PREFIX = "headsup:"

    /** Alarm key of the heads-up before the follow-up [key]. */
    fun headsUpKey(key: String) = "$HEADS_UP_PREFIX$key"

    /** Longest heads-up lead time (Settings > Phones allows 0 to 120 minutes). */
    private const val MAX_HEADS_UP_MS = 120 * 60_000L

    /**
     * The heads-up [headsUpMin] minutes before [due]: only while the call is still ahead (a heads-up after the call
     * time would just repeat the reminder) and the follow-up is not snoozed. Once one fired for this call time it never
     * comes back (also when the admin shortens the lead time). A heads-up time already past is kept only for an alarm
     * that was set before ([armed]: Doze-delayed); a follow-up set for "in 5 minutes" gets no instant heads-up.
     */
    private fun headsUp(item: FollowUpItem, due: Long, snoozed: Boolean, nowMs: Long, fired: Map<String, Long>, headsUpMin: Int, armed: Set<String>): ReminderSpec? {
        if (headsUpMin <= 0 || snoozed || due <= nowMs) return null
        val key = headsUpKey(item.key)
        val at = due - headsUpMin * 60_000L
        if ((fired[key] ?: Long.MIN_VALUE) >= due - MAX_HEADS_UP_MS) return null
        if (at <= nowMs && key !in armed) return null
        if (!pending(key, at, fired, nowMs)) return null
        return ReminderSpec(key, at, item.phoneE164, item.name, item.company, item.lastNote, item.brief, headsUp = true, dueMs = due)
    }

    /**
     * NEW_LEAD items to notify now: new keys only ([notified] = keys already shown), like a missed call.
     * Leads are notified once; follow-up alarms stay FOLLOW_UP only.
     */
    fun newLeads(items: List<FollowUpItem>, notified: Set<String>): List<FollowUpItem> =
        items.filter { it.kind == FollowUpKind.NEW_LEAD && it.key !in notified }.distinctBy { it.key }

    /** Keys worth remembering: notified leads that the server still returns (keeps the set small). */
    fun liveLeadKeys(items: List<FollowUpItem>, notified: Set<String>): Set<String> =
        notified intersect items.filter { it.kind == FollowUpKind.NEW_LEAD }.map { it.key }.toSet()

    /** Interested customers missing from Zoho the rep wasn't told about yet (once each while they stay on the list). */
    fun newNotInZoho(items: List<NotInZohoItem>, notified: Set<String>): List<NotInZohoItem> =
        items.filter { it.contactId !in notified }.distinctBy { it.contactId }

    fun newLeadTitle(item: FollowUpItem): String = "New lead: ${item.name?.takeIf { it.isNotBlank() } ?: item.phoneE164}"

    /** "Website · company" or null. */
    fun newLeadBody(item: FollowUpItem): String? =
        listOfNotNull(item.source?.takeIf { it.isNotBlank() }, item.company?.takeIf { it.isNotBlank() }, item.lastNote?.takeIf { it.isNotBlank() })
            .joinToString(" · ").ifEmpty { null }

    /** Snoozes worth keeping: not older than the grace period and for an item that still exists. */
    fun liveSnoozes(snoozes: Map<String, Long>, keys: Set<String>, nowMs: Long): Map<String, Long> =
        snoozes.filter { (k, at) -> at > nowMs - GRACE_MS && k in keys }

    /** Stored alarms to re-arm after boot: unfired ones, including recently overdue (they fire at once). */
    fun rearmable(scheduled: List<ReminderSpec>, fired: Map<String, Long>, nowMs: Long): List<ReminderSpec> =
        scheduled.filter { pending(it.key, it.atMs, fired, nowMs, REARM_MAX_AGE_MS) }

    private val TIME = DateTimeFormatter.ofPattern("h:mm a", Locale.ENGLISH)

    /** "3:30 pm" in IST, whatever the phone's zone or language. */
    fun timeText(atMs: Long): String = TIME.format(Instant.ofEpochMilli(atMs).atZone(DialLogic.IST)).lowercase(Locale.ENGLISH)

    fun title(spec: ReminderSpec, nowMs: Long = System.currentTimeMillis()): String {
        val who = spec.name?.takeIf { it.isNotBlank() } ?: spec.phone
        if (spec.leadDue) return "New lead still not called: call $who now"
        if (!spec.headsUp) return "Call $who at ${timeText(spec.atMs)}"
        val min = ((spec.dueMs - nowMs + 59_999) / 60_000).coerceAtLeast(0)
        return if (min <= 0) "Call $who now (${timeText(spec.dueMs)})" else "In $min min: call $who (${timeText(spec.dueMs)})"
    }

    /** Company, then the call brief (or the last note when there is no brief); null when all are empty. */
    fun body(spec: ReminderSpec): String? {
        val company = spec.company?.takeIf { it.isNotBlank() }
        val brief = spec.brief?.takeIf { it.isNotBlank() }
        val note = spec.lastNote?.takeIf { it.isNotBlank() }
        return when {
            brief != null -> listOfNotNull(company, brief).joinToString("\n")
            else -> listOfNotNull(company, note).joinToString(" · ").ifEmpty { null }
        }
    }

    /** Next [hour]:00 IST strictly after [nowMs]. */
    fun nextMorningMs(nowMs: Long, hour: Int): Long {
        val now = Instant.ofEpochMilli(nowMs).atZone(DialLogic.IST)
        var at: ZonedDateTime = now.toLocalDate().atTime(hour, 0).atZone(DialLogic.IST)
        if (!at.isAfter(now)) at = at.plusDays(1)
        return at.toInstant().toEpochMilli()
    }

    /** "9:00 am" for a whole hour. */
    fun hourText(hour: Int): String = "${if (hour % 12 == 0) 12 else hour % 12}:00 ${if (hour < 12) "am" else "pm"}"

    fun istDate(nowMs: Long): String = Instant.ofEpochMilli(nowMs).atZone(DialLogic.IST).toLocalDate().toString() // LocalDate.ofInstant is API 34+

    /** The morning notification's report lines (yesterday's calls; a manager's team too). */
    fun reportText(r: com.usaindiacfo.uicdialer.data.api.MeReport): String {
        val out = r.viaUic + r.viaPhone
        val lines = mutableListOf(
            if (out + r.missed + r.answered == 0) "Yesterday: no calls"
            else "Yesterday: $out calls (${r.viaUic} UIC, ${r.viaPhone} phone dialer) · ${r.answered} answered · ${talk(r.talkS)} talk · ${r.missed} missed",
        )
        if (r.followUpsOverdue > 0) lines += "${r.followUpsOverdue} overdue follow-up${if (r.followUpsOverdue == 1) "" else "s"}"
        r.team?.let { t ->
            lines += "Team (${t.reps}): ${t.viaUic + t.viaPhone} calls · ${t.answered} answered · ${t.missed} missed"
            if (t.lowest.isNotEmpty()) lines += "Fewest calls: " + t.lowest.joinToString(", ") { "${it.name} ${it.calls}" }
        }
        lines += "Only calls uploaded so far are counted."
        return lines.joinToString("\n")
    }

    private fun talk(s: Int): String {
        val m = s / 60
        return if (m >= 60) "${m / 60} h ${m % 60} m" else "$m m"
    }

    fun summaryText(n: Int): String = if (n <= 0) "Good morning! No follow-ups due today" else if (n == 1) "You have 1 follow-up today" else "You have $n follow-ups today"
}
