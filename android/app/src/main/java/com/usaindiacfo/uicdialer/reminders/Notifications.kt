package com.usaindiacfo.uicdialer.reminders

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.usaindiacfo.uicdialer.MainActivity
import com.usaindiacfo.uicdialer.R
import com.usaindiacfo.uicdialer.dialer.MissedCall

/** Notification channels and builders for reminders, missed calls and the caller card. */
object Notifications {
    const val CH_FOLLOWUPS = "followups"
    const val CH_MISSED = "missed"
    const val CH_CALLER = "caller"

    const val SUMMARY_ID = 9001
    const val CALLER_ID = 9002
    const val MISSED_SUMMARY_ID = 9003
    const val NEW_LEADS_SUMMARY_ID = 9007
    const val ZOHO_SUMMARY_ID = 9008
    const val NOT_IN_ZOHO_ID = 9011
    const val SIGNED_OUT_ID = 9006

    fun createChannels(context: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = context.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannels(
            listOf(
                NotificationChannel(CH_FOLLOWUPS, "Follow-up reminders", NotificationManager.IMPORTANCE_HIGH)
                    .apply { description = "When it's time to call a client back, and the morning summary" },
                NotificationChannel(CH_MISSED, "Missed calls", NotificationManager.IMPORTANCE_HIGH)
                    .apply { description = "A missed call becomes a follow-up" },
                NotificationChannel(CH_CALLER, "Caller card", NotificationManager.IMPORTANCE_HIGH)
                    .apply { description = "Who is calling, while the phone rings" },
            ),
        )
    }

    fun canNotify(context: Context): Boolean =
        (Build.VERSION.SDK_INT < 33 ||
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
            NotificationManagerCompat.from(context).areNotificationsEnabled()

    @android.annotation.SuppressLint("MissingPermission") // checked by canNotify
    fun notify(context: Context, id: Int, n: android.app.Notification) {
        if (canNotify(context)) runCatching { NotificationManagerCompat.from(context).notify(id, n) }
    }

    fun cancel(context: Context, id: Int) = NotificationManagerCompat.from(context).cancel(id)

    /** The server ended this phone's sign-in (not the rep's own Sign out): nothing uploads until they sign in again. */
    fun showSignedOut(context: Context) {
        createChannels(context)
        val open = PendingIntent.getActivity(
            context, SIGNED_OUT_ID, context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        notify(
            context, SIGNED_OUT_ID,
            androidx.core.app.NotificationCompat.Builder(context, CH_FOLLOWUPS)
                .setSmallIcon(com.usaindiacfo.uicdialer.R.drawable.ic_stat_call)
                .setContentTitle("You were signed out of UIC Dialer")
                .setContentText("Open the app and sign in again. Calls are not uploaded until you do.")
                .setAutoCancel(true)
                .setContentIntent(open)
                .build(),
        )
    }

    /**
     * The server refused an outcome the rep saved (it used to be put aside without a word, so the rep believed it was
     * saved). One notification per contact, so several refused outcomes do not hide each other.
     */
    fun showOutcomeNotSaved(context: Context, phone: String, why: String) {
        createChannels(context)
        val id = "notsaved:$phone".hashCode()
        val open = openApp(context, "contact", phone, "notsaved")
        val text = "The outcome for $phone was not saved (${why.take(120)}). Open the contact and save it again."
        notify(
            context, id,
            androidx.core.app.NotificationCompat.Builder(context, CH_FOLLOWUPS)
                .setSmallIcon(com.usaindiacfo.uicdialer.R.drawable.ic_stat_call)
                .setContentTitle("An outcome was not saved")
                .setContentText(text)
                .setStyle(androidx.core.app.NotificationCompat.BigTextStyle().bigText(text))
                .setAutoCancel(true)
                .setContentIntent(open)
                .build(),
        )
    }

    /** PendingIntents are told apart by their data Uri (extras don't count), so each gets its own. */
    private fun uri(vararg parts: String) = Uri.parse("uic://" + parts.joinToString("/") { Uri.encode(it) })

    private const val FLAGS = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

    /** MainActivity has intent filters, so this one is told apart by request code instead of a data Uri. */
    fun openApp(context: Context, target: String, phone: String?, tag: String): PendingIntent =
        PendingIntent.getActivity(context, "open:$target:$tag".hashCode(), MainActivity.openIntent(context, target, phone), FLAGS)

    /** Call / WhatsApp from a notification: an Activity (Android 12+ blocks starting activities from receivers). */
    fun action(context: Context, action: String, phone: String, notifId: Int, tag: String): PendingIntent =
        PendingIntent.getActivity(
            context, 0,
            Intent(context, NotificationActionActivity::class.java)
                .setData(uri("action", action, tag))
                .putExtra(NotificationActionActivity.EXTRA_ACTION, action)
                .putExtra(NotificationActionActivity.EXTRA_PHONE, phone)
                .putExtra(NotificationActionActivity.EXTRA_NOTIF_ID, notifId)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            FLAGS,
        )

    fun reminderId(key: String) = key.hashCode()

    /** A round picture with the person's first letter (like a contact photo), one colour per name. */
    fun avatar(name: String?): android.graphics.Bitmap {
        val size = 128
        val bmp = android.graphics.Bitmap.createBitmap(size, size, android.graphics.Bitmap.Config.ARGB_8888)
        val c = android.graphics.Canvas(bmp)
        val colors = intArrayOf(0xFF1E88E5.toInt(), 0xFF43A047.toInt(), 0xFFE53935.toInt(), 0xFF8E24AA.toInt(), 0xFFFB8C00.toInt(), 0xFF00897B.toInt(), 0xFF3949AB.toInt(), 0xFFD81B60.toInt())
        val key = name?.trim().orEmpty()
        val bg = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply { color = colors[Math.floorMod(key.hashCode(), colors.size)] }
        c.drawCircle(size / 2f, size / 2f, size / 2f, bg)
        val letter = key.firstOrNull { it.isLetterOrDigit() }?.uppercaseChar()?.toString() ?: "#"
        val tp = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
            color = android.graphics.Color.WHITE; textSize = size * 0.5f; textAlign = android.graphics.Paint.Align.CENTER
            typeface = android.graphics.Typeface.DEFAULT_BOLD
        }
        c.drawText(letter, size / 2f, size / 2f - (tp.descent() + tp.ascent()) / 2f, tp)
        return bmp
    }

    const val GROUP_LEADS = "uic-leads"
    const val GROUP_FOLLOWUPS = "uic-followups"
    const val GROUP_MISSED = "uic-missed"
    private val GROUP_SUMMARY = mapOf(GROUP_LEADS to (9101 to "Leads"), GROUP_FOLLOWUPS to (9102 to "Follow-ups"), GROUP_MISSED to (9103 to "Missed calls"))

    /** Person look: the round letter picture, and stacked with others of its kind. */
    private fun NotificationCompat.Builder.person(name: String?, group: String): NotificationCompat.Builder =
        setLargeIcon(avatar(name)).setGroup(group).setShowWhen(true)

    /** The stack's header (Android needs one to stack them); silent, the items themselves alert. */
    private fun notifyGrouped(context: Context, id: Int, n: android.app.Notification, group: String, channel: String) {
        notify(context, id, n)
        val (sid, label) = GROUP_SUMMARY[group] ?: return
        val summary = NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle(label)
            .setGroup(group).setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setAutoCancel(true)
            .build()
        notify(context, sid, summary)
    }

    fun showReminder(context: Context, spec: ReminderSpec) {
        val id = reminderId(spec.key)
        // The call is due: its heads-up has done its job.
        if (!spec.headsUp) cancel(context, reminderId(ReminderPlan.headsUpKey(spec.key)))
        val n = NotificationCompat.Builder(context, CH_FOLLOWUPS)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle(ReminderPlan.title(spec))
            .person(spec.name ?: spec.phone, if (spec.leadDue) GROUP_LEADS else GROUP_FOLLOWUPS)
            .apply { ReminderPlan.body(spec)?.let { setContentText(it).setStyle(NotificationCompat.BigTextStyle().bigText(it)) } }
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setAutoCancel(true)
            .setContentIntent(openApp(context, "contact", spec.phone, spec.key))
            .addAction(0, "Call now", action(context, NotificationActionActivity.ACTION_CALL, spec.phone, id, spec.key))
            // A heads-up needs no snooze: the reminder at the call time follows anyway.
            .apply { if (!spec.headsUp) addAction(0, "Snooze 15 min", ReminderReceiver.snoozeIntent(context, spec)) }
            .build()
        notifyGrouped(context, id, n, if (spec.leadDue) GROUP_LEADS else GROUP_FOLLOWUPS, CH_FOLLOWUPS)
    }

    fun showMissed(context: Context, m: MissedCall) {
        val id = m.clientId.hashCode()
        val who = m.callerName ?: m.number
        val n = NotificationCompat.Builder(context, CH_MISSED)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle("Missed call from $who")
            .person(m.callerName, GROUP_MISSED)
            .setContentText("Added to Today as a follow-up")
            .setWhen(m.dateMs).setShowWhen(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MISSED_CALL)
            .setAutoCancel(true)
            .setContentIntent(openApp(context, "today", null, m.clientId))
            .addAction(0, "Call back", action(context, NotificationActionActivity.ACTION_CALL, m.number, id, m.clientId))
            .addAction(0, "WhatsApp", action(context, NotificationActionActivity.ACTION_WHATSAPP, m.number, id, m.clientId))
            .build()
        notifyGrouped(context, id, n, GROUP_MISSED, CH_MISSED)
    }

    /** A lead the server assigned to this rep (NEW_LEAD task); treated like a missed call. */
    fun showNewLead(context: Context, item: com.usaindiacfo.uicdialer.data.api.FollowUpItem) {
        val id = item.key.hashCode()
        val n = NotificationCompat.Builder(context, CH_MISSED)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle(ReminderPlan.newLeadTitle(item))
            .person(item.name, GROUP_LEADS)
            .apply { ReminderPlan.newLeadBody(item)?.let { setContentText(it) } ?: setContentText("Added to Today") }
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openApp(context, "today", null, item.key))
            .addAction(0, "Call now", action(context, NotificationActionActivity.ACTION_CALL, item.phoneE164, id, item.key))
            .addAction(0, "WhatsApp", action(context, NotificationActionActivity.ACTION_WHATSAPP, item.phoneE164, id, item.key))
            .build()
        notifyGrouped(context, id, n, GROUP_LEADS, CH_MISSED)
    }

    /** A lead's Lead Status changed in Zoho. */
    fun showZohoStatus(context: Context, item: com.usaindiacfo.uicdialer.data.api.FollowUpItem) {
        val tag = "zoho:${item.contactId}"
        val n = NotificationCompat.Builder(context, CH_FOLLOWUPS)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle("${item.name?.takeIf { it.isNotBlank() } ?: item.phoneE164}: ${item.zohoLeadStatus}")
            .setContentText("Lead Status changed in Zoho")
            .person(item.name, GROUP_LEADS)
            .setAutoCancel(true)
            .setContentIntent(openApp(context, "today", null, tag))
            .build()
        notifyGrouped(context, tag.hashCode(), n, GROUP_LEADS, CH_FOLLOWUPS)
    }

    /** Customers the rep marked Interested that aren't in Zoho: one notification, however many. */
    fun showNotInZoho(context: Context, items: List<com.usaindiacfo.uicdialer.data.api.NotInZohoItem>) {
        val names = items.take(3).joinToString(", ") { it.name?.takeIf { n -> n.isNotBlank() } ?: it.phoneE164 }
        val text = if (items.size == 1) "Add them as a lead in Zoho." else "$names${if (items.size > 3) " and ${items.size - 3} more" else ""}. Add them as leads in Zoho."
        val n = NotificationCompat.Builder(context, CH_FOLLOWUPS)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle(if (items.size == 1) "$names is interested but not in Zoho" else "${items.size} interested customers are not in Zoho")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setAutoCancel(true)
            // One customer: straight to them; several: Today.
            .setContentIntent(if (items.size == 1) openApp(context, "contact", items[0].phoneE164, "not-in-zoho") else openApp(context, "today", null, "not-in-zoho"))
            .build()
        notify(context, NOT_IN_ZOHO_ID, n)
    }

    fun showZohoSummary(context: Context, count: Int) {
        val n = NotificationCompat.Builder(context, CH_FOLLOWUPS)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle("$count leads changed in Zoho")
            .setContentText("Their Lead Status changed in Zoho")
            .setAutoCancel(true)
            .setContentIntent(openApp(context, "today", null, "zoho-summary"))
            .build()
        notify(context, ZOHO_SUMMARY_ID, n)
    }

    /** Many new leads at once (a batch from Sales OS, or the first sync): one notification instead of a flood. */
    fun showNewLeadsSummary(context: Context, count: Int) {
        val n = NotificationCompat.Builder(context, CH_MISSED)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle("$count new leads")
            .setContentText("Added to Today. Call them first.")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openApp(context, "today", null, "new-leads-summary"))
            .build()
        notify(context, NEW_LEADS_SUMMARY_ID, n)
    }

    /** Many missed calls at once (e.g. phone was off): one notification instead of a flood. */
    fun showMissedSummary(context: Context, count: Int) {
        val n = NotificationCompat.Builder(context, CH_MISSED)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle("$count missed calls")
            .setContentText("Added to Today as follow-ups")
            .setAutoCancel(true)
            .setContentIntent(openApp(context, "today", null, "missed-summary"))
            .build()
        notify(context, MISSED_SUMMARY_ID, n)
    }

    fun showSummary(context: Context, count: Int, report: String? = null) {
        val tap = if (count > 0) "Tap to see who to call" else "Tap to open Today"
        val n = NotificationCompat.Builder(context, CH_FOLLOWUPS)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle(ReminderPlan.summaryText(count))
            .setContentText(report?.lineSequence()?.first() ?: tap)
            .apply { if (report != null) setStyle(NotificationCompat.BigTextStyle().bigText(report + "\n" + tap)) }
            .setAutoCancel(true)
            .setContentIntent(openApp(context, "today", null, "summary"))
            .build()
        notify(context, SUMMARY_ID, n)
    }
}
