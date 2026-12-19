package com.usaindiacfo.uicdialer.data

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.usaindiacfo.uicdialer.data.api.ApiClient
import com.usaindiacfo.uicdialer.data.api.DeviceConfig
import com.usaindiacfo.uicdialer.reminders.ReminderStore
import com.usaindiacfo.uicdialer.reminders.Reminders
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

private val Context.configStore by preferencesDataStore("device_config", corruptionHandler = androidx.datastore.core.handlers.ReplaceFileCorruptionHandler { androidx.datastore.preferences.core.emptyPreferences() })

/** Server-pushed device config (GET /v1/device/config), cached so workers run offline. */
class DeviceConfigRepository(
    private val context: Context,
    private val api: ApiClient,
) {
    private val keyJson = stringPreferencesKey("json")
    private val keyFetchedAt = longPreferencesKey("fetched_at")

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
        if (fresh) return current()
        return runCatching { refresh() }.getOrElse { current() }
    }
}
