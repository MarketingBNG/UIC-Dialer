package com.usaindiacfo.uicdialer

import android.app.ActivityManager
import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalContext
import com.usaindiacfo.uicdialer.auth.AuthRepository
import com.usaindiacfo.uicdialer.auth.GoogleSignIn
import com.usaindiacfo.uicdialer.auth.TokenStore
import com.usaindiacfo.uicdialer.data.DeviceConfigRepository
import com.usaindiacfo.uicdialer.data.api.ApiClient
import com.usaindiacfo.uicdialer.data.db.AppDatabase
import com.usaindiacfo.uicdialer.dialer.ActivityRepository
import com.usaindiacfo.uicdialer.dialer.DialPrefs
import com.usaindiacfo.uicdialer.sync.SyncScheduler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/** Manual DI: app-wide lazy singletons. Get it via `context.container` or `appContainer()` in Compose. */
class AppContainer(private val context: Context) {
    val appContext: Context get() = context
    /** Outlives screens; for fire-and-forget work such as releasing a list lease on exit. */
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    val tokenStore by lazy {
        TokenStore(context).apply {
            // Session ended server-side: stop sync and drop cached call data, but keep unsent dialer outcomes
            // (signOut() is the explicit "wipe everything").
            onSessionEnded = {
                appScope.launch {
                    SyncScheduler.cancelSyncWork(context); db.clearExceptQueuedActivities(); contactCache.clear(); DialPrefs(context).pending = null
                    // Say so: this used to be silent, and calls then went unuploaded for days until the rep happened
                    // to open the app. Posted after watchSession has cleared the old notifications.
                    kotlinx.coroutines.delay(2_000)
                    if (user.value == null) com.usaindiacfo.uicdialer.reminders.Notifications.showSignedOut(context)
                }
            }
        }
    }
    val apiClient by lazy { ApiClient(BuildConfig.API_URL, tokenStore) }
    val db by lazy { AppDatabase.build(context) }
    val googleSignIn by lazy { GoogleSignIn(BuildConfig.GOOGLE_WEB_CLIENT_ID) }
    val authRepository by lazy { AuthRepository(context, apiClient, tokenStore, db, googleSignIn) }
    val deviceConfigRepository by lazy { DeviceConfigRepository(context, apiClient) }
    /** Client / do-not-call checks by number group; the lists themselves never come to the phone. */
    val numberLists by lazy {
        com.usaindiacfo.uicdialer.sync.NumberLists(db.numberBuckets(), { prefixes ->
            apiClient.numberLookup(prefixes).buckets.mapValues { (_, b) -> b.client to b.dnc }
        })
    }
    val contactCache by lazy { com.usaindiacfo.uicdialer.dialer.ContactCache(context) }
    val outcomeCatalog by lazy { com.usaindiacfo.uicdialer.dialer.OutcomeCatalog(context) { apiClient } }
    val dncCheck by lazy { com.usaindiacfo.uicdialer.dialer.DncCheck(numberLists) }
    val liveEvents by lazy {
        com.usaindiacfo.uicdialer.dialer.LiveEvents(apiClient, appScope) { tokenStore.user.value != null }
            .apply { onDial = { com.usaindiacfo.uicdialer.dialer.RemoteDialService.handleDial(context, it) } }
    }
    val activityRepository by lazy { ActivityRepository(context, db.pendingActivities()) { tokenStore.user.value?.id } }

    /**
     * Starts reminders while signed in and clears them (alarms, queued missed calls) once signed out, whether
     * by Sign out or by the server ending the session. Runs off the main thread.
     */
    fun watchSession() = appScope.launch {
        var signedIn: Boolean? = null
        tokenStore.user.collect { u ->
            val now = u != null
            if (now == signedIn) return@collect
            signedIn = now
            if (now) {
                com.usaindiacfo.uicdialer.reminders.Reminders.init(context)
                com.usaindiacfo.uicdialer.reminders.Notifications.cancel(context, com.usaindiacfo.uicdialer.reminders.Notifications.SIGNED_OUT_ID)
                // Sign-out stops "Calls from PC"; without this it stayed off until the app was opened again.
                com.usaindiacfo.uicdialer.dialer.RemoteDialService.startIfEnabled(context)
            }
            else {
                com.usaindiacfo.uicdialer.reminders.Reminders.clearSession(context)
                // "Ready for calls from your PC" must not stay up while nobody is signed in.
                runCatching { context.stopService(android.content.Intent(context, com.usaindiacfo.uicdialer.dialer.RemoteDialService::class.java)) }
                runCatching { deviceConfigRepository.forgetUser() }
            }
        }
    }

    /** Low-RAM phones (or < 3 GB): hash/compress/upload one file at a time. */
    val isLowRamDevice: Boolean by lazy {
        val am = context.getSystemService(ActivityManager::class.java)
        val mem = ActivityManager.MemoryInfo().also(am::getMemoryInfo)
        am.isLowRamDevice || mem.totalMem < 3L * 1024 * 1024 * 1024
    }
}

val Context.container: AppContainer get() = (applicationContext as UicApp).container

@Composable
fun appContainer(): AppContainer = LocalContext.current.container
