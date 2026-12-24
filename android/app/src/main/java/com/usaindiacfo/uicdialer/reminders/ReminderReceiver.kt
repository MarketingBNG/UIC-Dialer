package com.usaindiacfo.uicdialer.reminders

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import com.usaindiacfo.uicdialer.container
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json

/** Alarm fired (show the reminder) or Snooze tapped (alarm again in 15 minutes, on this phone only). */
class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val spec = intent.getStringExtra(EXTRA_SPEC)
            ?.let { runCatching { Json.decodeFromString(ReminderSpec.serializer(), it) }.getOrNull() } ?: return
        if (context.container.tokenStore.user.value == null) return
        when (intent.action) {
            ACTION_FIRE -> {
                if (spec.leadDue && spec.holdOnCall) {
                    fireLead(context.applicationContext, spec)
                    return
                }
                ReminderScheduler.markFired(context, spec)
                // A heads-up that arrives late (inexact or Doze-delayed alarm, re-armed after a reboot) once the call
                // time has come adds nothing: the reminder at the call time covers it.
                if (spec.headsUp && System.currentTimeMillis() >= spec.dueMs) return
                Notifications.showReminder(context, spec)
            }
            ACTION_SNOOZE -> {
                Notifications.cancel(context, Notifications.reminderId(spec.key))
                ReminderScheduler.snooze(context, spec, System.currentTimeMillis() + ReminderPlan.SNOOZE_MS)
            }
        }
    }

    /** On a call: try again in 5 minutes. Otherwise show it, unless the lead was called meanwhile. */
    private fun fireLead(context: Context, spec: ReminderSpec) {
        if (inCall(context)) {
            ReminderScheduler.snooze(context, spec, System.currentTimeMillis() + ReminderPlan.HOLD_MS)
            return
        }
        ReminderScheduler.markFired(context, spec)
        val pending = goAsync()
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try {
                // The call that held it may have been to this very lead. No answer from the server in time: show it.
                val today = withTimeoutOrNull(CHECK_MS) { runCatching { Reminders.fetchToday(context.container) }.getOrNull() }
                if (today == null || today.items.any { ReminderPlan.leadDueKey(it.key) == spec.key }) Notifications.showReminder(context, spec)
            } finally {
                pending.finish()
            }
        }
    }

    private fun inCall(context: Context): Boolean =
        context.checkSelfPermission(android.Manifest.permission.READ_PHONE_STATE) == android.content.pm.PackageManager.PERMISSION_GRANTED &&
            runCatching { context.getSystemService(android.telecom.TelecomManager::class.java)?.isInCall == true }.getOrDefault(false)

    companion object {
        private const val CHECK_MS = 6_000L
        const val ACTION_FIRE = "com.usaindiacfo.uicdialer.REMINDER_FIRE"
        const val ACTION_SNOOZE = "com.usaindiacfo.uicdialer.REMINDER_SNOOZE"
        const val EXTRA_SPEC = "spec"

        fun snoozeIntent(context: Context, spec: ReminderSpec): PendingIntent =
            PendingIntent.getBroadcast(
                context, 0,
                Intent(context, ReminderReceiver::class.java)
                    .setAction(ACTION_SNOOZE)
                    .setData(Uri.parse("uic://snooze/" + Uri.encode(spec.key)))
                    .putExtra(EXTRA_SPEC, Json.encodeToString(ReminderSpec.serializer(), spec)),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
    }
}

/** Boot, app update and exact-alarm permission changes: re-arm stored alarms, then refresh from the server. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED,
            AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED -> {
                if (context.container.tokenStore.user.value == null) return
                ReminderScheduler.rearm(context)
                Reminders.enqueueSync(context)
                Reminders.scheduleMorning(context)
                com.usaindiacfo.uicdialer.dialer.RemoteDialService.startIfEnabled(context)
            }
        }
    }
}
