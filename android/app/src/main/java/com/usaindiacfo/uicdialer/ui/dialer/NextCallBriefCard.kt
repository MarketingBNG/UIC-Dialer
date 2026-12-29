package com.usaindiacfo.uicdialer.ui.dialer

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.usaindiacfo.uicdialer.data.api.ApiException
import com.usaindiacfo.uicdialer.data.api.BriefRefreshResponse
import com.usaindiacfo.uicdialer.data.api.BriefResponse
import com.usaindiacfo.uicdialer.data.api.ContactBrief
import com.usaindiacfo.uicdialer.data.api.LastCoaching
import java.io.IOException

/** What the next call plan card shows. [enabled] false hides the card. */
data class BriefUiState(
    val loading: Boolean = false,
    val enabled: Boolean = false,
    val pending: Boolean = false,
    val brief: ContactBrief? = null,
    val lastCoaching: LastCoaching? = null,
    val message: String? = null,
)

/** Pure state changes for the plan card, unit-tested in NextCallBriefTest. */
object BriefStates {
    /** Plan from the by-phone answer (no extra request): shown at once, enabled only if a plan came back. */
    fun fromByPhone(s: BriefUiState, brief: ContactBrief?, coaching: LastCoaching?) =
        if (brief == null && coaching == null) s else s.copy(enabled = s.enabled || brief != null, brief = brief ?: s.brief, lastCoaching = coaching ?: s.lastCoaching)

    /** The fresh by-phone answer is authoritative: a missing plan clears a cached one (plans off or plan deleted). */
    fun fromNetwork(s: BriefUiState, brief: ContactBrief?, coaching: LastCoaching?) =
        s.copy(enabled = brief != null, brief = brief, lastCoaching = coaching)

    fun loading(s: BriefUiState) = s.copy(loading = true, message = null)

    fun loaded(s: BriefUiState, r: BriefResponse) =
        s.copy(loading = false, enabled = r.enabled, pending = r.pending, brief = r.brief, lastCoaching = r.lastCoaching)

    fun loadFailed(s: BriefUiState) = s.copy(loading = false)

    fun refreshed(s: BriefUiState, r: BriefRefreshResponse) =
        s.copy(loading = false, pending = r.pending, message = if (r.pending) "Building a new plan…" else "The plan was updated in the last 5 minutes.")

    /** 404 = plans switched off (hide the card); 409 = nothing summarized yet. */
    fun refreshFailed(s: BriefUiState, e: IOException) = when ((e as? ApiException)?.code) {
        404 -> s.copy(loading = false, enabled = false, pending = false)
        409 -> s.copy(loading = false, message = "No summarized calls yet")
        else -> s.copy(loading = false, message = e.message ?: "Couldn't refresh the plan")
    }
}

/**
 * "Next call plan": opener first, then talking points, things to avoid and the goal, with the last call's
 * "do better" list. [compact] shows only goal, opener and the top 3 points (no refresh).
 */
@Composable
fun NextCallBriefCard(state: BriefUiState, onRefresh: (() -> Unit)?, modifier: Modifier = Modifier, compact: Boolean = false) {
    if (!state.enabled) return
    val brief = state.brief
    Card(modifier, colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
        Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("Next call plan", style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                if (brief?.stale == true) Text("May be outdated", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.tertiary)
                if (onRefresh != null && !compact) {
                    IconButton(onClick = onRefresh, enabled = !state.pending && !state.loading) {
                        Icon(Icons.Filled.Refresh, contentDescription = "Refresh the plan")
                    }
                }
            }
            if (state.pending) Text("Updating…", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary)
            state.message?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            if (brief == null) {
                Text(if (state.pending) "Writing the plan. It appears here in about half a minute." else "No plan yet: it appears after the first summarized call.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                return@Column
            }
            if (brief.opener.isNotBlank()) {
                Label("Opener")
                Text("“${brief.opener}”", style = MaterialTheme.typography.bodyMedium, fontStyle = FontStyle.Italic)
            }
            val points = if (compact) brief.talkingPoints.take(3) else brief.talkingPoints
            if (points.isNotEmpty()) {
                Label("Talking points")
                points.forEachIndexed { i, p -> Text("${i + 1}. $p", style = MaterialTheme.typography.bodyMedium) }
            }
            if (!compact && brief.openItems.isNotEmpty()) {
                Label("Open items")
                brief.openItems.forEach { o -> Text("• ${kindLabel(o.kind)}: ${o.text}", style = MaterialTheme.typography.bodyMedium) }
            }
            if (!compact && brief.avoid.isNotEmpty()) {
                Label("Avoid")
                brief.avoid.forEach { Text("• $it", style = MaterialTheme.typography.bodyMedium) }
            }
            if (brief.goal.isNotBlank()) {
                Label("Goal")
                Text(brief.goal, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
            }
            val coaching = state.lastCoaching
            if (!compact && coaching != null && coaching.improvements.isNotEmpty()) {
                var open by remember { mutableStateOf(false) }
                TextButton(onClick = { open = !open }) {
                    Text(if (open) "Hide last call: do better (${coaching.overall}/100)" else "Last call: do better (${coaching.overall}/100)")
                }
                if (open) coaching.improvements.forEach { Text("• $it", style = MaterialTheme.typography.bodyMedium) }
            }
        }
    }
}

@Composable
private fun Label(text: String) =
    Text(text, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)

internal fun kindLabel(kind: String) = when (kind) {
    "objection" -> "Objection"
    "promise" -> "We promised"
    else -> "Open question"
}
