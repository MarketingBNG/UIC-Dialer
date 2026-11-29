package com.usaindiacfo.uicdialer.dialer

import com.usaindiacfo.uicdialer.data.api.DeviceConfig
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive

/** Zoho-style Lead Status and Tags on a contact: option lists, picking rules and wire encoding. */
object LeadFields {
    /** Exact Zoho Lead_Status picklist (same as the server). */
    val DEFAULT_STATUSES = listOf(
        "Not Contacted", "Attempted to Contact", "Follow-up", "Semi-Qualified Lead", "Qualified",
        "Solution Meeting", "Not Reachable", "Dead Lead", "Junk Lead", "Looking For Job",
    )
    val DEFAULT_TAGS = listOf(
        "Prospect/Hot", "Follow-up/Semi Hot", "CNR", "Call Back", "Meeting Schedule",
        "Dead", "Whatsapp", "Busy", "Not Reachable", "Semi Qualified",
    )
    const val MAX_TAGS = 30
    const val MAX_TAG_LEN = 50

    /** Server lists when sent; defaults for older servers (or before the first config fetch). */
    fun statuses(cfg: DeviceConfig?): List<String> = cfg?.leadStatuses?.takeIf { it.isNotEmpty() } ?: DEFAULT_STATUSES
    fun allowedTags(cfg: DeviceConfig?): List<String> = cfg?.allowedTags?.takeIf { it.isNotEmpty() } ?: DEFAULT_TAGS

    /** Chips to show: the allowed list, then tags already on the contact that the admin has since removed. */
    fun tagChoices(allowed: List<String>, current: List<String>): List<String> =
        allowed + current.filter { c -> allowed.none { it == c } }

    /** Tap on a tag chip. Adds up to [MAX_TAGS]; never adds blanks or over-long tags. */
    fun toggle(tags: List<String>, tag: String): List<String> = when {
        tag in tags -> tags - tag
        tag.isBlank() || tag.length > MAX_TAG_LEN || tags.size >= MAX_TAGS -> tags
        else -> tags + tag
    }

    /** Tap on a status chip: tapping the selected one clears it. */
    fun pickStatus(current: String?, tapped: String): String? = if (current == tapped) null else tapped

    fun sameTags(a: List<String>, b: List<String>) = a.toSet() == b.toSet()

    private val listSer = ListSerializer(String.serializer())

    /** Room column for the queued tags; null = not changed. */
    fun encodeTags(tags: List<String>?): String? = tags?.let { Json.encodeToString(listSer, it) }
    fun decodeTags(s: String?): List<String>? = s?.let { runCatching { Json.decodeFromString(listSer, it) }.getOrNull() }

    /** Wire value for leadStatus: omitted (null) when not changed, JSON null when cleared. */
    fun statusElement(set: Boolean, value: String?): JsonElement? = if (!set) null else value?.let { JsonPrimitive(it) } ?: JsonNull
}
