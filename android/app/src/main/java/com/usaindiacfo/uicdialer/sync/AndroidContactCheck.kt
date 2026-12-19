package com.usaindiacfo.uicdialer.sync

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.ContactsContract
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Business-only lookups: the phone's contacts (PhoneLookup) and the client list, checked by group (NumberLists). */
class AndroidContactCheck(
    private val context: Context,
    private val lists: NumberLists,
    /** Longest wait for the server per check: short where a person is waiting (incoming call card). */
    private val waitMs: Long = NumberLists.DEFAULT_WAIT_MS,
) : ContactCheck {
    override suspend fun isSavedContact(phone: String): Boolean? = withContext(Dispatchers.IO) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS) != PackageManager.PERMISSION_GRANTED) {
            return@withContext null
        }
        val uri = Uri.withAppendedPath(ContactsContract.PhoneLookup.CONTENT_FILTER_URI, Uri.encode(phone))
        try {
            context.contentResolver.query(uri, arrayOf(ContactsContract.PhoneLookup._ID), null, null, null)
                ?.use { it.moveToFirst() } ?: false
        } catch (e: SecurityException) {
            null
        } catch (e: IllegalArgumentException) {
            false
        }
    }

    override suspend fun isClientHash(hash: String): Boolean? =
        try {
            lists.status(hash, NumberLists.CLIENT_MAX_AGE_MS, waitMs).client
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }

    /** Only saved contacts need the client list (see PrivacyFilter.decide): fetch their groups in one go. */
    override suspend fun prefetch(phones: List<String?>) {
        val hashes = phones.filterNotNull().distinct()
            .filter { PrivacyFilter.key(it).isNotEmpty() && isSavedContact(it) != false }
            .map { PrivacyFilter.hashKey(PrivacyFilter.key(it)) }
            .distinct()
        try {
            lists.prefetch(hashes, NumberLists.CLIENT_MAX_AGE_MS)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
        }
    }
}
