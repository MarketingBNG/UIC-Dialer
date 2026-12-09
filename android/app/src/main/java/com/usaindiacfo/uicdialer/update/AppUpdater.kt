package com.usaindiacfo.uicdialer.update

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.usaindiacfo.uicdialer.BuildConfig
import com.usaindiacfo.uicdialer.data.api.ApiClient
import com.usaindiacfo.uicdialer.data.api.LatestApp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.security.MessageDigest

/** In-app updater: GET /v1/app/latest -> download /v1/app/download (auth) -> verify sha256 -> package installer. */
class AppUpdater(private val context: Context, private val api: ApiClient) {
    private val dir get() = File(context.cacheDir, UPDATE_DIR).apply { mkdirs() }

    /** The newer published build, or null when up to date / nothing published. Throws IOException. */
    suspend fun check(): LatestApp? {
        withContext(Dispatchers.IO) { // drop APKs that are already installed
            dir.listFiles()?.filter { f ->
                APK_RE.matchEntire(f.name)?.groupValues?.get(1)?.toIntOrNull()?.let { it <= BuildConfig.VERSION_CODE } == true
            }?.forEach { it.delete() }
        }
        val latest = api.latestApp()
        val newer = latest.takeIf { isNewer(it, BuildConfig.VERSION_CODE) }
        UpdateStatus.setRequired(context, isRequired(newer, BuildConfig.VERSION_CODE))
        return newer
    }

    /** Downloads and verifies the APK; throws IOException on network error or hash mismatch. */
    suspend fun download(latest: LatestApp): File = withContext(Dispatchers.IO) {
        val expected = requireNotNull(latest.sha256).lowercase()
        // Already downloaded and intact: keep it. Downloading again deleted the file an open installer screen was reading.
        val ready = File(dir, "uic-recorder-${latest.versionCode}.apk")
        if (ready.exists() && sha256(ready) == expected) return@withContext ready
        dir.listFiles()?.forEach { it.delete() }
        val tmp = File(dir, "download.tmp")
        api.downloadApk(tmp)
        val got = sha256(tmp)
        // The server always sends its newest build. A version published after [latest] was read (the banner keeps it
        // for as long as the screen is open) used to fail here as "corrupted" on every tap. Accept the newer build.
        val code = if (got == expected) latest.versionCode else runCatching { api.latestApp() }.getOrNull()
            ?.takeIf { isNewer(it, BuildConfig.VERSION_CODE) && it.sha256?.lowercase() == got }?.versionCode
        if (code == null) {
            tmp.delete()
            throw IOException("Update file is corrupted (checksum mismatch). Try again.")
        }
        // A wrong file published by mistake (another app, an older build, a build signed with another key) used
        // to be offered on every phone and then fail inside Android's installer, again on every check.
        wrongApk(tmp)?.let { why ->
            tmp.delete()
            throw IOException("The published update cannot be installed on this phone ($why). Tell the admin.")
        }
        val apk = File(dir, "uic-recorder-$code.apk")
        if (!tmp.renameTo(apk)) throw IOException("Could not save update")
        apk
    }

    /** Why Android would refuse [file] as an update of this app, or null (also null when the phone cannot tell). */
    @Suppress("DEPRECATION")
    private fun wrongApk(file: File): String? = runCatching {
        val pm = context.packageManager
        val flags = if (Build.VERSION.SDK_INT >= 28) android.content.pm.PackageManager.GET_SIGNING_CERTIFICATES else android.content.pm.PackageManager.GET_SIGNATURES
        val theirs = pm.getPackageArchiveInfo(file.path, flags) ?: return@runCatching null
        val code = if (Build.VERSION.SDK_INT >= 28) theirs.longVersionCode else theirs.versionCode.toLong()
        val ours = pm.getPackageInfo(context.packageName, flags)
        fun signers(p: android.content.pm.PackageInfo): Set<String> =
            (if (Build.VERSION.SDK_INT >= 28) p.signingInfo?.apkContentsSigners else p.signatures)
                ?.map { it.toCharsString() }?.toSet().orEmpty()
        wrongApkReason(context.packageName, BuildConfig.VERSION_CODE.toLong(), theirs.packageName, code, signers(ours), signers(theirs))
    }.getOrNull()

    /** On Android 8+ the user must allow this app to install packages once. */
    fun canInstall(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.packageManager.canRequestPackageInstalls()

    /** Opens "Install unknown apps" for this app. */
    fun openInstallPermissionSettings(activity: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            activity.startActivity(
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
            )
        }
    }

    /** How [install] handed the update to Android. */
    enum class InstallRoute { SESSION, INSTALLER_SCREEN }

    /** Hands the verified APK to the system package installer. */
    fun install(activity: Context, apk: File): InstallRoute {
        // Android 12+: install through our own session first (Android's Install prompt; see installSession).
        // Once Android refused or ignored a session for this version (Samsung "INSTALL_FAILED_VERIFICATION_FAILURE",
        // or no answer at all), every later tap goes to Android's installer screen, which some phones allow when
        // they block sessions: the same session used to be tried again on every tap and failed the same way.
        val code = versionCodeOf(apk) ?: 0
        if (Build.VERSION.SDK_INT >= 31 && !useInstallerScreen(code, UpdateStatus.sessionFailed(context))) {
            val session = runCatching { AutoUpdate.installSession(context, apk, silent = false) }
            if (session.isSuccess) { UpdateStatus.log(context, "Install tapped: asked Android to install"); return InstallRoute.SESSION }
            UpdateStatus.setSessionFailed(context, code)
            UpdateStatus.log(context, "Install tapped: session failed (${session.exceptionOrNull()?.message}); opening the installer screen")
        } else UpdateStatus.log(context, "Install tapped: opening the installer screen")
        val uri = FileProvider.getUriForFile(context, authority(context), apk)
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            activity.startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            throw IOException("No package installer available", e)
        }
        return InstallRoute.INSTALLER_SCREEN
    }

    /** The public download page, for installing from the browser when the app cannot install its own update. */
    fun openDownloadPage(activity: Context) {
        UpdateStatus.log(context, "Opened the download page in the browser")
        activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(downloadPageUrl(BuildConfig.API_URL))).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    companion object {
        const val UPDATE_DIR = "updates"
        private val APK_RE = Regex("""uic-recorder-(\d+)\.apk""")
        fun authority(context: Context) = "${context.packageName}.updates"

        /** A session install of [code] was refused or ignored before ([sessionFailedCode]): use the installer screen. */
        fun useInstallerScreen(code: Int, sessionFailedCode: Int): Boolean = code > 0 && code == sessionFailedCode

        /** "https://host/download" from the API address. */
        fun downloadPageUrl(apiUrl: String): String = apiUrl.trimEnd('/') + "/download"

        /** Android gave no answer at all to a session started at [startedAt] (last answer at [answeredAt]) by [now]. */
        fun sessionUnanswered(startedAt: Long, answeredAt: Long, now: Long, waitMs: Long = SESSION_WAIT_MS): Boolean =
            answeredAt < startedAt && now - startedAt >= waitMs

        /** How long Android gets to answer an install it was handed (with a prompt, or a refusal). */
        const val SESSION_WAIT_MS = 60_000L

        /** The version code in a downloaded update's file name, or null. */
        fun versionCodeOf(apk: File): Int? = APK_RE.matchEntire(apk.name)?.groupValues?.get(1)?.toIntOrNull()

        /** A published build newer than [current] that can be verified. */
        fun isNewer(latest: LatestApp, current: Int): Boolean =
            latest.available && (latest.versionCode ?: 0) > current && !latest.sha256.isNullOrBlank()

        /** The server says this phone must update, and there is a newer build to install. */
        fun isRequired(latest: LatestApp?, current: Int): Boolean = latest != null && latest.required && isNewer(latest, current)

        /** Pure part of the update-file check. Empty signer sets mean the phone could not read them: not judged. */
        fun wrongApkReason(ourPackage: String, ourCode: Long, theirPackage: String?, theirCode: Long, ourSigners: Set<String>, theirSigners: Set<String>): String? = when {
            theirPackage != null && theirPackage != ourPackage -> "it is a different app"
            theirCode in 1..ourCode -> "it is not newer than the installed version"
            ourSigners.isNotEmpty() && theirSigners.isNotEmpty() && ourSigners.intersect(theirSigners).isEmpty() -> "it is signed with a different key"
            else -> null
        }

        fun sha256(file: File): String {
            val md = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    md.update(buf, 0, n)
                }
            }
            return md.digest().joinToString("") { "%02x".format(it) }
        }
    }
}
