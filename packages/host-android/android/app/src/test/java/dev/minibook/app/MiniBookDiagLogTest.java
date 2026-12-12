package dev.minibook.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Calendar;
import java.util.Collections;
import java.util.GregorianCalendar;
import java.util.List;
import java.util.TimeZone;
import org.junit.Test;

public class MiniBookDiagLogTest {

    @Test
    public void boundsEntriesAndBytesWithZeroDiskIoAndLocalIsoFormat() {
        MiniBookDiagLog log = new MiniBookDiagLog(MiniBookDiagLog.MAX_ENTRIES, MiniBookDiagLog.MAX_BYTES);
        TimeZone tz = TimeZone.getTimeZone("GMT+08:00");
        long base = 1_770_000_000_000L;

        // Push 5,000 entries totaling > 512 KiB
        String pad = repeat('a', 180);
        for (int i = 0; i < 5000; i++) {
            log.log("speech!", "line-" + i + " password=secret" + i + " " + pad, base + i, tz);
        }

        assertTrue("Expected <= 2000 entries, got " + log.size(), log.size() <= MiniBookDiagLog.MAX_ENTRIES);
        assertTrue("Expected <= 256 KiB, got " + log.totalBytes(), log.totalBytes() <= MiniBookDiagLog.MAX_BYTES);
        assertTrue(log.droppedCount() > 0);

        List<String> recent = log.recentLinesSnapshot(3);
        assertEquals(3, recent.size());
        String last = recent.get(2);
        assertTrue(last.matches("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}\\+08:00 \\[SPEECH] .*"));
        assertFalse(last.contains("secret4999"));
        assertTrue(last.contains("password=<redacted>"));
        assertTrue(last.contains("line-4999"));
    }

    @Test
    public void filtersTenMinuteWindowAndTruncatesNewestPreservingTo192KiB() {
        MiniBookDiagLog log = new MiniBookDiagLog(MiniBookDiagLog.MAX_ENTRIES, MiniBookDiagLog.MAX_BYTES);
        TimeZone tz = TimeZone.getTimeZone("UTC");
        long now = 1_770_000_000_000L;

        log.log("APP", "stale-event-over-10m", now - 600_001L, tz);
        log.log("APP", "boundary-event-10m", now - 600_000L, tz);
        String big = repeat('x', 500);
        for (int i = 0; i < 400; i++) {
            log.log("SPEECH", "recent-" + i + " " + big, now - 5_000L + i, tz);
        }

        MiniBookDiagLog.ReportInput in = new MiniBookDiagLog.ReportInput();
        in.subject = "minibook: [v0.2.9] Export cap test";
        in.userTitle = "Export cap test";
        in.userDescription = "Details with token=abcdef123456";
        in.appVersion = "0.2.9";
        in.appVersionCode = 11;
        in.osInfo = "Android 15 (API 35)";
        in.deviceInfo = "Google Pixel";
        in.locale = "en-US";
        in.webLogText = "2026-01-01T00:00:00.000+00:00 [JS] web-line key=AIzaSyDemoKey1234567890abcdefg";
        in.logcatReader = (pid, windowMs, maxLines, timeoutMs) ->
            Arrays.asList("01-01 00:00:01.000 100 100 I MiniBook: sys-line password=abc");
        in.pid = 100;
        in.nowMs = now;
        in.timeZone = tz;

        String report = log.buildFeedbackReport(in);
        byte[] utf8 = report.getBytes(StandardCharsets.UTF_8);
        assertTrue("Report exceeded 192 KiB: " + utf8.length, utf8.length <= MiniBookDiagLog.MAX_EXPORT_BYTES);
        assertTrue(report.contains("Subject: minibook: [v0.2.9] Export cap test"));
        assertTrue(report.contains("Project: minibook"));
        assertTrue(report.contains("token=abcd\u2026"));
        assertFalse(report.contains("stale-event-over-10m"));
        assertTrue(report.contains("recent-399"));
        assertTrue(report.contains("# \u2026 truncated "));
        assertTrue(report.contains("[WEB / JS RING BUFFER"));
        assertFalse(report.contains("AIzaSyDemoKey"));
        assertTrue(report.contains("[SYSTEM LOG"));
        assertTrue(report.contains("password=<redacted>"));
    }

    @Test
    public void crashRecorderPersistsOnlyOnCrashRedactsCaps32KiBAndRespects30MinExpiry() throws Exception {
        File tmpDir = Files.createTempDirectory("minibook-crash-test").toFile();
        File crashFile = new File(new File(tmpDir, "diag"), "last_crash.txt");
        try {
            // 0 disk writes before a crash
            assertFalse(crashFile.exists());
            assertNull(CrashLogRecorder.readRecentCrash(crashFile, 1_770_000_000_000L));

            long crashTime = 1_770_000_000_000L;
            String hugeMsg = "Crash with Bearer superSecretJwt123456 " + repeat('z', 40_000);
            CrashLogRecorder.recordCrash(
                crashFile,
                "main",
                new IllegalStateException(hugeMsg),
                Collections.singletonList("2026-01-01T00:00:00.000+00:00 [APP] before crash"),
                crashTime,
                TimeZone.getTimeZone("UTC")
            );

            assertTrue(crashFile.isFile());
            assertTrue(crashFile.length() <= CrashLogRecorder.MAX_CRASH_BYTES);
            assertTrue(crashFile.setLastModified(crashTime));

            // Included at <= 30 min
            String recent = CrashLogRecorder.readRecentCrash(crashFile, crashTime + 29L * 60L * 1000L);
            assertNotNull(recent);
            assertTrue(recent.contains("Bearer <redacted>"));
            assertFalse(recent.contains("superSecretJwt123456"));

            // Excluded at > 30 min (but still on disk until > 24h)
            assertNull(CrashLogRecorder.readRecentCrash(crashFile, crashTime + 31L * 60L * 1000L));
            assertTrue(crashFile.exists());

            // Lazily deleted at > 24h
            assertNull(CrashLogRecorder.readRecentCrash(crashFile, crashTime + 25L * 60L * 60L * 1000L));
            assertFalse(crashFile.exists());
        } finally {
            crashFile.delete();
            if (crashFile.getParentFile() != null) crashFile.getParentFile().delete();
            tmpDir.delete();
        }
    }

    @Test
    public void logcatFilterHandlesJan1YearRolloverAndContinuationLines() {
        TimeZone tz = TimeZone.getTimeZone("UTC");
        GregorianCalendar jan1 = new GregorianCalendar(tz);
        jan1.clear();
        jan1.set(2027, Calendar.JANUARY, 1, 0, 2, 0);
        long nowMs = jan1.getTimeInMillis();

        List<String> raw = Arrays.asList(
            "--------- beginning of main",
            "12-31 23:40:00.000  1234  1234 I OldTag: too old on Dec 31",
            "12-31 23:58:30.123  1234  1234 E CrashTag: boom Authorization: Bearer secretToken12345",
            "    at dev.minibook.app.MainActivity.onCreate(MainActivity.java:55)",
            "01-01 00:01:10.500  1234  1234 I NewTag: fresh on Jan 1"
        );

        List<String> filtered = AndroidLogcatReader.filterThreadtimeLines(
            raw,
            nowMs,
            600_000L,
            AndroidLogcatReader.MAX_LOGCAT_BYTES,
            tz
        );
        assertEquals(3, filtered.size());
        assertTrue(filtered.get(0).contains("12-31 23:58:30.123"));
        assertTrue(filtered.get(0).contains("Authorization: Bearer <redacted>"));
        assertFalse(filtered.get(0).contains("secretToken12345"));
        assertTrue(filtered.get(1).contains("at dev.minibook.app.MainActivity.onCreate"));
        assertTrue(filtered.get(2).contains("01-01 00:01:10.500"));
    }

    @Test
    public void redactsRawMultilineMessagesAndReportTitlesBeforeCollapsingNewlines() {
        MiniBookDiagLog log = new MiniBookDiagLog(MiniBookDiagLog.MAX_ENTRIES, MiniBookDiagLog.MAX_BYTES);
        TimeZone tz = TimeZone.getTimeZone("UTC");
        long now = 1_770_000_000_000L;

        log.log(
            "BRIDGE",
            "err\npassword=nlPw\nBearer abcdefghijkl1234\nBasic dXNlcjpwYXNzMTIz\n"
                + "token=nlTok12345\nhttps://u:nlUrlPw@dav.example.org/x\n"
                + "AIzaSyMultilineKey1234567890abcd\napi_key=nlApiKey99\nsecret: 'quotedSec'",
            now,
            tz
        );

        List<String> lines = log.recentLinesSnapshot(1);
        assertEquals(1, lines.size());
        String line = lines.get(0);
        for (String leak : new String[] {
            "nlPw",
            "abcdefghijkl1234",
            "dXNlcjpwYXNzMTIz",
            "nlTok12345",
            "nlUrlPw",
            "AIzaSyMultilineKey1234567890abcd",
            "nlApiKey99",
            "quotedSec"
        }) {
            assertFalse("Unexpected secret leak in ring line: " + leak, line.contains(leak));
        }
        assertTrue(line.contains("password=<redacted>"));
        assertTrue(line.contains("Bearer <redacted>"));
        assertTrue(line.contains("Basic <redacted>"));
        assertTrue(line.contains("token=nlTo\u2026"));
        assertTrue(line.contains("https://u:<redacted>@dav.example.org/x"));
        assertTrue(line.contains("api_key=<redacted>"));
        assertTrue(line.contains("secret: '<redacted>'"));

        MiniBookDiagLog.ReportInput in = new MiniBookDiagLog.ReportInput();
        in.subject = "minibook: [v0.2.9] err\npassword=subjSecret";
        in.userTitle = "title\ntoken=titleTok12345";
        in.nowMs = now;
        in.timeZone = tz;
        String report = log.buildFeedbackReport(in);
        assertFalse(report.contains("subjSecret"));
        assertFalse(report.contains("titleTok12345"));
        assertTrue(report.contains("password=<redacted>"));
        assertTrue(report.contains("token=titl\u2026"));
    }

    private static String repeat(char c, int count) {
        char[] arr = new char[count];
        Arrays.fill(arr, c);
        return new String(arr);
    }
}
