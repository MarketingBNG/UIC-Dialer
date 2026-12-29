package com.usaindiacfo.uicdialer.ui.calls

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.usaindiacfo.uicdialer.AppContainer
import com.usaindiacfo.uicdialer.data.api.CallDetail
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import java.io.IOException

private const val AI_POLLS = 120
private const val AI_POLL_MS = 5_000L

private fun com.usaindiacfo.uicdialer.data.api.CallAi?.working() = this != null && (summaryWorking || scoreWorking)

/** startMs is null when the provider gave no timing; en is the English line once translated. */
data class Segment(val startMs: Long?, val speaker: String?, val text: String, val en: String? = null) {
    fun textIn(english: Boolean): String = if (english) en ?: text else text
}

enum class TranscriptLanguage { ENGLISH, ORIGINAL }

data class CallDetailState(
    val loading: Boolean = true,
    val call: CallDetail? = null,
    val segments: List<Segment> = emptyList(),
    val error: String? = null,
    val deleting: Boolean = false,
    val deleted: Boolean = false,
    /** null until the user picks; then the default follows whether an English version exists. */
    val chosenLanguage: TranscriptLanguage? = null,
    /** AI on click: a click being sent, and why a summary / score can't be made (no talk, no recording...). */
    /** Which tap is being sent: false = summary, true = score; null when none. */
    val asking: Boolean? = null,
    val aiNote: String? = null,
    /** Which button [aiNote] belongs to (false = summary, true = score). */
    val aiNoteScore: Boolean = false,
) {
    val hasEnglish: Boolean get() = !call?.transcript?.textEn.isNullOrBlank()
    /** English / Original is offered only when they differ. */
    val twoLanguages: Boolean get() = hasEnglish && call?.transcript?.sameInEnglish != true
    val translationPending: Boolean get() = call?.translationPending == true || call?.transcript?.translationPending == true
    val language: TranscriptLanguage
        get() = if (!hasEnglish) TranscriptLanguage.ORIGINAL else chosenLanguage ?: TranscriptLanguage.ENGLISH
    val showsEnglish: Boolean get() = language == TranscriptLanguage.ENGLISH

    /** Whole transcript in the selected language, used for the plain view, copy and share. */
    val transcriptText: String?
        get() {
            val t = call?.transcript ?: return null
            return if (showsEnglish) t.textEn else t.text
        }
}

class CallDetailViewModel(private val c: AppContainer, private val id: String) : ViewModel() {
    val user = c.authRepository.currentUser
    val audioUrl: String get() = c.apiClient.audioUrl(id)

    private val _state = MutableStateFlow(CallDetailState())
    val state: StateFlow<CallDetailState> = _state.asStateFlow()

    init { load() }

    fun load() = viewModelScope.launch {
        _state.update { it.copy(loading = true, error = null) }
        try {
            val call = c.apiClient.call(id)
            val segs = withContext(Dispatchers.Default) { parseSegments(call.transcript?.segments) }
            _state.update { it.copy(loading = false, call = call, segments = segs) }
            if (call.ai.working()) watchAi()
        } catch (e: IOException) {
            _state.update { it.copy(loading = false, error = e.message ?: "Could not load call") }
        }
    }

    /** "Summarise" / "Score this call": the server runs the AI once and saves it; the screen re-reads until it shows. */
    fun askAi(score: Boolean) {
        if (_state.value.asking != null) return
        viewModelScope.launch {
            _state.update { it.copy(asking = score, aiNote = null, aiNoteScore = score) }
            try {
                val r = c.apiClient.requestAi(id, score)
                _state.update { it.copy(asking = null, aiNote = r.reason.takeIf { r.state == "unavailable" }) }
                reload()
                watchAi()
            } catch (e: IOException) {
                _state.update { it.copy(asking = null, aiNote = e.message ?: "Couldn't ask. Try again.") }
            }
        }
    }

    /** "Transcribe" on an older call held for a tap: starts it ahead of the queue; the screen re-reads until done. */
    fun transcribe() {
        if (_state.value.asking != null) return
        viewModelScope.launch {
            _state.update { it.copy(asking = false, aiNote = null, aiNoteScore = false) }
            try {
                val r = c.apiClient.requestTranscript(id)
                _state.update { it.copy(asking = null, aiNote = r.reason.takeIf { r.state == "unavailable" }) }
                reload()
                watchTranscript()
            } catch (e: IOException) {
                _state.update { it.copy(asking = null, aiNote = e.message ?: "Couldn't ask. Try again.") }
            }
        }
    }

    /** Re-reads the call every few seconds until its transcript is there (up to ~10 minutes). */
    private fun watchTranscript() {
        if (watching?.isActive == true) return
        watching = viewModelScope.launch {
            repeat(AI_POLLS) {
                kotlinx.coroutines.delay(AI_POLL_MS)
                reload()
                if (_state.value.call?.transcript != null && !_state.value.call?.ai.working()) return@launch
            }
        }
    }

    private var watching: kotlinx.coroutines.Job? = null

    /** While a clicked summary / score is on its way, re-reads the call every few seconds (stops after ~10 minutes). */
    private fun watchAi() {
        if (watching?.isActive == true) return
        watching = viewModelScope.launch {
            repeat(AI_POLLS) {
                kotlinx.coroutines.delay(AI_POLL_MS)
                if (!reload()) return@launch
            }
        }
    }

    /** Quiet refresh (no spinner). True while a clicked summary / score is still on its way. */
    private suspend fun reload(): Boolean = try {
        val call = c.apiClient.call(id)
        val segs = withContext(Dispatchers.Default) { parseSegments(call.transcript?.segments) }
        _state.update { it.copy(call = call, segments = segs) }
        call.ai.working()
    } catch (e: IOException) {
        true
    }

    fun selectLanguage(lang: TranscriptLanguage) = _state.update { it.copy(chosenLanguage = lang) }

    fun delete() = viewModelScope.launch {
        _state.update { it.copy(deleting = true, error = null) }
        try {
            c.apiClient.deleteCall(id)
            c.db.cachedCalls().delete(id)
            DeletedCalls.ids.update { it + id }
            _state.update { it.copy(deleting = false, deleted = true) }
        } catch (e: IOException) {
            _state.update { it.copy(deleting = false, error = e.message ?: "Delete failed") }
        }
    }
}

/** Provider-specific segments; accepts {start|startMs|start_ms|from, text, speaker?} with seconds or ms. */
internal fun parseSegments(json: JsonElement?): List<Segment> {
    val arr = json as? JsonArray ?: (json as? JsonObject)?.get("segments") as? JsonArray ?: return emptyList()
    return arr.mapNotNull { el ->
        val o = el as? JsonObject ?: return@mapNotNull null
        fun num(k: String) = (o[k] as? JsonPrimitive)?.doubleOrNull
        fun str(k: String) = (o[k] as? JsonPrimitive)?.takeIf { it.isString }?.content
        val text = str("text")?.trim()?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
        val ms = (num("startMs") ?: num("start_ms"))?.toLong()
            ?: (num("start") ?: num("from"))?.let { (it * 1000).toLong() }
        Segment(ms, str("speaker") ?: (o["speaker"] as? JsonPrimitive)?.content, text, str("en")?.trim()?.takeIf { it.isNotEmpty() })
    }
}
