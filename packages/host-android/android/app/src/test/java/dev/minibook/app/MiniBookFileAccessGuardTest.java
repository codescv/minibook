package dev.minibook.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Pure-JVM regression tests for {@link MiniBookFileAccessGuard}:
 * <ul>
 *   <li>WebView local path guard blocks {@code ..}, {@code \}, NUL, {@code native-bridge.js},
 *       ALL {@code /_capacitor_content_} requests, and confines {@code /_capacitor_file_} strictly
 *       to canonical non-symlink regular files inside {@code MiniBookData} or
 *       {@code booksExportRoot}.</li>
 *   <li>{@code resolveAllowedSpeechAudioFile} confines {@code speechAttachAudio} strictly to
 *       canonical non-symlink regular files inside {@code <cacheDir>/speech}.</li>
 *   <li>{@code buildFileUrl} / {@code encodePathSegmentsUtf8} encodes {@code #}, {@code %},
 *       {@code ?}, spaces, and Unicode via pure Java (no {@code android.net.Uri.encode}).</li>
 * </ul>
 */
public class MiniBookFileAccessGuardTest {
    @Rule
    public final TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void webViewLocalPathGuard_allowsAssetsAndConfinedFiles_blocksEscapesAndContent()
        throws IOException {
        File filesDir = tmp.newFolder("files");
        File dataRoot = new File(filesDir, "MiniBookData");
        File booksMeta = new File(dataRoot, "books/b_1");
        assertTrue(booksMeta.mkdirs());
        File exportBooksRoot = tmp.newFolder("exported_books");
        File vibeOtaDir = new File(filesDir, "vibe_ota");
        assertTrue(vibeOtaDir.mkdirs());
        File sharedPrefsDir = tmp.newFolder("shared_prefs");
        File cacheDir = tmp.newFolder("cache");

        File bookInData = new File(booksMeta, "cover.png");
        Files.write(bookInData.toPath(), new byte[] { 1, 2, 3, 4 });
        File bookInExport = new File(exportBooksRoot, "三体 #1 100%? Edition.epub");
        Files.write(bookInExport.toPath(), "epub-bytes".getBytes(StandardCharsets.UTF_8));
        File otaState = new File(vibeOtaDir, "ota-state.json");
        Files.write(otaState.toPath(), "{\"schema\":1}".getBytes(StandardCharsets.UTF_8));
        File secretsXml = new File(sharedPrefsDir, "minibook_secrets.xml");
        Files.write(secretsXml.toPath(), "<map/>".getBytes(StandardCharsets.UTF_8));
        File cachedSpeech = new File(cacheDir, "speech.mp3");
        Files.write(cachedSpeech.toPath(), new byte[] { 9, 8, 7 });

        // Normal SPA routes and bundled assets remain allowed.
        assertTrue(MiniBookFileAccessGuard.isAllowedWebViewLocalPath("/", "/", filesDir, exportBooksRoot));
        assertTrue(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/index.html", "/index.html", filesDir, exportBooksRoot));
        assertTrue(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/index-abc123.js", "/assets/index-abc123.js", filesDir, exportBooksRoot));
        assertTrue(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/kokoro-g2p/v1/misaki_tables.json.gz",
            "/kokoro-g2p/v1/misaki_tables.json.gz",
            filesDir,
            exportBooksRoot
        ));

        // Regular files inside MiniBookData and booksExportRoot pass (including #, %, ?, Unicode).
        assertTrue(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + MiniBookFileAccessGuard.encodePathSegmentsUtf8(bookInData.getAbsolutePath()),
            "/_capacitor_file_" + bookInData.getAbsolutePath(),
            filesDir,
            exportBooksRoot
        ));
        assertTrue(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + MiniBookFileAccessGuard.encodePathSegmentsUtf8(bookInExport.getAbsolutePath()),
            "/_capacitor_file_" + bookInExport.getAbsolutePath(),
            filesDir,
            exportBooksRoot
        ));

        // ALL /_capacitor_content_ requests are unconditionally denied.
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_content_/com.android.externalstorage.documents/document/primary%3Abook.epub",
            "/_capacitor_content_/com.android.externalstorage.documents/document/primary:book.epub",
            filesDir,
            exportBooksRoot
        ));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_content_/dev.minibook.app.fileprovider/updates/minibook.apk",
            "/_capacitor_content_/dev.minibook.app.fileprovider/updates/minibook.apk",
            filesDir,
            exportBooksRoot
        ));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/%5fcapacitor_content_/com.example.provider/doc/1",
            "/_capacitor_content_/com.example.provider/doc/1",
            filesDir,
            exportBooksRoot
        ));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/nested/_capacitor_content_/com.example.provider/doc/1",
            "/nested/_capacitor_content_/com.example.provider/doc/1",
            filesDir,
            exportBooksRoot
        ));

        // /_capacitor_file_ into vibe_ota, shared_prefs, cacheDir, directories, and prefix bypasses blocked.
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + otaState.getAbsolutePath(),
            "/_capacitor_file_" + otaState.getAbsolutePath(),
            filesDir,
            exportBooksRoot
        ));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + secretsXml.getAbsolutePath(),
            "/_capacitor_file_" + secretsXml.getAbsolutePath(),
            filesDir,
            exportBooksRoot
        ));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + cachedSpeech.getAbsolutePath(),
            "/_capacitor_file_" + cachedSpeech.getAbsolutePath(),
            filesDir,
            exportBooksRoot
        ));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + booksMeta.getAbsolutePath(),
            "/_capacitor_file_" + booksMeta.getAbsolutePath(),
            filesDir,
            exportBooksRoot
        ));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/%5fcapacitor_file_" + bookInData.getAbsolutePath(),
            "/_capacitor_file_" + bookInData.getAbsolutePath(),
            filesDir,
            exportBooksRoot
        ));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/foo/_capacitor_file_" + bookInData.getAbsolutePath(),
            "/foo/_capacitor_file_" + bookInData.getAbsolutePath(),
            filesDir,
            exportBooksRoot
        ));

        // Symlinks (both escaping and internal) and dangling symlinks are blocked.
        Path escapeSymlink = booksMeta.toPath().resolve("escape.json");
        Files.createSymbolicLink(escapeSymlink, otaState.toPath());
        Path internalSymlink = booksMeta.toPath().resolve("alias.png");
        Files.createSymbolicLink(internalSymlink, bookInData.toPath());
        Path danglingSymlink = booksMeta.toPath().resolve("dangling.txt");
        Files.createSymbolicLink(danglingSymlink, Path.of("../../../../vibe_ota/missing.json"));
        Path dirSymlink = dataRoot.toPath().resolve("linked_dir");
        Files.createSymbolicLink(dirSymlink, booksMeta.toPath());

        for (Path sym : new Path[] {
            escapeSymlink,
            internalSymlink,
            danglingSymlink,
            dirSymlink.resolve("cover.png")
        }) {
            assertFalse(
                "Must reject symlink path: " + sym,
                MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
                    "/_capacitor_file_" + sym.toString(),
                    "/_capacitor_file_" + sym.toString(),
                    filesDir,
                    exportBooksRoot
                )
            );
        }

        // OTA BASE_PATH traversal, backslash, NUL, and native-bridge.js blocked.
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/%2e%2e/ota-state.json", "/../ota-state.json", filesDir, exportBooksRoot));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/%2e%2e/ota-state.json", "/%2e%2e/ota-state.json", filesDir, exportBooksRoot));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/../../vibe_ota/ota-state.json",
            "/assets/../../vibe_ota/ota-state.json",
            filesDir,
            exportBooksRoot
        ));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/a%5cb.js", "/assets/a\\b.js", filesDir, exportBooksRoot));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/a%00b.js", "/assets/a%00b.js", filesDir, exportBooksRoot));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/native-bridge.js", "/native-bridge.js", filesDir, exportBooksRoot));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/sub/NATIVE-BRIDGE.JS", "/sub/NATIVE-BRIDGE.JS", filesDir, exportBooksRoot));
        assertFalse(MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            "/%6eative-bridge.js", "/native-bridge.js", filesDir, exportBooksRoot));
    }

    @Test
    public void speechAudioJail_allowsOnlyRegularNonSymlinkFilesUnderCacheSpeech()
        throws IOException {
        File cacheDir = tmp.newFolder("speech_cache_root");
        File speechDir = new File(cacheDir, "speech");
        assertTrue(speechDir.mkdirs());
        File validAudio = new File(speechDir, "abcdef0123456789.mp3");
        Files.write(validAudio.toPath(), new byte[] { 1, 2, 3 });

        File siblingCacheFile = new File(cacheDir, "updates/app.apk");
        assertTrue(siblingCacheFile.getParentFile().mkdirs());
        Files.write(siblingCacheFile.toPath(), new byte[] { 4, 5, 6 });
        File outsideFile = tmp.newFile("outside_audio.mp3");

        File resolved = MiniBookFileAccessGuard.resolveAllowedSpeechAudioFile(
            cacheDir, validAudio.getAbsolutePath());
        assertNotNull(resolved);
        assertEquals(validAudio.getCanonicalFile(), resolved);

        // Reject outside cache/speech, directories, relative paths, file:// URIs, traversal, and symlinks.
        Path symOutside = speechDir.toPath().resolve("sym_outside.mp3");
        Files.createSymbolicLink(symOutside, outsideFile.toPath());
        Path symInside = speechDir.toPath().resolve("sym_inside.mp3");
        Files.createSymbolicLink(symInside, validAudio.toPath());
        Path symDangling = speechDir.toPath().resolve("sym_dangling.mp3");
        Files.createSymbolicLink(symDangling, Path.of("../updates/missing.mp3"));

        String[] denied = new String[] {
            siblingCacheFile.getAbsolutePath(),
            outsideFile.getAbsolutePath(),
            speechDir.getAbsolutePath(),
            new File(speechDir, "nonexistent.mp3").getAbsolutePath(),
            "speech/abcdef0123456789.mp3",
            "file://" + validAudio.getAbsolutePath(),
            speechDir.getAbsolutePath() + "/../updates/app.apk",
            validAudio.getAbsolutePath() + "\0.mp3",
            speechDir.getAbsolutePath() + "\\a.mp3",
            symOutside.toString(),
            symInside.toString(),
            symDangling.toString(),
            "",
            null
        };
        for (String bad : denied) {
            assertNull(
                "Must reject speech audio path: " + bad,
                MiniBookFileAccessGuard.resolveAllowedSpeechAudioFile(cacheDir, bad)
            );
        }
    }

    @Test
    public void fsFileUrlEncoder_encodesHashPercentQuestionSpacesAndUnicodeInPureJava() {
        String rawPath = "/data/user/0/dev.minibook.app/files/MiniBookData/books/C# 100% Guide? (三体).epub";
        String url = MiniBookFileAccessGuard.buildFileUrl("https://localhost/", rawPath);

        assertEquals(
            "https://localhost/_capacitor_file_/data/user/0/dev.minibook.app/files/MiniBookData/books/"
                + "C%23%20100%25%20Guide%3F%20%28%E4%B8%89%E4%BD%93%29.epub",
            url
        );
        assertFalse("URL must not contain unencoded #", url.contains("#"));
        assertFalse("URL must not contain unencoded ?", url.contains("?"));
        assertFalse("URL must not contain raw space", url.contains(" "));

        // Single decode (matching WebViewLocalServer's url.getPath()) reproduces the exact path.
        String encodedPath = url.substring("https://localhost".length());
        String decodedOnce = MiniBookFileAccessGuard.lenientPercentDecode(encodedPath);
        assertEquals("/_capacitor_file_" + rawPath, decodedOnce);
    }
}
