package dev.minibook.app;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.GregorianCalendar;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;

/**
 * Pure in-memory bounded diagnostic ring buffer for MiniBook Android.
 *
 * <p>Strictly zero disk I/O during normal operation. Caps at 2,000 entries and 256 KiB UTF-8,
 * redacts secrets before truncating at 4,000 chars, and exports a self-contained <= 192 KiB
 * recent (~10 min) diagnostic log on demand at Feedback Send time.
 */
final class MiniBookDiagLog {
    static final int MAX_ENTRIES = 2000;
    static final int MAX_BYTES = 256 * 1024;
    static final int MAX_MESSAGE_CHARS = 4000;
    static final long DEFAULT_WINDOW_MS = 600_000L;
    static final int MAX_EXPORT_BYTES = 192 * 1024;
    static final int MAX_CRASH_BYTES = 32 * 1024;
    static final int MAX_APP_RING_EXPORT_BYTES = 112 * 1024;
    static final int MAX_WEB_RING_EXPORT_BYTES = 48 * 1024;
    static final int MAX_SYSTEM_LOG_EXPORT_BYTES = 64 * 1024;

    private static final MiniBookDiagLog SHARED = new MiniBookDiagLog(MAX_ENTRIES, MAX_BYTES);

    private static final class Entry {
        final long epochMs;
        final String line;
        final int utf8Bytes;

        Entry(long epochMs, String line, int utf8Bytes) {
            this.epochMs = epochMs;
            this.line = line;
            this.utf8Bytes = utf8Bytes;
        }
    }

    static final class ReportInput {
        String subject = "";
        String userTitle = "";
        String userDescription = "";
        String appVersion = "";
        int appVersionCode = 0;
        String osInfo = "";
        String deviceInfo = "";
        String locale = "";
        long uptimeSeconds = 0L;
        String einkInfo = "";
        String webLogText = "";
        File crashFile;
        ProcessLogcatReader logcatReader;
        int pid = 0;
        long nowMs = System.currentTimeMillis();
        long windowMs = DEFAULT_WINDOW_MS;
        TimeZone timeZone = TimeZone.getDefault();
    }

    private final int maxEntries;
    private final int maxBytes;
    private final ArrayDeque<Entry> entries = new ArrayDeque<>();
    private int totalBytes = 0;
    private long droppedCount = 0L;
    private final long startedAtMs = System.currentTimeMillis();

    MiniBookDiagLog(int maxEntries, int maxBytes) {
        this.maxEntries = Math.max(1, maxEntries);
        this.maxBytes = Math.max(256, maxBytes);
    }

    static MiniBookDiagLog shared() {
        return SHARED;
    }

    void log(String tag, String message) {
        log(tag, message, System.currentTimeMillis(), TimeZone.getDefault());
    }

    synchronized void log(String tag, String message, long epochMs, TimeZone tz) {
        String cleanTag = sanitizeTag(tag);
        String redacted = DiagnosticLogRedactor.redact(message == null ? "" : message);
        String singleLine = collapseNewlines(redacted);
        String capped = truncateSurrogateSafe(singleLine, MAX_MESSAGE_CHARS);
        String line = formatIsoLocal(epochMs, tz) + " [" + cleanTag + "] " + capped;
        int bytes = line.getBytes(StandardCharsets.UTF_8).length + 1;

        entries.addLast(new Entry(epochMs, line, bytes));
        totalBytes += bytes;

        while (entries.size() > maxEntries || (entries.size() > 1 && totalBytes > maxBytes)) {
            Entry evicted = entries.removeFirst();
            totalBytes -= evicted.utf8Bytes;
            droppedCount++;
        }
    }

    synchronized int size() {
        return entries.size();
    }

    synchronized int totalBytes() {
        return totalBytes;
    }

    synchronized long droppedCount() {
        return droppedCount;
    }

    long uptimeSeconds(long nowMs) {
        return Math.max(0L, (nowMs - startedAtMs) / 1000L);
    }

    synchronized List<String> recentLinesSnapshot(int limit) {
        if (limit <= 0 || entries.isEmpty()) return Collections.emptyList();
        List<String> all = new ArrayList<>(entries.size());
        for (Entry e : entries) {
            all.add(e.line);
        }
        int from = Math.max(0, all.size() - limit);
        return new ArrayList<>(all.subList(from, all.size()));
    }

    synchronized List<String> snapshotSince(long cutoffMs) {
        List<String> out = new ArrayList<>();
        for (Entry e : entries) {
            if (e.epochMs >= cutoffMs) {
                out.add(e.line);
            }
        }
        return out;
    }

    synchronized void clear() {
        entries.clear();
        totalBytes = 0;
        droppedCount = 0L;
    }

    String buildFeedbackReport(ReportInput input) {
        long nowMs = input.nowMs > 0 ? input.nowMs : System.currentTimeMillis();
        long windowMs = input.windowMs > 0 ? input.windowMs : DEFAULT_WINDOW_MS;
        TimeZone tz = input.timeZone != null ? input.timeZone : TimeZone.getDefault();

        int ringCount;
        long ringDropped;
        List<String> appLines;
        synchronized (this) {
            ringCount = entries.size();
            ringDropped = droppedCount;
            appLines = snapshotSince(nowMs - windowMs);
        }

        // 1. Header & User Report (always preserved)
        StringBuilder header = new StringBuilder();
        header.append("# MiniBook Diagnostic Log\n");
        if (input.subject != null && !input.subject.trim().isEmpty()) {
            header.append("Subject: ")
                .append(collapseNewlines(DiagnosticLogRedactor.redact(input.subject.trim())))
                .append('\n');
        }
        header.append("Project: minibook\n");
        if (input.userTitle != null && !input.userTitle.trim().isEmpty()) {
            header.append("User Title: ")
                .append(collapseNewlines(DiagnosticLogRedactor.redact(input.userTitle.trim())))
                .append('\n');
        }
        if (input.userDescription != null && !input.userDescription.trim().isEmpty()) {
            header.append("User Description:\n")
                .append(DiagnosticLogRedactor.redact(input.userDescription.trim()))
                .append('\n');
        }
        header.append("# generated: ").append(formatIsoLocal(nowMs, tz)).append('\n');
        header.append("# app: ")
            .append(input.appVersion == null ? "" : input.appVersion)
            .append(" (")
            .append(input.appVersionCode)
            .append(")\n");
        if (input.osInfo != null && !input.osInfo.isEmpty()) {
            header.append("# os: ").append(input.osInfo).append('\n');
        }
        if (input.deviceInfo != null && !input.deviceInfo.isEmpty()) {
            header.append("# device: ").append(input.deviceInfo).append('\n');
        }
        if (input.locale != null && !input.locale.isEmpty()) {
            header.append("# locale: ").append(input.locale).append('\n');
        }
        long uptime = input.uptimeSeconds > 0 ? input.uptimeSeconds : uptimeSeconds(nowMs);
        header.append("# uptime: ").append(uptime).append("s\n");
        header.append("# window: 10m\n");
        header.append("# ring: entries=").append(ringCount).append(" dropped=").append(ringDropped).append('\n');
        if (input.einkInfo != null && !input.einkInfo.isEmpty()) {
            header.append("# eink: ").append(input.einkInfo).append('\n');
        }

        String headerStr = header.toString();

        // 2. Previous crash (up to 32 KiB if <= 30 min old; lazily purges > 24h)
        String crashSection = "";
        if (input.crashFile != null) {
            String crashText = CrashLogRecorder.readRecentCrash(input.crashFile, nowMs);
            if (crashText != null && !crashText.isEmpty()) {
                String redactedCrash = DiagnosticLogRedactor.redact(crashText);
                String trimmedCrash = truncateNewestUtf8(redactedCrash, MAX_CRASH_BYTES);
                crashSection = "\n[PREVIOUS CRASH]\n" + trimmedCrash + "\n";
            }
        }

        int fixedBytes = utf8Length(headerStr) + utf8Length(crashSection);
        int remaining = Math.max(0, MAX_EXPORT_BYTES - fixedBytes);

        // 3. App ring buffer (priority budget up to 112 KiB)
        String appHeader = "\n[APP RING BUFFER \u2014 last 10m]\n";
        int appHeaderBytes = utf8Length(appHeader);
        int appBudget = Math.min(MAX_APP_RING_EXPORT_BYTES, Math.max(0, remaining - appHeaderBytes));
        String appBody = appLines.isEmpty()
            ? "(empty)"
            : truncateNewestLinesUtf8(appLines, appBudget);
        String appSection = remaining >= appHeaderBytes ? (appHeader + appBody + "\n") : "";
        remaining = Math.max(0, remaining - utf8Length(appSection));

        // 4. Web / JS ring buffer (up to 48 KiB, re-redacted natively)
        String webSection = "";
        if (input.webLogText != null && !input.webLogText.trim().isEmpty() && remaining > 64) {
            String webHeader = "\n[WEB / JS RING BUFFER \u2014 last 10m]\n";
            int webHeaderBytes = utf8Length(webHeader);
            int webBudget = Math.min(MAX_WEB_RING_EXPORT_BYTES, Math.max(0, remaining - webHeaderBytes));
            String redactedWeb = DiagnosticLogRedactor.redact(input.webLogText.trim());
            String webBody = truncateNewestUtf8(redactedWeb, webBudget);
            if (!webBody.isEmpty()) {
                webSection = webHeader + webBody + "\n";
                remaining = Math.max(0, remaining - utf8Length(webSection));
            }
        }

        // 5. System log (remaining budget, max 64 KiB)
        String sysSection = "";
        if (input.logcatReader != null && input.pid > 0 && remaining > 64) {
            String sysHeader = "\n[SYSTEM LOG \u2014 last 10m]\n";
            int sysHeaderBytes = utf8Length(sysHeader);
            int sysBudget = Math.min(MAX_SYSTEM_LOG_EXPORT_BYTES, Math.max(0, remaining - sysHeaderBytes));
            if (sysBudget > 0) {
                List<String> sysLines = input.logcatReader.readRecent(
                    input.pid,
                    windowMs,
                    AndroidLogcatReader.DEFAULT_MAX_LINES,
                    AndroidLogcatReader.DEFAULT_TIMEOUT_MS
                );
                if (sysLines != null && !sysLines.isEmpty()) {
                    List<String> redactedSys = new ArrayList<>(sysLines.size());
                    for (String line : sysLines) {
                        redactedSys.add(DiagnosticLogRedactor.redact(line));
                    }
                    String sysBody = truncateNewestLinesUtf8(redactedSys, sysBudget);
                    if (!sysBody.isEmpty()) {
                        sysSection = sysHeader + sysBody + "\n";
                    }
                }
            }
        }

        String combined = headerStr + crashSection + appSection + webSection + sysSection;
        if (utf8Length(combined) <= MAX_EXPORT_BYTES) {
            return combined;
        }
        return truncateNewestUtf8(combined, MAX_EXPORT_BYTES);
    }

    static String formatAttachmentFileName(long nowMs, TimeZone tz) {
        GregorianCalendar cal = new GregorianCalendar(tz != null ? tz : TimeZone.getDefault());
        cal.setTimeInMillis(nowMs);
        return String.format(
            Locale.US,
            "minibook-android-diag-%04d%02d%02d-%02d%02d%02d.txt",
            cal.get(Calendar.YEAR),
            cal.get(Calendar.MONTH) + 1,
            cal.get(Calendar.DAY_OF_MONTH),
            cal.get(Calendar.HOUR_OF_DAY),
            cal.get(Calendar.MINUTE),
            cal.get(Calendar.SECOND)
        );
    }

    static String formatIsoLocal(long epochMs, TimeZone tz) {
        TimeZone effectiveTz = tz != null ? tz : TimeZone.getDefault();
        GregorianCalendar cal = new GregorianCalendar(effectiveTz);
        cal.setTimeInMillis(epochMs);
        int offsetMs = effectiveTz.getOffset(epochMs);
        char sign = offsetMs >= 0 ? '+' : '-';
        int absMin = Math.abs(offsetMs) / 60_000;
        int offH = absMin / 60;
        int offM = absMin % 60;
        return String.format(
            Locale.US,
            "%04d-%02d-%02dT%02d:%02d:%02d.%03d%c%02d:%02d",
            cal.get(Calendar.YEAR),
            cal.get(Calendar.MONTH) + 1,
            cal.get(Calendar.DAY_OF_MONTH),
            cal.get(Calendar.HOUR_OF_DAY),
            cal.get(Calendar.MINUTE),
            cal.get(Calendar.SECOND),
            cal.get(Calendar.MILLISECOND),
            sign,
            offH,
            offM
        );
    }

    static String sanitizeTag(String raw) {
        if (raw == null) return "APP";
        String upper = raw.trim().toUpperCase(Locale.US);
        StringBuilder sb = new StringBuilder(upper.length());
        for (int i = 0; i < upper.length(); i++) {
            char c = upper.charAt(i);
            if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
                sb.append(c);
            }
        }
        return sb.length() == 0 ? "APP" : sb.toString();
    }

    static String collapseNewlines(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        return raw.replace("\r\n", "\\n").replace("\r", "\\n").replace("\n", "\\n");
    }

    static String truncateSurrogateSafe(String text, int maxChars) {
        if (text == null || text.length() <= maxChars) return text == null ? "" : text;
        int end = maxChars;
        if (end > 0 && Character.isHighSurrogate(text.charAt(end - 1))) {
            end--;
        }
        return text.substring(0, end) + DiagnosticLogRedactor.ELLIPSIS;
    }

    static String truncateNewestUtf8(String text, int maxBytes) {
        if (text == null || text.isEmpty() || maxBytes <= 0) return "";
        if (utf8Length(text) <= maxBytes) return text;
        String[] parts = text.split("\n", -1);
        List<String> lines = new ArrayList<>(parts.length);
        Collections.addAll(lines, parts);
        return truncateNewestLinesUtf8(lines, maxBytes);
    }

    static String truncateNewestLinesUtf8(List<String> lines, int maxBytes) {
        if (lines == null || lines.isEmpty() || maxBytes <= 0) return "";
        String full = joinLines(lines);
        int fullBytes = utf8Length(full);
        if (fullBytes <= maxBytes) return full;

        final int markerReserve = 64;
        int budget = Math.max(0, maxBytes - markerReserve);
        List<String> kept = new ArrayList<>();
        int keptBytes = 0;

        for (int i = lines.size() - 1; i >= 0; i--) {
            String line = lines.get(i);
            int lineBytes = utf8Length(line) + (kept.isEmpty() ? 0 : 1);
            if (keptBytes + lineBytes > budget) {
                break;
            }
            kept.add(line);
            keptBytes += lineBytes;
        }
        Collections.reverse(kept);

        int droppedBytes = Math.max(1, fullBytes - keptBytes);
        String marker = "# \u2026 truncated " + droppedBytes + " earlier bytes \u2026\n";
        if (kept.isEmpty()) {
            // Fall back to byte-safe tail of the single newest line if one line exceeded budget.
            String newest = lines.get(lines.size() - 1);
            int markerBytes = utf8Length(marker);
            int avail = Math.max(0, maxBytes - markerBytes);
            return avail > 0 ? marker + tailUtf8(newest, avail) : tailUtf8(newest, maxBytes);
        }
        return marker + joinLines(kept);
    }

    private static String joinLines(List<String> lines) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < lines.size(); i++) {
            if (i > 0) sb.append('\n');
            sb.append(lines.get(i));
        }
        return sb.toString();
    }

    private static String tailUtf8(String text, int maxBytes) {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        if (bytes.length <= maxBytes) return text;
        int start = bytes.length - maxBytes;
        // Advance past UTF-8 continuation bytes (10xxxxxx) to a valid scalar boundary.
        while (start < bytes.length && (bytes[start] & 0xC0) == 0x80) {
            start++;
        }
        return new String(bytes, start, bytes.length - start, StandardCharsets.UTF_8);
    }

    static int utf8Length(String s) {
        return s == null ? 0 : s.getBytes(StandardCharsets.UTF_8).length;
    }
}
