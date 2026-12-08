package com.usaindiacfo.uicdialer.data

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.usaindiacfo.uicdialer.data.api.ApiClient
import com.usaindiacfo.uicdialer.data.api.DeviceConfig
import com.usaindiacfo.uicdialer.data.db.ClientHashDao
import com.usaindiacfo.uicdialer.data.db.DncHashDao
import com.usaindiacfo.uicdialer.reminders.ReminderStore
import com.usaindiacfo.uicdialer.reminders.Reminders
import com.usaindiacfo.uicdialer.sync.SyncPrefs
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

private val Context.configStore by preferencesDataStore("device_config", corruptionHandler = androidx.datastore.core.handlers.ReplaceFileCorruptionHandler { androidx.datastore.preferences.core.emptyPreferences() })

/** Server-pushed device config (GET /v1/device/config), cached so workers run offline. */
class DeviceConfigRepository(
    private val context: Context,
    private val api: ApiClient,
    private val clients: ClientHashDao,
    private val dnc: DncHashDao? = null,
) {
    private val keyJson = stringPreferencesKey("json")
    private val keyFetchedAt = longPreferencesKey("fetched_at")
    private val keyClientEtag = stringPreferencesKey("client_list_etag")

    /** Last fetched config, or defaults before the first fetch. */
    val config: Flow<DeviceConfig> = context.configStore.data.map { p ->
        p[keyJson]?.let { runCatching { api.json.decodeFromString<DeviceConfig>(it) }.getOrNull() } ?: DeviceConfig()
    }

    suspend fun current(): DeviceConfig = config.first()

    /** True once this rep's settings were downloaded (cleared at sign-out by [forgetUser]; unset on a new install). */
    suspend fun settingsKnown(): Boolean = context.configStore.data.first()[keyFetchedAt] != null

    /** Fetches and caches. Throws IOException/ApiException like [ApiClient]. */
    suspend fun refresh(): DeviceConfig {
        val cfg = api.deviceConfig()
        context.configStore.edit {
            it[keyJson] = api.json.encodeToString(cfg)
            it[keyFetchedAt] = System.currentTimeMillis()
        }
        // Business-only mode: refresh the hashed client list with the config. On failure the old list stays.
        if (cfg.businessOnly) {
            try {
                // ETag: an unchanged list answers 304 instead of re-sending every hash.
                val etag = if (clients.loaded()) context.configStore.data.first()[keyClientEtag] else null
                api.clientNumberHashes(etag)?.let { (list, newEtag) ->
                    clients.replaceAll(list.hashes)
                    context.configStore.edit { p -> if (newEtag != null) p[keyClientEtag] = newEtag else p.remove(keyClientEtag) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Keep the old list; until one download succeeds, saved contacts are held, not skipped.
            }
        }
        syncDnc()
        applyMorningDefault(cfg)
        return cfg
    }

    /** Admin's default morning summary time: used only while the rep hasn't picked their own. */
    private fun applyMorningDefault(cfg: DeviceConfig) {
        runCatching {
            val store = ReminderStore(context)
            // Heads-up lead time: new value applies at the next reschedule (every sync and Today load).
            if (store.headsUpMin != cfg.headsUpMin) {
                store.headsUpMin = cfg.headsUpMin
                Reminders.enqueueSync(context)
            }
            if (store.serverHour == cfg.morningReminderHour) return
            store.serverHour = cfg.morningReminderHour
            if (!store.hasOwnHour) Reminders.scheduleMorning(context, androidx.work.ExistingWorkPolicy.REPLACE)
        }
    }

    /**
     * Downloads the hashed do-not-call list (every rep, not only business-only mode). ETag only while the table
     * is loaded, so a list wiped at sign-out is fetched in full. Failures keep the old list. Returns false on error.
     */
    suspend fun syncDnc(): Boolean = dncLock.withLock {
        val dao = dnc ?: return@withLock true
        val prefs = SyncPrefs(context)
        try {
            val etag = if (dao.loaded()) prefs.dncEtag else null
            api.dncHashes(etag)?.let { (list, newEtag) ->
                dao.replaceAll(list.hashes)
                prefs.dncEtag = newEtag
            }
            // Only a reply from the server counts as fresh (a 304 too); a failed fetch never does.
            prefs.dncCheckedAt = System.currentTimeMillis()
            true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            false // includes a 404 from a server without DNC
        }
    }

    /** One download at a time: the dial check, the sign-in and the background sync could otherwise overlap. */
    private val dncLock = Mutex()
    private var dncJob: Deferred<Boolean>? = null

    /**
     * Right before a dial: makes sure the do-not-call list is fresh. The list used to be refreshed only with the
     * 6-hourly config, so a number marked do-not-call that morning could be dialled all day, and on a new sign-in
     * (the list is wiped at sign-out) nothing was checked until the first download. Waits at most [waitMs]; the
     * download, started in [scope], carries on after that. Returns whether a list is on the phone afterwards.
     */
    suspend fun dncReadyForDial(scope: CoroutineScope, waitMs: Long = com.usaindiacfo.uicdialer.dialer.DncCheck.DIAL_WAIT_MS): Boolean {
        val dao = dnc ?: return true
        val due = com.usaindiacfo.uicdialer.dialer.DncCheck.needsSync(
            dao.loaded(), SyncPrefs(context).dncCheckedAt, System.currentTimeMillis(), com.usaindiacfo.uicdialer.dialer.DncCheck.DIAL_MAX_AGE_MS,
        )
        if (!due) return true
        val job = synchronized(this) { dncJob?.takeIf { it.isActive } ?: scope.async { syncDnc() }.also { dncJob = it } }
        withTimeoutOrNull(waitMs) { job.await() }
        return dao.loaded()
    }

    /**
     * After a sign-out or server-side session end: drop the previous rep's own excluded numbers and mark the cache
     * stale, so the next rep's first sync fetches their config instead of skipping (or uploading) calls by the old
     * rep's list for up to 6 h. Org-wide settings (business-only, folders) are kept as the offline fallback.
     */
    suspend fun forgetUser() {
        val cur = current()
        context.configStore.edit {
            it.remove(keyFetchedAt)
            if (it[keyJson] != null) it[keyJson] = api.json.encodeToString(cur.copy(excludedNumbers = emptyList()))
        }
    }

    /** Refreshes when the cache is older than [maxAgeMs]; falls back to the cache on network errors. */
    suspend fun refreshIfStale(maxAgeMs: Long = 6 * 3600_000L): DeviceConfig {
        val fetchedAt = context.configStore.data.first()[keyFetchedAt] ?: 0
        val fresh = System.currentTimeMillis() - fetchedAt < maxAgeMs
        // Business-only without a client list holds saved-contact calls, so don't wait out the cache age.
        if (fresh && !(current().businessOnly && !clients.loaded()) && (dnc == null || dnc.loaded())) {
            // The do-not-call list changes during the day: keep it within 30 min, not 6 h (cheap: 304 when unchanged).
            if (dnc != null && com.usaindiacfo.uicdialer.dialer.DncCheck.needsSync(
                    true, SyncPrefs(context).dncCheckedAt, System.currentTimeMillis(), com.usaindiacfo.uicdialer.dialer.DncCheck.BACKGROUND_MAX_AGE_MS,
                )) syncDnc()
            return current()
        }
        return runCatching { refresh() }.getOrElse { current() }
    }
}
