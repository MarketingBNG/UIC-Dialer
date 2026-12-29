package com.usaindiacfo.uicdialer.ui.dialer

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import com.usaindiacfo.uicdialer.ui.theme.UicColors
import androidx.compose.material3.Card
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.flow.map
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.usaindiacfo.uicdialer.AppContainer
import com.usaindiacfo.uicdialer.appContainer
import com.usaindiacfo.uicdialer.data.api.ActivityDto
import com.usaindiacfo.uicdialer.data.api.ActivityType
import com.usaindiacfo.uicdialer.data.api.ContactDto
import com.usaindiacfo.uicdialer.dialer.DialLogic
import com.usaindiacfo.uicdialer.dialer.Dialer
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.IOException

data class ContactDetailState(
    val loading: Boolean = true,
    val contact: ContactDto? = null,
    val activities: List<ActivityDto> = emptyList(),
    val error: String? = null,
    val message: String? = null,
    val saving: Boolean = false,
    /** On the local hashed do-not-call list (covers contacts the server doesn't know yet). */
    val localDnc: Boolean = false,
    /** AI summary of the newest transcribed call; shown first. */
    val lastSummary: String? = null,
    /** AI on click: a newer call without a summary ("Summarise last call"), and whether one is being made. */
    val summarizeCall: com.usaindiacfo.uicdialer.data.api.CallRef? = null,
    val summarizing: Boolean = false,
    val summarizeNote: String? = null,
    /** Next call plan card (hidden while plans are off). */
    val brief: BriefUiState = BriefUiState(),
    /** Sales OS research filed with this number's lead (null: not a Sales OS lead). */
    val salesOs: com.usaindiacfo.uicdialer.data.api.SalesOsResearch? = null,
    /** "Change outcome": the activity being changed, whether it is being sent, and why it failed. */
    val changing: ActivityDto? = null,
    val changeSaving: Boolean = false,
    val changeError: String? = null,
)

/** While a plan is being made: re-read it up to this many times, this far apart, until it is no longer pending. */
private const val BRIEF_POLLS = 12
private const val BRIEF_POLL_MS = 5_000L
/** "Summarise last call": re-read the call this many times, BRIEF_POLL_MS apart. */
private const val SUMMARY_POLLS = 120

class ContactDetailViewModel(private val c: AppContainer, val phone: String) : ViewModel() {
    private val _state = MutableStateFlow(ContactDetailState())
    val state: StateFlow<ContactDetailState> = _state.asStateFlow()

    fun load() = viewModelScope.launch {
        // Show the last saved copy at once; the network refresh then replaces it quietly.
        if (_state.value.contact == null) c.contactCache.contact(phone)?.let { saved ->
            _state.update { it.copy(contact = saved.contact, activities = saved.activities, lastSummary = saved.lastSummary, salesOs = saved.salesOs, brief = BriefStates.fromByPhone(it.brief, saved.brief, saved.lastCoaching)) }
        }
        _state.update { it.copy(loading = true, localDnc = c.dncCheck.isDnc(phone)) }
        try {
            val r = c.apiClient.contactByPhone(phone)
            _state.update {
                it.copy(loading = false, contact = r.contact, activities = r.activities, lastSummary = r.lastSummary, summarizeCall = r.summarizeCall, salesOs = r.salesOs, error = null,
                    brief = BriefStates.fromNetwork(it.brief, r.brief, r.lastCoaching))
            }
            c.contactCache.putContact(listOfNotNull(phone, r.contact?.phoneE164), r)
            // Opening the contact can start a new plan on the server: wait for it here.
            r.contact?.id?.let { loadBrief(it); awaitBrief(it) }
        } catch (e: IOException) {
            _state.update { it.copy(loading = false, error = friendlyError(e)) }
        }
    }

    /**
     * "Summarise last call" (AI on click): asks the server once, then re-reads that call every few seconds until its
     * summary is there (up to ~10 minutes; a call still being transcribed takes longer).
     */
    fun summarizeLastCall() {
        val ref = _state.value.summarizeCall ?: return
        if (_state.value.summarizing) return
        viewModelScope.launch {
            _state.update { it.copy(summarizing = true, summarizeNote = null) }
            try {
                val r = c.apiClient.requestAi(ref.id, score = false)
                if (r.state == "unavailable") {
                    _state.update { it.copy(summarizing = false, summarizeNote = r.reason) }
                    return@launch
                }
                repeat(SUMMARY_POLLS) { i ->
                    if (i > 0 || r.state != "done") delay(BRIEF_POLL_MS)
                    val summary = runCatching { c.apiClient.call(ref.id).transcript?.summary }.getOrNull()
                    if (!summary.isNullOrBlank()) {
                        _state.update { it.copy(summarizing = false, lastSummary = summary, summarizeCall = null) }
                        return@launch
                    }
                }
                _state.update { it.copy(summarizing = false, summarizeNote = "Still working on it. Open the call later to see it.") }
            } catch (e: IOException) {
                _state.update { it.copy(summarizing = false, summarizeNote = friendlyError(e)) }
            }
        }
    }

    /** Plan state (enabled / pending) comes only from the brief endpoint; a failure keeps what by-phone gave. */
    private suspend fun loadBrief(id: String) {
        _state.update { it.copy(brief = BriefStates.loading(it.brief)) }
        try {
            val r = c.apiClient.getContactBrief(id)
            _state.update { it.copy(brief = BriefStates.loaded(it.brief, r)) }
        } catch (e: IOException) {
            _state.update { it.copy(brief = BriefStates.loadFailed(it.brief)) }
        }
    }

    /** Re-reads a plan that is being made until it is there. One at a time: load() also runs on every live update. */
    private fun awaitBrief(id: String) {
        if (briefWait?.isActive == true) return
        briefWait = viewModelScope.launch {
            repeat(BRIEF_POLLS) {
                if (!_state.value.brief.pending) return@launch
                delay(BRIEF_POLL_MS)
                loadBrief(id)
            }
        }
    }
    private var briefWait: kotlinx.coroutines.Job? = null

    /** Refresh icon on the plan card. While the new plan is being built, re-reads it a few times so "Updating…" clears. */
    fun refreshBrief() {
        val id = _state.value.contact?.id ?: return
        viewModelScope.launch {
            _state.update { it.copy(brief = BriefStates.loading(it.brief)) }
            try {
                val r = c.apiClient.refreshContactBrief(id)
                _state.update { it.copy(brief = BriefStates.refreshed(it.brief, r)) }
                awaitBrief(id)
            } catch (e: IOException) {
                _state.update { it.copy(brief = BriefStates.refreshFailed(it.brief, e)) }
            }
        }
    }

    fun save(name: String, company: String) {
        val id = _state.value.contact?.id ?: return
        viewModelScope.launch {
            _state.update { it.copy(saving = true) }
            try {
                val updated = c.apiClient.patchContact(id, name, company)
                _state.update { it.copy(saving = false, contact = updated, message = "Saved") }
            } catch (e: IOException) {
                _state.update { it.copy(saving = false, message = e.message ?: "Not saved") }
            }
        }
    }

    /** Lead Status / Tags: saved straight to the server (Zoho sync runs there). */
    fun saveLead(leadStatus: String?, tags: List<String>) {
        val id = _state.value.contact?.id ?: return
        viewModelScope.launch {
            _state.update { it.copy(saving = true) }
            try {
                val updated = c.apiClient.patchContactLead(id, leadStatus, tags)
                _state.update { it.copy(saving = false, contact = updated, message = "Saved") }
            } catch (e: IOException) {
                _state.update { it.copy(saving = false, message = friendlyError(e)) }
            }
        }
    }

    fun addNote(note: String, followUpAtMs: Long?) = viewModelScope.launch {
        c.activityRepository.log(phone, ActivityType.NOTE, note = note, followUpAtMs = followUpAtMs)
        _state.update { it.copy(message = "Note saved; it syncs when online") }
        delay(2500) // let the worker send it, then show it in the list
        load()
    }

    /** Quick follow-up from the header: logged as a short note so it syncs offline like any note. */
    fun setFollowUp(atMs: Long) = viewModelScope.launch {
        c.activityRepository.log(phone, ActivityType.NOTE, note = "Follow-up set", followUpAtMs = atMs)
        _state.update { it.copy(message = "Follow-up set") }
        delay(2500)
        load()
    }

    fun logWhatsApp() = viewModelScope.launch { c.activityRepository.log(phone, ActivityType.WHATSAPP) }

    fun startChange(a: ActivityDto?) = _state.update { it.copy(changing = a, changeSaving = false, changeError = null) }

    /** Wrong outcome picked: the server changes that outcome itself. Needs the internet (nothing is queued). */
    fun changeOutcome(def: com.usaindiacfo.uicdialer.data.api.OutcomeDto, followUpAtMs: Long?) {
        val a = _state.value.changing ?: return
        if (_state.value.changeSaving) return
        _state.update { it.copy(changeSaving = true, changeError = null) }
        viewModelScope.launch {
            try {
                val r = c.apiClient.changeOutcome(a.clientId, def.id, followUpAtMs?.let(java.time.Instant::ofEpochMilli))
                _state.update { st ->
                    st.copy(
                        changing = null, changeSaving = false, contact = r.contact, message = "Outcome changed to ${def.label}",
                        activities = st.activities.map { if (it.id == r.activity.id) r.activity else it },
                    )
                }
                load()
            } catch (e: IOException) {
                val why = when {
                    e is com.usaindiacfo.uicdialer.data.api.ApiException && e.code == 404 -> "Only the rep who logged this outcome, or a manager on the dashboard, can change it."
                    e is com.usaindiacfo.uicdialer.data.api.ApiException && e.fromServer && !e.isTransient -> e.message ?: "Not changed"
                    else -> "Needs the internet to change an outcome. Try again when you're online."
                }
                _state.update { it.copy(changeSaving = false, changeError = why) }
            }
        }
    }

    /** POST /v1/dnc, then forget this number's group so every screen asks again and warns at once. */
    fun markDnc(reason: String) = viewModelScope.launch {
        try {
            c.apiClient.markDnc(_state.value.contact?.phoneE164 ?: phone, reason)
            c.dncCheck.forget(_state.value.contact?.phoneE164 ?: phone)
            _state.update { it.copy(message = "Marked do-not-call") }
            load()
        } catch (e: IOException) {
            _state.update { it.copy(message = friendlyError(e)) }
        }
    }
}


@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ContactDetailScreen(phone: String, onBack: () -> Unit) {
    val container = appContainer()
    val vm: ContactDetailViewModel = viewModel(key = "contact-$phone", factory = viewModelFactory { initializer { ContactDetailViewModel(container, phone) } })
    val state by vm.state.collectAsStateWithLifecycle()
    /** Admin's default follow-up hour (Settings > Callback times); the cached config, default 11 until loaded. */
    val callbackHour by remember { container.deviceConfigRepository.config.map { it.callbackDefaultHour } }
        .collectAsStateWithLifecycle(com.usaindiacfo.uicdialer.data.api.DeviceConfig.DEFAULT_CALLBACK_HOUR)
    val context = LocalContext.current
    val call = rememberCaller()
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { vm.load() }
    com.usaindiacfo.uicdialer.dialer.LiveRefresh("contacts", "activity", "followups", "calls") { vm.load() }

    var name by remember { mutableStateOf("") }
    var company by remember { mutableStateOf("") }
    LaunchedEffect(state.contact?.id, state.contact?.name, state.contact?.company) {
        name = state.contact?.name.orEmpty()
        company = state.contact?.company.orEmpty()
    }
    var menu by remember { mutableStateOf(false) }
    var askDnc by remember { mutableStateOf(false) }
    var dncReason by remember { mutableStateOf("") }
    var templates by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf("") }
    var editing by remember { mutableStateOf(false) }
    var editingLead by remember { mutableStateOf(false) }
    var leadCfg by remember { mutableStateOf<com.usaindiacfo.uicdialer.data.api.DeviceConfig?>(null) }
    LaunchedEffect(Unit) { leadCfg = runCatching { container.deviceConfigRepository.current() }.getOrNull() }
    val contact = state.contact
    val number = contact?.phoneE164 ?: phone

    Column(Modifier.fillMaxSize()) {
        TopAppBar(
            title = { Text("Contact") },
            navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } },
            actions = {
                IconButton(onClick = { menu = true }) { Icon(Icons.Filled.MoreVert, "More") }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    if (contact != null) DropdownMenuItem(text = { Text("Edit name and company") }, onClick = { menu = false; editing = true })
                    DropdownMenuItem(text = { Text("Send a message") }, onClick = { menu = false; templates = true })
                    DropdownMenuItem(
                        text = { Text("Mark do-not-call") },
                        enabled = state.contact?.dnc == null && !state.localDnc,
                        onClick = { menu = false; dncReason = ""; askDnc = true },
                    )
                }
            },
            colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
        )
        if (askDnc) AlertDialog(
            onDismissRequest = { askDnc = false },
            title = { Text("Mark do-not-call") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Calls to this number will ask for confirmation, and it is left out of call lists.")
                    OutlinedTextField(dncReason, { dncReason = it.take(200) }, Modifier.fillMaxWidth(), label = { Text("Reason") }, singleLine = true)
                }
            },
            confirmButton = { TextButton(onClick = { askDnc = false; vm.markDnc(dncReason) }) { Text("Mark") } },
            dismissButton = { TextButton(onClick = { askDnc = false }) { Text("Cancel") } },
        )
        if (templates) TemplatePickerSheet(phone = number, contactName = contact?.name, onDismiss = { templates = false; vm.load() })
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (contact?.dnc != null || state.localDnc) {
                Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)) {
                    Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text("Do not call", color = UicColors.overdue, fontWeight = FontWeight.SemiBold)
                        Text(
                            contact?.dnc?.reason?.takeIf { it.isNotBlank() } ?: "This number is on the do-not-call list.",
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onErrorContainer,
                        )
                    }
                }
            }
            // Header: avatar, name, number, status, follow-up, actions
            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Avatar(contact?.name, size = 56.dp, sharedKey = phone)
                        Column(Modifier.weight(1f)) {
                            Text(contact?.title ?: phone, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
                            val sub = listOfNotNull(
                                number.takeIf { !contact?.name.isNullOrBlank() },
                                contact?.company?.takeIf { it.isNotBlank() },
                                contact?.city?.takeIf { it.isNotBlank() },
                            ).joinToString(" · ")
                            if (sub.isNotEmpty()) Text(sub, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                    if (contact != null) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            StatusChip(contact.status)
                            formatWhen(context, contact.nextFollowUpAt)?.let { due ->
                                val overdue = DialLogic.isOverdue(contact.nextFollowUpAt)
                                Text(
                                    if (overdue) "Overdue: $due" else "Follow up: $due",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = if (overdue) UicColors.overdue else MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                    if (contact != null) TextButton(onClick = { editingLead = true }, modifier = Modifier.heightIn(min = 48.dp)) {
                        Text("Lead: ${leadSummary(contact.leadStatus, contact.tags)}")
                    }
                    if (contact?.crm?.status == "ERROR") {
                        Text("Zoho sync failed: ${contact.crm.error ?: "will retry"}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                    }
                    contact?.owner?.let {
                        Text("Owner: ${it.name ?: it.email}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = { call(number, dnc = contact?.dnc) },
                            modifier = Modifier.weight(1f).heightIn(min = 48.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = UicColors.callGreen, contentColor = Color.White),
                        ) { Text("Call") }
                        OutlinedButton(
                            onClick = { if (Dialer.whatsApp(context, number)) vm.logWhatsApp() },
                            modifier = Modifier.weight(1f).heightIn(min = 48.dp),
                        ) { Text("WhatsApp") }
                    }
                    // Follow-up quick pick: one tap for the usual gaps, Pick for an exact time.
                    Text("Follow up", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf("Tomorrow" to 1L, "2 days" to 2L, "Next week" to 7L).forEach { (label, days) ->
                            AssistChip(onClick = { vm.setFollowUp(followUpInDays(days, callbackHour)) }, label = { Text(label) })
                        }
                        AssistChip(onClick = { pickFollowUp(context, null, callbackHour) { vm.setFollowUp(it) } }, label = { Text("Pick") })
                    }
                }
            }
            // Bar only when there's nothing saved to show; otherwise refresh quietly.
            if (state.loading && state.contact == null && state.activities.isEmpty()) LinearProgressIndicator(Modifier.fillMaxWidth())
            state.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            state.message?.let { Text(it, color = MaterialTheme.colorScheme.primary) }

            // Next call plan at the top: what to say on the call about to be made.
            NextCallBriefCard(state.brief, onRefresh = vm::refreshBrief, modifier = Modifier.fillMaxWidth())

            // Sales OS research: who they are and why to call, kept after later calls replace the newest note.
            state.salesOs?.takeIf { it.text.isNotBlank() }?.let { SalesOsResearchCard(it, Modifier.fillMaxWidth()) }

            // Last call summary next: what the rep needs before calling back.
            // AI on click: a newer call has no summary yet; summarise it here (shown instead of an older summary).
            if (state.summarizeCall != null || state.summarizing) {
                Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Last call", style = MaterialTheme.typography.titleSmall)
                        if (state.summarizing) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            androidx.compose.material3.CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                            Text("Summarising…", style = MaterialTheme.typography.bodyMedium)
                        } else androidx.compose.material3.OutlinedButton(onClick = vm::summarizeLastCall, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                            Text("Summarise last call")
                        }
                        state.summarizeNote?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                    }
                }
            } else state.lastSummary?.takeIf { it.isNotBlank() }?.let { summary ->
                Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("Last call", style = MaterialTheme.typography.titleSmall)
                        Text(summary, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }

            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("Activity", style = MaterialTheme.typography.titleSmall)
                    // Inline note box at the top of the timeline.
                    OutlinedTextField(note, { note = it.take(2000) }, Modifier.fillMaxWidth(), placeholder = { Text("Add a note") }, minLines = 1)
                    if (note.isNotBlank()) Button(onClick = { vm.addNote(note, null); note = "" }) { Text("Save note") }
                    if (state.activities.isEmpty() && !state.loading) Text("Nothing yet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    state.activities.forEachIndexed { i, a ->
                        if (i > 0) HorizontalDivider()
                        Column(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                if (a.outcomeLabel != null) ColorDot(a.outcomeColor)
                                Text(
                                    buildList {
                                        add(if (a.type == ActivityType.WHATSAPP && a.channel == "SMS") "SMS" else a.type.label)
                                        (a.outcomeLabel ?: a.outcome?.label)?.let { add(it) }
                                        formatDuration(a.durationS)?.takeIf { a.type == ActivityType.CALL }?.let(::add)
                                    }.joinToString(" · "),
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                                if (a.type == ActivityType.CALL) ViaChip(a.viaName)
                                if (a.type == ActivityType.CALL && a.outcome != null) {
                                    TextButton(onClick = { vm.startChange(a) }, modifier = Modifier.heightIn(min = 48.dp)) { Text("Change") }
                                }
                            }
                            Text(formatWhen(context, a.occurredAt).orEmpty(), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            a.followUpAt?.let { Text("Follow up: ${formatWhen(context, it)}", style = MaterialTheme.typography.labelSmall) }
                            a.note?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                        }
                    }
                }
            }

        }
    }
    state.changing?.let { a ->
        ChangeOutcomeSheet(
            activity = a, saving = state.changeSaving, error = state.changeError,
            onSave = { def, at -> vm.changeOutcome(def, at) }, onDismiss = { vm.startChange(null) },
        )
    }
    if (editingLead && contact != null) {
        LeadSheet(contact, leadCfg, state.saving, onSave = { st, t -> vm.saveLead(st, t); editingLead = false }, onDismiss = { editingLead = false })
    }
    if (editing && contact != null) ModalBottomSheet(
        onDismissRequest = { editing = false },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Edit contact", style = MaterialTheme.typography.titleMedium)
            OutlinedTextField(name, { name = it.take(200) }, Modifier.fillMaxWidth(), label = { Text("Name") }, singleLine = true)
            OutlinedTextField(company, { company = it.take(200) }, Modifier.fillMaxWidth(), label = { Text("Company") }, singleLine = true)
            Button(
                onClick = { vm.save(name, company); editing = false },
                enabled = !state.saving,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
            ) { Text("Save") }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun LeadSheet(
    contact: ContactDto,
    cfg: com.usaindiacfo.uicdialer.data.api.DeviceConfig?,
    saving: Boolean,
    onSave: (String?, List<String>) -> Unit,
    onDismiss: () -> Unit,
) {
    var status by remember(contact.id) { mutableStateOf(contact.leadStatus) }
    var tags by remember(contact.id) { mutableStateOf(contact.tags) }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text("Lead status and tags", style = MaterialTheme.typography.titleMedium)
            LeadPicker(
                statuses = com.usaindiacfo.uicdialer.dialer.LeadFields.statuses(cfg),
                allowedTags = com.usaindiacfo.uicdialer.dialer.LeadFields.allowedTags(cfg),
                status = status, tags = tags, onStatus = { status = it }, onTags = { tags = it },
            )
            Button(onClick = { onSave(status, tags) }, enabled = !saving, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Save") }
        }
    }
}

/** [days] from today at 11:00 local, the same default time the date picker uses. */
private fun followUpInDays(days: Long, hour: Int): Long {
    val zone = java.time.ZoneId.systemDefault()
    return java.time.LocalDate.now(zone).plusDays(days).atTime(hour.coerceIn(0, 23), 0).atZone(zone).toInstant().toEpochMilli()
}
