package com.usaindiacfo.uicdialer.sync

import com.usaindiacfo.uicdialer.data.api.DeviceConfig
import java.security.MessageDigest

/** What the phone needs to know about a number for business-only mode (Android-backed; fakes in tests). */
interface ContactCheck {
    /** True if saved in the phone's contacts, false if not, null if the Contacts permission is missing. */
    suspend fun isSavedContact(phone: String): Boolean?

    /**
     * True / false if [hash] (see [PrivacyFilter.hashKey]) is / isn't on the server's client list; null when that
     * can't be known now (offline and the number's group was never fetched).
     */
    suspend fun isClientHash(hash: String): Boolean?

    /** Fetch what [phones] will need in one go before deciding many of them (optional). */
    suspend fun prefetch(phones: List<String?>) {}
}

sealed interface PrivacyDecision {
    data object Upload : PrivacyDecision
    /** Never upload; the reason is shown in the app. */
    data class Skip(val reason: String) : PrivacyDecision
    /** Can't decide yet (permission missing); keep the recording pending and try later. */
    data class Hold(val reason: String) : PrivacyDecision
}

/** Client-side privacy rules from device config. */
object PrivacyFilter {
    const val EXCLUDED = "Excluded number"
    const val PERSONAL = "Personal contact (business-only mode)"
    const val NEED_CONTACTS = "Waiting for Contacts permission (business-only mode)"
    const val NEED_CLIENT_LIST = "Waiting for the client list (business-only mode)"
    const val NEED_SETTINGS = "Waiting for this phone's settings from the server"
    const val HIDDEN = "Hidden or unknown number (business-only mode)"

    /** Digits only; numbers with 10+ digits compare on their last 10 so "+91 98765 43210" == "098765-43210". */
    fun key(number: String): String {
        val d = number.filter(Char::isDigit)
        return if (d.length >= 10) d.takeLast(10) else d
    }

    /** Lowercase sha256 hex of [key]; same as the server's hashKey() (shared test vector). */
    fun hashKey(key: String): String =
        MessageDigest.getInstance("SHA-256").digest(key.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    fun isExcluded(phone: String?, excluded: List<String>): Boolean {
        if (phone.isNullOrBlank() || excluded.isEmpty()) return false
        val k = key(phone)
        return k.isNotEmpty() && excluded.any { key(it) == k }
    }

    /** Per-user excluded numbers only (safe to decide once, at scan time). Null = no reason to skip. */
    fun skipReason(phone: String?, cfg: DeviceConfig): String? =
        if (isExcluded(phone, cfg.excludedNumbers)) EXCLUDED else null

    /**
     * Full decision, made right before upload so client-list changes apply:
     * - excluded numbers never upload;
     * - business-only mode skips numbers saved as phone contacts unless they are on the client list;
     *   hidden / blank numbers are skipped (they can't be shown to be business calls);
 *   numbers not in contacts (new leads) upload.
     */
    /**
     * [settingsKnown] false: this rep's settings have not been downloaded yet (new install, or just signed in after
     * someone else). Their excluded numbers are not on the phone then, so nothing may upload: calls to numbers the
     * admin excluded for this rep used to be sent in that window.
     */
    suspend fun decide(phone: String?, cfg: DeviceConfig, contacts: ContactCheck, settingsKnown: Boolean = true): PrivacyDecision {
        if (!settingsKnown) return PrivacyDecision.Hold(NEED_SETTINGS)
        skipReason(phone, cfg)?.let { return PrivacyDecision.Skip(it) }
        if (!cfg.businessOnly) return PrivacyDecision.Upload
        val k = phone?.let(::key).orEmpty()
        if (k.isEmpty()) return PrivacyDecision.Skip(HIDDEN)
        // Phone contacts first (on the phone): numbers that aren't saved contacts upload without asking the server.
        val saved = contacts.isSavedContact(phone!!)
        if (saved == false) return PrivacyDecision.Upload
        val client = contacts.isClientHash(hashKey(k))
        if (client == true) return PrivacyDecision.Upload
        if (saved == null) return PrivacyDecision.Hold(NEED_CONTACTS)
        // Skipping is final, so never skip a saved contact while the client list can't be checked.
        return if (client == false) PrivacyDecision.Skip(PERSONAL) else PrivacyDecision.Hold(NEED_CLIENT_LIST)
    }
}
