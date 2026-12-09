package com.usaindiacfo.uicdialer.update

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.ui.Alignment
import com.usaindiacfo.uicdialer.BuildConfig
import kotlinx.coroutines.delay
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.usaindiacfo.uicdialer.appContainer
import com.usaindiacfo.uicdialer.data.api.LatestApp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import java.io.File

/** "7 Dec" for the date an optional update becomes required, in the phone's time zone; null if unknown. */
internal fun requiredOnLabel(iso: String?, zone: java.time.ZoneId = java.time.ZoneId.systemDefault()): String? =
    iso?.let { runCatching { java.time.Instant.parse(it) }.getOrNull() }
        ?.let { java.time.format.DateTimeFormatter.ofPattern("d MMM", java.util.Locale.ENGLISH).format(it.atZone(zone)) }

internal const val PLAY_PROTECT_HINT =
    "If Google Play Protect appears: tap \"Install anyway\", or \"Scan app\" (Try again if it fails) then Install. " +
        "Do not tap OK or \"Don't install\"."

/** Renders nothing unless a newer APK is published. Changing [checkKey] re-checks. */
@Composable
fun UpdateBanner(modifier: Modifier = Modifier, checkKey: Any = Unit) {
    val container = appContainer()
    val context = LocalContext.current
    val updater = remember { AppUpdater(context.applicationContext, container.apiClient) }
    val scope = rememberCoroutineScope()
    var latest by remember { mutableStateOf<LatestApp?>(null) }
    var busy by remember { mutableStateOf(false) }
    var apk by remember { mutableStateOf<File?>(null) }
    var error by remember { mutableStateOf<String?>(null) }

    // A check that fails (no signal) keeps what the last one found: the banner used to vanish on one bad request.
    LaunchedEffect(checkKey) { runCatching { updater.check() }.onSuccess { latest = it } }
    val l = latest ?: return

    val required = l.required
    val colors = if (required) CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)
    else CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)
    Card(modifier.fillMaxWidth(), colors = colors) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                if (required) "Update required - tap to install" else "Update available: ${l.versionName ?: l.versionCode}",
                style = MaterialTheme.typography.titleSmall,
            )
            if (required) Text("Calls and recordings keep working until you update.", style = MaterialTheme.typography.bodySmall)
            else requiredOnLabel(l.requiredAt)?.let { Text("Required from $it.", style = MaterialTheme.typography.bodySmall) }
            // Every new build is unknown to Play Protect, which steps in with its own screen; say what to tap there.
            Text(PLAY_PROTECT_HINT, style = MaterialTheme.typography.bodySmall)
            if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            val refused by UpdateStatus.installError.collectAsState()
            val problem = error ?: refused
            problem?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                // The way in that needs nothing from this app's installer: Chrome downloads the same file.
                if (problem != null) OutlinedButton(onClick = {
                    runCatching { updater.openDownloadPage(context) }
                        .onFailure { error = "Open ${AppUpdater.downloadPageUrl(BuildConfig.API_URL)} in Chrome." }
                }) { Text("Download from website") }
                Button(enabled = !busy, onClick = {
                    error = null
                    UpdateStatus.installError.value = null
                    if (!updater.canInstall()) {
                        error = "Allow \"Install unknown apps\" for UIC Dialer, then tap Update again."
                        runCatching { updater.openInstallPermissionSettings(context) }
                        return@Button
                    }
                    scope.launch {
                        busy = true
                        try {
                            // Waits for a background check that is downloading right now, then reuses its file.
                            val (file, route) = AutoUpdate.lock.withLock {
                                val file = updater.download(l).also { apk = it }
                                file to updater.install(context, file)
                            }
                            // Watchdog: Android sometimes takes the install and never answers (no prompt, no
                            // refusal), and Update looked like it did nothing. Then say so, and use the next way in.
                            if (route == AppUpdater.InstallRoute.SESSION) {
                                val started = System.currentTimeMillis()
                                scope.launch {
                                    delay(AppUpdater.SESSION_WAIT_MS)
                                    if (AppUpdater.sessionUnanswered(started, UpdateStatus.answeredAt, System.currentTimeMillis())) {
                                        UpdateStatus.setSessionFailed(context, AppUpdater.versionCodeOf(file) ?: 0)
                                        UpdateStatus.record(context, "Install tapped: Android did not answer in ${AppUpdater.SESSION_WAIT_MS / 1000}s")
                                        error = "Android did not start the install. $NEXT_TRY_HINT"
                                    }
                                }
                            }
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            error = e.message ?: "Update failed"
                            UpdateStatus.log(context, "Install tapped: ${error}")
                        } finally {
                            busy = false
                        }
                    }
                }) { Text(if (busy) "Downloading..." else if (required) "Install" else "Update") }
            }
        }
    }
}
