package com.usaindiacfo.uicdialer.callercard

import com.usaindiacfo.uicdialer.data.api.ContactBrief
import com.usaindiacfo.uicdialer.data.api.ContactByPhone
import com.usaindiacfo.uicdialer.data.api.ContactDto
import com.usaindiacfo.uicdialer.data.api.ContactStatus
import com.usaindiacfo.uicdialer.data.api.FollowUpItem
import com.usaindiacfo.uicdialer.data.api.OtherCaller
import com.usaindiacfo.uicdialer.dialer.DialLogic

/** What the caller card shows. [known] false = a number we have no contact for. */
data class CallerInfo(
    val number: String,
    val known: Boolean,
    val name: String? = null,
    val company: String? = null,
    val status: ContactStatus? = null,
    val note: String? = null,
    /** Compact next call plan (goal, opener, top 3 points) from the by-phone answer; null when there is none. */
    val plan: String? = null,
    /** Short Sales OS research (tier, contact, why, opener); null when the number is not a Sales OS lead. */
    val research: String? = null,
    /** Set for another rep's customer: replaces the subtitle (company · owner · lead status). */
    val otherSubtitle: String? = null,
) {
    val title get() = if (known) name?.takeIf { it.isNotBlank() } ?: number else number
    val subtitle get() = if (otherSubtitle != null) otherSubtitle else if (known) listOfNotNull(company?.takeIf { it.isNotBlank() }, status?.let(::statusText)).joinToString(" · ").ifEmpty { null }
    else "New number — save after the call"
}

/** Pure lookups, unit-tested in CallerInfoTest. */
object CallerLookup {
    /** From what the phone already has (works offline): cached contacts, then today's follow-ups. */
    fun local(number: String, contacts: List<ContactDto>, today: List<FollowUpItem>): CallerInfo? {
        val n = DialLogic.last10(number) ?: return null
        val item = today.firstOrNull { DialLogic.last10(it.phoneE164) == n && it.contactId != null }
        val c = contacts.firstOrNull { DialLogic.last10(it.phoneE164) == n }
        if (c == null && item == null) return null
        return CallerInfo(
            number = number, known = true,
            name = c?.name ?: item?.name, company = c?.company ?: item?.company,
            status = c?.status ?: item?.status, note = item?.lastNote,
        )
    }

    /** Server answer merged over the local one: AI summary of the last call, else the newest note. */
    fun merge(number: String, server: ContactByPhone?, local: CallerInfo?): CallerInfo {
        val c = server?.contact ?: return local ?: server?.other?.let { other(number, it) } ?: CallerInfo(number, known = false)
        val note = server.lastSummary?.takeIf { it.isNotBlank() }
            ?: server.activities.sortedByDescending { it.occurredAt }.firstNotNullOfOrNull { it.note?.takeIf(String::isNotBlank) }
            ?: local?.note
        val research = server.salesOs?.text?.takeIf { it.isNotBlank() }
        // A new Sales OS lead's newest note is the research itself: show it once, as research.
        val shownNote = note?.takeIf { research == null || it.trim() != research.trim() }
        return CallerInfo(number, known = true, name = c.name, company = c.company, status = c.status, note = shownNote,
            plan = planText(server.brief), research = research?.let(::researchText))
    }

    /** Someone else's customer (or a number UIC called before): who, whose, where it stands. */
    fun other(number: String, o: OtherCaller): CallerInfo {
        val sub = listOfNotNull(
            o.company?.takeIf { it.isNotBlank() },
            o.ownerName?.takeIf { it.isNotBlank() }?.let { "Owner: $it" },
            o.leadStatus?.takeIf { it.isNotBlank() },
        ).joinToString(" · ")
        val note = listOfNotNull(
            if (o.dnc) "Do not call" else null,
            o.lastOutcome?.takeIf { it.isNotBlank() }?.let { "Last: $it" },
            o.lastCalledBy?.takeIf { it.isNotBlank() }?.let { "Called before by $it" },
        ).joinToString("\n").ifEmpty { null }
        return CallerInfo(number, known = true, name = o.name, note = note, otherSubtitle = sub.ifEmpty { null })
    }

    /**
     * The research lines that help on a call, most useful first so a short card still shows them: tier, opener,
     * why, contact; null when none.
     */
    fun researchText(full: String): String? {
        val lines = full.lines().map { it.trim() }
        val keep = listOf("Sales OS ·", "Say:", "Why:", "Contact:").mapNotNull { p -> lines.firstOrNull { it.startsWith(p) } }
        return keep.joinToString("\n").ifEmpty { null }
    }

    /** "Goal: …", "Say: …" and up to 3 numbered points; null when there is no plan. */
    fun planText(b: ContactBrief?): String? {
        if (b == null) return null
        val lines = buildList {
            b.goal.takeIf { it.isNotBlank() }?.let { add("Goal: $it") }
            b.opener.takeIf { it.isNotBlank() }?.let { add("Say: $it") }
            b.talkingPoints.take(3).forEachIndexed { i, p -> add("${i + 1}. $p") }
        }
        return lines.joinToString("\n").ifEmpty { null }
    }
}

internal fun statusText(s: ContactStatus) = when (s) {
    ContactStatus.NEW -> "New"
    ContactStatus.INTERESTED -> "Interested"
    ContactStatus.CALL_BACK -> "Call back"
    ContactStatus.NOT_INTERESTED -> "Not interested"
    ContactStatus.NO_ANSWER -> "No answer"
}
