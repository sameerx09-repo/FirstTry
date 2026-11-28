package app.firsttry.host

import android.content.Intent
import android.net.Uri
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

/**
 * Premium network allowlist in the real runtime: a mini-app may reach exactly the hosts in its signed
 * grant, and nothing else. Needs the emulator to have internet access (example.com is the allowed host).
 */
class NetworkAllowlistTest {
    @get:Rule val rule = createAndroidComposeRule<MainActivity>()

    private fun findWeb(view: View): WebView? {
        if (view is WebView) return view
        if (view is ViewGroup)
            for (i in 0 until view.childCount) {
                val found = findWeb(view.getChildAt(i))
                if (found != null) return found
            }
        return null
    }

    private fun evaluate(script: String): String {
        val value = AtomicReference<String>("")
        val latch = CountDownLatch(1)
        rule.runOnUiThread {
            val web = findWeb(rule.activity.window.decorView)
            if (web == null) latch.countDown()
            else
                web.evaluateJavascript(script) {
                    value.set(it)
                    latch.countDown()
                }
        }
        latch.await(5, TimeUnit.SECONDS)
        return value.get()
    }

    private fun bundle(slug: String, domains: List<String>, js: String): String {
        val manifest =
            JSONObject()
                .put("id", slug)
                .put("name", "Network Probe")
                .put("description", "Checks which hosts the runtime lets through")
                .put("version", "1.0.0")
                .put("runtime", "webview-v1")
                .put("entry", "index.html")
                .put("category", "utility")
                .put("estimatedDurationSeconds", 30)
                .put("ageRating", "general")
                .put("capabilities", JSONArray())
                .put("network", JSONObject().put("allowedDomains", JSONArray(domains)))
                .put("assets", JSONObject())
        val out = java.io.ByteArrayOutputStream()
        java.util.zip.ZipOutputStream(out).use { zip ->
            for ((name, value) in
                mapOf(
                    "manifest.json" to manifest.toString(),
                    "index.html" to
                        "<!doctype html><title>Net</title><h1 id=\"t\">probing</h1><script src=\"app.js\"></script>",
                    "app.js" to js,
                )) {
                zip.putNextEntry(java.util.zip.ZipEntry(name))
                zip.write(value.toByteArray())
                zip.closeEntry()
            }
        }
        return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }

    private fun signInAsDeveloper() {
        if (rule.onAllNodesWithText("I'm 18+ · Start exploring").fetchSemanticsNodes().isNotEmpty())
            rule.onNodeWithText("I'm 18+ · Start exploring").performClick()
        rule.waitUntil(30000) { rule.onAllNodes(hasSetTextAction()).fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithText("Profile", useUnmergedTree = true).performClick()
        rule.onNodeWithText("Sign in").performClick()
        rule.onNode(hasText("Email") and hasSetTextAction()).performTextInput("developer@firsttry.local")
        rule.onNode(hasText("Password") and hasSetTextAction()).performTextInput("FirstTry-local-2026!")
        rule.onAllNodes(hasText("Sign in") and hasClickAction()).onLast().performClick()
        rule.waitUntil(15000) {
            rule.onAllNodesWithText("FirstTry Studio", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
    }

    /** Uploads [js] as a dev build with [domains], opens it, and returns the probe's result line. */
    private fun probe(domains: List<String>, js: String): String {
        signInAsDeveloper()
        val api = Api(rule.activity)
        val slug = "netprobe-" + System.currentTimeMillis()
        val appId =
            runBlocking {
                api.request(
                    "/auth/login",
                    "POST",
                    JSONObject()
                        .put("email", "developer@firsttry.local")
                        .put("password", "FirstTry-local-2026!"),
                )
                val id =
                    JSONObject(
                            api.request(
                                "/developer/apps",
                                "POST",
                                JSONObject()
                                    .put("slug", slug)
                                    .put("title", "Network Probe")
                                    .put("summary", "Checks which hosts the runtime lets through")
                                    .put("category", "utility"),
                            )
                        )
                        .getString("id")
                api.request(
                    "/developer/apps/$id/upload",
                    "POST",
                    JSONObject().put("zipBase64", bundle(slug, domains, js)).put("dev", true),
                )
                id
            }
        rule.runOnUiThread {
            rule.activity.startActivity(
                Intent(
                        Intent.ACTION_VIEW,
                        Uri.parse("firsttry://preview/$appId?dev=1"),
                        rule.activity,
                        MainActivity::class.java,
                    )
                    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            )
        }
        try {
            rule.waitUntil(45000) { evaluate("document.documentElement.getAttribute('data-done')").contains("1") }
        } catch (e: Throwable) {
            fail(
                "probe never finished; page=" + evaluate("document.documentElement.outerHTML") +
                    " ui=" + rule.onRoot(useUnmergedTree = true).printToString().take(1500)
            )
        }
        return evaluate("document.documentElement.getAttribute('data-violations')")
    }

    // A host the policy blocks produces a CSP violation event; a declared host does not, whether or
    // not the emulator can complete the TLS handshake (it cannot on networks that intercept HTTPS).
    private val watch =
        """
        var violations = [];
        document.addEventListener("securitypolicyviolation", function (e) {
          violations.push(e.blockedURI);
          document.documentElement.setAttribute("data-violations", violations.join(" "));
        });
        function done() {
          document.documentElement.setAttribute("data-done", "1");
          document.getElementById("t").textContent = "result:" + violations.length;
        }
        """
            .trimIndent()

    private val probeJs =
        watch +
            """

        function settle(url) {
          return fetch(url, { mode: "no-cors", cache: "no-store" }).then(
            function () { return "ok"; },
            function () { return "failed"; }
          );
        }

        Promise.all([
          settle("https://example.com/"),
          settle(["https", "//www.iana.org/"].join(":"))
        ]).then(done);
        """
                .trimIndent()

    @Test
    fun declaredHostIsReachableAndEverythingElseIsBlocked() {
        val violations = probe(listOf("example.com"), probeJs)
        assertTrue("other host must violate connect-src: $violations", violations.contains("iana.org"))
        assertFalse("declared host must not be blocked: $violations", violations.contains("example.com"))
    }

    @Test
    fun anOfflineAppCannotReachAnythingEvenIfItHidesTheCall() {
        // The bundle scan would reject a literal fetch( without domains, so the call is assembled at runtime.
        val sneaky =
            watch +
                """

            var f = globalThis["fe" + "tch"];
            f(["https", "//example.com/"].join(":"), { mode: "no-cors", cache: "no-store" }).then(done, done);
            """
                    .trimIndent()
        val violations = probe(emptyList(), sneaky)
        assertTrue("an offline app must violate connect-src: $violations", violations.contains("example.com"))
    }
}
