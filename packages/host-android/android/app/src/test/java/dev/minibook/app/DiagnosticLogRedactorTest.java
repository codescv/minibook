package dev.minibook.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class DiagnosticLogRedactorTest {

    @Test
    public void redactsAllSecretClassesAndIsStrictlyIdempotent() {
        String[] samples = new String[] {
            "WIFI:T:WPA;S:ReaderNet;P:MySecretPass123;;",
            "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
            "Authorization: Basic dXNlcjpwYXNzMTIz",
            "header Bearer abcdefgh12345678 and Basic MTIzNDU2Nzg5MA==",
            "https://alice:s3cr3tPass@dav.example.org/books/demo.epub",
            "webdavs://bob:hunter2@files.example.com/lib",
            "{\"password\":\"p1\",\"ftp_password\":\"p2\",\"webdav_password\":\"p3\",\"api_key\":\"k1\",\"client_secret\":\"cs1\",\"access_token\":\"at1\",\"refresh_token\":\"rt1\",\"id_token\":\"it1\",\"pin\":\"9988\",\"x_goog_api_key\":\"gk1\"}",
            "x-goog-api-key: AIzaSyDemoKey1234567890abcdefg x-api-key: secret999",
            "https://api.example.com/v1/tts?key=secretKey123&code=oauth99&token=sess987654321&tok=xy",
            "{\"token\":\"abcdef123456\",\"tok\":\"abcd\"}",
            "standalone AIzaSyD1234567890abcdefghijk in error message"
        };

        for (String sample : samples) {
            String once = DiagnosticLogRedactor.redact(sample);
            String twice = DiagnosticLogRedactor.redact(once);
            assertEquals("Expected idempotency for: " + sample, once, twice);
        }

        assertEquals(
            "WIFI:T:WPA;S:ReaderNet;P:<redacted>;;",
            DiagnosticLogRedactor.redact("WIFI:T:WPA;S:ReaderNet;P:MySecretPass123;;")
        );
        assertEquals(
            "Authorization: Bearer <redacted>",
            DiagnosticLogRedactor.redact("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc")
        );
        assertEquals(
            "https://alice:<redacted>@dav.example.org/books",
            DiagnosticLogRedactor.redact("https://alice:s3cr3tPass@dav.example.org/books")
        );
        String queryRedacted = DiagnosticLogRedactor.redact(
            "https://api.example.com/v1/tts?key=secretKey123&code=oauth99&token=sess987654321&tok=xy"
        );
        assertEquals(
            "https://api.example.com/v1/tts?key=<redacted>&code=<redacted>&token=sess\u2026&tok=\u2026",
            queryRedacted
        );
        String jsonRedacted = DiagnosticLogRedactor.redact(
            "{\"ftp_password\":\"p2\",\"client_secret\":\"cs1\",\"token\":\"abcdef123456\",\"tok\":\"xy\"}"
        );
        assertTrue(jsonRedacted.contains("\"ftp_password\":\"<redacted>\""));
        assertTrue(jsonRedacted.contains("\"client_secret\":\"<redacted>\""));
        assertTrue(jsonRedacted.contains("\"token\":\"abcd\u2026\""));
        assertTrue(jsonRedacted.contains("\"tok\":\"\u2026\""));
        assertFalse(jsonRedacted.contains("abcdef123456"));
        assertEquals(
            "standalone <redacted> in error message",
            DiagnosticLogRedactor.redact("standalone AIzaSyD1234567890abcdefghijk in error message")
        );
    }
}
