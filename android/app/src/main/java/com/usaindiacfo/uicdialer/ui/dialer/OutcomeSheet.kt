package com.usaindiacfo.uicdialer.ui.dialer

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.usaindiacfo.uicdialer.appContainer
import com.usaindiacfo.uicdialer.data.api.ActivityType
import com.usaindiacfo.uicdialer.data.api.OutcomeDto
import com.usaindiacfo.uicdialer.dialer.OutcomeLogic
import com.usaindiacfo.uicdialer.dialer.LeadFields
import com.usaindiacfo.uicdialer.dialer.DayPick
import com.usaindiacfo.uicdialer.dialer.TimeSlot
import com.usaindiacfo.uicdialer.dialer.OutcomePrompt
import com.usaindiacfo.uicdialer.data.api.ContactDto
import com.usaindiacfo.uicdialer.detect.CallLogMatcher
import com.usaindiacfo.uicdialer.dialer.DialLogic
import com.usaindiacfo.uicdialer.dialer.DialPrefs
import com.usaindiacfo.uicdialer.dialer.Dialer
import com.usaindiacfo.uicdialer.dialer.PendingDial
import com.usaindiacfo.uicdialer.ui.theme.UicColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** What the sheet asks about: the dial, and what the call log and server know about it. */
private data class OutcomeAsk(
    val dial: PendingDial,
    /** From the call log; null only without call-log permission (otherwise the sheet waits for the row). */
    val durationS: Int?,
    val startedAtMs: Long?,
    val contact: ContactDto?,
    /** False when the contact lookup failed (offline/slow): its tags are unknown, so the lead picker is hidden. */
    val contactKnown: Boolean = true,
)

/** True while the outcome sheet (or the message picker after it) is on screen; the call-list auto-dial waits for it. */
object OutcomeUi {
    val open = kotlinx.coroutines.flow.MutableStateFlow(false)
}

/**
 * Lives in AppNavigation, above every screen: when the app resumes with a pending dial, reads the call log
 * and asks for the outcome. Saving queues a CALL activity (idempotent by the dial's clientId).
 */
@Composable
fun PendingDialHost() {
    val context = LocalContext.current
    val c = appContainer()
    var tick by remember { mutableIntStateOf(0) }
    var ask by remember { mutableStateOf<OutcomeAsk?>(null) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { tick++ }

    LaunchedEffect(tick) {
        if (tick == 0 || ask != null) return@LaunchedEffect
        val prefs = DialPrefs(context)
        val dial = prefs.pending ?: return@LaunchedEffect
        val now = System.currentTimeMillis()
        if (now - dial.dialedAtMs > Dialer.MAX_PENDING_AGE_MS || dial.dialedAtMs > now + 60_000) {
            prefs.pending = null
            return@LaunchedEffect
        }
        // The call log row is often written a moment after the call screen closes.
        var entry: com.usaindiacfo.uicdialer.detect.CallLogEntry? = null
        val canReadLog = CallLogMatcher.hasPermission(context)
        if (canReadLog) {
            repeat(4) { i ->
                if (entry != null) return@repeat
                if (i > 0) delay(1000)
                entry = withContext(Dispatchers.IO) {
                    DialLogic.matchDial(CallLogMatcher.query(context, dial.dialedAtMs, System.currentTimeMillis()), dial.number, dial.dialedAtMs)
                }
            }
            // No row yet: the call is still live (rep switched back mid-call) or was never placed (backed out of
            // the dialer). Keep the dial pending and ask on a later resume once the row exists; a dial that never
            // happens expires after MAX_PENDING_AGE_MS or is replaced by the next one. Never log a phantom call.
            if (entry == null) return@LaunchedEffect
        }
        if (DialPrefs(context).pending?.clientId != dial.clientId) return@LaunchedEffect // handled meanwhile
        // Only to know whether to ask for a name; don't keep the rep waiting when offline.
        val lookup = withTimeoutOrNull(3000) { runCatching { c.apiClient.contactByPhone(dial.number) }.getOrNull() }
        ask = OutcomeAsk(dial, entry?.durationS, entry?.dateMs, lookup?.contact, contactKnown = lookup != null)
    }

    androidx.compose.runtime.SideEffect { OutcomeUi.open.value = ask != null }
    ask?.let { a ->
        OutcomeSheet(a, onDone = { ask = null })
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun OutcomeSheet(a: OutcomeAsk, onDone: () -> Unit) {
    val context = LocalContext.current
    val c = appContainer()
    val repo = c.activityRepository
    val scope = rememberCoroutineScope()
    var defs by remember { mutableStateOf(c.outcomeCatalog.outcomes) }
    var selected by remember { mutableStateOf(OutcomeLogic.defaultFor(a.durationS, defs)) }
    LaunchedEffect(Unit) {
        c.outcomeCatalog.refresh()
        defs = c.outcomeCatalog.outcomes
        selected = selected?.let { s -> defs.firstOrNull { it.id == s.id } ?: s }
    }
    var followUpAt by remember { mutableStateOf<Long?>(null) }
    var note by remember { mutableStateOf("") }
    var name by remember { mutableStateOf("") }
    var company by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var confirmRemove by remember { mutableStateOf(false) }
    /** "Message after saving" toggle: when on, the template picker opens once the outcome is queued. */
    var messageAfter by remember { mutableStateOf(false) }
    /** The rep tapped the switch themselves: never turn it on or off for them after that. */
    var messageTouched by remember { mutableStateOf(false) }
    /** The template the admin linked to the saved outcome, opened ready in the picker. */
    var suggested by remember { mutableStateOf<String?>(null) }
    var saved by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    /** The tapped outcome that still needs a time (quick picks are showing). */
    var dating by remember { mutableStateOf<OutcomeDto?>(null) }
    var showDetails by remember { mutableStateOf(false) }
    /** Lead Status / Tags: sent with the outcome only when changed. */
    var leadStatus by remember { mutableStateOf(a.contact?.leadStatus) }
    var tags by remember { mutableStateOf(a.contact?.tags.orEmpty()) }
    var showLead by remember { mutableStateOf(false) }
    var leadCfg by remember { mutableStateOf<com.usaindiacfo.uicdialer.data.api.DeviceConfig?>(null) }
    LaunchedEffect(Unit) { leadCfg = runCatching { c.deviceConfigRepository.current() }.getOrNull() }
    /** Admin's callback times (default follow-up hour, time slots); defaults until the cached config loads. */
    val cb = leadCfg ?: com.usaindiacfo.uicdialer.data.api.DeviceConfig()
    /** Only to show the post-call coaching hint when coaching or plans are on (one request, no polling). */
    var aiOn by remember { mutableStateOf(false) }
    // With AI on click nothing is made by itself, so the hint would be wrong.
    LaunchedEffect(Unit) { aiOn = runCatching { c.apiClient.features() }.getOrNull()?.let { (it.scoring || it.briefs) && !it.onDemand } == true }
    /** "Pick a day" + "Pick a time" builder under the quick picks. */
    var day by remember { mutableStateOf<java.time.LocalDate?>(null) }
    var time by remember { mutableStateOf(java.time.LocalTime.of(TimeSlot.MORNING.hour(), 0)) }
    LaunchedEffect(leadCfg) { leadCfg?.let { if (day == null) time = java.time.LocalTime.of(TimeSlot.MORNING.hour(it.callbackSlotHours), 0) } }
    /**
     * Connected call and the admin requires an outcome (Settings > Calling): no "Don't log", and swipe, Back or a
     * tap outside don't close the sheet. Unanswered calls and an unknown duration (no call-log permission) stay
     * optional; so does an empty outcome list, which would leave the rep stuck.
     */
    val required = cb.outcomeRequired && (a.durationS ?: 0) > 0 && defs.isNotEmpty()
    val requiredNow by androidx.compose.runtime.rememberUpdatedState(required)
    val sheet = rememberModalBottomSheetState(
        skipPartiallyExpanded = true,
        confirmValueChange = { it != androidx.compose.material3.SheetValue.Hidden || !requiredNow },
    )
    val askName = a.contact?.name.isNullOrBlank()
    val askCompany = a.contact?.company.isNullOrBlank()

    fun skip() {
        DialPrefs(context).pending = null
        onDone()
    }

    fun save(def: OutcomeDto, pickedMs: Long?, confirmed: Boolean = false) {
        if (saving) return
        val now = System.currentTimeMillis()
        selected = def
        followUpAt = pickedMs
        error = OutcomeLogic.validate(def, pickedMs, now)
        if (error != null) return
        if (OutcomeLogic.prompt(def.ruleEnum) == OutcomePrompt.CONFIRM_REMOVE && !confirmed) {
            confirmRemove = true
            return
        }
        saving = true
        // An outcome with a linked WhatsApp template turns "Message after saving" on, once a day per number
        // (a pool retry or a second No answer the same day doesn't send it again).
        val tpl = c.outcomeCatalog.templates.firstOrNull { it.outcomeId == def.id && it.whatsapp && it.active }
        suggested = tpl?.id
        if (!messageTouched && tpl != null) messageAfter = !SuggestedToday.sent(context, a.dial.number)
        scope.launch {
            // NonCancellable: closing the sheet mid-save must not leave the dial pending (asked again, and the
            // second answer dropped as a duplicate). A failed write shows an error instead of freezing the sheet.
            val ok = try { withContext(NonCancellable) { repo.log(
                phone = a.dial.number,
                type = ActivityType.CALL,
                occurredAtMs = a.startedAtMs ?: a.dial.dialedAtMs,
                clientId = a.dial.clientId,
                outcome = def.baseOutcome,
                outcomeId = def.id,
                note = note,
                followUpAtMs = OutcomeLogic.followUpFor(def, pickedMs, now),
                durationS = a.durationS,
                name = if (askName) name else null,
                company = if (askCompany) company else null,
                callListItemId = a.dial.callListItemId,
                leadStatus = leadStatus,
                leadStatusSet = leadStatus != a.contact?.leadStatus,
                tags = tags.takeIf { !LeadFields.sameTags(it, a.contact?.tags.orEmpty()) },
            )
                DialPrefs(context).pending = null
                true
            } } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                false
            }
            if (!ok) {
                saving = false
                error = "Couldn't save. Try again."
                return@launch
            }
            saved = true
            if (!messageAfter) onDone()
        }
    }

    /** One tap: outcomes that need nothing more save now; dated ones show the quick picks. */
    fun choose(def: OutcomeDto) {
        error = null
        if (OutcomeLogic.savesOnTap(def)) {
            dating = null
            save(def, null)
        } else {
            selected = def
            dating = def
        }
    }

    fun pickCustom(def: OutcomeDto) {
        val onPicked: (Long) -> Unit = { save(def, it) }
        if (OutcomeLogic.prompt(def.ruleEnum) == OutcomePrompt.DATE) pickFollowUpDate(context, followUpAt, cb.callbackDefaultHour, onPicked)
        else pickFollowUp(context, followUpAt, cb.callbackDefaultHour, onPicked)
    }

    // After saving with "Message after saving": the outcome is queued; offer the template picker for this number.
    if (saved && messageAfter) {
        TemplatePickerSheet(phone = a.dial.number, contactName = a.contact?.name ?: name.takeIf { it.isNotBlank() }, preselectId = suggested, onDismiss = onDone)
        return
    }

    if (confirmRemove) {
        val def = selected
        AlertDialog(
            onDismissRequest = { confirmRemove = false },
            title = { Text(def?.label ?: "Remove") },
            text = { Text(if (def?.addToDnc == true) "Remove this number from all call lists and mark do-not-call?" else "Remove this number from all call lists?") },
            confirmButton = {
                TextButton(onClick = {
                    confirmRemove = false
                    if (def != null) save(def, null, confirmed = true)
                }) { Text("Remove") }
            },
            dismissButton = { TextButton(onClick = { confirmRemove = false }) { Text("Cancel") } },
        )
    }

    // Swipe, Back or a tap outside only hides the sheet: it used to count as "Don't log" and the outcome was
    // never asked again. The dial stays pending, so the sheet returns the next time the app is opened.
    // When the outcome is required, closing is refused (confirmValueChange above); if a dismiss still gets through,
    // the sheet is shown again rather than dropped.
    ModalBottomSheet(onDismissRequest = { if (required) scope.launch { sheet.show() } else onDone() }, sheetState = sheet) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Avatar(a.contact?.name)
                Text("How did the call go?", style = MaterialTheme.typography.titleMedium, fontWeight = androidx.compose.ui.text.font.FontWeight.SemiBold)
            }
            Text(
                buildString {
                    append(a.contact?.title ?: a.dial.number)
                    when {
                        a.durationS == null -> append(" · duration unknown")
                        a.durationS == 0 -> append(" · not connected")
                        else -> append(" · ${formatDuration(a.durationS)}")
                    }
                },
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            // Post-call: coaching and the next call plan are built by the server a few minutes later (no polling here).
            if (a.durationS == 0 && dating == null && OutcomeLogic.forDuration(0, defs).size < defs.size) {
                Text("Nobody talked on this call, so only these outcomes fit.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (required) {
                Text("Pick an outcome to continue.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (aiOn && a.contact != null && (a.durationS ?: 0) > 0) {
                Text(
                    "Coaching will appear on this contact in a few minutes.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
            if (!a.contactKnown) {
                // Lookup failed: picked tags would replace tags we can't see. Set them on the contact screen instead.
            } else if (showLead) {
                LeadPicker(
                    statuses = LeadFields.statuses(leadCfg), allowedTags = LeadFields.allowedTags(leadCfg),
                    status = leadStatus, tags = tags, onStatus = { leadStatus = it }, onTags = { tags = it }, enabled = !saving,
                )
            } else {
                TextButton(onClick = { showLead = true }, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text("Lead: ${leadSummary(leadStatus, tags)}", maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                }
            }
            val d = dating
            if (d == null) {
                // Big tap targets: one per outcome, in the admin's order and colours. The likely one has a thicker border.
                // A 0 s call: only the outcomes that don't claim a conversation.
                OutcomeLogic.forDuration(a.durationS, defs).forEach { o ->
                    val color = OutcomeLogic.parseColor(o.color)?.let { androidx.compose.ui.graphics.Color(it) } ?: MaterialTheme.colorScheme.primary
                    val suggested = selected?.id == o.id
                    OutlinedButton(
                        onClick = { choose(o) },
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                        border = androidx.compose.foundation.BorderStroke(if (suggested) 2.dp else 1.dp, color),
                        colors = androidx.compose.material3.ButtonDefaults.outlinedButtonColors(containerColor = color.copy(alpha = if (suggested) 0.16f else 0.08f)),
                    ) {
                        ColorDot(o.color, 14.dp)
                        Text(
                            o.label + if (OutcomeLogic.needsDate(o)) " …" else "",
                            Modifier.weight(1f).padding(start = 12.dp),
                            style = MaterialTheme.typography.titleMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                    }
                }
            } else {
                val what = when {
                    OutcomeLogic.prompt(d.ruleEnum) == OutcomePrompt.DATE -> "Follow up"
                    d.ruleEnum == com.usaindiacfo.uicdialer.data.api.OutcomeRule.ASK_MEETING -> "Meeting"
                    else -> "Call back"
                }
                Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    ColorDot(d.color, 14.dp)
                    Text("${d.label} · $what when?", style = MaterialTheme.typography.titleSmall)
                }
                OutcomeLogic.quickPicks(d).forEach { p ->
                    Button(
                        onClick = { save(d, OutcomeLogic.quickPickMs(p, System.currentTimeMillis(), java.time.ZoneId.systemDefault(), cb.callbackDefaultHour)) },
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                    ) { Text(OutcomeLogic.quickPickLabel(p, cb.callbackDefaultHour), style = MaterialTheme.typography.titleMedium) }
                }
                val zone = java.time.ZoneId.systemDefault()
                Text("Or pick a day", style = MaterialTheme.typography.labelLarge)
                FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    DayPick.entries.forEach { p ->
                        val date = OutcomeLogic.dayAhead(p.days, System.currentTimeMillis(), zone)
                        FilterChip(selected = day == date, onClick = { day = date }, label = { Text(p.label) }, modifier = Modifier.heightIn(min = 48.dp))
                    }
                    val custom = day?.takeIf { dd -> DayPick.entries.none { OutcomeLogic.dayAhead(it.days, System.currentTimeMillis(), zone) == dd } }
                    FilterChip(
                        selected = custom != null,
                        onClick = {
                            val start = day ?: OutcomeLogic.dayAhead(1, System.currentTimeMillis(), zone)
                            android.app.DatePickerDialog(context, { _, y, m, dd -> day = java.time.LocalDate.of(y, m + 1, dd) }, start.year, start.monthValue - 1, start.dayOfMonth)
                                .apply { datePicker.minDate = java.time.LocalDate.now(zone).atStartOfDay(zone).toInstant().toEpochMilli() }
                                .show()
                        },
                        label = { Text(custom?.let { "${it.dayOfMonth} ${it.month.getDisplayName(java.time.format.TextStyle.SHORT, java.util.Locale.getDefault())}" } ?: "Date…") },
                        modifier = Modifier.heightIn(min = 48.dp),
                    )
                }
                if (day != null) {
                    Text("Time", style = MaterialTheme.typography.labelLarge)
                    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TimeSlot.entries.forEach { s ->
                            val t = java.time.LocalTime.of(s.hour(cb.callbackSlotHours), 0)
                            FilterChip(selected = time == t, onClick = { time = t }, label = { Text(s.label) }, modifier = Modifier.heightIn(min = 48.dp))
                        }
                        val exact = TimeSlot.entries.none { java.time.LocalTime.of(it.hour(cb.callbackSlotHours), 0) == time }
                        FilterChip(
                            selected = exact,
                            onClick = {
                                android.app.TimePickerDialog(context, { _, h, m -> time = java.time.LocalTime.of(h, m) }, time.hour, time.minute,
                                    android.text.format.DateFormat.is24HourFormat(context)).show()
                            },
                            // The phone's own 12 / 24 h setting, like the Save button ("4:30 PM", not "16:30").
                            label = {
                                Text(if (exact) java.time.format.DateTimeFormatter.ofPattern(
                                    if (android.text.format.DateFormat.is24HourFormat(context)) "H:mm" else "h:mm a",
                                ).format(time) else "Time…")
                            },
                            modifier = Modifier.heightIn(min = 48.dp),
                        )
                    }
                    val at = OutcomeLogic.atMs(day!!, time, zone)
                    Button(onClick = { save(d, at) }, enabled = !saving, modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp)) {
                        Text("Save · ${formatWhen(context, at)}", style = MaterialTheme.typography.titleMedium)
                    }
                }
                OutlinedButton(onClick = { pickCustom(d) }, enabled = !saving, modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp)) {
                    Text("Pick…", style = MaterialTheme.typography.titleMedium)
                }
                TextButton(onClick = { dating = null; day = null; error = null }, modifier = Modifier.heightIn(min = 48.dp)) { Text("Back") }
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            if (showDetails) {
                OutlinedTextField(
                    value = note, onValueChange = { note = it.take(2000) },
                    label = { Text("Note (optional)") }, modifier = Modifier.fillMaxWidth(), minLines = 2,
                )
                if (askName) OutlinedTextField(name, { name = it.take(200) }, Modifier.fillMaxWidth(), label = { Text("Name (optional)") }, singleLine = true)
                if (askCompany) OutlinedTextField(company, { company = it.take(200) }, Modifier.fillMaxWidth(), label = { Text("Company (optional)") }, singleLine = true)
            }
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (!showDetails) TextButton(onClick = { showDetails = true }, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(if (askName || askCompany) "Add note / name" else "Add note")
                }
                FilterChip(
                    selected = messageAfter, onClick = { messageAfter = !messageAfter; messageTouched = true },
                    label = { Text("Message after saving") }, modifier = Modifier.heightIn(min = 48.dp),
                )
                if (!required) TextButton(onClick = ::skip, modifier = Modifier.heightIn(min = 48.dp)) { Text("Don't log") }
            }
        }
    }
}

/** Small colour dot for an outcome ("#RRGGBB"). */
@Composable
fun ColorDot(hex: String?, size: androidx.compose.ui.unit.Dp = 10.dp) {
    val color = OutcomeLogic.parseColor(hex)?.let { androidx.compose.ui.graphics.Color(it) } ?: MaterialTheme.colorScheme.outline
    Box(Modifier.size(size).background(color, CircleShape))
}
