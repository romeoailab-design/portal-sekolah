package id.eduos.portal

import android.content.Context
import java.net.URI

class SchoolStorage(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun getSavedSchoolUrl(): String {
        val stored = prefs.getString(KEY_ACTIVE_URL, "")?.trim().orEmpty()
        if (stored.isNotEmpty()) return stored
        val buildDefault = BuildConfig.DEFAULT_SCHOOL_URL.trim()
        return if (buildDefault.isNotEmpty()) normalizeSchoolUrl(buildDefault).orEmpty() else ""
    }

    fun saveSchoolUrl(rawUrl: String): String? {
        val normalized = normalizeSchoolUrl(rawUrl) ?: return null
        val recents = getRecentSchools().toMutableList()
        recents.removeAll { it.equals(normalized, ignoreCase = true) }
        recents.add(0, normalized)
        val trimmed = recents.take(5)

        prefs.edit()
            .putString(KEY_ACTIVE_URL, normalized)
            .putString(KEY_RECENT_URLS, trimmed.joinToString("\n"))
            .apply()
        return normalized
    }

    fun getRecentSchools(): List<String> {
        val raw = prefs.getString(KEY_RECENT_URLS, "").orEmpty()
        val parsed = raw.split("\n")
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .toMutableList()
        // Provide a quick-start example domain when list is empty so first-time testers can tap immediately
        if (parsed.isEmpty()) {
            val defaultHint = BuildConfig.DEFAULT_SCHOOL_URL.trim().ifEmpty { "https://dipowagir.sch.id" }
            normalizeSchoolUrl(defaultHint)?.let { parsed.add(it) }
        }
        return parsed
    }

    fun getFcmToken(): String {
        return prefs.getString(KEY_FCM_TOKEN, "")?.trim().orEmpty()
    }

    fun saveFcmToken(token: String) {
        val cleaned = token.trim()
        if (cleaned.isEmpty()) return
        prefs.edit().putString(KEY_FCM_TOKEN, cleaned).apply()
    }

    companion object {
        private const val PREFS_NAME = "eduos_portal_prefs"
        private const val KEY_ACTIVE_URL = "active_school_url"
        private const val KEY_RECENT_URLS = "recent_school_urls"
        private const val KEY_FCM_TOKEN = "fcm_device_token"

        fun normalizeSchoolUrl(rawInput: String, preserveQuery: Boolean = false): String? {
            val cleaned = rawInput.trim().replace(" ", "")
            if (cleaned.isEmpty()) return null

            val withScheme = when {
                cleaned.startsWith("https://", ignoreCase = true) -> cleaned
                cleaned.startsWith("http://", ignoreCase = true) -> cleaned
                else -> "https://$cleaned"
            }

            val uri = try {
                URI(withScheme)
            } catch (_: Exception) {
                return null
            }

            val scheme = uri.scheme?.lowercase().orEmpty()
            val host = uri.host?.lowercase().orEmpty()
            if (host.isEmpty() || (!host.contains('.') && host != "localhost")) {
                return null
            }
            if (scheme != "https" && !(scheme == "http" && (host == "localhost" || host == "10.0.2.2"))) {
                return null
            }

            val normalizedPath = uri.rawPath?.trimEnd('/').orEmpty()
            val portSuffix = if (uri.port != -1) ":${uri.port}" else ""
            val querySuffix = if (preserveQuery && !uri.rawQuery.isNullOrEmpty()) "?${uri.rawQuery}" else ""
            return "$scheme://$host$portSuffix$normalizedPath$querySuffix"
        }

        fun extractOrigin(url: String): String? {
            val uri = try {
                URI(url.trim())
            } catch (_: Exception) {
                return null
            }
            val scheme = uri.scheme?.lowercase() ?: return null
            val host = uri.host?.lowercase() ?: return null
            if (host.isEmpty() || (!host.contains('.') && host != "localhost")) {
                return null
            }
            val isAllowedScheme =
                scheme == "https" || (scheme == "http" && (host == "localhost" || host == "10.0.2.2"))
            if (!isAllowedScheme) {
                return null
            }
            val portSuffix = if (uri.port != -1) ":${uri.port}" else ""
            return "$scheme://$host$portSuffix"
        }
    }
}
