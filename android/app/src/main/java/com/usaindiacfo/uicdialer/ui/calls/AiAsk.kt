package com.usaindiacfo.uicdialer.ui.calls

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.usaindiacfo.uicdialer.data.api.CallDetail
import com.usaindiacfo.uicdialer.data.api.CallStatus

/** AI on click (Settings > AI): true when this call can offer "Summarise" / "Score this call". */
internal fun canAskAi(call: CallDetail, score: Boolean): Boolean {
    val ai = call.ai ?: return false
    // Offered whenever the feature is on and the call has no result (automatic mode too: a skipped call can still be asked).
    if (!(if (score) ai.scoring else ai.summaries)) return false
    if (if (score) call.score != null else !call.transcript?.summary.isNullOrBlank()) return false
    // Nothing to run it on: no recording, too short / not connected, no talk, or the audio is gone untranscribed.
    return call.status != CallStatus.NO_RECORDING && (call.skipReason == null || call.skipReason == CallStatusText.ON_TAP) && call.transcript?.tag == null &&
        !(call.audioDeletedAt != null && call.transcript == null)
}

/** Why a short call has no coaching score; null when it isn't too short, or there was no talk to score anyway. */
internal fun tooShortToScore(call: CallDetail): String? =
    call.ai?.scoreTooShort?.takeIf { call.transcript != null && call.transcript.tag == null }?.let { "Too short to score. Calls under $it seconds don't get a score." }

/**
 * "Summarise" / "Score this call". The AI runs only on the tap and the result is saved, so it never pays twice. Without a
 * transcript the tap transcribes the call first; the card says so.
 */
@Composable
internal fun AiAskCard(call: CallDetail, score: Boolean, asking: Boolean, note: String?, onAsk: () -> Unit) {
    val ai = call.ai ?: return
    val working = asking || (if (score) ai.scoreWorking else ai.summaryWorking)
    val transcribed = call.transcript != null
    Card(Modifier.fillMaxWidth().padding(top = 16.dp)) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(if (score) "Coaching" else "Summary", style = MaterialTheme.typography.titleMedium)
            if (working) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                    Text(
                        when {
                            !transcribed || ai.transcribing -> "Transcribing first…"
                            score -> "Scoring…"
                            else -> "Summarising…"
                        },
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            } else {
                OutlinedButton(onClick = onAsk, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                    Text(
                        when {
                            score && transcribed -> "Score this call"
                            score -> "Transcribe & score"
                            transcribed -> "Summarise"
                            else -> "Transcribe & summarise"
                        },
                    )
                }
                if (!transcribed) Text(
                    "No transcript yet: this transcribes the call first.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            note?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}
