package com.usaindiacfo.uicdialer.ui.today

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.usaindiacfo.uicdialer.AppContainer
import com.usaindiacfo.uicdialer.data.api.CallbackMark
import com.usaindiacfo.uicdialer.data.api.DayItem
import com.usaindiacfo.uicdialer.data.api.DayPlan
import com.usaindiacfo.uicdialer.dialer.DialLogic
import com.usaindiacfo.uicdialer.ui.common.Pill
import com.usaindiacfo.uicdialer.ui.common.PillTone
import com.usaindiacfo.uicdialer.ui.common.SectionHeader
import com.usaindiacfo.uicdialer.ui.dialer.Caller
import com.usaindiacfo.uicdialer.ui.dialer.GreenCallButton
import com.usaindiacfo.uicdialer.ui.theme.UicColors
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.format.DateTimeFormatter
import java.util.Locale

/** Today shows the call queue or the day view; the choice is kept on the phone. */
object TodayView {
    private const val PREFS = "uic_today_view"
    private const val KEY = "day"
    fun isDay(context: Context): Boolean = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY, false)
    fun setDay(context: Context, day: Boolean) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY, day).apply()

    /** The rep's pick for new Sales OS leads by when they were created ("month", "3months", "all"); null = admin's default. */
    private const val LEAD_AGE = "lead_age"
    val LEAD_AGES = listOf("month" to "This month", "3months" to "Last 3 months", "all" to "All")
    fun leadAge(context: Context): String? =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(LEAD_AGE, null)?.takeIf { v -> LEAD_AGES.any { it.first == v } }
    fun setLeadAge(context: Context, age: String) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(LEAD_AGE, age).apply()
}

/** The day laid out like a calendar (pure; DayLayoutTest). Hours are India time, like the server's day. */
data class DayLayout(
    val overdue: List<DayItem>,
    /** Missed calls and new leads: no set time. */
    val anytime: List<DayItem>,
    /** Every hour from [FIRST_HOUR] (or earlier) to [LAST_HOUR] (or later), with its items in time order. */
    val hours: List<Pair<Int, List<DayItem>>>,
    val nowHour: Int,
) {
    companion object {
        const val FIRST_HOUR = 9
        const val LAST_HOUR = 19

        fun dueMs(i: DayItem): Long = DialLogic.parseInstant(i.dueAt)?.toEpochMilli() ?: 0L
        fun hourOf(ms: Long): Int = Instant.ofEpochMilli(ms).atZone(DialLogic.IST).hour
        private fun isAnytime(i: DayItem) = i.kind == "MISSED_CALL" || i.kind == "NEW_LEAD"

        fun build(items: List<DayItem>, nowMs: Long): DayLayout {
            val overdue = items.filter { it.overdue }
            val anytime = items.filter { !it.overdue && isAnytime(it) }
            val timed = items.filter { !it.overdue && !isAnytime(it) }.sortedBy { dueMs(it) }
            val nowHour = hourOf(nowMs)
            val first = (timed.map { hourOf(dueMs(it)) } + FIRST_HOUR + nowHour).min()
            val last = (timed.map { hourOf(dueMs(it)) } + LAST_HOUR + nowHour).max()
            val hours = (first..last).map { h -> h to timed.filter { hourOf(dueMs(it)) == h } }
            return DayLayout(overdue, anytime, hours, nowHour)
        }
    }
}

data class DayState(val plan: DayPlan? = null, val loading: Boolean = false, val error: String? = null)

class DayViewModel(private val c: AppContainer) : ViewModel() {
    private val _state = MutableStateFlow(DayState())
    val state: StateFlow<DayState> = _state.asStateFlow()
    private var job: Job? = null

    fun refresh() {
        job?.cancel()
        job = viewModelScope.launch {
            _state.update { it.copy(loading = true) }
            try {
                val plan = c.apiClient.myDay()
                _state.update { DayState(plan = plan) }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, error = "Couldn't load your day. Check the connection; it tries again when you come back to Today.") }
            }
        }
    }

    /** Done / Snooze 1 hour on a Sales OS callback: hidden here at once, then reloaded. */
    fun mark(item: DayItem, snooze: Boolean) {
        val leadId = item.leadId ?: return
        _state.update { s -> s.copy(plan = s.plan?.let { p -> p.copy(items = p.items.filterNot { it.key == item.key }) }) }
        viewModelScope.launch {
            val until = if (snooze) Instant.now().plusSeconds(3600).toString() else null
            try {
                c.apiClient.markCallback(leadId, CallbackMark(if (snooze) "snooze" else "done", until))
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(error = "Couldn't save that. Check the connection and try again.") }
            }
            refresh()
        }
    }
}

private val TIME = DateTimeFormatter.ofPattern("h:mm a", Locale.ENGLISH)
private val DAY_TIME = DateTimeFormatter.ofPattern("d MMM, h:mm a", Locale.ENGLISH)
private fun timeText(ms: Long) = TIME.format(Instant.ofEpochMilli(ms).atZone(DialLogic.IST))
private fun dayTimeText(ms: Long) = DAY_TIME.format(Instant.ofEpochMilli(ms).atZone(DialLogic.IST))
private fun hourText(h: Int) = when {
    h == 0 -> "12 AM"
    h < 12 -> "$h AM"
    h == 12 -> "12 PM"
    else -> "${h - 12} PM"
}

@Composable
fun TodayViewSwitch(day: Boolean, onChange: (Boolean) -> Unit) {
    SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
        SegmentedButton(selected = !day, onClick = { onChange(false) }, shape = SegmentedButtonDefaults.itemShape(0, 2)) { Text("Call queue") }
        SegmentedButton(selected = day, onClick = { onChange(true) }, shape = SegmentedButtonDefaults.itemShape(1, 2)) { Text("Day view") }
    }
}

/** The day view's rows, added to Today's list. */
fun LazyListScope.dayItems(state: DayState, nowMs: Long, vm: DayViewModel, call: Caller, onOpenContact: (String) -> Unit) {
    state.error?.let { item(key = "day-error") { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) } }
    val plan = state.plan ?: return
    when (plan.salesOs.state) {
        "stale" -> item(key = "day-sos") { Note("Sales OS callbacks may be out of date.") }
        "waiting" -> item(key = "day-sos") { Note("Sales OS callbacks show here after the next sync (within a minute).") }
    }
    if (plan.items.isEmpty()) {
        item(key = "day-empty") { Note("Nothing booked today. Follow-ups, missed calls, new leads and Sales OS callbacks for today show up here.") }
    }
    val layout = DayLayout.build(plan.items, nowMs)
    if (layout.overdue.isNotEmpty()) {
        item(key = "day-h-overdue") { SectionHeader("Overdue · ${layout.overdue.size}") }
        layout.overdue.forEach { i -> item(key = "day-o-${i.key}") { DayCard(i, dayTimeText(DayLayout.dueMs(i)), false, vm, call, onOpenContact) } }
    }
    if (layout.anytime.isNotEmpty()) {
        item(key = "day-h-anytime") { SectionHeader("Anytime today · ${layout.anytime.size}") }
        layout.anytime.forEach { i -> item(key = "day-a-${i.key}") { DayCard(i, dayTimeText(DayLayout.dueMs(i)), false, vm, call, onOpenContact) } }
    }
    item(key = "day-h-schedule") { SectionHeader("Schedule · ${layout.hours.sumOf { it.second.size }}") }
    layout.hours.forEach { (h, list) ->
        item(key = "day-hour-$h") {
            HourRow(h) {
                val before = if (h == layout.nowHour) list.filter { DayLayout.dueMs(it) <= nowMs } else list
                val after = if (h == layout.nowHour) list.filter { DayLayout.dueMs(it) > nowMs } else emptyList()
                before.forEach { i -> DayCard(i, timeText(DayLayout.dueMs(i)), DayLayout.dueMs(i) < nowMs, vm, call, onOpenContact) }
                if (h == layout.nowHour) NowLine(nowMs)
                after.forEach { i -> DayCard(i, timeText(DayLayout.dueMs(i)), false, vm, call, onOpenContact) }
            }
        }
    }
}

@Composable
private fun Note(text: String) =
    Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)

@Composable
private fun HourRow(hour: Int, content: @Composable () -> Unit) {
    Column {
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        Row(Modifier.fillMaxWidth().heightIn(min = 32.dp).padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(hourText(hour), Modifier.width(44.dp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Column(Modifier.weight(1f).padding(bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) { content() }
        }
    }
}

@Composable
private fun NowLine(nowMs: Long) {
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(8.dp).background(UicColors.overdue, CircleShape))
        Box(Modifier.weight(1f).height(1.dp).background(UicColors.overdue))
        Spacer(Modifier.width(6.dp))
        Text("Now · ${timeText(nowMs)}", style = MaterialTheme.typography.labelSmall, color = UicColors.overdue)
    }
}

/** Speed-to-lead countdown for a new Sales OS lead (pure; LeadClockTest). */
object LeadClock {
    /** "Call within 4 min" / "Call-by time passed 6 min ago", plus " · Sales OS reassigns at 3:40 pm"; null without a call-by time. */
    fun text(slaDueAt: String?, reassignAt: String?, nowMs: Long): Pair<String, Boolean>? {
        val due = slaDueAt?.let { DialLogic.parseInstant(it)?.toEpochMilli() } ?: return null
        val min = Math.round(kotlin.math.abs(due - nowMs) / 60_000.0)
        val away = reassignAt?.let { DialLogic.parseInstant(it)?.toEpochMilli() }?.takeIf { it > nowMs }
            ?.let { " · Sales OS reassigns at ${com.usaindiacfo.uicdialer.reminders.ReminderPlan.timeText(it)}" } ?: ""
        return if (due > nowMs) "Call within $min min$away" to false else "Call-by time passed $min min ago$away" to true
    }
}

@Composable
private fun DayLabel(i: DayItem) = when {
    i.kind == "SALES_OS_CALLBACK" -> Pill("Sales OS callback" + (i.tier?.let { " · Tier $it" } ?: ""), PillTone.INFO)
    i.kind == "ZOHO_CALLBACK" -> Pill(if (i.overdue) "Overdue · Zoho callback" else "Zoho callback", if (i.overdue) PillTone.DANGER else PillTone.INFO)
    i.overdue && i.kind != "MISSED_CALL" -> Pill("Overdue", PillTone.DANGER)
    i.kind == "MISSED_CALL" -> Pill("Missed call", PillTone.WARNING)
    i.kind == "NEW_LEAD" -> Pill("New lead", PillTone.SUCCESS)
    else -> Pill("Follow-up", PillTone.INFO)
}

@Composable
private fun DayCard(i: DayItem, time: String, late: Boolean, vm: DayViewModel, call: Caller, onOpenContact: (String) -> Unit) {
    val phone = i.phoneE164
    Card(
        Modifier.fillMaxWidth().then(if (phone != null) Modifier.clickable { onOpenContact(phone) } else Modifier),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
    ) {
        Row(Modifier.padding(start = 12.dp, top = 8.dp, bottom = 8.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(time, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                Text(i.name?.takeIf { it.isNotBlank() } ?: phone ?: "Unknown", style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                i.company?.takeIf { it.isNotBlank() }?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    DayLabel(i)
                    if (late) Pill("Late", PillTone.WARNING)
                }
                if (i.kind == "SALES_OS_CALLBACK" && phone == null) {
                    Text("Not in the dialer yet: call it from Sales OS.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (i.kind == "ZOHO_CALLBACK" && phone == null) {
                    Text("No number on the Zoho record: call it from Zoho.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (i.kind == "NEW_LEAD") LeadClock.text(i.slaDueAt, i.reassignAt, System.currentTimeMillis())?.let { (text, late) ->
                    Text(text, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold, color = if (late) UicColors.overdue else MaterialTheme.colorScheme.tertiary)
                }
                if (i.kind == "SALES_OS_CALLBACK") Row {
                    // Kept in the dialer, and Sales OS clears / moves its callback too.
                    TextButton(onClick = { vm.mark(i, snooze = false) }, modifier = Modifier.heightIn(min = 48.dp)) { Text("Done") }
                    TextButton(onClick = { vm.mark(i, snooze = true) }, modifier = Modifier.heightIn(min = 48.dp)) { Text("Snooze 1 hour") }
                }
            }
            if (phone != null) GreenCallButton(onClick = { call(phone) }, modifier = Modifier.padding(end = 8.dp))
        }
    }
}
