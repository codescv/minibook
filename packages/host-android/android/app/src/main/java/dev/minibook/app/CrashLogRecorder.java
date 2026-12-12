package dev.minibook.app;

import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.TimeZone;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Crash-only persistence: performs ZERO disk writes at startup or during normal operation.
 *
 * <p>Only when an uncaught exception reaches the default handler does it write a redacted,
 * <= 32 KiB snapshot to {@code <filesDir>/diag/last_crash.txt} and chain to the previous handler.
 */
final class CrashLogRecorder {
    static final int MAX_CRASH_BYTES = 32 * 1024;
    static final int RECENT_RING_LINES = 40;
    static final long INCLUDE_MAX_AGE_MS = 30L * 60L * 1000L; // 30 minutes
    static final long PURGE_MAX_AGE_MS = 24L * 60L * 60L * 1000L; // 24 hours

    private static final AtomicBoolean INSTALLED = new AtomicBoolean(false);

    private CrashLogRecorder() {}

    static File crashFileFor(Context context) {
        return new File(new File(context.getFilesDir(), "diag"), "last_crash.txt");
    }

    static void install(Context appContext, MiniBookDiagLog diagLog) {
        if (appContext == null || diagLog == null) return;
        if (!INSTALLED.compareAndSet(false, true)) return;

        final File crashFile = crashFileFor(appContext.getApplicationContext());
        final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, throwable) -> {
            try {
                recordCrash(
                    crashFile,
                    thread != null ? thread.getName() : "unknown",
                    throwable,
                    diagLog.recentLinesSnapshot(RECENT_RING_LINES),
                    System.currentTimeMillis(),
                    TimeZone.getDefault()
                );
            } catch (Throwable ignored) {
                // Never interfere with crash propagation.
            } finally {
                if (previous != null) {
                    previous.uncaughtException(thread, throwable);
                }
            }
        });
    }

    static void recordCrash(
        File crashFile,
        String threadName,
        Throwable throwable,
        List<String> recentLines,
        long nowMs,
        TimeZone tz
    ) {
        if (crashFile == null) return;
        try {
            File parent = crashFile.getParentFile();
            if (parent != null && !parent.exists()) {
                //noinspection ResultOfMethodCallIgnored
                parent.mkdirs();
            }
            String payload = formatCrashPayload(threadName, throwable, recentLines, nowMs, tz);
            byte[] bytes = payload.getBytes(StandardCharsets.UTF_8);
            try (FileOutputStream fos = new FileOutputStream(crashFile, false)) {
                fos.write(bytes);
                fos.flush();
            }
        } catch (Throwable ignored) {
            // Best-effort crash persistence.
        }
    }

    static String formatCrashPayload(
        String threadName,
        Throwable throwable,
        List<String> recentLines,
        long nowMs,
        TimeZone tz
    ) {
        StringBuilder sb = new StringBuilder();
        sb.append("# timestamp: ").append(MiniBookDiagLog.formatIsoLocal(nowMs, tz)).append('\n');
        sb.append("# thread: ").append(threadName == null ? "unknown" : threadName).append('\n');
        if (throwable != null) {
            StringWriter sw = new StringWriter();
            PrintWriter pw = new PrintWriter(sw);
            throwable.printStackTrace(pw);
            pw.flush();
            sb.append(sw.toString());
            if (sb.length() == 0 || sb.charAt(sb.length() - 1) != '\n') {
                sb.append('\n');
            }
        }
        if (recentLines != null && !recentLines.isEmpty()) {
            sb.append("# recent_ring:\n");
            for (String line : recentLines) {
                sb.append(line).append('\n');
            }
        }
        String redacted = DiagnosticLogRedactor.redact(sb.toString());
        return truncateHeadUtf8(redacted, MAX_CRASH_BYTES);
    }

    /**
     * Reads {@code last_crash.txt} ONLY if it exists and is <= 30 minutes old.
     * Lazily deletes files older than 24 hours.
     */
    static String readRecentCrash(File crashFile, long nowMs) {
        if (crashFile == null || !crashFile.isFile()) return null;
        long mtime = crashFile.lastModified();
        long ageMs = nowMs - mtime;
        if (ageMs > PURGE_MAX_AGE_MS) {
            //noinspection ResultOfMethodCallIgnored
            crashFile.delete();
            return null;
        }
        if (ageMs > INCLUDE_MAX_AGE_MS) {
            return null;
        }
        try (FileInputStream fis = new FileInputStream(crashFile);
             ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            int total = 0;
            int n;
            while ((n = fis.read(buf)) != -1) {
                int toWrite = Math.min(n, MAX_CRASH_BYTES - total);
                if (toWrite > 0) {
                    bos.write(buf, 0, toWrite);
                    total += toWrite;
                }
                if (total >= MAX_CRASH_BYTES) break;
            }
            return new String(bos.toByteArray(), StandardCharsets.UTF_8).trim();
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String truncateHeadUtf8(String text, int maxBytes) {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        if (bytes.length <= maxBytes) return text;
        int end = maxBytes;
        while (end > 0 && (bytes[end] & 0xC0) == 0x80) {
            end--;
        }
        return new String(bytes, 0, end, StandardCharsets.UTF_8);
    }
}
