package com.usaindiacfo.uicdialer.update

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.FileProvider
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.usaindiacfo.uicdialer.R
import com.usaindiacfo.uicdialer.container
import com.usaindiacfo.uicdialer.reminders.Notifications
import com.usaindiacfo.uicdialer.sync.HeartbeatReporter
import kotlinx.coroutines.launch
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Background auto-update. Every few hours: check -> download -> notification "Update ready - tap to install".
 * It never installs by itself: Play Protect asks about every new build anyway, so the person should see it start.
 */
object AutoUpdate {
    private const val WORK = "uic-auto-update"
    private const val CHANNEL = "app_update"
    private const val NOTIF_ID = 9104
    const val ACTION_STATUS = "com.usaindiacfo.uicdialer.UPDATE_STATUS"

    private const val REQUIRED_ONLY = "requiredOnly"

    /**
     * One update run at a time in this app. Two runs used to start together on every app start (the start-up check
     * and the hourly one it switches on); both downloaded to the same file and deleted each other's copy, so both
     * failed and retried together, and the Install button hung on "Downloading..." behind them.
     */
    val lock = kotlinx.coroutines.sync.Mutex()

    fun schedule(context: Context) {
        checkRequired(context, ExistingWorkPolicy.KEEP) // app start: don't wait for the next 4-hourly run
        // Any network: the update is about 4 MB, and phones that are never on Wi-Fi never updated. UPDATE (not KEEP)
        // so phones that already have the old Wi-Fi-only job get the new rule.
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            WORK, ExistingPeriodicWorkPolicy.UPDATE,
            PeriodicWorkRequestBuilder<AutoUpdateWorker>(4, TimeUnit.HOURS)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).setRequiresBatteryNotLow(true).build())
                .build(),
        )
    }

    /** "Check now" in Settings: one run of the worker, any network. */
    fun checkNow(context: Context) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            "$WORK-now", ExistingWorkPolicy.REPLACE,
            OneTimeWorkRequestBuilder<AutoUpdateWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build(),
        )
    }

    /** A check right now (app start, or the server said an update is required). */
    fun checkRequired(context: Context, policy: ExistingWorkPolicy = ExistingWorkPolicy.REPLACE) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            "$WORK-required", policy,
            OneTimeWorkRequestBuilder<AutoUpdateWorker>()
                .setInputData(workDataOf(REQUIRED_ONLY to true))
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build(),
        )
    }

    /** While an update is required, keep retrying hourly on any network; stop once it isn't. */
    internal fun keepRetryingRequired(context: Context, required: Boolean) {
        val wm = WorkManager.getInstance(context)
        if (!required) { wm.cancelUniqueWork("$WORK-required-periodic"); return }
        wm.enqueueUniquePeriodicWork(
            "$WORK-required-periodic", ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequestBuilder<AutoUpdateWorker>(1, TimeUnit.HOURS)
                .setInputData(workDataOf(REQUIRED_ONLY to true))
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build(),
        )
    }

    const val EXTRA_SILENT = "silent"
    const val EXTRA_VERSION_CODE = "versionCode"

    /**
     * Install through a PackageInstaller session; the result arrives at [UpdateStatusReceiver].
     * [silent] (background worker): no prompt once this app is the installer of record. From the Update button the
     * person is there, so Android's own Install prompt is shown: a phone protection check (Play Protect, Auto
     * Blocker) can then ask them and carry on, where a silent install is simply cancelled and asked again forever.
     */
    fun installSession(context: Context, apk: File, silent: Boolean): Boolean {
        val pi = context.packageManager.packageInstaller
        // One install at a time. The background check and the Update button each used to start their own, and every
        // one put its own Play Protect box on screen, so the box came back after "Install anyway".
        // isCommitted and updatedMillis exist from Android 10 only (they crashed the install on Android 8 and 9);
        // older phones skip this check, as before it was added.
        val sessions = if (Build.VERSION.SDK_INT >= 29) pi.mySessions.map { Triple(it.isCommitted, it.isActive, it.updatedMillis) } else emptyList()
        if (installInProgress(sessions, System.currentTimeMillis())) {
            // In the background: leave the running install alone. From the button: the person is asking now, and the
            // earlier install may be waiting on a prompt they never saw (the button then did nothing for 10 minutes),
            // so drop it and start again with the prompt in front of them.
            if (silent) return false
            pi.mySessions.forEach { runCatching { pi.abandonSession(it.sessionId) } }
        }
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(context.packageName)
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(
            if (silent) PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED else PackageInstaller.SessionParams.USER_ACTION_REQUIRED,
        )
        if (Build.VERSION.SDK_INT >= 34) params.setPackageSource(PackageInstaller.PACKAGE_SOURCE_OTHER)
        val id = pi.createSession(params)
        pi.openSession(id).use { s ->
            s.openWrite("app.apk", 0, apk.length()).use { out -> apk.inputStream().use { it.copyTo(out) }; s.fsync(out) }
            val status = PendingIntent.getBroadcast(
                context, id,
                Intent(context, UpdateStatusReceiver::class.java).setAction(ACTION_STATUS)
                    .putExtra(EXTRA_SILENT, silent)
                    .putExtra(EXTRA_VERSION_CODE, AppUpdater.versionCodeOf(apk) ?: 0),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
            )
            s.commit(status.intentSender)
        }
        return true
    }

    /** "Update ready - tap to install", opening [tap] (the system installer). */
    fun notifyReady(context: Context, tap: Intent, versionCode: Int? = null) {
        val required = UpdateStatus.isRequired(context)
        // Every check posts this again. Ring for a version once: alert-once alone rang again after a swipe.
        val sp = context.getSharedPreferences("update_notify", Context.MODE_PRIVATE)
        val quiet = versionCode != null && sp.getInt("rang", 0) == versionCode
        if (versionCode != null) sp.edit().putInt("rang", versionCode).apply()
        if (Build.VERSION.SDK_INT >= 26) {
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, "App updates", NotificationManager.IMPORTANCE_DEFAULT)
                    .apply { description = "When a new version is ready to install" },
            )
        }
        val pending = PendingIntent.getActivity(
            context, NOTIF_ID, tap.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val n = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_call)
            .setContentTitle(if (required) "Update required" else "Update ready")
            .setContentText("Tap to install the new version of UIC Dialer.")
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setSilent(quiet)
            .setOngoing(required)
            .setContentIntent(pending)
            .build()
        Notifications.notify(context, NOTIF_ID, n)
    }

    /** Nothing left to install: take the "Update ready" notification away. */
    fun clearReady(context: Context) = Notifications.cancel(context, NOTIF_ID)

    fun viewIntent(context: Context, apk: File): Intent =
        Intent(Intent.ACTION_VIEW)
            .setDataAndType(FileProvider.getUriForFile(context, AppUpdater.authority(context), apk), "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
}

class AutoUpdateWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        // Another run (or the Install button) is already checking and downloading: it will do the job.
        if (!AutoUpdate.lock.tryLock()) return Result.success()
        return try { run() } finally { AutoUpdate.lock.unlock() }
    }

    private suspend fun run(): Result {
        val ctx = applicationContext
        UpdateStatus.noteCurrentVersion(ctx)
        val updater = AppUpdater(ctx, ctx.container.apiClient)
        val latest = runCatching { updater.check() }.getOrElse {
            UpdateStatus.record(ctx, "Check failed: ${it.message ?: "no connection"}")
            return Result.success()
        }
        val required = AppUpdater.isRequired(latest, com.usaindiacfo.uicdialer.BuildConfig.VERSION_CODE)
        AutoUpdate.keepRetryingRequired(ctx, required)
        if (latest == null) {
            UpdateStatus.record(ctx, "Up to date")
            AutoUpdate.clearReady(ctx)
            return Result.success()
        }
        val v = "v${latest.versionName ?: latest.versionCode}"
        UpdateStatus.record(ctx, "Downloading $v" + if (required) " (required)" else "")
        val apk = runCatching { updater.download(latest) }.getOrElse {
            UpdateStatus.record(ctx, "Download of $v failed: ${it.message ?: "error"}")
            return Result.retry()
        }
        val waiting = "$v ready, waiting for you to tap Install"
        when {
            !updater.canInstall() -> {
                UpdateStatus.record(ctx, "$v ready, allow installs from this app")
                AutoUpdate.notifyReady(ctx, ctx.packageManager.getLaunchIntentForPackage(ctx.packageName) ?: return Result.success(), latest.versionCode)
            }
            // Never installed in the background: every new build makes Play Protect ask anyway, and its box then
            // appeared out of nowhere (and came back on each try). The update is downloaded and waits for a tap on
            // the notification or the in-app banner, so the person sees what is being installed.
            else -> {
                UpdateStatus.record(ctx, waiting)
                AutoUpdate.notifyReady(ctx, AutoUpdate.viewIntent(ctx, apk), latest.versionCode)
            }
        }
        return Result.success()
    }
}

/** Android needs a tap for this install (first update, or it refused silent): show the "Update ready" notification. */
class UpdateStatusReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val code = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, -999)
        UpdateStatus.answeredAt = System.currentTimeMillis()
        if (code == PackageInstaller.STATUS_SUCCESS) return
        if (code != PackageInstaller.STATUS_PENDING_USER_ACTION) {
            // Refused (e.g. Play Protect, Samsung Auto Blocker, not enough space) or cancelled. Say why on the banner.
            val why = installFailureText(code, intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE))
            UpdateStatus.record(context, "Install refused: $why")
            UpdateStatus.installError.value = if (anotherWayMayHelp(code)) "$why\n$NEXT_TRY_HINT" else why
            // The next tap on Install uses Android's installer screen for this version (see AppUpdater.install).
            UpdateStatus.setSessionFailed(context, intent.getIntExtra(AutoUpdate.EXTRA_VERSION_CODE, 0))
            // Tell the server now, so the Health page shows the refusal without waiting for the next heartbeat.
            val pending = goAsync()
            kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.IO).launch {
                try { runCatching { HeartbeatReporter.report(context.applicationContext, force = true) } } finally { pending.finish() }
            }
            // Only a refused *silent* install falls back to a notification that opens the installer screen, and that
            // version is never tried silently again. An install the person saw and that was refused or cancelled is
            // not reopened: doing so brought the same protection popup back each time, with no way out.
            val silent = intent.getBooleanExtra(AutoUpdate.EXTRA_SILENT, false)
            // Whoever started it, this version is not tried in the background again: after a refused tap on Update
            // the next background run used to bring the protection box back once more.
            UpdateStatus.setSilentRefused(context, intent.getIntExtra(AutoUpdate.EXTRA_VERSION_CODE, 0))
            if (stopsBackgroundInstalls(code, silent)) {
                if (!UpdateStatus.silentBlocked(context)) UpdateStatus.log(context, "This phone blocks background installs: updates wait for a tap from now on")
                UpdateStatus.setSilentBlocked(context)
            }
            if (silent) {
                val apk = File(context.cacheDir, AppUpdater.UPDATE_DIR).listFiles()?.filter { it.name.endsWith(".apk") }?.maxByOrNull { it.lastModified() }
                if (apk != null) AutoUpdate.notifyReady(context, AutoUpdate.viewIntent(context, apk))
            }
            return
        }
        @Suppress("DEPRECATION")
        val confirm = (if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        else intent.getParcelableExtra(Intent.EXTRA_INTENT)) ?: return
        // From the Update button the app is on screen, so the install prompt opens right away; in the background
        // Android blocks that, and the notification is the way in.
        UpdateStatus.record(context, "Android is asking to confirm the install (prompt or notification)")
        runCatching { context.startActivity(Intent(confirm).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
        AutoUpdate.notifyReady(context, confirm)
    }
}

/**
 * True when an install of ours was handed to Android in the last [withinMs] and hasn't finished: the phone is still
 * checking it or waiting for the person. [sessions] = (committed, active, last-changed time) per session. The time
 * limit keeps a session Android forgot about from blocking updates for good.
 */
internal fun installInProgress(sessions: List<Triple<Boolean, Boolean, Long>>, now: Long, withinMs: Long = 10 * 60_000L): Boolean =
    sessions.any { (committed, active, updated) -> committed && active && now - updated in 0..withinMs }

/**
 * True when a refused install shows that this phone's protection stops background installs for good: it blocked the
 * install, or a background install was cancelled (nobody was there to cancel it but the protection box).
 */
internal fun stopsBackgroundInstalls(code: Int, silent: Boolean): Boolean =
    code == PackageInstaller.STATUS_FAILURE_BLOCKED || (silent && code == PackageInstaller.STATUS_FAILURE_ABORTED)

/** Shown under every refusal: the next tap takes another way in, and the website always works. */
internal const val NEXT_TRY_HINT =
    "Tap Install again to use Android's installer screen. If that fails too: on Samsung turn off Auto Blocker " +
        "(Settings > Security and privacy) for a moment, or tap Download from website."

/** Refusals that another way in can get past (not full storage or a build that doesn't fit the phone). */
internal fun anotherWayMayHelp(code: Int): Boolean = code != PackageInstaller.STATUS_FAILURE_STORAGE &&
    code != PackageInstaller.STATUS_FAILURE_INCOMPATIBLE && code != PackageInstaller.STATUS_FAILURE_CONFLICT

/** Plain words for a PackageInstaller failure status. */
internal fun installFailureText(code: Int, message: String?): String {
    val base = when (code) {
        PackageInstaller.STATUS_FAILURE_BLOCKED -> "The phone blocked the install. Tap Install again; on the Play Protect box tap Install anyway (under More details if you don't see it), not OK (on Samsung: turn off Auto Blocker in Security settings)"
        PackageInstaller.STATUS_FAILURE_STORAGE -> "Not enough free space on the phone"
        PackageInstaller.STATUS_FAILURE_CONFLICT -> "Another copy of the app is in the way; uninstall it and install again"
        PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> "This update doesn't fit this phone"
        PackageInstaller.STATUS_FAILURE_INVALID -> "The update file was not valid; try again"
        PackageInstaller.STATUS_FAILURE_ABORTED -> "The install was cancelled. Tap Install again; if Play Protect stops it, tap Install anyway (under More details if you don't see it), not OK"
        else -> "The install did not finish"
    }
    return if (message.isNullOrBlank()) base else "$base ($message)"
}
