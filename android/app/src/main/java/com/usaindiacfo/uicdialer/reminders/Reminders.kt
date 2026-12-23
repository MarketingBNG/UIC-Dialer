package com.usaindiacfo.uicdialer.reminders

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.work.CoroutineWorker
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.usaindiacfo.uicdialer.AppContainer
import com.usaindiacfo.uicdialer.container
import com.usaindiacfo.uicdialer.data.api.ApiException
import com.usaindiacfo.uicdialer.data.api.FollowUpCounts
import com.usaindiacfo.uicdialer.data.api.FollowUpItem
import com.usaindiacfo.uicdialer.data.api.NotInZohoItem
import com.usaindiacfo.uicdialer.data.api.FollowUpKind
import com.usaindiacfo.uicdialer.data.api.FollowUpsToday
import com.usaindiacfo.uicdialer.data.api.MissedCallItem
import com.usaindiacfo.uicdialer.data.db.PendingMissedEntity
import com.usaindiacfo.uicdialer.detect.CallLogMatcher
import com.usaindiacfo.uicdialer.dialer.DialLogic
import com.usaindiacfo.uicdialer.dialer.MissedCall
import com.usaindiacfo.uicdialer.dialer.MissedCallLogic
import com.usaindiacfo.uicdialer.sync.AndroidContactCheck
import com.usaindiacfo.uicdialer.sync.PrivacyDecision
import com.usaindiacfo.uicdialer.sync.PrivacyFilter
import java.io.IOException
import java.time.Instant
import java.util.concurrent.TimeUnit

/** Entry points for follow-up reminders, missed-call tasks and the morning summary. */
object Reminders {
    const val SYNC = "uic-reminder-sync"
    const val MORNING = "uic-morning-summary"
    const val LEAD_CHECK = "uic-lead-check"

    /** More missed calls than this in one scan get one summary notification instead of one each. */
    private const val MAX_MISSED_NOTIFICATIONS = 3
    /** More new leads than this at once get one "N new leads" notice (like missed calls). */
    private const val MAX_NEW_LEAD_NOTIFICATIONS = 3

    /** App start: channels, a refresh, and the morning summary. Cheap; safe to call often. */
    fun init(context: Context) {
        Notifications.createChannels(context)
        enqueueSync(context, ExistingWorkPolicy.KEEP)
        // New leads, late leads and Zoho changes: checked every 15 minutes (Android's shortest), no Firebase.
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            LEAD_CHECK, ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequestBuilder<ReminderSyncWorker>(15, TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build(),
        )
        scheduleMorning(context, ExistingWorkPolicy.KEEP)
    }

    /** Missed-call scan + today's follow-ups + reschedule. [delaySec] lets the call log settle after a call. */
    fun enqueueSync(context: Context, policy: ExistingWorkPolicy = ExistingWorkPolicy.REPLACE, delaySec: Long = 0) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            SYNC, policy,
            OneTimeWorkRequestBuilder<ReminderSyncWorker>().setInitialDelay(delaySec, TimeUnit.SECONDS).build(),
        )
    }

    /** Next morning summary at the configured hour (IST). REPLACE after a settings change. */
    fun scheduleMorning(context: Context, policy: ExistingWorkPolicy = ExistingWorkPolicy.KEEP) {
        val store = ReminderStore(context)
        val wm = WorkManager.getInstance(context)
        val am = context.getSystemService(AlarmManager::class.java)
        if (!store.summaryEnabled) { wm.cancelUniqueWork(MORNING); am.cancel(morningAlarm(context)); return }
        val now = System.currentTimeMillis()
        val at = ReminderPlan.nextMorningMs(now, store.summaryHour)
        // The alarm is the real trigger: Samsung/Xiaomi often hold back delayed WorkManager jobs for hours.
        try {
            if (ReminderScheduler.canExact(context)) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, morningAlarm(context))
            else am.setWindow(AlarmManager.RTC_WAKEUP, at, 10 * 60_000L, morningAlarm(context))
        } catch (_: SecurityException) {
            runCatching { am.setWindow(AlarmManager.RTC_WAKEUP, at, 10 * 60_000L, morningAlarm(context)) }
        }
        // Backup a bit later, in case the alarm was lost (force stop). Sends at most once a day either way.
        wm.enqueueUniqueWork(
            MORNING, policy,
            OneTimeWorkRequestBuilder<MorningSummaryWorker>().setInitialDelay((at - now + BACKUP_MS).coerceAtLeast(0), TimeUnit.MILLISECONDS).build(),
        )
    }

    private const val BACKUP_MS = 45 * 60_000L

    private fun morningAlarm(context: Context): PendingIntent =
        PendingIntent.getBroadcast(
            context, 9105, Intent(context, MorningReceiver::class.java).setAction(MorningReceiver.ACTION),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    /** The morning alarm fired: run the summary now. */
    fun runMorningNow(context: Context) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            "$MORNING-now", ExistingWorkPolicy.KEEP,
            OneTimeWorkRequestBuilder<MorningSummaryWorker>().setInputData(androidx.work.workDataOf(FROM_ALARM to true)).build(),
        )
    }

    const val FROM_ALARM = "fromAlarm"

    /** Signed out: no reminders, no queued missed calls for the next rep. */
    suspend fun clearSession(context: Context) {
        ReminderScheduler.cancelAll(context)
        runCatching { context.container.db.pendingMissed().deleteAll() }
        WorkManager.getInstance(context).cancelUniqueWork(SYNC)
        // Posted reminders / missed calls / new leads carry the previous rep's clients: take them down too.
        runCatching { androidx.core.app.NotificationManagerCompat.from(context).cancelAll() }
    }

    /**
     * GET /v1/followups/today, cached for offline use. On a server without it (404) falls back to the old
     * contact follow-ups list. Throws IOException when offline.
     */
    suspend fun fetchToday(c: AppContainer): FollowUpsToday {
        val today = try {
            c.apiClient.followupsToday(com.usaindiacfo.uicdialer.ui.today.TodayView.leadAge(c.appContext))
        } catch (e: ApiException) {
            if (e.code != 404 || !e.fromServer) throw e
            val list = c.apiClient.followups().items
            c.contactCache.followUps = list
            val items = list.mapNotNull { ct ->
                val due = ct.nextFollowUpAt ?: return@mapNotNull null
                FollowUpItem(
                    key = "contact:${ct.id}", kind = FollowUpKind.FOLLOW_UP, contactId = ct.id, phoneE164 = ct.phoneE164,
                    name = ct.name, company = ct.company, status = ct.status, dueAt = due, overdue = DialLogic.isOverdue(due),
                )
            }
            FollowUpsToday(items, emptyList(), FollowUpCounts(items.count { it.overdue }, items.count { !it.overdue }))
        }
        c.contactCache.today = today
        return today
    }

    /** Fetches today and re-arms alarms; false when offline. */
    suspend fun refresh(context: Context): Boolean {
        val c = context.container
        if (c.tokenStore.user.value == null) return true
        return try {
            val today = fetchToday(c)
            // "Call now" on a reminder can't wait for the network: have these numbers' do-not-call answers ready.
            c.dncCheck.prefetch(today.items.map { it.phoneE164 })
            ReminderScheduler.reschedule(context, today)
            notifyNewLeads(context, today.items)
            notifyZohoStatus(context, today.items + today.upcoming)
            notifyNotInZoho(context, today.notInZoho)
            true
        } catch (_: IOException) {
            false
        } catch (_: kotlinx.serialization.SerializationException) { // e.g. a proxy page with status 200
            false
        }
    }

    /** "Zoho: <name> is now <status>" when a lead's Zoho Lead Status changes (not the first time it is seen). */
    fun notifyZohoStatus(context: Context, items: List<FollowUpItem>) {
        val store = ReminderStore(context)
        val seen = store.zohoStatuses
        val now = items.filter { it.contactId != null && !it.zohoLeadStatus.isNullOrBlank() }.associateBy({ it.contactId!! }, { it })
        val changed = now.filter { (id, it) -> seen[id] != null && seen[id] != it.zohoLeadStatus }.values
        if (changed.size > MAX_NEW_LEAD_NOTIFICATIONS) Notifications.showZohoSummary(context, changed.size)
        else changed.forEach { Notifications.showZohoStatus(context, it) }
        store.zohoStatuses = seen + now.mapValues { it.value.zohoLeadStatus!! }
    }

    /** "<name> is interested but not in Zoho": shown when a customer is new on the list, naming all of them. */
    fun notifyNotInZoho(context: Context, items: List<NotInZohoItem>) {
        val store = ReminderStore(context)
        val notified = store.notifiedNotInZoho
        val fresh = ReminderPlan.newNotInZoho(items, notified)
        // The whole list: this replaces the last one, which may still be unread.
        if (fresh.isNotEmpty()) Notifications.showNotInZoho(context, items)
        val now = items.map { it.contactId }.toSet()
        if (now != notified) store.notifiedNotInZoho = now
    }

    /** "New lead: <name>" once per NEW_LEAD task (the server assigned the lead to this rep). */
    fun notifyNewLeads(context: Context, items: List<FollowUpItem>) {
        val store = ReminderStore(context)
        val notified = store.notifiedLeads
        val fresh = ReminderPlan.newLeads(items, notified)
        if (fresh.size > MAX_NEW_LEAD_NOTIFICATIONS) Notifications.showNewLeadsSummary(context, fresh.size)
        else fresh.forEach { Notifications.showNewLead(context, it) }
        store.notifiedLeads = ReminderPlan.liveLeadKeys(items, notified) + fresh.map { it.key }
    }

    /**
     * Finds new missed calls in the call log, queues and notifies them, then sends the queue. The first scan
     * after sign-in queues the last 48 h without notifying. Returns false when sending must be retried.
     */
    suspend fun scanMissed(context: Context): Boolean {
        val c = context.container
        if (c.tokenStore.user.value == null || !CallLogMatcher.hasPermission(context)) return true
        val store = ReminderStore(context)
        val now = System.currentTimeMillis()
        val since = store.lastMissedScanMs
        val from = maxOf(since, now - MissedCallLogic.LOOKBACK_MS)
        val entries = CallLogMatcher.query(context, from, now)
        val found = MissedCallLogic.newMissed(entries, from, now)
        val cfg = c.deviceConfigRepository.current()
        val contacts = AndroidContactCheck(context, c.numberLists)
        val dao = c.db.pendingMissed()
        val known = c.deviceConfigRepository.settingsKnown()
        val fresh = ArrayList<MissedCall>()
        var heldAt: Long? = null
        if (cfg.businessOnly && known) contacts.prefetch(found.map { it.number })
        // "Call back" on the missed-call notification: have the do-not-call answers ready too.
        c.dncCheck.prefetch(found.map { it.number })
        for (m in found) { // oldest first
            // Same privacy rules as recordings: excluded numbers and personal contacts (business-only) never leave the phone.
            when (PrivacyFilter.decide(m.number, cfg, contacts, settingsKnown = known)) {
                PrivacyDecision.Upload ->
                    if (dao.insert(PendingMissedEntity(m.clientId, m.number, m.dateMs, m.callerName)) != -1L) fresh += m
                is PrivacyDecision.Skip -> Unit
                // Waiting for settings, Contacts or the client list: stop here so the cursor never passes it.
                is PrivacyDecision.Hold -> { heldAt = m.dateMs; break }
            }
        }
        store.lastMissedScanMs = heldAt?.let { maxOf(since, it - 1) } ?: MissedCallLogic.nextCursor(entries, from, now)
        if (since > 0) {
            if (fresh.size > MAX_MISSED_NOTIFICATIONS) Notifications.showMissedSummary(context, fresh.size)
            else fresh.forEach { Notifications.showMissed(context, it) }
        }
        return sendMissed(c) && heldAt == null
    }

    /** POSTs queued missed calls in batches of 50. Per-item ok/4xx rows are removed; others stay for retry. */
    private suspend fun sendMissed(c: AppContainer): Boolean {
        val dao = c.db.pendingMissed()
        while (true) {
            val batch = dao.nextBatch()
            if (batch.isEmpty()) return true
            val results = try {
                c.apiClient.postMissed(
                    batch.map { MissedCallItem(it.clientId, it.phone, Instant.ofEpochMilli(it.occurredAtMs).toString(), it.callerName?.take(200)) },
                ).results
            } catch (_: IOException) {
                return false // includes a 404 from a server without this endpoint: keep the rows
            }
            val byId = results.associateBy { it.clientId }
            val done = batch.filter { row ->
                val r = byId[row.clientId] ?: return@filter false
                r.ok || (r.status ?: 0) in 400..499
            }.map { it.clientId }
            if (done.isEmpty()) return false
            dao.delete(done)
        }
    }
}

/** Missed-call scan, then today's follow-ups and alarms. Enqueued at start, boot, after calls and hourly. */
class ReminderSyncWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val ctx = applicationContext
        if (ctx.container.tokenStore.user.value == null) return Result.success()
        val sent = runCatching { Reminders.scanMissed(ctx) }.getOrDefault(false)
        val fetched = Reminders.refresh(ctx)
        return if (sent && fetched) Result.success() else if (runAttemptCount < 3) Result.retry() else Result.success()
    }
}

/** "You have N follow-ups today", at most once per IST day, then re-arms itself for the next morning. */
class MorningSummaryWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val ctx = applicationContext
        val c = ctx.container
        val store = ReminderStore(ctx)
        val date = ReminderPlan.istDate(System.currentTimeMillis())
        try {
            if (store.summaryEnabled && c.tokenStore.user.value != null && store.lastSummaryDate != date) {
                val today = runCatching { Reminders.fetchToday(c).also { ReminderScheduler.reschedule(ctx, it) } }.getOrNull() ?: c.contactCache.today
                // Every morning, even with nothing due, so reps know the brief works.
                val n = today?.counts?.let { it.overdue + it.today } ?: 0
                // Never blocks the brief: a failed fetch (offline, old server) just leaves the report out.
                val report = runCatching { c.apiClient.meReport().report }.getOrNull()?.let(ReminderPlan::reportText)
                Notifications.showSummary(ctx, n, report)
                store.lastSummaryDate = date
            }
        } finally {
            // KEEP would be dropped while this run is active; APPEND_OR_REPLACE queues the next one after it.
            // The alarm run is outside the MORNING chain: REPLACE its pending backup, else the chain grows daily.
            val fromAlarm = inputData.getBoolean(Reminders.FROM_ALARM, false)
            Reminders.scheduleMorning(ctx, if (fromAlarm) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.APPEND_OR_REPLACE)
        }
        return Result.success()
    }
}

/** Morning alarm: hands off to [MorningSummaryWorker] right away (network fetch can't run in a receiver). */
class MorningReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == ACTION) Reminders.runMorningNow(context)
    }

    companion object { const val ACTION = "com.usaindiacfo.uicdialer.MORNING_SUMMARY" }
}
