package dev.minibook.app;

import androidx.annotation.Nullable;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Atomic native position journal (`ARCHITECTURE.md` §7.2, §8.6):
 *   1. Writes `MiniBookData/speech-journal.json` for `speechReadJournal()` reconciliation.
 *   2. Updates `MiniBookData/books/<bookId>/state.json`'s `position` atomically on every
 *      `utterance-start` (preserving `bookmarks` and existing `fraction`) so killing the app
 *      or WebView during screen-off listening loses at most one sentence.
 *
 * Disk fsync writes are serialized onto a dedicated single-thread background executor (never
 * blocking the Android UI main thread) and synchronized via `AtomicFiles.lockForPath` so they
 * never race with `MiniBookPlugin` JS bridge filesystem ops or resurrect deleted books.
 */
public final class SpeechJournal {
    private static final String JOURNAL_REL_PATH = "speech-journal.json";
    private static final long FLUSH_TIMEOUT_SEC = 10L;

    private final File miniBookDataRoot;
    private final Object executorLock = new Object();
    @Nullable private ExecutorService writeExecutor;
    private boolean shutDown = false;

    public static final class Checkpoint {
        public final String bookId;
        public final int section;
        public final int offset;
        @Nullable public final String utteranceId;
        public final long wallMs;

        public Checkpoint(
            String bookId,
            int section,
            int offset,
            @Nullable String utteranceId,
            long wallMs
        ) {
            this.bookId = bookId;
            this.section = section;
            this.offset = offset;
            this.utteranceId = utteranceId;
            this.wallMs = wallMs;
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("bookId", bookId);
                obj.put("section", section);
                obj.put("offset", offset);
                if (utteranceId != null) {
                    obj.put("utteranceId", utteranceId);
                }
                obj.put("wallMs", wallMs);
            } catch (org.json.JSONException ignored) {}
            return obj;
        }
    }

    public SpeechJournal(File miniBookDataRoot) {
        this.miniBookDataRoot = miniBookDataRoot;
    }

    @Nullable
    private ExecutorService ensureWriteExecutor() {
        synchronized (executorLock) {
            if (shutDown) return null;
            if (writeExecutor == null) {
                writeExecutor = Executors.newSingleThreadExecutor(r -> {
                    Thread t = new Thread(r, "MiniBook-SpeechJournal");
                    t.setDaemon(true);
                    return t;
                });
            }
            return writeExecutor;
        }
    }

    public void writeUtteranceStart(
        String bookId,
        int section,
        int offset,
        @Nullable String utteranceId,
        @Nullable String snippet,
        long wallMs
    ) {
        if (bookId == null) return;
        final String trimmedBookId = bookId.trim();
        if (trimmedBookId.isEmpty()) return;

        ExecutorService exec = ensureWriteExecutor();
        if (exec == null) return;
        try {
            exec.execute(() -> writeUtteranceStartSync(
                trimmedBookId,
                section,
                offset,
                utteranceId,
                snippet,
                wallMs
            ));
        } catch (RejectedExecutionException ignored) {
            // Executor already shut down during service teardown
        }
    }

    /**
     * Waits until all previously submitted background journal writes have completed and fsynced.
     * Intended for background reconciliation threads (`speechReadJournal`) and unit tests.
     */
    public void flush() {
        ExecutorService exec;
        synchronized (executorLock) {
            exec = writeExecutor;
        }
        if (exec == null) return;
        if (exec.isShutdown()) {
            try {
                exec.awaitTermination(FLUSH_TIMEOUT_SEC, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            return;
        }
        try {
            exec.submit(() -> {}).get(FLUSH_TIMEOUT_SEC, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (Exception ignored) {
            // Best-effort drain if shut down concurrently
        }
    }

    /**
     * Initiates orderly shutdown of the background writer thread without blocking the caller.
     */
    public void shutdown() {
        ExecutorService exec;
        synchronized (executorLock) {
            shutDown = true;
            exec = writeExecutor;
        }
        if (exec != null) {
            exec.shutdown();
        }
    }

    private void writeUtteranceStartSync(
        String bookId,
        int section,
        int offset,
        @Nullable String utteranceId,
        @Nullable String snippet,
        long wallMs
    ) {
        Checkpoint cp = new Checkpoint(bookId, section, offset, utteranceId, wallMs);
        try {
            AtomicFiles.writeAtomic(
                miniBookDataRoot,
                JOURNAL_REL_PATH,
                cp.toJson().toString().getBytes(StandardCharsets.UTF_8)
            );
        } catch (Exception ignored) {
            // best-effort journal write
        }

        // Also update books/<bookId>/state.json atomically (same schema as FileLibraryStore.ts)
        String stateRelPath = "books/" + bookId + "/state.json";
        try {
            File stateFile = AtomicFiles.resolveInJail(miniBookDataRoot, stateRelPath, false);
            synchronized (AtomicFiles.lockForPath(miniBookDataRoot, stateFile)) {
                File bookDir = stateFile.getParentFile();
                File indexFile = bookDir != null ? new File(bookDir, "index.json") : null;
                if (bookDir == null
                    || !bookDir.isDirectory()
                    || indexFile == null
                    || !indexFile.isFile()) {
                    // Deleted book guard: never resurrect books/<id>/state.json when index.json is absent.
                    return;
                }

                JSONObject stateJson = readExistingJson(stateFile);
                JSONArray bookmarks = stateJson != null ? stateJson.optJSONArray("bookmarks") : null;
                if (bookmarks == null) {
                    bookmarks = new JSONArray();
                }

                double preservedFraction = 0.0;
                String preservedSnippet = snippet != null ? snippet : "";
                if (stateJson != null) {
                    JSONObject prevPos = stateJson.optJSONObject("position");
                    if (prevPos != null) {
                        preservedFraction = prevPos.optDouble("fraction", 0.0);
                        if (preservedSnippet.isEmpty()) {
                            preservedSnippet = prevPos.optString("snippet", "");
                        }
                    }
                }
                if (preservedSnippet.length() > 32) {
                    preservedSnippet = preservedSnippet.substring(0, 32);
                }

                JSONObject nextPos = new JSONObject();
                nextPos.put("section", Math.max(0, section));
                nextPos.put("offset", Math.max(0, offset));
                nextPos.put("fraction", preservedFraction);
                nextPos.put("snippet", preservedSnippet);
                nextPos.put("updatedAt", wallMs);

                JSONObject nextState = new JSONObject();
                nextState.put("position", nextPos);
                nextState.put("bookmarks", bookmarks);

                AtomicFiles.writeAtomicFile(
                    stateFile,
                    nextState.toString().getBytes(StandardCharsets.UTF_8)
                );
            }
        } catch (Exception ignored) {
            // ignore if book directory was removed concurrently or bookId is invalid
        }
    }

    @Nullable
    public Checkpoint readCheckpoint() {
        flush();
        return readCheckpoint(miniBookDataRoot);
    }

    @Nullable
    public static Checkpoint readCheckpoint(File miniBookDataRoot) {
        try {
            File f = AtomicFiles.resolveInJail(miniBookDataRoot, JOURNAL_REL_PATH, false);
            synchronized (AtomicFiles.lockForPath(miniBookDataRoot, f)) {
                JSONObject obj = readExistingJson(f);
                if (obj == null) return null;
                String bookId = obj.optString("bookId", "");
                if (bookId.isEmpty()) return null;
                int section = obj.optInt("section", 0);
                int offset = obj.optInt("offset", 0);
                String utteranceId = obj.has("utteranceId") && !obj.isNull("utteranceId")
                    ? obj.optString("utteranceId")
                    : null;
                long wallMs = obj.optLong("wallMs", 0L);
                return new Checkpoint(bookId, section, offset, utteranceId, wallMs);
            }
        } catch (Exception e) {
            return null;
        }
    }

    @Nullable
    private static JSONObject readExistingJson(File file) {
        if (file == null || !file.exists() || !file.isFile()) return null;
        try {
            byte[] raw = Files.readAllBytes(file.toPath());
            return new JSONObject(new String(raw, StandardCharsets.UTF_8));
        } catch (Exception e) {
            return null;
        }
    }
}
