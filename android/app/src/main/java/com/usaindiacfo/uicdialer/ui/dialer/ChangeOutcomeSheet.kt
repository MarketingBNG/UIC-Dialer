package com.usaindiacfo.uicdialer.ui.dialer

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.usaindiacfo.uicdialer.appContainer
import com.usaindiacfo.uicdialer.data.api.ActivityDto
import com.usaindiacfo.uicdialer.data.api.DeviceConfig
import com.usaindiacfo.uicdialer.data.api.OutcomeDto
import com.usaindiacfo.uicdialer.dialer.OutcomeLogic
import com.usaindiacfo.uicdialer.dialer.OutcomePrompt

/**
 * "Change outcome" on the contact screen: the rep picked the wrong one. Same outcome buttons and times as the
 * after-call sheet; [onSave] gets the new outcome and its follow-up time (only for outcomes that ask for one).
 * [saving] / [error] come from the caller, which sends the change to the server.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChangeOutcomeSheet(
    activity: ActivityDto,
    saving: Boolean,
    error: String?,
    onSave: (OutcomeDto, Long?) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val c = appContainer()
    var defs by remember { mutableStateOf(c.outcomeCatalog.outcomes) }
    LaunchedEffect(Unit) {
        c.outcomeCatalog.refresh()
        defs = c.outcomeCatalog.outcomes
    }
    var cfg by remember { mutableStateOf<DeviceConfig?>(null) }
    LaunchedEffect(Unit) { cfg = runCatching { c.deviceConfigRepository.current() }.getOrNull() }
    val hour = (cfg ?: DeviceConfig()).callbackDefaultHour
    /** The tapped outcome that still needs a time. */
    var dating by remember { mutableStateOf<OutcomeDto?>(null) }
    var confirmRemove by remember { mutableStateOf<OutcomeDto?>(null) }
    var localError by remember { mutableStateOf<String?>(null) }

    fun save(def: OutcomeDto, pickedMs: Long?) {
        localError = OutcomeLogic.validate(def, pickedMs, System.currentTimeMillis())
        if (localError == null) onSave(def, if (OutcomeLogic.needsDate(def)) pickedMs else null)
    }

    fun choose(def: OutcomeDto) {
        localError = null
        when {
            OutcomeLogic.needsDate(def) -> dating = def
            OutcomeLogic.prompt(def.ruleEnum) == OutcomePrompt.CONFIRM_REMOVE -> confirmRemove = def
            else -> save(def, null)
        }
    }

    confirmRemove?.let { def ->
        AlertDialog(
            onDismissRequest = { confirmRemove = null },
            title = { Text(def.label) },
            text = { Text(if (def.addToDnc) "Remove this number from all call lists and mark do-not-call?" else "Remove this number from all call lists?") },
            confirmButton = { TextButton(onClick = { confirmRemove = null; save(def, null) }) { Text("Remove") } },
            dismissButton = { TextButton(onClick = { confirmRemove = null }) { Text("Cancel") } },
        )
    }

    ModalBottomSheet(onDismissRequest = { if (!saving) onDismiss() }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text("Change outcome", style = MaterialTheme.typography.titleMedium)
            Text(
                "Picked the wrong one? Your new pick replaces it everywhere, Zoho included.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            val d = dating
            if (d == null) {
                defs.forEach { o ->
                    val color = OutcomeLogic.parseColor(o.color)?.let { Color(it) } ?: MaterialTheme.colorScheme.primary
                    val current = o.id == activity.outcomeId
                    OutlinedButton(
                        onClick = { choose(o) },
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                        border = BorderStroke(if (current) 2.dp else 1.dp, color),
                        colors = ButtonDefaults.outlinedButtonColors(containerColor = color.copy(alpha = if (current) 0.16f else 0.08f)),
                    ) {
                        ColorDot(o.color, 14.dp)
                        Text(
                            o.label + (if (OutcomeLogic.needsDate(o)) " …" else "") + (if (current) " (now)" else ""),
                            Modifier.weight(1f).padding(start = 12.dp),
                            style = MaterialTheme.typography.titleMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                    }
                }
            } else {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    ColorDot(d.color, 14.dp)
                    Text("${d.label} · when?", style = MaterialTheme.typography.titleSmall)
                }
                OutcomeLogic.quickPicks(d).forEach { p ->
                    Button(
                        onClick = { save(d, OutcomeLogic.quickPickMs(p, System.currentTimeMillis(), java.time.ZoneId.systemDefault(), hour)) },
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                    ) { Text(OutcomeLogic.quickPickLabel(p, hour), style = MaterialTheme.typography.titleMedium) }
                }
                OutlinedButton(
                    onClick = {
                        val picked: (Long) -> Unit = { save(d, it) }
                        if (OutcomeLogic.prompt(d.ruleEnum) == OutcomePrompt.DATE) pickFollowUpDate(context, null, hour, picked)
                        else pickFollowUp(context, null, hour, picked)
                    },
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                ) { Text("Pick…", style = MaterialTheme.typography.titleMedium) }
                TextButton(onClick = { dating = null; localError = null }, enabled = !saving, modifier = Modifier.heightIn(min = 48.dp)) { Text("Back") }
            }
            if (saving) Text("Saving…", style = MaterialTheme.typography.bodySmall)
            (localError ?: error)?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
    }
}
