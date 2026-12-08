package com.usaindiacfo.uicdialer.data.db

import androidx.paging.PagingSource
import androidx.room.Dao
import androidx.room.Entity
import androidx.room.Index
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Update
import com.usaindiacfo.uicdialer.data.api.Direction
import kotlinx.coroutines.flow.Flow

enum class RecordingStatus { PENDING, UPLOADING, UPLOADED, SKIPPED, FAILED }
enum class RecordingSource { LIVE, BACKLOG }

/** One audio file found on the phone and its sync state. [uri] is a content:// or file:// URI string. */
@Entity(
    tableName = "recordings",
    indices = [Index(value = ["uri"], unique = true), Index("status", "source", "dateModified"), Index("sha256")],
)
data class RecordingEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val uri: String,
    val path: String? = null,
    val displayName: String,
    val mimeType: String? = null,
    val size: Long,
    /** Epoch millis. */
    val dateModified: Long,
    val sha256: String? = null,
    val status: RecordingStatus = RecordingStatus.PENDING,
    val attempts: Int = 0,
    val lastError: String? = null,
    val source: RecordingSource = RecordingSource.LIVE,
    val callId: String? = null,
    val phone: String? = null,
    val contactName: String? = null,
    val direction: Direction = Direction.UNKNOWN,
    /** Epoch millis of call start (CallLog match, else file time). */
    val startedAt: Long? = null,
    val durationS: Int? = null,
    /** The SIM the call used: subscription id (or the raw call-log account id if no active SIM matched), slot, carrier. */
    val simKey: String? = null,
    val simSlot: Int? = null,
    val simCarrier: String? = null,
    /** Epoch millis of the last state change. */
    val updatedAt: Long = System.currentTimeMillis(),
)

data class StatusCount(val status: RecordingStatus, val count: Int)
data class ReasonCount(val reason: String, val count: Int)

@Dao
interface RecordingDao {
    /** Returns -1 for files already known (unique uri). */
    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertIgnore(r: RecordingEntity): Long

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertAllIgnore(rs: List<RecordingEntity>): List<Long>

    @Update suspend fun update(r: RecordingEntity)

    @Query("SELECT * FROM recordings WHERE id = :id") suspend fun get(id: Long): RecordingEntity?
    @Query("SELECT * FROM recordings WHERE uri = :uri") suspend fun getByUri(uri: String): RecordingEntity?
    @Query("SELECT uri FROM recordings WHERE uri IN (:uris)") suspend fun knownUris(uris: List<String>): List<String>

    /** Next files to process for a source, newest first. Includes FAILED below [maxAttempts] for retry. */
    @Query(
        """SELECT * FROM recordings WHERE source = :source
           AND (status = 'PENDING' OR (status = 'FAILED' AND attempts < :maxAttempts))
           ORDER BY dateModified DESC LIMIT :limit""",
    )
    suspend fun nextPending(source: RecordingSource, limit: Int, maxAttempts: Int = 5): List<RecordingEntity>

    /** Keyset page of [nextPending]: rows after ([beforeDate], [beforeId]) in newest-first order. */
    @Query(
        """SELECT * FROM recordings WHERE source = :source
           AND (status = 'PENDING' OR (status = 'FAILED' AND attempts < :maxAttempts))
           AND (dateModified < :beforeDate OR (dateModified = :beforeDate AND id < :beforeId))
           ORDER BY dateModified DESC, id DESC LIMIT :limit""",
    )
    suspend fun pendingBefore(source: RecordingSource, beforeDate: Long, beforeId: Long, limit: Int, maxAttempts: Int = 5): List<RecordingEntity>

    /** Pending files still missing a hash, newest first (for batch dedup). */
    @Query("SELECT * FROM recordings WHERE status = 'PENDING' AND sha256 IS NULL ORDER BY dateModified DESC LIMIT :limit")
    suspend fun unhashed(limit: Int): List<RecordingEntity>

    @Query("UPDATE recordings SET sha256 = :sha256, updatedAt = :now WHERE id = :id")
    suspend fun setHash(id: Long, sha256: String, now: Long = System.currentTimeMillis())

    /** The file is not the size recorded at scan time: store the real size and drop the hash (it is hashed again). */
    @Query("UPDATE recordings SET size = :size, sha256 = NULL, updatedAt = :now WHERE id = :id")
    suspend fun setSize(id: Long, size: Long, now: Long = System.currentTimeMillis())

    @Query("UPDATE recordings SET status = :status, lastError = :error, updatedAt = :now WHERE id = :id")
    suspend fun setStatus(id: Long, status: RecordingStatus, error: String? = null, now: Long = System.currentTimeMillis())

    @Query("UPDATE recordings SET status = 'UPLOADED', callId = :callId, lastError = NULL, updatedAt = :now WHERE id = :id")
    suspend fun markUploaded(id: Long, callId: String?, now: Long = System.currentTimeMillis())

    @Query("UPDATE recordings SET status = 'UPLOADED', updatedAt = :now WHERE sha256 IN (:hashes) AND status != 'UPLOADED'")
    suspend fun markUploadedByHash(hashes: List<String>, now: Long = System.currentTimeMillis())

    @Query("UPDATE recordings SET status = 'FAILED', attempts = attempts + 1, lastError = :error, updatedAt = :now WHERE id = :id")
    suspend fun markFailed(id: Long, error: String?, now: Long = System.currentTimeMillis())

    /** "Sync now": give files that ran out of attempts (e.g. during an older app's outage handling) a fresh start. */
    @Query("UPDATE recordings SET status = 'PENDING', attempts = 0, updatedAt = :now WHERE status = 'FAILED'")
    suspend fun resetFailed(now: Long = System.currentTimeMillis()): Int

    /** Crash/kill recovery: anything left UPLOADING goes back to PENDING. */
    @Query("UPDATE recordings SET status = 'PENDING' WHERE status = 'UPLOADING'")
    suspend fun resetStuckUploads(): Int

    @Query("UPDATE recordings SET status = 'PENDING' WHERE status = 'UPLOADING' AND source = :source")
    suspend fun resetStuckUploads(source: RecordingSource): Int

    @Query("SELECT status, COUNT(*) AS count FROM recordings GROUP BY status")
    fun observeCounts(): Flow<List<StatusCount>>

    @Query("SELECT COUNT(*) FROM recordings WHERE status IN ('PENDING','UPLOADING','FAILED') AND (:source IS NULL OR source = :source)")
    fun observePendingCount(source: RecordingSource? = null): Flow<Int>

    @Query("SELECT COUNT(*) FROM recordings WHERE status IN ('PENDING','UPLOADING','FAILED')")
    suspend fun pendingCount(): Int

    /** Files the uploader gave up on ([maxAttempts] failures): no longer tried, so not "waiting". */
    @Query("SELECT COUNT(*) FROM recordings WHERE status = 'FAILED' AND attempts >= :maxAttempts")
    suspend fun gaveUpCount(maxAttempts: Int = 5): Int

    /** The most common error among files not yet uploaded (waiting or given up), for the device health page. */
    @Query(
        """SELECT lastError FROM recordings WHERE status IN ('PENDING','FAILED') AND lastError IS NOT NULL
           GROUP BY lastError ORDER BY COUNT(*) DESC LIMIT 1""",
    )
    suspend fun topUploadError(): String?

    /** Gives every failed file a fresh set of attempts (run once per app version: a fixed app may read them now). */
    @Query("UPDATE recordings SET status = 'PENDING', attempts = 0 WHERE status = 'FAILED'")
    suspend fun retryAllFailed(): Int

    @Query("SELECT COUNT(*) FROM recordings WHERE status IN ('PENDING','UPLOADING','FAILED') AND source = :source")
    suspend fun pendingCount(source: RecordingSource): Int

    @Query("SELECT COUNT(*) FROM recordings WHERE source = :source")
    suspend fun totalCount(source: RecordingSource): Int

    /** Files the phone decided not to upload since [sinceMs], by reason (for the Health page). */
    @Query(
        """SELECT COALESCE(lastError, 'No reason recorded') AS reason, COUNT(*) AS count FROM recordings
           WHERE status = 'SKIPPED' AND updatedAt >= :sinceMs GROUP BY reason ORDER BY count DESC LIMIT 12""",
    )
    suspend fun skippedSince(sinceMs: Long): List<ReasonCount>

    /** Recordings found (any status) whose file is newer than [sinceMs]; for the heartbeat's "calls but no recordings" check. */
    @Query("SELECT COUNT(*) FROM recordings WHERE dateModified >= :sinceMs")
    suspend fun foundSince(sinceMs: Long): Int

    @Query("SELECT MAX(updatedAt) FROM recordings WHERE status = 'UPLOADED'")
    fun observeLastUploadAt(): Flow<Long?>

    @Query("SELECT * FROM recordings ORDER BY dateModified DESC")
    fun pagingAll(): PagingSource<Int, RecordingEntity>

    @Query("SELECT * FROM recordings WHERE status = :status ORDER BY dateModified DESC")
    fun pagingByStatus(status: RecordingStatus): PagingSource<Int, RecordingEntity>
}
