package dev.minibook.app;

import java.util.List;

/** Pure-JVM abstraction for collecting recent per-PID logcat lines. */
interface ProcessLogcatReader {
    List<String> readRecent(int pid, long windowMs, int maxLines, long timeoutMs);
}
