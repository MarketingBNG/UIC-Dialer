package com.usaindiacfo.uicdialer.ui.dialer

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.usaindiacfo.uicdialer.dialer.LeadFields

/** Lead Status chips (tap the selected one to clear) and Tags multi-select chips. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun LeadPicker(
    statuses: List<String>,
    allowedTags: List<String>,
    status: String?,
    tags: List<String>,
    onStatus: (String?) -> Unit,
    onTags: (List<String>) -> Unit,
    enabled: Boolean = true,
) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text("Lead status", style = MaterialTheme.typography.labelLarge)
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            (statuses + listOfNotNull(status?.takeIf { it !in statuses })).forEach { s ->
                FilterChip(
                    selected = status == s, enabled = enabled,
                    onClick = { onStatus(LeadFields.pickStatus(status, s)) },
                    label = { Text(s) }, modifier = Modifier.heightIn(min = 40.dp),
                )
            }
            if (status != null) {
                FilterChip(selected = false, enabled = enabled, onClick = { onStatus(null) }, label = { Text("Clear") }, modifier = Modifier.heightIn(min = 40.dp))
            }
        }
        Text("Tags", style = MaterialTheme.typography.labelLarge)
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            LeadFields.tagChoices(allowedTags, tags).forEach { t ->
                FilterChip(
                    selected = t in tags, enabled = enabled,
                    onClick = { onTags(LeadFields.toggle(tags, t)) },
                    label = { Text(t) }, modifier = Modifier.heightIn(min = 40.dp),
                )
            }
        }
    }
}

/** One-line summary, e.g. "Qualified · CNR, Busy". */
fun leadSummary(status: String?, tags: List<String>): String =
    listOfNotNull(status, tags.takeIf { it.isNotEmpty() }?.joinToString(", ")).joinToString(" · ").ifEmpty { "Not set" }
