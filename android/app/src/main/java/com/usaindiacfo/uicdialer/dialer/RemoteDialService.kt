package com.usaindiacfo.uicdialer.dialer

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.telecom.TelecomManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.usaindiacfo.uicdialer.MainActivity
import com.usaindiacfo.uicdialer.R
import com.usaindiacfo.uicdialer.container
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.Request
import java.util.concurrent.TimeUnit

/**
 * "Calls from PC": while on, keeps a live connection to the server so a Call click on the rep's laptop makes
 * this phone dial straight away (Phone Link then carries the audio to the laptop). Runs as a small ongoing
 * notification, because Android stops background connections otherwise. Off by default; the rep turns it on in
 * Settings. The number comes from the rep's own laptop request, already checked against do-not-call by the server.
 */
class RemoteDialService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel(this)
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        // Android can refuse this when it restarts the service in the background; that crashed the app. Stop
        // quietly: the next app open starts the service again.
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(), type)
        } catch (e: Exception) {
            stopSelf()
            return
        }
        scope.launch { listen() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            setEnabled(this, false)
            stopSelf()
            return START_NOT_STICKY
        }
        return START_STICKY
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    private suspend fun listen() {
        val c = container
        // Heartbeat every 25 s; 70 s without bytes means the connection is dead.
        val http = c.apiClient.http.newBuilder().readTimeout(70, TimeUnit.SECONDS).build()
        var backoffMs = 2_000L
        while (currentCoroutineContext().isActive) {
            if (c.tokenStore.user.value == null) {
                delay(10_000)
                continue
            }
            val call = http.newCall(Request.Builder().url(c.apiClient.url("/api/events")).header("Accept", "text/event-stream").build())
            val handle = currentCoroutineContext()[kotlinx.coroutines.Job]?.invokeOnCompletion { call.cancel() }
            try {
                call.execute().use { res ->
                    if (!res.isSuccessful) throw java.io.IOException("HTTP ${res.code}")
                    backoffMs = 2_000L
                    val source = res.body.source()
                    var event = "message"
                    val data = StringBuilder()
                    while (true) {
                        val line = source.readUtf8Line() ?: break
                        when {
                            line.isEmpty() -> {
                                if (event == "dial") handleDial(this@RemoteDialService, data.toString())
                                // A lead was given to this rep, or its Zoho status changed: check now, so the
                                // notification comes in seconds instead of at the next 15-minute check. "ready"
                                // (each reconnect) catches anything missed while offline. A burst is one check.
                                else if (event == "ready" || (event == "change" && data.contains("\"followups\""))) {
                                    com.usaindiacfo.uicdialer.reminders.Reminders.enqueueSync(this@RemoteDialService, androidx.work.ExistingWorkPolicy.REPLACE, delaySec = 2)
                                }
                                event = "message"
                                data.setLength(0)
                            }
                            line.startsWith("event:") -> event = line.substringAfter(':').trim()
                            line.startsWith("data:") -> data.append(line.substringAfter(':').trim())
                        }
                    }
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
                // Offline, server restart, or stream closed (every 30 min): reconnect below.
            } finally {
                handle?.dispose()
            }
            delay(backoffMs)
            backoffMs = (backoffMs * 2).coerceAtMost(30_000L)
        }
    }

    private fun notification(): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stop = PendingIntent.getService(
            this, 1, Intent(this, RemoteDialService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle("Ready for calls from your PC")
            .setContentText("Calls from your laptop, and new leads the moment they arrive.")
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(open)
            .addAction(0, "Turn off", stop)
            .build()
    }

    @Serializable
    private data class RemoteDialRequest(val id: String, val phone: String, val at: Long)

    companion object {
        private const val CHANNEL = "remote_dial"
        private const val NOTIFICATION_ID = 9010
        private const val ACTION_STOP = "com.usaindiacfo.uicdialer.REMOTE_DIAL_STOP"
        private const val PREFS = "remote_dial"
        private const val KEY_ON = "on"
        /**
         * The laptop waits 6 s for an answer, then uses Phone Link's dialer instead. A request older than this is
         * refused, or both would dial the same call (it was 15 s).
         */
        private const val MAX_AGE_MS = 5_000L
        private val json = Json { ignoreUnknownKeys = true }
        private val ackScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        /** Requests already handled (a reconnect, or the app's second connection, must never dial twice). */
        private val seen = ArrayDeque<String>()

        /**
         * A "dial" event from the server. The server sends it to the phone's newest connection, which is either
         * this service's or the one the app keeps while it is on screen (LiveEvents); that one used to ignore it,
         * so a Call click on the laptop did nothing while the app was open on the phone.
         */
        fun handleDial(context: Context, raw: String) {
            val app = context.applicationContext
            val req = runCatching { json.decodeFromString(RemoteDialRequest.serializer(), raw) }.getOrNull() ?: return
            synchronized(seen) {
                if (req.id in seen) return
                seen.addLast(req.id)
                while (seen.size > 20) seen.removeFirst()
            }
            // Off on this phone, or the request waited too long (the phone was offline): no answer at all, so the
            // laptop times out and dials through Phone Link. An error answer would stop it from doing that.
            if (!isEnabled(app) || System.currentTimeMillis() - req.at > MAX_AGE_MS) return
            val error = when {
                onCall(app) -> "the phone is already on a call"
                else -> placeCall(app, req.phone)
            }
            // The laptop dials through Phone Link when it hears nothing, so a lost answer means a second call.
            ackScope.launch {
                repeat(3) { i ->
                    if (i > 0) delay(1500)
                    if (runCatching { app.container.apiClient.postDialAck(req.id, error == null, error) }.isSuccess) return@launch
                }
            }
        }

        private fun onCall(context: Context): Boolean = runCatching {
            context.checkSelfPermission(android.Manifest.permission.READ_PHONE_STATE) == PackageManager.PERMISSION_GRANTED &&
                context.getSystemService(TelecomManager::class.java).isInCall
        }.getOrDefault(false)

        /** Null when the call was handed to the phone; otherwise why not. */
        private fun placeCall(context: Context, phone: String): String? {
            val n = DialLogic.cleanNumber(phone)
            if (n.isEmpty()) return "bad number"
            if (context.checkSelfPermission(android.Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
                return "phone permission is off in UIC Dialer"
            }
            return try {
                // Telecom places the call itself (no screen of ours), so this works with the phone locked in a pocket.
                // The phone's own dialer runs the call, so its recorder and our upload keep working.
                val telecom = context.getSystemService(TelecomManager::class.java)
                val extras = android.os.Bundle()
                // Two SIMs and no default for calls: Android would show a "Call with" chooser on a phone nobody is
                // looking at, while the laptop is told the call was placed. Use the SIM last used for this number
                // in the app, else the first one.
                runCatching {
                    if (telecom.getDefaultOutgoingPhoneAccount("tel") == null) {
                        val sims = com.usaindiacfo.uicdialer.detect.SimInfo.callSims(context)
                        val last = DialPrefs(context).lastSim(n)
                        (sims.firstOrNull { it.handle.id == last } ?: sims.firstOrNull())
                            ?.let { extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, it.handle) }
                    }
                }
                telecom.placeCall(Uri.fromParts("tel", n, null), extras)
                DialPrefs(context).addAppDial(n, System.currentTimeMillis())
                null
            } catch (e: SecurityException) {
                "phone permission is off in UIC Dialer"
            } catch (e: Exception) {
                e.message?.take(100) ?: "could not dial"
            }
        }

        fun isEnabled(context: Context): Boolean =
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ON, true) // on by default: the laptop's Call dials this phone

        private fun setEnabled(context: Context, on: Boolean) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_ON, on).apply()
        }

        /** Turns "Calls from PC" on or off (from Settings). */
        fun set(context: Context, on: Boolean) {
            setEnabled(context, on)
            if (on) start(context) else context.stopService(Intent(context, RemoteDialService::class.java))
        }

        /** Starts the service when it's on and someone is signed in (app open, boot, app update). */
        fun startIfEnabled(context: Context) {
            if (isEnabled(context) && context.container.tokenStore.user.value != null) start(context)
        }

        private fun start(context: Context) {
            // Android refuses a foreground start from some background states; the next app open retries.
            runCatching { androidx.core.content.ContextCompat.startForegroundService(context, Intent(context, RemoteDialService::class.java)) }
        }

        private fun createChannel(context: Context) {
            if (Build.VERSION.SDK_INT < 26) return
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, "Calls from PC", NotificationManager.IMPORTANCE_LOW)
                    .apply { description = "Shown while this phone is ready to dial for your laptop" },
            )
        }
    }
}
