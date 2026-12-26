package dev.minibook.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.junit.Test;

public class MiniBookNetworkSecurityTest {

    private static OkHttpClient newBaseClient() {
        return new OkHttpClient.Builder()
            .followRedirects(true)
            .followSslRedirects(true)
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(5, TimeUnit.SECONDS)
            .writeTimeout(5, TimeUnit.SECONDS)
            .build();
    }

    @Test
    public void secretHttpRequestDisablesRedirectsAndSslRedirectsAndRefuses302Leak() throws Exception {
        OkHttpClient base = newBaseClient();
        OkHttpClient secretClient = MiniBookPlugin.buildHttpClientForRequest(base, 5_000, true);
        assertFalse("Secret HTTP client must disable redirects", secretClient.followRedirects());
        assertFalse("Secret HTTP client must disable SSL redirects", secretClient.followSslRedirects());

        try (MockWebServer origin = new MockWebServer();
             MockWebServer sink = new MockWebServer()) {
            origin.start();
            sink.start();

            origin.enqueue(
                new MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", sink.url("/capture").toString())
            );
            sink.enqueue(new MockResponse().setResponseCode(200).setBody("leaked"));

            HttpUrl originUrl = origin.url("/v1/audio/speech");
            Map<String, String> rawHeaders = new HashMap<>();
            rawHeaders.put("X-Api-Key", "{{secret:custom_key}}");
            rawHeaders.put("Authorization", "Bearer {{secret:custom_key}}");
            rawHeaders.put("Content-Type", "application/json");

            assertTrue(MiniBookPlugin.containsSecretPlaceholder(rawHeaders));
            List<HttpUrl> allowed = Collections.singletonList(origin.url("/"));
            Map<String, String> substituted = MiniBookPlugin.substituteSecretHeaders(
                rawHeaders,
                originUrl,
                allowed,
                name -> "custom_key".equals(name) ? "sk-synthetic-android-99" : null
            );

            try {
                MiniBookPlugin.executeHttpRequest(
                    base,
                    originUrl,
                    "POST",
                    substituted,
                    "{}".getBytes(StandardCharsets.UTF_8),
                    5_000,
                    true
                );
                fail("Expected 302 redirect on secret-bearing HTTP request to throw");
            } catch (IOException expected) {
                assertTrue(
                    "Expected redirect error message, got: " + expected.getMessage(),
                    expected.getMessage().contains("HTTP redirect (302)")
                );
            }

            RecordedRequest originReq = origin.takeRequest(1, TimeUnit.SECONDS);
            assertNotNull(originReq);
            assertEquals("sk-synthetic-android-99", originReq.getHeader("X-Api-Key"));
            assertEquals("Bearer sk-synthetic-android-99", originReq.getHeader("Authorization"));
            assertEquals(
                "Redirect target must receive zero requests so X-Api-Key never leaks",
                0,
                sink.getRequestCount()
            );
        }
    }

    @Test
    public void secretHttpRequestRefuses307And308Redirects() throws Exception {
        OkHttpClient base = newBaseClient();
        try (MockWebServer origin = new MockWebServer();
             MockWebServer sink = new MockWebServer()) {
            origin.start();
            sink.start();

            for (int code : new int[] { 301, 303, 307, 308 }) {
                origin.enqueue(
                    new MockResponse()
                        .setResponseCode(code)
                        .addHeader("Location", sink.url("/hop-" + code).toString())
                );
                Map<String, String> headers = Collections.singletonMap("X-Api-Key", "sk-synthetic");
                try {
                    MiniBookPlugin.executeHttpRequest(
                        base,
                        origin.url("/v1/speech"),
                        "POST",
                        headers,
                        "{}".getBytes(StandardCharsets.UTF_8),
                        5_000,
                        true
                    );
                    fail("Expected redirect " + code + " to be rejected");
                } catch (IOException expected) {
                    assertTrue(expected.getMessage().contains("HTTP redirect (" + code + ")"));
                }
            }
            assertEquals(0, sink.getRequestCount());
        }
    }

    @Test
    public void nonSecretHttpRequestStillFollows302RedirectsCleanly() throws Exception {
        OkHttpClient base = newBaseClient();
        OkHttpClient plainClient = MiniBookPlugin.buildHttpClientForRequest(base, 5_000, false);
        assertTrue("Non-secret HTTP client must follow redirects", plainClient.followRedirects());
        assertTrue("Non-secret HTTP client must follow SSL redirects", plainClient.followSslRedirects());

        try (MockWebServer github = new MockWebServer();
             MockWebServer cdn = new MockWebServer()) {
            github.start();
            cdn.start();

            github.enqueue(
                new MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", cdn.url("/releases/v0.2.19/manifest.json").toString())
            );
            cdn.enqueue(
                new MockResponse()
                    .setResponseCode(200)
                    .addHeader("Content-Type", "application/json")
                    .setBody("{\"tag_name\":\"v0.2.19\"}")
            );

            Map<String, String> headers = Collections.singletonMap("Accept", "application/json");
            assertFalse(MiniBookPlugin.containsSecretPlaceholder(headers));

            MiniBookPlugin.HttpExecutionResult res = MiniBookPlugin.executeHttpRequest(
                base,
                github.url("/releases/latest"),
                "GET",
                headers,
                null,
                5_000,
                false
            );

            assertEquals(200, res.status);
            assertEquals("{\"tag_name\":\"v0.2.19\"}", new String(res.body, StandardCharsets.UTF_8));
            assertEquals(1, github.getRequestCount());
            assertEquals(1, cdn.getRequestCount());
        }
    }

    @Test
    public void socketOpenRefuses302RedirectsWithoutForwardingSecretHeaders() throws Exception {
        OkHttpClient base = newBaseClient();
        OkHttpClient wsClient = MiniBookPlugin.buildWebSocketClient(base, 5_000);
        assertFalse("WebSocket client must disable redirects", wsClient.followRedirects());
        assertFalse("WebSocket client must disable SSL redirects", wsClient.followSslRedirects());

        try (MockWebServer origin = new MockWebServer();
             MockWebServer sink = new MockWebServer()) {
            origin.start();
            sink.start();

            origin.enqueue(
                new MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", sink.url("/steal-ws").toString())
            );
            sink.enqueue(new MockResponse().setResponseCode(200).setBody("leaked"));

            HttpUrl originHttpUrl = origin.url("/ws");
            String wsUrl = originHttpUrl.toString().replaceFirst("^http://", "ws://");

            Map<String, String> rawHeaders = new HashMap<>();
            rawHeaders.put("X-Api-Key", "{{secret:ws_key}}");
            rawHeaders.put("X-Auth", "{{secret:ws_key}}");
            Map<String, String> substituted = MiniBookPlugin.substituteSecretHeaders(
                rawHeaders,
                originHttpUrl,
                Collections.singletonList(origin.url("/")),
                name -> "ws_key".equals(name) ? "sk-synthetic-ws-77" : null
            );

            CountDownLatch failedLatch = new CountDownLatch(1);
            AtomicBoolean opened = new AtomicBoolean(false);
            AtomicInteger failureCode = new AtomicInteger(-1);
            AtomicReference<Throwable> failureError = new AtomicReference<>();

            WebSocket ws = MiniBookPlugin.openWebSocket(
                base,
                wsUrl,
                substituted,
                5_000,
                new WebSocketListener() {
                    @Override
                    public void onOpen(WebSocket webSocket, Response response) {
                        opened.set(true);
                    }

                    @Override
                    public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                        failureError.set(t);
                        if (response != null) {
                            failureCode.set(response.code());
                        }
                        failedLatch.countDown();
                    }
                }
            );

            assertTrue("Expected WebSocket 302 handshake to fail promptly", failedLatch.await(5, TimeUnit.SECONDS));
            ws.cancel();

            assertFalse("Redirected WebSocket must never open", opened.get());
            assertEquals(302, failureCode.get());
            assertNotNull(failureError.get());

            RecordedRequest originReq = origin.takeRequest(1, TimeUnit.SECONDS);
            assertNotNull(originReq);
            assertEquals("sk-synthetic-ws-77", originReq.getHeader("X-Api-Key"));
            assertEquals("sk-synthetic-ws-77", originReq.getHeader("X-Auth"));
            assertEquals(
                "Redirect target must receive zero requests so WebSocket secret headers never leak",
                0,
                sink.getRequestCount()
            );
        }
    }

    @Test
    public void secretHeaderSubstitutionEnforcesSchemeAndOriginMatch() throws Exception {
        HttpUrl configuredHttps = HttpUrl.parse("https://tts.example.com");
        assertNotNull(configuredHttps);
        List<HttpUrl> allowed = Collections.singletonList(configuredHttps);
        Map<String, String> raw = Collections.singletonMap("X-Api-Key", "{{secret:k}}");

        // Plaintext HTTP / WS downgrade against configured HTTPS origin is denied.
        try {
            MiniBookPlugin.substituteSecretHeaders(
                raw,
                HttpUrl.parse("http://tts.example.com/ws"),
                allowed,
                name -> "sk-synthetic"
            );
            fail("Expected scheme downgrade to be rejected");
        } catch (MiniBookPlugin.MissingSecretException expected) {
            assertTrue(expected.getMessage().contains("unconfigured origin"));
        }

        // Unconfigured host is denied.
        try {
            MiniBookPlugin.substituteSecretHeaders(
                raw,
                HttpUrl.parse("https://other.example.com/v1"),
                allowed,
                name -> "sk-synthetic"
            );
            fail("Expected unconfigured host to be rejected");
        } catch (MiniBookPlugin.MissingSecretException expected) {
            assertTrue(expected.getMessage().contains("unconfigured origin"));
        }

        // Exact scheme + host + port succeeds.
        Map<String, String> ok = MiniBookPlugin.substituteSecretHeaders(
            raw,
            HttpUrl.parse("https://tts.example.com:443/v1/audio/speech"),
            allowed,
            name -> "sk-synthetic"
        );
        assertEquals("sk-synthetic", ok.get("X-Api-Key"));
    }
}
