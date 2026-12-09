package com.usaindiacfo.uicdialer.sync

import android.content.Context
import android.net.Uri
import com.usaindiacfo.uicdialer.AppContainer
import com.usaindiacfo.uicdialer.compress.Compressor
import com.usaindiacfo.uicdialer.data.api.ApiClient
import com.usaindiacfo.uicdialer.data.api.ApiException
import com.usaindiacfo.uicdialer.data.api.AudioMime
import com.usaindiacfo.uicdialer.data.api.CallSource
import com.usaindiacfo.uicdialer.data.api.CreateCallRequest
import com.usaindiacfo.uicdialer.data.api.DeviceConfig
import com.usaindiacfo.uicdialer.data.api.DialVia
import com.usaindiacfo.uicdialer.data.api.Direction
import com.usaindiacfo.uicdialer.dialer.DialLogic
import com.usaindiacfo.uicdialer.dialer.DialPrefs
import com.usaindiacfo.uicdialer.data.db.RecordingEntity
import com.usaindiacfo.uicdialer.data.db.RecordingSource
import com.usaindiacfo.uicdialer.data.db.RecordingStatus
import com.usaindiacfo.uicdialer.detect.CallLogEntry
import com.usaindiacfo.uicdialer.detect.CallLogMatcher
import com.usaindiacfo.uicdialer.detect.RecorderScanner
import com.usaindiacfo.uicdialer.detect.RecordingNameParser
import com.usaindiacfo.uicdialer.detect.ScannedFile
import com.usaindiacfo.uicdialer.detect.Sim
import com.usaindiacfo.uicdialer.detect.SimInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.time.Instant
import java.util.TimeZone

/** FILE_FAILED: this file failed (attempt counted); skip it this run but keep going with the others. */
enum class UploadOutcome { DONE, FILE_FAILED, RETRY, SIGNED_OUT }

/** Scan -> match -> dedup -> (compress) -> upload. Used by all sync workers; no Android lifecycle here. */
class SyncEngine(private val context: Context, private val c: AppContainer) {
    private val dao get() = c.db.recordings()
    private val api: ApiClient get() = c.apiClient
    private val prefs = SyncPrefs(context)
    /** Calls the rep started from the app (last 24 h): those recordings are reported as via=APP. */
    private val appDials by lazy { DialPrefs(context).recentAppDials }
    private val contacts: ContactCheck by lazy { AndroidContactCheck(context, c.db.clientHashes()) }

    /** Set by a phone-wide stop (server 429, missing Contacts permission): end this run, WorkManager retries later. */
    @Volatile private var stopRun = false

    private val uploadedCount = java.util.concurrent.atomic.AtomicInteger()
    /** Files actually sent to (or already found on) the server by the last [upload] call; skips don't count. */
    val uploadedThisRun: Int get() = uploadedCount.get()

    data class ScanResult(val inserted: Int, val deferred: Boolean)
    @Volatile private var firstScanAt = Long.MAX_VALUE

    /** Finds files since [sinceMs], matches them to CallLog and stores new ones. Files still being written are deferred. */
    suspend fun scan(cfg: DeviceConfig, sinceMs: Long): ScanResult = withContext(Dispatchers.IO) {
        val now = System.currentTimeMillis()
        if (prefs.firstScanAt == 0L) prefs.firstScanAt = now
        firstScanAt = prefs.firstScanAt
        // Without the call log a recording gets no number or direction and is never matched again later (in
        // business-only mode it was skipped for good). Wait for the permission; the files are found again then.
        if (!CallLogMatcher.hasPermission(context)) return@withContext ScanResult(0, false)
        val found = RecorderScanner(context).scan(cfg.recorderFolders, sinceMs, prefs.safTreeUri, prefs.discoveredFolders, prefs.excludedFolders)
        // A recording is still being written while its call goes on, and on some phones (Samsung) the media index
        // keeps the file's first time, so it looked settled mid-call: it was sent before its call-log entry existed
        // and again with a new hash once finished (two rows, the call shown as "No recording"). Recent files wait
        // until no call is in progress; the file's own modified time counts too. The 45 s recheck picks them up.
        val canReadCalls = context.checkSelfPermission(android.Manifest.permission.READ_PHONE_STATE) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED
        val inCall = canReadCalls &&
            runCatching { context.getSystemService(android.telecom.TelecomManager::class.java)?.isInCall == true }.getOrDefault(false)
        val (fresh, ready) = found.partition { f ->
            val changed = maxOf(f.dateModified, f.path?.let { p -> runCatching { java.io.File(p).lastModified() }.getOrNull() } ?: 0L)
            now - changed < SETTLE_MS || (inCall && now - f.dateModified < IN_CALL_HOLD_MS)
        }
        var inserted = 0
        for (chunk in ready.chunked(200)) {
            val known = dao.knownUris(chunk.map { it.uri }).toHashSet()
            val new = chunk.filter { it.uri !in known }
            if (new.isEmpty()) continue
            val log = CallLogMatcher.query(context, new.minOf { it.dateModified }, new.maxOf { it.dateModified })
            val sims = SimInfo.active(context)
            val accounts = SimInfo.accountToSub(context)
            inserted += dao.insertAllIgnore(new.map { toEntity(it, log, sims, accounts, cfg, now) }).count { it != -1L }
        }
        ScanResult(inserted, fresh.isNotEmpty())
    }

    private fun toEntity(f: ScannedFile, log: List<CallLogEntry>, sims: List<Sim>, accounts: Map<String, Int>, cfg: DeviceConfig, now: Long): RecordingEntity {
        val tz = TimeZone.getDefault().getOffset(f.dateModified) / 60_000
        val parsed = RecordingNameParser.parse(f.displayName, tz)
        val match = CallLogMatcher.resolve(CallLogMatcher.bestMatch(log, f.dateModified, parsed.startedAt, parsed.phone), parsed, f.dateModified)
        val skip = PrivacyFilter.skipReason(match.phone, cfg)
        val sim = SimInfo.match(match.accountId, sims, accounts)
        return RecordingEntity(
            uri = f.uri, path = f.path, displayName = f.displayName, mimeType = f.mimeType, size = f.size,
            dateModified = f.dateModified,
            status = if (skip != null) RecordingStatus.SKIPPED else RecordingStatus.PENDING,
            lastError = skip,
            // Old recordings (from before the app was set up) are "backlog" and wait for the admin's backlog switch.
            // Anything made since this phone's first scan is a current call, however late it is found (the app was
            // stopped for days, a permission was missing): those used to be filed as backlog and never sent.
            source = if (now - f.dateModified <= LIVE_WINDOW_MS || f.dateModified >= firstScanAt) RecordingSource.LIVE else RecordingSource.BACKLOG,
            phone = match.phone, contactName = match.contactName, direction = match.direction,
            startedAt = match.startedAt, durationS = match.durationS, updatedAt = now,
            simKey = sim?.key ?: match.accountId?.takeIf { it.isNotBlank() }?.take(100),
            simSlot = sim?.slot?.takeIf { it >= 0 }, simCarrier = sim?.carrier?.take(100),
        )
    }

    /** Hashes pending files and drops the ones the server already has, 500 per check. */
    suspend fun dedup(source: RecordingSource, isStopped: () -> Boolean) = withContext(Dispatchers.IO) {
        // Keyset paging: rows leave the pending set as we go, so offsets would skip some.
        var beforeDate = Long.MAX_VALUE
        var beforeId = Long.MAX_VALUE
        while (!isStopped()) {
            val rows = dao.pendingBefore(source, beforeDate, beforeId, CHECK_BATCH)
            if (rows.isEmpty()) break
            rows.last().let { beforeDate = it.dateModified; beforeId = it.id }
            val hashes = rows.mapNotNull { r -> if (isStopped()) null else r.sha256 ?: hash(r) }
            if (hashes.isNotEmpty()) {
                val known = api.checkHashes(hashes)
                if (known.isNotEmpty()) dao.markUploadedByHash(known)
            }
            if (rows.size < CHECK_BATCH) break
        }
    }

    /** Hash and store it; files that vanished are marked SKIPPED. */
    /**
     * The file's size on disk now (-1 when Android can't tell); null (and the row SKIPPED) when the file was
     * deleted or can no longer be read.
     */
    private suspend fun sizeNow(r: RecordingEntity, uri: Uri): Long? = try {
        (context.contentResolver.openFileDescriptor(uri, "r") ?: throw FileNotFoundException()).use { it.statSize }
    } catch (e: FileNotFoundException) {
        dao.setStatus(r.id, RecordingStatus.SKIPPED, "File missing"); null
    } catch (e: SecurityException) {
        noAccess(r); null
    } catch (e: IllegalArgumentException) { // a deleted file in a picked folder is reported this way
        dao.setStatus(r.id, RecordingStatus.SKIPPED, "File missing"); null
    } catch (e: Exception) { // storage not ready: size unknown, the upload below decides
        -1L
    }

    /**
     * The phone refused to let us read the file. When the app's access as a whole is gone (the audio permission
     * was taken away, which Android does by itself for apps not opened for a while, or the picked folder's grant
     * was lost) the recording stays waiting and the run ends: marking it skipped lost every waiting recording for
     * good, even after the permission came back. When access is fine otherwise, it is this one file: skip it.
     */
    private suspend fun noAccess(r: RecordingEntity) {
        val picked = !r.uri.startsWith("content://media/") && !r.uri.startsWith("file:")
        val lost = if (picked) {
            val tree = prefs.safTreeUri?.toString()
            tree == null || runCatching { context.contentResolver.persistedUriPermissions.none { it.uri.toString() == tree && it.isReadPermission } }.getOrDefault(false)
        } else !RecorderScanner.hasAudioPermission(context)
        if (lost) {
            dao.setStatus(r.id, RecordingStatus.PENDING, "No access to recordings (check permissions in Setup)")
            stopRun = true
        } else dao.setStatus(r.id, RecordingStatus.SKIPPED, "No access")
    }

    private suspend fun hash(r: RecordingEntity): String? = try {
        Hasher.sha256(context.contentResolver, Uri.parse(r.uri)).also { dao.setHash(r.id, it) }
    } catch (e: FileNotFoundException) {
        dao.setStatus(r.id, RecordingStatus.SKIPPED, "File missing"); null
    } catch (e: SecurityException) {
        noAccess(r); null
    } catch (e: IllegalArgumentException) {
        dao.setStatus(r.id, RecordingStatus.SKIPPED, "File missing"); null
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) { // anything else used to end the whole run with this file first in line again
        dao.markFailed(r.id, e.message ?: e.javaClass.simpleName); null
    }

    /**
     * [id] stopped the run with a "server/network" failure. A file that does that [BLOCKER_SKIP_AFTER] runs in a
     * row goes last, so the files behind it upload (counted per file: two such files used to take turns blocking).
     * [fileSuspect]: the server or a proxy answered with an error (not a dropped connection, which a big file on a
     * weak signal gets while its resumed upload still moves forward). If such a file still fails in a run where
     * other files went through, the fault is its own and an attempt is counted (5 = given up). An outage never
     * counts attempts: nothing uploads then.
     */
    private suspend fun noteBlocker(id: Long, message: String?, fileSuspect: Boolean) {
        val count = synchronized(BLOCKER_LOCK) {
            val m = LinkedHashMap(prefs.blockers)
            val c = ((m.remove(id) ?: 0) + 1).coerceAtMost(1000)
            m[id] = c
            while (m.size > 20) m.remove(m.keys.first())
            prefs.blockers = m
            c
        }
        if (fileSuspect && count >= BLOCKER_SKIP_AFTER && uploadedCount.get() > 0) dao.markFailed(id, message ?: "Upload kept failing")
    }

    private fun clearBlocker(id: Long) = synchronized(BLOCKER_LOCK) {
        val m = prefs.blockers
        if (id in m) prefs.blockers = m - id
    }

    /** Uploads pending files for [source], newest first; one at a time on low-RAM phones. */
    suspend fun upload(source: RecordingSource, cfg: DeviceConfig, isStopped: () -> Boolean): UploadOutcome = withContext(Dispatchers.IO) {
        dao.resetStuckUploads(source) // one worker per source, so nothing of this source is really in flight
        // Files an older app gave up on (5 failures) were never tried again, even after an update that fixes the
        // cause. Give them a fresh set of attempts once per installed version.
        if (prefs.failedRetriedForVersion != com.usaindiacfo.uicdialer.BuildConfig.VERSION_CODE) {
            dao.retryAllFailed()
            prefs.failedRetriedForVersion = com.usaindiacfo.uicdialer.BuildConfig.VERSION_CODE
        }
        sweepUploadCache()
        val settingsKnown = runCatching { c.deviceConfigRepository.settingsKnown() }.getOrDefault(false)
        val parallel = if (c.isLowRamDevice) 1 else cfg.maxParallelUploads.coerceIn(1, 4)
        val tried = HashSet<Long>()
        var outcome = UploadOutcome.DONE
        stopRun = false
        uploadedCount.set(0)
        // A file that stopped the last few runs goes last, so it no longer blocks everything behind it.
        val deferred = ArrayDeque(prefs.blockers.filterValues { it >= BLOCKER_SKIP_AFTER }.keys)
        tried += deferred
        while (!isStopped() && !stopRun) {
            var batch = dao.nextPending(source, parallel + tried.size).filter { it.id !in tried }.take(parallel)
            while (batch.isEmpty() && deferred.isNotEmpty()) {
                val id = deferred.removeFirst()
                tried -= id
                batch = dao.nextPending(source, 1 + tried.size).filter { it.id == id }
            }
            if (batch.isEmpty()) break
            val results = coroutineScope { batch.map { async { uploadOne(it, cfg, settingsKnown) } }.awaitAll() }
            batch.zip(results).forEach { (r, res) -> if (res != UploadOutcome.DONE) tried += r.id }
            if (UploadOutcome.SIGNED_OUT in results) return@withContext UploadOutcome.SIGNED_OUT
            // One bad file (FILE_FAILED) no longer turns the whole run into a retry: that grew the backoff for hours.
            if (UploadOutcome.RETRY in results) outcome = UploadOutcome.RETRY
        }
        if (outcome == UploadOutcome.DONE && !isStopped()) prefs.lastSyncAt = System.currentTimeMillis()
        outcome
    }

    private suspend fun uploadOne(r: RecordingEntity, cfg: DeviceConfig, settingsKnown: Boolean): UploadOutcome {
        // Decided at upload time so client-list and contact changes apply to recordings found earlier.
        when (val d = PrivacyFilter.decide(r.phone, cfg, contacts, settingsKnown)) {
            is PrivacyDecision.Skip -> { dao.setStatus(r.id, RecordingStatus.SKIPPED, d.reason); return UploadOutcome.DONE }
            is PrivacyDecision.Hold -> {
                dao.setStatus(r.id, RecordingStatus.PENDING, d.reason)
                // A missing Contacts permission holds every saved-contact call, so end the run. A missing client
                // list only holds this call; others (unknown numbers) still upload, and the list is re-fetched on
                // the next run (DeviceConfigRepository.refreshIfStale).
                if (d.reason != PrivacyFilter.NEED_CLIENT_LIST) stopRun = true
                return UploadOutcome.RETRY
            }
            PrivacyDecision.Upload -> Unit
        }
        // No hash: the file was skipped (missing, no access) or failed to read (attempt counted). FILE_FAILED keeps a
        // failed one out of the rest of this run instead of burning all its attempts in a few seconds.
        val uri = Uri.parse(r.uri)
        // Check the file is still there before registering the call, or a deleted recording leaves an empty
        // "waiting for upload" call on the server.
        val onDisk = sizeNow(r, uri) ?: return UploadOutcome.DONE
        // The size stored at scan time (from Android's media index) can be wrong or out of date. Sending it as the
        // upload's length failed every time ("expected 17449 bytes but received 24576"), so use the real size, and
        // hash again because a stored hash may be of the shorter file.
        val resized = onDisk > 0 && onDisk != r.size
        val size = if (resized) onDisk.also { dao.setSize(r.id, it) } else r.size
        val sha = (if (resized) null else r.sha256) ?: hash(r) ?: return UploadOutcome.FILE_FAILED
        val mime = AudioMime.normalize(r.mimeType, r.displayName)
        val dir = File(context.cacheDir, "upload").apply { mkdirs() }
        val tmp = dir.resolve("${r.id}.m4a")
        val tmpSha = dir.resolve("${r.id}.sha") // written only once tmp is complete, so its presence means "reusable"
        var keepTmp = false // a retry is coming: keep the compressed copy so it isn't re-encoded and can resume
        dao.setStatus(r.id, RecordingStatus.UPLOADING)
        return try {
            val created = api.createCall(
                CreateCallRequest(
                    originalSha256 = sha,
                    phoneNumber = r.phone?.take(40),
                    contactName = r.contactName?.take(200),
                    direction = r.direction,
                    startedAt = Instant.ofEpochMilli(r.startedAt ?: r.dateModified).toString(),
                    durationS = r.durationS?.coerceIn(0, 24 * 3600),
                    originalName = r.displayName.take(255),
                    source = if (r.source == RecordingSource.LIVE) CallSource.LIVE else CallSource.BACKLOG,
                    simKey = r.simKey, simSlot = r.simSlot, simCarrier = r.simCarrier,
                    via = if (r.direction == Direction.OUTGOING && DialLogic.isAppDial(appDials, r.phone, r.startedAt ?: r.dateModified)) DialVia.APP else null,
                ),
            )
            if (!created.alreadyUploaded) {
                val reused = tmp.exists() && tmpSha.exists()
                if (!reused) { tmp.delete(); tmpSha.delete() } // leftovers of an interrupted encode
                val compressed = reused || (
                    (cfg.compressAudio || mime == null) &&
                        (mime == null || Compressor.worthCompressing(size, r.durationS)) &&
                        Compressor(context).compress(uri, tmp) && tmp.length() < size
                    ).also { ok -> if (ok) tmpSha.writeText(Hasher.sha256(tmp)) }
                when {
                    compressed -> sendResumable(created.callId, tmpSha.readText(), tmp.length()) { off ->
                        ApiClient.fileBody(tmp, Compressor.OUTPUT_MIME, off)
                    }
                    mime != null -> sendResumable(created.callId, sha, size) { off ->
                        ApiClient.contentUriBody(context.contentResolver, uri, mime, size, off)
                    }
                    else -> { dao.setStatus(r.id, RecordingStatus.SKIPPED, "Unsupported audio format"); return UploadOutcome.DONE }
                }
            }
            dao.markUploaded(r.id, created.callId)
            clearBlocker(r.id)
            uploadedCount.incrementAndGet()
            UploadOutcome.DONE
        } catch (e: ApiException) {
            when {
                e.isAuth -> { dao.setStatus(r.id, RecordingStatus.PENDING, e.message); UploadOutcome.SIGNED_OUT }
                e.code == 413 || e.code == 415 -> { dao.setStatus(r.id, RecordingStatus.SKIPPED, e.message); UploadOutcome.DONE }
                // Server down, redeploying, rate-limited, or a proxy error page: not this file's fault. Keep it
                // pending without burning an attempt (5 burns = FAILED for good), and end the run so the other
                // files don't each wait out the same failure; WorkManager backs off and retries.
                e.isTransient -> { keepTmp = true; dao.setStatus(r.id, RecordingStatus.PENDING, e.message); noteBlocker(r.id, e.message, fileSuspect = true); stopRun = true; UploadOutcome.RETRY }
                // Resume offset out of step (e.g. two runs raced): the next run asks the server again.
                e.code == 409 -> { keepTmp = true; dao.setStatus(r.id, RecordingStatus.PENDING, e.message); UploadOutcome.RETRY }
                else -> { dao.markFailed(r.id, e.message); UploadOutcome.FILE_FAILED }
            }
        } catch (e: FileNotFoundException) {
            dao.setStatus(r.id, RecordingStatus.SKIPPED, "File missing"); UploadOutcome.DONE
        } catch (e: SecurityException) {
            noAccess(r); UploadOutcome.RETRY
        } catch (e: IOException) {
            if (e.cause is SecurityException) { noAccess(r); UploadOutcome.RETRY }
            // Network trouble: don't burn an attempt, and stop the run (the next file would hit the same timeout);
            // WorkManager backs off and retries.
            else if (isNetworkError(e)) { keepTmp = true; dao.setStatus(r.id, RecordingStatus.PENDING, e.message); noteBlocker(r.id, e.message, fileSuspect = false); stopRun = true; UploadOutcome.RETRY }
            // Anything else (unreadable or corrupt file, encoder error) is this file's problem. Treating it as network
            // trouble kept one bad file pending forever and ended every run before the others were tried.
            else { dao.markFailed(r.id, e.message ?: e.javaClass.simpleName); UploadOutcome.FILE_FAILED }
        } catch (e: CancellationException) {
            keepTmp = true
            withContext(NonCancellable) { dao.setStatus(r.id, RecordingStatus.PENDING, null) }
            throw e
        } catch (e: Exception) {
            dao.markFailed(r.id, e.message ?: e.javaClass.simpleName); UploadOutcome.FILE_FAILED
        } finally {
            if (!keepTmp) { tmp.delete(); tmpSha.delete() }
        }
    }

    /**
     * Sends a file the server can resume: asks how many bytes an earlier, interrupted attempt delivered and sends
     * only the rest. Small files and servers without resume support get a plain one-shot upload.
     */
    private suspend fun sendResumable(callId: String, sha: String, total: Long, bodyFrom: (Long) -> okhttp3.RequestBody) {
        if (total < RESUME_MIN_BYTES) { api.uploadAudio(callId, bodyFrom(0), sha); return }
        val offset = try {
            val p = api.uploadProgress(callId, sha)
            if (p.complete) return
            p.received.coerceIn(0, total)
        } catch (e: ApiException) {
            if (e.code == 404 && e.fromServer) -1L else throw e // 404: server predates resumable uploads
        }
        if (offset < 0) { api.uploadAudio(callId, bodyFrom(0), sha); return }
        val res = api.uploadAudio(callId, bodyFrom(offset), sha, offset, total)
        if (!res.complete) throw IOException("Upload stopped at ${res.received ?: 0} of $total bytes")
    }

    /** Compressed copies kept for a retry that never came (row skipped or removed): drop after 3 days. */
    private fun sweepUploadCache() {
        val cutoff = System.currentTimeMillis() - 3 * 24 * 3600_000L
        File(context.cacheDir, "upload").listFiles()?.forEach { if (it.lastModified() < cutoff) it.delete() }
    }

    companion object {
        /** Runs in a row one file may stop before it is moved to the back of the queue. */
        const val BLOCKER_SKIP_AFTER = 3
        private val BLOCKER_LOCK = Any()

        /** Below this a dropped upload is cheap to repeat, so skip the extra progress request. */
        const val RESUME_MIN_BYTES = 256 * 1024L

        /** Files modified this recently may still be recording. */
        const val SETTLE_MS = 30_000L
        /** While a call is in progress, files changed this recently wait for it to end. */
        const val IN_CALL_HOLD_MS = 2 * 60 * 60_000L
        /** Files newer than this are LIVE, older BACKLOG. */
        const val LIVE_WINDOW_MS = 48 * 3600_000L
        const val CHECK_BATCH = 500
    }
}

/** OkHttp's error for a request body longer than its declared length. */
internal fun isSizeMismatch(message: String?): Boolean =
    message != null && Regex("^expected [0-9]+ bytes but received [0-9]+").containsMatchIn(message)

/** True for connection-level failures (no network, timeout, TLS, dropped connection), not for file read errors. */
internal fun isNetworkError(e: Throwable): Boolean {
    var t: Throwable? = e
    while (t != null) {
        // The file is not the size we said we would send: this file's problem. Counted as network trouble it was
        // retried first on every run and ended the run each time, so nothing behind it ever uploaded.
        if (t is java.net.ProtocolException && isSizeMismatch(t.message)) return false
        if (t is java.net.SocketException || t is java.net.SocketTimeoutException || t is java.net.UnknownHostException ||
            t is java.net.ConnectException || t is java.net.NoRouteToHostException || t is javax.net.ssl.SSLException ||
            t is java.net.ProtocolException || t is java.io.InterruptedIOException ||
            t.javaClass.name.startsWith("okhttp3.") || t.javaClass.name == "okhttp3.internal.http2.StreamResetException"
        ) return true
        t = t.cause
    }
    return false
}
