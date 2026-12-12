package dev.minibook.app;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.GregorianCalendar;
import java.util.List;
import java.util.TimeZone;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Deadlock-free Android logcat collector: drains stdout continuously on the worker thread BEFORE
 * calling {@code waitFor}, guarded by a separate {@code destroyForcibly()} watchdog timer.
 */
final class AndroidLogcatReader implements ProcessLogcatReader {
    static final int DEFAULT_MAX_LINES = 500;
    static final long DEFAULT_TIMEOUT_MS = 2_000L;
    static final int MAX_LOGCAT_BYTES = 64 * 1024;
    private static final long ONE_DAY_MS = 24L * 60L * 60L * 1000L;

    // Matches threadtime prefix: MM-dd HH:mm:ss.SSS
    private static final Pattern THREADTIME_TS = Pattern.compile(
        "^(\\d{2})-(\\d{2})\\s+(\\d{2}):(\\d{2}):(\\d{2})\\.(\\d{3})\\b"
    );

    @Override
    public List<String> readRecent(int pid, long windowMs, int maxLines, long timeoutMs) {
        if (pid <= 0 || maxLines <= 0) {
            return Collections.emptyList();
        }
        long effectiveTimeout = timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
        Process process = null;
        Thread watchdog = null;
        final AtomicBoolean done = new AtomicBoolean(false);
        ArrayDeque<String> rawLines = new ArrayDeque<>();
        try {
            ProcessBuilder pb = new ProcessBuilder(
                "logcat",
                "-d",
                "-v",
                "threadtime",
                "--pid=" + pid,
                "-t",
                String.valueOf(maxLines)
            );
            pb.redirectErrorStream(true);
            process = pb.start();

            final Process procRef = process;
            watchdog = new Thread(() -> {
                try {
                    Thread.sleep(effectiveTimeout);
                    if (!done.get()) {
                        procRef.destroyForcibly();
                    }
                } catch (InterruptedException ignored) {
                    // Normal cancellation once stdout drain finishes.
                }
            }, "minibook-logcat-watchdog");
            watchdog.setDaemon(true);
            watchdog.start();

            // Drain stdout continuously BEFORE waitFor() to prevent 64 KiB OS pipe-buffer deadlock.
            int maxRawLines = Math.max(maxLines * 3, 1500);
            try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8)
            )) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (rawLines.size() >= maxRawLines) {
                        rawLines.removeFirst();
                    }
                    rawLines.addLast(line);
                }
            }

            try {
                process.waitFor(Math.min(500L, effectiveTimeout), TimeUnit.MILLISECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        } catch (Throwable ignored) {
            // Degrade gracefully when logcat is unavailable or denied.
        } finally {
            done.set(true);
            if (watchdog != null) {
                watchdog.interrupt();
            }
            if (process != null) {
                try {
                    process.getInputStream().close();
                } catch (Throwable ignored) {}
                try {
                    process.getOutputStream().close();
                } catch (Throwable ignored) {}
                try {
                    process.getErrorStream().close();
                } catch (Throwable ignored) {}
                process.destroyForcibly();
            }
        }

        return filterThreadtimeLines(
            new ArrayList<>(rawLines),
            System.currentTimeMillis(),
            windowMs,
            MAX_LOGCAT_BYTES,
            TimeZone.getDefault()
        );
    }

    /**
     * Pure-JVM filter for {@code logcat -v threadtime} lines with Jan-1 year rollover handling,
     * continuation-line preservation, secret redaction, and newest-preserving byte cap.
     */
    static List<String> filterThreadtimeLines(
        List<String> rawLines,
        long nowMs,
        long windowMs,
        int maxBytes,
        TimeZone timeZone
    ) {
        if (rawLines == null || rawLines.isEmpty() || maxBytes <= 0) {
            return Collections.emptyList();
        }
        TimeZone tz = timeZone != null ? timeZone : TimeZone.getDefault();
        long cutoff = nowMs - Math.max(0L, windowMs);
        GregorianCalendar nowCal = new GregorianCalendar(tz);
        nowCal.setTimeInMillis(nowMs);
        int currentYear = nowCal.get(Calendar.YEAR);

        List<String> kept = new ArrayList<>();
        boolean keepingContinuation = false;

        for (String raw : rawLines) {
            if (raw == null || raw.isEmpty()) continue;
            if (raw.startsWith("--------- beginning of ")) continue;

            Matcher m = THREADTIME_TS.matcher(raw);
            if (m.find()) {
                long lineEpoch = parseThreadtimeEpoch(
                    currentYear,
                    Integer.parseInt(m.group(1)),
                    Integer.parseInt(m.group(2)),
                    Integer.parseInt(m.group(3)),
                    Integer.parseInt(m.group(4)),
                    Integer.parseInt(m.group(5)),
                    Integer.parseInt(m.group(6)),
                    nowMs,
                    tz
                );
                if (lineEpoch >= cutoff) {
                    keepingContinuation = true;
                    kept.add(DiagnosticLogRedactor.redact(raw));
                } else {
                    keepingContinuation = false;
                }
            } else if (keepingContinuation) {
                kept.add(DiagnosticLogRedactor.redact(raw));
            }
        }

        if (kept.isEmpty()) {
            return Collections.emptyList();
        }

        // Enforce maxBytes newest-preserving.
        List<String> bounded = new ArrayList<>();
        int usedBytes = 0;
        for (int i = kept.size() - 1; i >= 0; i--) {
            String line = kept.get(i);
            int lineBytes = line.getBytes(StandardCharsets.UTF_8).length + 1;
            if (usedBytes + lineBytes > maxBytes) {
                break;
            }
            bounded.add(line);
            usedBytes += lineBytes;
        }
        Collections.reverse(bounded);
        return bounded;
    }

    static long parseThreadtimeEpoch(
        int currentYear,
        int month1Based,
        int dayOfMonth,
        int hour,
        int minute,
        int second,
        int millis,
        long nowMs,
        TimeZone tz
    ) {
        long candidate = toEpochMs(currentYear, month1Based, dayOfMonth, hour, minute, second, millis, tz);
        // Handle Dec 31 -> Jan 1 year rollover: if timestamp appears >24h in future, subtract 1 year.
        if (candidate > nowMs + ONE_DAY_MS) {
            candidate = toEpochMs(currentYear - 1, month1Based, dayOfMonth, hour, minute, second, millis, tz);
        }
        return candidate;
    }

    private static long toEpochMs(
        int year,
        int month1Based,
        int day,
        int hour,
        int minute,
        int second,
        int millis,
        TimeZone tz
    ) {
        GregorianCalendar cal = new GregorianCalendar(tz);
        cal.setLenient(false);
        cal.clear();
        cal.set(year, month1Based - 1, day, hour, minute, second);
        cal.set(Calendar.MILLISECOND, millis);
        return cal.getTimeInMillis();
    }
}
