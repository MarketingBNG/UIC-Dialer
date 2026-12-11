package com.usaindiacfo.uicdialer.ui.today

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.usaindiacfo.uicdialer.AppContainer
import com.usaindiacfo.uicdialer.data.api.ActivityType
import com.usaindiacfo.uicdialer.data.api.ContactDto
import com.usaindiacfo.uicdialer.data.api.ContactStatus
import com.usaindiacfo.uicdialer.data.api.FollowUpItem
import com.usaindiacfo.uicdialer.data.api.FollowUpKind
import com.usaindiacfo.uicdialer.data.api.FollowUpPatch
import com.usaindiacfo.uicdialer.data.api.MeToday
import com.usaindiacfo.uicdialer.data.api.MyCallList
import com.usaindiacfo.uicdialer.reminders.ReminderScheduler
import com.usaindiacfo.uicdialer.reminders.Reminders
import com.usaindiacfo.uicdialer.dialer.DialLogic
import com.usaindiacfo.uicdialer.ui.dialer.friendlyError
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import java.io.IOException
import java.time.Instant

enum class TodayKind { FOLLOW_UP, MISSED_CALL, NEW_LEAD }

/** One Today row; same fields as the server's FollowUpItem (GET /v1/followups/today). */
data class TodayRow(
    val key: String,
    val kind: TodayKind,
    val phoneE164: String,
    val name: String? = null,
    val company: String? = null,
    val status: ContactStatus? = null,
    val dueAtMs: Long,
    val overdue: Boolean,
    val lastNote: String? = null,
    val contactId: String? = null,
    val taskId: String? = null,
    /** Lead source for NEW_LEAD rows ("New lead · Website"). */
    val source: String? = null,
    /** Open items merged into this entry (same number); 1 for a single item. */
    val count: Int = 1,
    /** Keys of every merged item (just [key] for a single item). */
    val keys: List<String> = listOf(key),
    /** Task ids of every merged item; Done / Snooze apply to all of them. */
    val taskIds: List<String> = listOfNotNull(taskId),
    /** Label shown for a merged entry ("3 missed calls"); null = the usual single label. */
    val mergedLabel: String? = null,
    /** New Sales OS leads: call-by time and when Sales OS takes the lead away (countdown under the label). */
    val slaDueAt: String? = null,
    val reassignAt: String? = null,
) {
    val title get() = name?.takeIf { it.isNotBlank() } ?: phoneE164
}

data class TodayState(
    val overdue: List<TodayRow> = emptyList(),
    val today: List<TodayRow> = emptyList(),
    val loading: Boolean = false,
    val error: String? = null,
    /** GET /v1/me/today; null offline or on older servers. */
    val me: MeToday? = null,
    /** My ACTIVE/PAUSED call lists. */
    val lists: List<MyCallList> = emptyList(),
    /** Keys called or snoozed from the queue this session; they move to the end. */
    val called: Set<String> = emptySet(),
    /** New Sales OS leads shown ("month" / "3months" / "all"; null: older server) and how many older ones are left out. */
    val leadAge: String? = null,
    val olderLeads: Int = 0,
    val notNewLeads: Int = 0,
) {
    val queue: List<TodayRow> get() = TodayQueue.order(TodayQueue.merge(overdue + today), called)
}

/** Overdue first, then today; each sorted by due time then key. */
internal fun splitToday(rows: List<TodayRow>): Pair<List<TodayRow>, List<TodayRow>> {
    val sorted = rows.sortedWith(compareBy<TodayRow>({ it.dueAtMs }, { it.key }))
    return sorted.filter { it.overdue } to sorted.filterNot { it.overdue }
}

internal fun ContactDto.toTodayRow(now: Instant = Instant.now()): TodayRow? {
    val due = DialLogic.parseInstant(nextFollowUpAt) ?: return null
    return TodayRow(
        key = "contact:$id", kind = TodayKind.FOLLOW_UP, phoneE164 = phoneE164, name = name, company = company,
        status = status, dueAtMs = due.toEpochMilli(), overdue = DialLogic.isOverdue(nextFollowUpAt, now), contactId = id,
    )
}

internal fun FollowUpItem.toTodayRow(): TodayRow? {
    val due = DialLogic.parseInstant(dueAt) ?: return null
    return TodayRow(
        key = key,
        kind = when (kind) {
            FollowUpKind.MISSED_CALL -> TodayKind.MISSED_CALL
            FollowUpKind.NEW_LEAD -> TodayKind.NEW_LEAD
            FollowUpKind.FOLLOW_UP -> TodayKind.FOLLOW_UP
        },
        phoneE164 = phoneE164, name = name, company = company, status = status, dueAtMs = due.toEpochMilli(),
        overdue = overdue, lastNote = lastNote, contactId = contactId, taskId = taskId, source = source,
        slaDueAt = slaDueAt, reassignAt = reassignAt,
    )
}

class TodayViewModel(private val c: AppContainer) : ViewModel() {
    private val _state = MutableStateFlow(TodayState())
    val state: StateFlow<TodayState> = _state.asStateFlow()
    private var job: Job? = null

    init {
        // Show the saved list at once; the screen's refresh() then updates it from the server.
        val (overdue, today) = splitToday(cachedRows())
        _state.value = TodayState(overdue = overdue, today = today)
        // Outcomes are queued on the phone; reload once one reaches the server so the list updates.
        viewModelScope.launch {
            var last: Int? = null
            c.db.pendingActivities().observePendingCount().collect { n ->
                if (last != null && n < last!!) refresh()
                last = n
            }
        }
    }

    /** GET /v1/followups/today (follow-ups + missed calls); also re-arms reminders from the fresh list. */
    private suspend fun fetchRows(): List<TodayRow> {
        val today = Reminders.fetchToday(c)
        runCatching { ReminderScheduler.reschedule(c.appContext, today) }
        _state.update { it.copy(leadAge = today.leadAge, olderLeads = today.olderLeads, notNewLeads = today.notNewLeads) }
        return today.items.mapNotNull { it.toTodayRow() }
    }

    /** The rep picked which new Sales OS leads to see: remembered, and the list reloads. */
    fun setLeadAge(age: String) {
        TodayView.setLeadAge(c.appContext, age)
        _state.update { it.copy(leadAge = age) }
        refresh()
    }

    /** Rows to show when offline. */
    private fun cachedRows(): List<TodayRow> =
        c.contactCache.today?.items?.mapNotNull { it.toTodayRow() }
            ?: c.contactCache.followUps.mapNotNull { it.toTodayRow() }

    /** Reloads from the server. A newer call replaces one still running, so bursts of refreshes cost one load. */
    fun refresh() {
        job?.cancel()
        job = viewModelScope.launch { load() }
    }

    /** The day the [TodayState.called] set belongs to. */
    private var calledDay = java.time.LocalDate.now(com.usaindiacfo.uicdialer.dialer.DialLogic.IST)

    private suspend fun load() = coroutineScope {
        // The app can stay open for days. Contacts called on an earlier day used to stay at the end of the queue
        // for good, and were left out of the "to call" count, even when their follow-up came due again.
        val day = java.time.LocalDate.now(com.usaindiacfo.uicdialer.dialer.DialLogic.IST)
        if (day != calledDay) { calledDay = day; _state.update { it.copy(called = emptySet()) } }
        _state.update { it.copy(loading = true) }
        // The three requests run at the same time.
        // Targets and call lists are extras: older servers (404) or offline just hide them.
        val meAsync = async { runCatching { c.apiClient.meToday() }.getOrNull() }
        val listsAsync = async { runCatching { c.apiClient.myCallLists().items }.getOrNull() }
        val (rows, error) = try {
            fetchRows() to null
        } catch (e: IOException) {
            val shown = _state.value.overdue + _state.value.today
            shown.ifEmpty { cachedRows() } to friendlyError(e)
        }
        val (overdue, today) = splitToday(rows)
        val me = meAsync.await()
        // What this phone shows goes to the Health page with the next heartbeat.
        me?.let { com.usaindiacfo.uicdialer.sync.Diag.noteShown(c.appContext, it.calls, it.talkTimeS) }
        val lists = listsAsync.await() ?: _state.value.lists
        _state.update { TodayState(overdue = overdue, today = today, loading = false, error = error, me = me ?: it.me, lists = lists, called = it.called, leadAge = it.leadAge, olderLeads = it.olderLeads, notNewLeads = it.notNewLeads) }
    }

    /**
     * Missed-call or new-lead task(s): Done (PATCH /v1/followups/:id for every merged task). Hidden at once; shown
     * again if the server refuses.
     */
    fun markDone(row: TodayRow) {
        removeLocally(row)
        if (row.taskIds.isEmpty()) return
        viewModelScope.launch {
            try {
                row.taskIds.forEach { c.apiClient.patchFollowUp(it, FollowUpPatch("done")) }
                c.contactCache.today = c.contactCache.today?.let { t -> t.copy(items = t.items.filterNot { it.key in row.keys }) }
            } catch (e: IOException) {
                _state.update { it.copy(error = friendlyError(e)) }
                refresh()
            }
        }
    }

    /** A dial from the queue started: the next contact comes up once the rep is back. */
    fun onCalled(row: TodayRow) = _state.update { it.copy(called = it.called + row.keys + row.key) }

    /** Snooze: every merged task moves 1 hour on the server; a contact follow-up just goes to the end of the queue. */
    fun snooze(row: TodayRow) {
        _state.update { it.copy(called = it.called + row.keys + row.key) }
        if (row.taskIds.isEmpty()) return
        viewModelScope.launch {
            try {
                val until = Instant.now().plusSeconds(3600).toString()
                row.taskIds.forEach { c.apiClient.patchFollowUp(it, FollowUpPatch("snooze", until = until)) }
            } catch (e: IOException) {
                _state.update { it.copy(error = friendlyError(e)) }
            }
        }
    }

    fun logWhatsApp(phone: String) = viewModelScope.launch { c.activityRepository.log(phone, ActivityType.WHATSAPP) }

    private fun removeLocally(row: TodayRow) =
        _state.update { s -> s.copy(overdue = s.overdue.filterNot { it.key in row.keys }, today = s.today.filterNot { it.key in row.keys }) }
}
