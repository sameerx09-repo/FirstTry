package app.firsttry.host

import org.junit.Assert.*
import org.junit.Test

class RuntimePolicyTest {
    private val origin = "https://app-123.mini.firsttry.invalid"

    @Test
    fun onlyScopedHttpsIsAllowed() {
        assertTrue(RuntimePolicy.permits("$origin/index.html", origin))
        for (url in
            listOf(
                "http://app-123.mini.firsttry.invalid/index.html",
                "https://evil.example/index.html",
                "javascript:alert(1)",
                "file:///etc/passwd",
                "$origin/%2e%2e/secret",
                "$origin/index.html?token=x",
                "https://user@app-123.mini.firsttry.invalid/index.html",
            )) assertFalse(url, RuntimePolicy.permits(url, origin))
    }

    @Test
    fun networkOnlyReachesDeclaredHttpsHosts() {
        val hosts = RuntimePolicy.validHosts(listOf("api.example.com", "abc.supabase.co"))
        assertTrue(RuntimePolicy.permitsNetwork("https://api.example.com/items?x=1", hosts))
        assertTrue(RuntimePolicy.permitsNetwork("https://abc.supabase.co:443/rest/v1/t", hosts))
        for (url in
            listOf(
                "http://api.example.com/items",
                "https://evil.example.org/items",
                "https://api.example.com.evil.net/items",
                "https://api.example.com@evil.net/items",
                "https://api.example.com:8443/items",
                "wss://api.example.com/live",
                "file:///etc/passwd",
                "not a url",
            )) assertFalse(url, RuntimePolicy.permitsNetwork(url, hosts))
        assertFalse(RuntimePolicy.permitsNetwork("https://api.example.com/", emptySet()))
    }

    @Test
    fun grantHostsAreRevalidatedOnTheDevice() {
        val hosts =
            RuntimePolicy.validHosts(
                listOf(
                    "ok.example.com",
                    "*.example.com",
                    "UPPER.example.com",
                    "10.0.0.1",
                    "localhost",
                    "db.internal",
                    "app-1.mini.firsttry.invalid",
                    "a.example.com",
                    "b.example.com",
                    "c.example.com",
                    "d.example.com",
                    "e.example.com",
                )
            )
        assertEquals(5, hosts.size)
        assertTrue("ok.example.com" in hosts)
        assertFalse(hosts.any { it.contains("*") || it.any(Char::isUpperCase) })
    }

    @Test
    fun cspOpensConnectOnlyForDeclaredHosts() {
        assertTrue(RuntimePolicy.csp(emptySet()).contains("connect-src 'none';"))
        val csp = RuntimePolicy.csp(setOf("api.example.com"))
        assertTrue(csp.contains("connect-src https://api.example.com wss://api.example.com;"))
        assertTrue(csp.contains("default-src 'none'"))
        assertTrue(csp.contains("frame-src 'none'"))
    }

    @Test
    fun pathsRejectTraversal() {
        assertTrue(RuntimePolicy.safePath("assets/main.js"))
        for (path in listOf("../escape.js", "/absolute.js", "a\\b.js", "a/../../b.js")) assertFalse(
            RuntimePolicy.safePath(path)
        )
    }

    @Test
    fun hashMatchesKnownVector() {
        assertEquals(
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            RuntimePolicy.hash(byteArrayOf()),
        )
    }
}
