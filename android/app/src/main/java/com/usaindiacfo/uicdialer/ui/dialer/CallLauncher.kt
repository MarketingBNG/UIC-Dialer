package com.usaindiacfo.uicdialer.ui.dialer

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import com.usaindiacfo.uicdialer.appContainer
import com.usaindiacfo.uicdialer.data.api.DncInfo
import com.usaindiacfo.uicdialer.detect.SimInfo
import com.usaindiacfo.uicdialer.dialer.DialPrefs
import com.usaindiacfo.uicdialer.dialer.Dialer
import kotlinx.coroutines.launch

/** One app-started dial. [onSkip] is set inside a list session ("Skip" replaces "Call anyway" on a DNC number). */
data class DialRequest(
    val number: String,
    val dnc: DncInfo? = null,
    val callListItemId: String? = null,
    val onSkip: (() -> Unit)? = null,
    /** Called with the dial's clientId once the phone app was opened. */
    val onDialed: (String) -> Unit = {},
)

/** `call(number)` from any screen; every dial passes the do-not-call guard first. */
class Caller internal constructor(private val start: (DialRequest) -> Unit) {
    operator fun invoke(
        number: String,
        dnc: DncInfo? = null,
        callListItemId: String? = null,
        onSkip: (() -> Unit)? = null,
        onDialed: (String) -> Unit = {},
    ) = start(DialRequest(number, dnc, callListItemId, onSkip, onDialed))
}

/**
 * Returns a "call this number" action. The first tap asks for CALL_PHONE so later calls start directly;
 * if the rep refuses, the call falls back to opening the phone's dialer with the number filled in.
 *
 * DncGuard: when the contact carries `dnc` or the number is on the local do-not-call list, an AlertDialog
 * "Do not call" asks first (Cancel / Call anyway, or Cancel / Skip in a list session).
 */
@Composable
fun rememberCaller(): Caller {
    val context = LocalContext.current
    val dncCheck = appContainer().dncCheck
    val container = appContainer()
    val api = appContainer().apiClient
    val scope = rememberCoroutineScope()
    var waiting by remember { mutableStateOf<DialRequest?>(null) }
    // The number survives rotation / process death while the permission dialog is open; the callbacks can't.
    var waitingNumber by rememberSaveable { mutableStateOf<String?>(null) }
    var waitingItemId by rememberSaveable { mutableStateOf<String?>(null) }
    var warn by remember { mutableStateOf<DialRequest?>(null) }
    // No do-not-call list on the phone yet and the server could not be reached (just signed in, offline).
    var unchecked by remember { mutableStateOf<DialRequest?>(null) }
    // The do-not-call check can take up to 2.5 s with nothing on screen yet: further taps wait for it.
    var checking by remember { mutableStateOf(false) }
    // Two SIMs: the rep picks which number to call from (like the phone's own dialer).
    var pick by remember { mutableStateOf<Pair<DialRequest, List<SimInfo.CallSim>>?>(null) }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        val r = waiting
        if (r != null) Dialer.call(context, r.number, r.callListItemId)?.let(r.onDialed)
        else waitingNumber?.let { Dialer.call(context, it, waitingItemId) }
        waiting = null
        waitingNumber = null
        waitingItemId = null
    }
    val place: (DialRequest) -> Unit = { r ->
        if (context.checkSelfPermission(Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED) {
            val sims = SimInfo.callSims(context)
            if (sims.size >= 2) {
                // Last SIM used for this number first.
                val last = DialPrefs(context).lastSim(r.number)
                pick = r to sims.sortedBy { if (it.handle.id == last) 0 else 1 }
            } else {
                Dialer.call(context, r.number, r.callListItemId)?.let(r.onDialed)
            }
        } else {
            waiting = r
            waitingNumber = r.number
            waitingItemId = r.callListItemId
            launcher.launch(Manifest.permission.CALL_PHONE)
        }
    }
    val placeNow by rememberUpdatedState(place)

    pick?.let { (r, sims) ->
        AlertDialog(
            onDismissRequest = { pick = null },
            title = { Text("Call from") },
            text = {
                androidx.compose.foundation.layout.Column {
                    sims.forEachIndexed { i, sim ->
                        TextButton(
                            onClick = { pick = null; Dialer.call(context, r.number, r.callListItemId, sim.handle)?.let(r.onDialed) },
                            modifier = androidx.compose.ui.Modifier.fillMaxWidth(),
                        ) { Text(if (i == 0 && DialPrefs(context).lastSim(r.number) == sim.handle.id) "${sim.label}  (last used)" else sim.label) }
                    }
                }
            },
            confirmButton = {},
            dismissButton = { TextButton(onClick = { pick = null }) { Text("Cancel") } },
        )
    }

    warn?.let { r ->
        AlertDialog(
            onDismissRequest = { warn = null },
            title = { Text("Do not call") },
            text = {
                Text(
                    r.dnc?.reason?.takeIf { it.isNotBlank() }?.let { "This number is on the do-not-call list: $it" }
                        ?: "This number is on the do-not-call list.",
                )
            },
            confirmButton = {
                val skip = r.onSkip
                if (skip != null) TextButton(onClick = { warn = null; skip() }) { Text("Skip") }
                else TextButton(onClick = {
                    warn = null
                    placeNow(r)
                    // Legal record of the override; best effort (offline: not logged).
                    scope.launch { runCatching { api.reportDncOverride(r.number) } }
                }) { Text("Call anyway") }
            },
            dismissButton = { TextButton(onClick = { warn = null }) { Text("Cancel") } },
        )
    }

    unchecked?.let { r ->
        // Not the "Do not call" box: nothing says this number is on the list, so "Call" records no override.
        AlertDialog(
            onDismissRequest = { unchecked = null },
            title = { Text("Do-not-call list not checked") },
            text = { Text("The do-not-call list could not be downloaded (no connection), so this number was not checked against it.") },
            confirmButton = { TextButton(onClick = { unchecked = null; placeNow(r) }) { Text("Call") } },
            dismissButton = { TextButton(onClick = { unchecked = null }) { Text("Cancel") } },
        )
    }

    return remember {
        Caller { r ->
            if (r.dnc != null) warn = r
            else if (!checking) {
                checking = true
                scope.launch {
                    try {
                        // Any trouble in the freshness check falls back to the list already on the phone.
                        val haveList = runCatching { container.deviceConfigRepository.dncReadyForDial(container.appScope) }.getOrDefault(true)
                        when {
                            dncCheck.isDnc(r.number) -> warn = r
                            !haveList -> unchecked = r
                            else -> placeNow(r)
                        }
                    } finally {
                        checking = false
                    }
                }
            }
        }
    }
}
