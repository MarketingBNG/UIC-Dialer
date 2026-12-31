package com.usaindiacfo.uicdialer.ui.calls

import android.app.DownloadManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.widget.Toast
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.usaindiacfo.uicdialer.AppContainer
import com.usaindiacfo.uicdialer.appContainer
import kotlinx.coroutines.launch
import com.usaindiacfo.uicdialer.data.api.label
import com.usaindiacfo.uicdialer.data.api.CallDetail
import com.usaindiacfo.uicdialer.data.api.CallStatus
import com.usaindiacfo.uicdialer.player.CallPlayer
import com.usaindiacfo.uicdialer.player.PlayerState
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CallDetailScreen(id: String, onBack: () -> Unit) {
    val container = appContainer()
    val context = LocalContext.current
    val vm: CallDetailViewModel = viewModel(key = "call-$id", factory = viewModelFactory { initializer { CallDetailViewModel(container, id) } })
    val state by vm.state.collectAsStateWithLifecycle()
    val user by vm.user.collectAsStateWithLifecycle()
    var confirmDelete by remember { mutableStateOf(false) }

    val player = remember(id) { CallPlayer(context, container.apiClient.http) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(player, lifecycle) {
        val obs = LifecycleEventObserver { _, e -> if (e == Lifecycle.Event.ON_STOP) player.pause() }
        lifecycle.addObserver(obs)
        onDispose { lifecycle.removeObserver(obs); player.release() }
    }
    LaunchedEffect(player, lifecycle) { lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { player.trackProgress() } }
    val hasAudio = state.call?.let { it.status in AUDIO_STATUSES && it.audioDeletedAt == null } == true
    val scope = rememberCoroutineScope()
    LaunchedEffect(player, hasAudio) { if (hasAudio) player.load(vm.audioUrl) }
    LaunchedEffect(state.deleted) { if (state.deleted) onBack() }

    val transcript = state.transcriptText
    val roles = remember(state.call) { speakerRoleMap(state.call?.transcript?.speakerRoles) }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(state.call?.let(::titleOf) ?: "Call") },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } },
                actions = {
                    if (transcript != null) IconButton(onClick = {
                        shareText(context, listOfNotNull(state.call?.transcript?.let(::summaryText), transcript).joinToString("\n\n"))
                    }) { Icon(Icons.Default.Share, "Share transcript") }
                    if (user?.isAdmin == true && state.call != null) IconButton(onClick = { confirmDelete = true }, enabled = !state.deleting) {
                        Icon(Icons.Default.Delete, "Delete call")
                    }
                },
            )
        },
    ) { pad ->
        val call = state.call
        when {
            call == null && state.loading -> Box(Modifier.fillMaxSize().padding(pad), Alignment.Center) { CircularProgressIndicator() }
            call == null -> Column(Modifier.fillMaxSize().padding(pad), Arrangement.Center, Alignment.CenterHorizontally) {
                Text(state.error ?: "Call not found")
                Button(onClick = { vm.load() }, Modifier.padding(top = 12.dp)) { Text("Retry") }
            }
            else -> {
                val ps by player.state.collectAsStateWithLifecycle()
                LazyColumn(Modifier.fillMaxSize().padding(pad), contentPadding = PaddingValues(16.dp)) {
                    item(key = "meta") { Meta(call) }
                    state.error?.let { err -> item(key = "err") { Text(err, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(top = 8.dp)) } }
                    item(key = "player") {
                        if (hasAudio) {
                            PlayerControls(ps, player, call.durationS)
                            // Saved to Downloads; the server records it in the audit log.
                            TextButton(onClick = { scope.launch { downloadRecording(context, container, call) } }) { Text("Download recording") }
                        } else Text(
                            noAudioText(call),
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.padding(vertical = 16.dp),
                        )
                    }
                    // AI on click (Settings > AI): a button instead of an automatic summary / score.
                    if (canAskAi(call, score = false)) item(key = "summary") {
                        AiAskCard(call, score = false, asking = state.asking == false, note = state.aiNote.takeIf { !state.aiNoteScore }) { vm.askAi(score = false) }
                    } else call.transcript?.let { t -> item(key = "summary") { SummaryCard(t, t.summaryPending) } }
                    if (canAskAi(call, score = true)) item(key = "score") {
                        AiAskCard(call, score = true, asking = state.asking == true, note = state.aiNote.takeIf { state.aiNoteScore }) { vm.askAi(score = true) }
                    } else if (call.score != null || call.scorePending) item(key = "score") {
                        // The customer's mood once: the summary card has it.
                        ScoreCard(call.score, call.scorePending, showMood = call.transcript?.let { it.summary.isNullOrBlank() || it.sentiment == null } ?: true)
                    } else noScoreReason(call)?.let { why ->
                        item(key = "score") {
                            Text(why, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 16.dp))
                        }
                    }
                    item(key = "th") {
                        Row(Modifier.fillMaxWidth().padding(top = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text("Transcript", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                            if (transcript != null) TextButton(onClick = { copyText(context, transcript) }) { Text("Copy") }
                        }
                    }
                    if (state.twoLanguages) item(key = "lang") { LanguageToggle(state.language, vm::selectLanguage) }
                    if (state.translationPending && !state.hasEnglish && call.transcript != null) item(key = "pending") {
                        Text("English translation in progress", style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(bottom = 4.dp))
                    }
                    when {
                        transcript == null -> item(key = "none") {
                            val why = CallStatusText.of(call.status, call.logType, call.direction, call.durationS, call.skipReason).explanation
                            Text(if (call.status == CallStatus.NO_RECORDING) why else "No transcript yet. $why", style = MaterialTheme.typography.bodyMedium)
                            // An older call held for a tap: start it here (ahead of the queue).
                            if (call.skipReason == CallStatusText.ON_TAP) {
                                androidx.compose.material3.Button(
                                    onClick = vm::transcribe, enabled = state.asking == null,
                                    modifier = Modifier.padding(top = 8.dp).heightIn(min = 48.dp),
                                ) { Text("Transcribe") }
                            }
                        }
                        state.segments.isEmpty() -> item(key = "text") { Text(transcript, style = MaterialTheme.typography.bodyMedium) }
                        else -> itemsIndexed(state.segments, key = { i, _ -> "s$i" }, contentType = { _, _ -> "seg" }) { _, s ->
                            SegmentRow(s, state.showsEnglish, roles, active = s.startMs != null && ps.positionMs >= s.startMs) {
                                if (hasAudio && s.startMs != null) player.playFrom(s.startMs)
                            }
                        }
                    }
                }
            }
        }
    }

    if (confirmDelete) AlertDialog(
        onDismissRequest = { confirmDelete = false },
        title = { Text("Delete this call?") },
        text = { Text("The recording and transcript are removed from the server. This cannot be undone.") },
        confirmButton = { TextButton(onClick = { confirmDelete = false; vm.delete() }) { Text("Delete", color = MaterialTheme.colorScheme.error) } },
        dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
    )
}

@Composable
private fun Meta(call: CallDetail) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            DirectionIcon(call.direction)
            Text(if (call.internal) "${call.direction.label()} · Internal call" else call.direction.label(), Modifier.padding(start = 8.dp).weight(1f))
            StatusBadge(call.status, call.logType, call.direction, call.durationS, call.skipReason)
        }
        Text(CallStatusText.of(call.status, call.logType, call.direction, call.durationS, call.skipReason).explanation, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        val phone = call.phoneE164 ?: call.phoneRaw
        if (!call.contactName.isNullOrBlank() && phone != null) MetaLine("Number", phone)
        MetaLine("When", formatWhen(call.startedAt))
        call.durationS?.let { MetaLine("Duration", formatDuration(it)) }
        call.crm?.label()?.let { MetaLine("Zoho CRM", it) }
        MetaLine("Person", call.user.name ?: call.user.email)
        com.usaindiacfo.uicdialer.ui.dialer.viaLabel(call.viaName)?.let { MetaLine("Dialled", it) }
        call.transcript?.language?.let { MetaLine("Language", it) }
    }
}

@Composable
private fun MetaLine(label: String, value: String) = Row {
    Text(label, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.width(88.dp))
    Text(value, style = MaterialTheme.typography.bodyMedium)
}

@Composable
private fun PlayerControls(ps: PlayerState, player: CallPlayer, fallbackDurationS: Int?) {
    val duration = ps.durationMs.takeIf { it > 0 } ?: (fallbackDurationS ?: 0) * 1000L
    var dragging by remember { mutableStateOf<Float?>(null) }
    Column(Modifier.padding(top = 16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            FilledIconButton(onClick = player::toggle, modifier = Modifier.size(48.dp)) {
                if (ps.buffering && !ps.isPlaying) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                else Icon(if (ps.isPlaying) PauseIcon else Icons.Default.PlayArrow, if (ps.isPlaying) "Pause" else "Play")
            }
            Slider(
                value = dragging ?: if (duration > 0) (ps.positionMs.toFloat() / duration).coerceIn(0f, 1f) else 0f,
                onValueChange = { dragging = it },
                onValueChangeFinished = { dragging?.let { player.seekTo((it * duration).toLong()) }; dragging = null },
                enabled = duration > 0,
                modifier = Modifier.weight(1f).padding(horizontal = 8.dp),
            )
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            val shownMs = dragging?.let { (it * duration).toLong() } ?: ps.positionMs
            Text("${formatDuration((shownMs / 1000).toInt())} / ${formatDuration((duration / 1000).toInt())}",
                style = MaterialTheme.typography.labelMedium, modifier = Modifier.weight(1f))
            listOf(1f, 1.5f, 2f).forEach { sp ->
                FilterChip(ps.speed == sp, { player.setSpeed(sp) }, { Text(if (sp == 1f) "1x" else "${sp}x") }, Modifier.padding(start = 6.dp))
            }
        }
        ps.error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
    }
}

@Composable
private fun SegmentRow(s: Segment, english: Boolean, roles: Map<String, String>, active: Boolean, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(enabled = s.startMs != null, onClick = onClick).padding(vertical = 6.dp)) {
        Text(
            s.startMs?.let { formatDuration((it / 1000).toInt()) } ?: "",
            style = MaterialTheme.typography.labelMedium,
            color = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.width(52.dp),
        )
        Column(Modifier.weight(1f)) {
            s.speaker?.let { Text(speakerLabel(it, roles), style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold) }
            Text(s.textIn(english), style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable
private fun LanguageToggle(selected: TranscriptLanguage, onSelect: (TranscriptLanguage) -> Unit) {
    val options = listOf(TranscriptLanguage.ENGLISH to "English", TranscriptLanguage.ORIGINAL to "Original")
    SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(bottom = 8.dp)) {
        options.forEachIndexed { i, (lang, label) ->
            SegmentedButton(
                selected = lang == selected,
                onClick = { onSelect(lang) },
                shape = SegmentedButtonDefaults.itemShape(i, options.size),
                label = { Text(label) },
            )
        }
    }
}

private fun titleOf(c: CallDetail) = c.contactName?.takeIf { it.isNotBlank() } ?: c.phoneE164 ?: c.phoneRaw ?: "Unknown number"

private val WHEN_FMT = DateTimeFormatter.ofPattern("EEE d MMM yyyy, h:mm a")

private fun formatWhen(iso: String) =
    runCatching { OffsetDateTime.parse(iso).atZoneSameInstant(ZoneId.systemDefault()).format(WHEN_FMT) }.getOrDefault(iso)

private fun copyText(context: Context, text: String) {
    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Transcript", text))
    Toast.makeText(context, "Transcript copied", Toast.LENGTH_SHORT).show()
}

private fun shareText(context: Context, text: String) {
    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
    context.startActivity(Intent.createChooser(send, "Share transcript"))
}

// material-icons-core has no Pause icon; avoid pulling in icons-extended for one glyph.
private val PauseIcon: ImageVector by lazy {
    ImageVector.Builder("Pause", 24.dp, 24.dp, 24f, 24f).apply {
        path(fill = SolidColor(Color.Black)) {
            moveTo(6f, 5f); horizontalLineTo(10f); verticalLineTo(19f); horizontalLineTo(6f); close()
            moveTo(14f, 5f); horizontalLineTo(18f); verticalLineTo(19f); horizontalLineTo(14f); close()
        }
    }.build()
}

/** Why there is no player: not uploaded yet, or removed by the server's retention setting. */
internal fun noAudioText(call: CallDetail): String = when {
    call.audioDeletedAt != null -> "Audio deleted by the retention setting. The transcript is kept."
    call.status == CallStatus.NO_RECORDING -> "No recording for this call. It comes from the phone's call log."
    else -> "No recording yet: waiting for the phone to upload it."
}

/** Statuses whose call has an audio file on the server (unless retention deleted it). */
internal val AUDIO_STATUSES = setOf(CallStatus.UPLOADED, CallStatus.TRANSCRIBING, CallStatus.TRANSCRIBED, CallStatus.FAILED)

/** Queues the recording in the system DownloadManager (Downloads folder) with a fresh access token. */
private suspend fun downloadRecording(context: Context, container: AppContainer, call: CallDetail) {
    // Any authenticated call refreshes an access token that is about to expire.
    runCatching { container.apiClient.me() }
    val token = container.tokenStore.accessToken
    if (token == null) {
        Toast.makeText(context, "Sign in again to download.", Toast.LENGTH_SHORT).show()
        return
    }
    val ext = when (call.mimeType) {
        "audio/mp4", "audio/aac" -> "m4a"
        "audio/mpeg" -> "mp3"
        "audio/amr" -> "amr"
        "audio/wav" -> "wav"
        "audio/ogg", "audio/opus" -> "ogg"
        else -> "audio"
    }
    val req = DownloadManager.Request(Uri.parse(container.apiClient.downloadUrl(call.id)))
        .addRequestHeader("Authorization", "Bearer $token")
        .setTitle("Call recording")
        .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "call-${call.id}.$ext")
    runCatching { context.getSystemService(DownloadManager::class.java).enqueue(req) }
        .onSuccess { Toast.makeText(context, "Downloading to Downloads", Toast.LENGTH_SHORT).show() }
        .onFailure { Toast.makeText(context, "Download failed: ${it.message}", Toast.LENGTH_LONG).show() }
}

internal val CallDetail.viaName: String? get() = via?.name
