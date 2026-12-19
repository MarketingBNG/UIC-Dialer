package com.usaindiacfo.uicdialer.data.db

import androidx.room.Dao
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query

/**
 * One group of the client / do-not-call lists (POST /v1/device/number-lookup): every listed number whose hash starts
 * with [prefix]. The phone keeps only the groups of numbers it has actually checked, never the whole lists.
 * [client] / [dnc]: full sha256 hashes, comma-separated (empty when none).
 */
@Entity(tableName = "number_buckets")
data class NumberBucketEntity(
    @PrimaryKey val prefix: String,
    val client: String,
    val dnc: String,
    val fetchedAt: Long,
)

@Dao
interface NumberBucketDao {
    @Query("SELECT * FROM number_buckets WHERE prefix IN (:prefixes)")
    suspend fun get(prefixes: List<String>): List<NumberBucketEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun putAll(rows: List<NumberBucketEntity>)

    /** Forget one group (e.g. right after marking a number do-not-call), so the next check asks the server. */
    @Query("DELETE FROM number_buckets WHERE prefix = :prefix")
    suspend fun forget(prefix: String)

    @Query("DELETE FROM number_buckets")
    suspend fun clear()
}
