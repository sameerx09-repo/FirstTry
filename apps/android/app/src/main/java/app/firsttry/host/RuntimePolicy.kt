package app.firsttry.host

import java.net.URI
import java.security.MessageDigest

object RuntimePolicy {
    fun permits(url: String, origin: String): Boolean =
        try {
            val target = URI(url)
            val expected = URI(origin)
            target.scheme == "https" &&
                target.host == expected.host &&
                target.port == expected.port &&
                target.rawUserInfo == null &&
                target.rawPath.split('/').none { it == ".." || it.contains("%", true) } &&
                target.rawQuery == null
        } catch (_: Exception) {
            false
        }

    // Backend hosts a premium mini-app may call. The server validates the same rules; this is the
    // device's own check on the signed grant, so anything odd is dropped rather than trusted.
    private val hostPattern =
        Regex("(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,24}")
    private val reservedSuffix =
        Regex("\\.(invalid|local|localhost|internal|test|example|onion|lan|home|corp)$")
    const val MAX_HOSTS = 5

    fun validHosts(raw: List<String>): Set<String> =
        raw.filter {
                it.length <= 253 && hostPattern.matches(it) && !reservedSuffix.containsMatchIn(it)
            }
            .take(MAX_HOSTS)
            .toSet()

    /** Subresource requests (fetch/XHR) to a declared host over default-port https, nothing else. */
    fun permitsNetwork(url: String, hosts: Set<String>): Boolean =
        hosts.isNotEmpty() &&
            try {
                val target = URI(url)
                target.scheme == "https" &&
                    target.host != null &&
                    target.host in hosts &&
                    target.rawUserInfo == null &&
                    (target.port == -1 || target.port == 443)
            } catch (_: Exception) {
                false
            }

    fun csp(hosts: Set<String>): String {
        val connect =
            if (hosts.isEmpty()) "'none'"
            else hosts.sorted().flatMap { listOf("https://$it", "wss://$it") }.joinToString(" ")
        return "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
            "connect-src $connect; worker-src 'none'; frame-src 'none'; object-src 'none'; " +
            "base-uri 'none'; form-action 'none'"
    }

    fun hash(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    fun safePath(path: String): Boolean =
        path.matches(Regex("[a-zA-Z0-9][a-zA-Z0-9._/-]*")) &&
            !path.contains("..") &&
            !path.contains('\\') &&
            path.split('/').size <= 5
}
