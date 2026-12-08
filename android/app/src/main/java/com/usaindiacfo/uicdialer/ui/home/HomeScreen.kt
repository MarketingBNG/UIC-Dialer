package com.usaindiacfo.uicdialer.ui.home

import com.usaindiacfo.uicdialer.sync.UploadHealth
import android.text.format.DateUtils
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.rememberCoroutineScope
import com.usaindiacfo.uicdialer.sync.Diag
import com.usaindiacfo.uicdialer.sync.HeartbeatReporter
import kotlinx.coroutines.launch
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.work.WorkInfo
import androidx.work.WorkManager
import com.usaindiacfo.uicdialer.appContainer
import com.usaindiacfo.uicdialer.data.db.RecordingSource
import com.usaindiacfo.uicdialer.data.db.RecordingStatus
import com.usaindiacfo.uicdialer.ui.calls.CallStatusText
import com.usaindiacfo.uicdialer.ui.setup.SetupChecks
import com.usaindiacfo.uicdialer.update.UpdateBanner

/** Old Home tab; its content now lives in Settings as the Sync section. */
@Composable
fun HomeScreen(onOpenSetup: () -> Unit) {
    var resumeTick by remember { mutableIntStateOf(0) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { resumeTick++ }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        UpdateBanner(checkKey = resumeTick / 10) // re-check occasionally, not on every resume
        SyncStatus(onOpenSetup)
    }
}

/** Synced / pending / failed counts, backlog progress, Sync now, and a "Finish setup" banner. */
@Composable
fun SyncStatus(onOpenSetup: () -> Unit) {
    val context = LocalContext.current
    val dao = appContainer().db.recordings()
    val counts by remember { dao.observeCounts() }.collectAsState(initial = emptyList())
    val backlogLeft by remember { dao.observePendingCount(RecordingSource.BACKLOG) }.collectAsState(initial = 0)
    val lastUpload by remember { dao.observeLastUploadAt() }.collectAsState(initial = null)
    val syncInfos by remember { WorkManager.getInstance(context).getWorkInfosForUniqueWorkFlow(SyncNames.SYNC_NOW) }
        .collectAsState(initial = emptyList())
    val syncing = syncInfos.any { it.state == WorkInfo.State.RUNNING || it.state == WorkInfo.State.ENQUEUED }

    var resumeTick by remember { mutableIntStateOf(0) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { resumeTick++ }
    val permsOk = remember(resumeTick) { SetupChecks.requiredGranted(context) }
    var message by remember { mutableStateOf<String?>(null) }

    val byStatus = counts.associate { it.status to it.count }
    val uploaded = byStatus[RecordingStatus.UPLOADED] ?: 0
    val pending = (byStatus[RecordingStatus.PENDING] ?: 0) + (byStatus[RecordingStatus.UPLOADING] ?: 0)
    val failed = byStatus[RecordingStatus.FAILED] ?: 0
    val total = counts.sumOf { it.count }

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (!permsOk) {
            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)) {
                Column(Modifier.padding(16.dp)) {
                    Text("Setup incomplete: recordings can't be synced.", style = MaterialTheme.typography.titleSmall)
                    TextButton(onClick = onOpenSetup) { Text("Finish setup") }
                }
            }
        }

        Text(
            "$uploaded uploaded" + (if (pending > 0) " · $pending waiting" else "") + (if (failed > 0) " · $failed failed" else ""),
            style = MaterialTheme.typography.titleSmall,
        )
        Text(
            "Last upload: " + (lastUpload?.let {
                DateUtils.getRelativeTimeSpanString(it, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS)
            } ?: "never"),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        // Waiting and nothing uploaded for a day: say why, with a one-tap fix.
        val stuck = pending > 0 && (lastUpload == null || System.currentTimeMillis() - lastUpload!! > 24 * 3600_000L)
        if (stuck && permsOk) {
            val reasons = remember(resumeTick) { UploadHealth.reasons(context) }
            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("$pending calls waiting to upload", style = MaterialTheme.typography.titleSmall)
                    Text(
                        reasons.firstOrNull()?.text ?: "Keep the phone on Wi-Fi and tap Sync now.",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    reasons.firstOrNull()?.let { r -> TextButton(onClick = { r.fix(context) }) { Text("Fix") } }
                }
            }
        }

        if (backlogLeft > 0 && total > 0) {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Older recordings: $backlogLeft left", style = MaterialTheme.typography.titleSmall)
                    LinearProgressIndicator(
                        progress = { (total - backlogLeft).toFloat() / total },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }

        Button(
            onClick = {
                message = if (SyncNames.enqueueSyncNow(context)) null else "Sync isn't available in this build."
            },
            enabled = !syncing && permsOk,
            modifier = Modifier.fillMaxWidth(),
        ) { Text(if (syncing) "Syncing..." else "Sync now") }
        if (syncing) LinearProgressIndicator(Modifier.fillMaxWidth())
        message?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        SendReport()
    }
}

/**
 * "Send report": the rep says something is wrong; the phone sends its facts (tiles, waiting, skips, updater) now,
 * with their message, and the Health page shows it under this phone.
 */
@Composable
private fun SendReport() {
    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    var open by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf<String?>(null) }

    TextButton(onClick = { open = true; result = null }, enabled = !sending, modifier = Modifier.fillMaxWidth()) {
        Text(if (sending) "Sending report..." else "Something not working? Send report")
    }
    result?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }

    if (open) {
        AlertDialog(
            onDismissRequest = { open = false },
            title = { Text("Send report") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Your admin will see this phone's sync details. No call audio or contacts are sent.", style = MaterialTheme.typography.bodySmall)
                    OutlinedTextField(
                        value = note,
                        onValueChange = { note = it.take(300) },
                        label = { Text("What is wrong? (optional)") },
                        minLines = 2,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    open = false
                    sending = true
                    scope.launch {
                        Diag.noteReport(context, note)
                        val ok = HeartbeatReporter.report(context, force = true)
                        if (ok) note = "" else Diag.clearReport(context)
                        result = if (ok) "Report sent." else "Could not send. Check the internet and try again."
                        sending = false
                    }
                }) { Text("Send") }
            },
            dismissButton = { TextButton(onClick = { open = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun Stat(label: String, value: Int, color: Color, modifier: Modifier = Modifier) {
    Card(modifier) {
        Column(Modifier.padding(12.dp)) {
            Text(value.toString(), style = MaterialTheme.typography.headlineSmall, color = color)
            Text(label, style = MaterialTheme.typography.bodySmall)
        }
    }
}
