package com.usaindiacfo.uicdialer.ui.dialer

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.usaindiacfo.uicdialer.data.api.SalesOsResearch

/** Lines shown before "Show more". */
private const val COLLAPSED_LINES = 6

/**
 * Sales OS research for this number: who they are, why they were picked, what to say. The text's first line
 * ("Sales OS · Tier A") becomes the title "Sales OS research · Tier A"; long research folds after a few lines.
 */
@Composable
fun SalesOsResearchCard(research: SalesOsResearch, modifier: Modifier = Modifier) {
    val lines = research.text.lines().map { it.trim() }.filter { it.isNotEmpty() }
    val tier = research.tier ?: lines.firstOrNull()?.substringAfter("Tier ", "")?.takeIf { it.isNotBlank() }
    val title = listOfNotNull("Sales OS research", tier?.let { "Tier $it" }).joinToString(" · ")
    val body = (if (lines.firstOrNull()?.startsWith("Sales OS") == true) lines.drop(1) else lines).joinToString("\n")
    var expanded by rememberSaveable(research.leadId) { mutableStateOf(false) }
    val long = body.lines().size > COLLAPSED_LINES
    Card(modifier, colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
            if (body.isNotBlank()) {
                Text(
                    body,
                    style = MaterialTheme.typography.bodyMedium,
                    maxLines = if (expanded || !long) Int.MAX_VALUE else COLLAPSED_LINES,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (long) {
                TextButton(onClick = { expanded = !expanded }, contentPadding = androidx.compose.foundation.layout.PaddingValues(0.dp)) {
                    Text(if (expanded) "Show less" else "Show more")
                }
            }
        }
    }
}
