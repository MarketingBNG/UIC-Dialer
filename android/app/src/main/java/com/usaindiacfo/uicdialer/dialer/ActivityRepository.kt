package com.usaindiacfo.uicdialer.dialer

import android.content.Context
import com.usaindiacfo.uicdialer.data.api.ActivityType
import com.usaindiacfo.uicdialer.data.api.CallOutcome
import com.usaindiacfo.uicdialer.data.db.PendingActivityDao
import com.usaindiacfo.uicdialer.data.db.PendingActivityEntity
import com.usaindiacfo.uicdialer.sync.SyncScheduler
import java.time.Instant
import java.util.UUID

/** Offline-safe logging: every activity goes to Room first, then ActivityWorker sends it. */
class ActivityRepository(
    private val context: Context,
    private val dao: PendingActivityDao,
    private val currentUserId: () -> String?,
) {
    val pendingCount = dao.observePendingCount()

    suspend fun log(
        phone: String,
        type: ActivityType,
        occurredAtMs: Long = System.currentTimeMillis(),
        clientId: String = UUID.randomUUID().toString(),
        outcome: CallOutcome? = null,
        note: String? = null,
        followUpAtMs: Long? = null,
        durationS: Int? = null,
        name: String? = null,
        company: String? = null,
        outcomeId: String? = null,
        callListItemId: String? = null,
        channel: String? = null,
        templateId: String? = null,
        /** Only sent when [leadStatusSet]; null then clears it. */
        leadStatus: String? = null,
        leadStatusSet: Boolean = false,
        /** Null = not changed. */
        tags: List<String>? = null,
    ) {
        dao.insert(
            PendingActivityEntity(
                clientId = clientId,
                phone = phone,
                type = type,
                outcome = outcome,
                note = note?.trim()?.take(2000)?.takeIf { it.isNotEmpty() },
                followUpAt = followUpAtMs?.let { Instant.ofEpochMilli(it).toString() },
                durationS = durationS?.coerceAtLeast(0),
                occurredAt = Instant.ofEpochMilli(occurredAtMs).toString(),
                name = name?.trim()?.take(200)?.takeIf { it.isNotEmpty() },
                company = company?.trim()?.take(200)?.takeIf { it.isNotEmpty() },
                outcomeId = outcomeId,
                callListItemId = callListItemId,
                channel = channel,
                templateId = templateId,
                leadStatus = leadStatus.takeIf { leadStatusSet },
                leadStatusSet = leadStatusSet,
                tags = LeadFields.encodeTags(tags),
            ),
        )
        // Remember whose queue this is, so a different rep signing in later never sends it under their name.
        currentUserId()?.let {
            context.getSharedPreferences("activity_queue", Context.MODE_PRIVATE).edit()
                .putString(com.usaindiacfo.uicdialer.auth.AuthRepository.KEY_QUEUE_OWNER, it).apply()
        }
        SyncScheduler.enqueueActivities(context)
    }
}
