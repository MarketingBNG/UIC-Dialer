package com.usaindiacfo.uicdialer.ui.zoho

import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import com.usaindiacfo.uicdialer.appContainer
import com.usaindiacfo.uicdialer.data.api.ZohoStatus
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** What the card says; null = nothing to show (connected, switched off, or an older server). */
internal fun zohoBannerText(s: ZohoStatus?): String? = when {
    s == null || !s.available || s.connected -> null
    s.needsReconnect -> "Zoho stopped accepting your sign-in. Connect Zoho again so your calls are logged under your name."
    else -> "Connect your Zoho account once, so the calls you make are logged in Zoho under your own name."
}

/**
 * Asks the rep to connect their own Zoho until they have. Tapping opens the Zoho sign-in in the browser; coming back
 * to the app ([checkKey] changes on resume) checks again and the card goes away.
 */
@Composable
fun ZohoConnectBanner(modifier: Modifier = Modifier, checkKey: Any = Unit) {
    val api = appContainer().apiClient
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var status by remember { mutableStateOf<ZohoStatus?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    // A failed check (no signal, older server) keeps the last answer.
    LaunchedEffect(checkKey) { runCatching { api.zohoStatus() }.onSuccess { status = it } }
    val text = zohoBannerText(status) ?: return
    val colors = if (status?.needsReconnect == true) CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)
    else CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)
    Card(modifier.fillMaxWidth(), colors = colors) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Connect Zoho", style = MaterialTheme.typography.titleSmall)
            Text(text, style = MaterialTheme.typography.bodySmall)
            error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                Button(enabled = !busy, onClick = {
                    busy = true
                    error = null
                    scope.launch {
                        try {
                            val link = api.zohoLink()
                            context.startActivity(Intent(Intent.ACTION_VIEW, link.url.toUri()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            error = "Couldn't open the Zoho sign-in. Check your internet and try again."
                        } finally {
                            busy = false
                        }
                    }
                }) { Text("Connect Zoho") }
            }
        }
    }
}
