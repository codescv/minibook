package dev.minibook.app;

import androidx.annotation.Nullable;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * Pure-JVM path confinement, WebView local-request guarding, speech-audio jailing, and RFC 3986
 * file-URL encoding helpers for MiniBook Android.
 */
final class MiniBookFileAccessGuard {
    static final String CAPACITOR_FILE_PREFIX = "/_capacitor_file_";
    static final String CAPACITOR_CONTENT_PREFIX = "/_capacitor_content_";
    static final String MINIBOOK_DATA_DIR_NAME = "MiniBookData";
    static final String SPEECH_CACHE_DIR_NAME = "speech";
    static final String VIBE_OTA_DIR_NAME = "vibe_ota";
    static final String SHARED_PREFS_DIR_NAME = "shared_prefs";
    private static final String NATIVE_BRIDGE_ASSET = "native-bridge.js";
    private static final int MAX_SYMLINK_HOPS = 40;
    private static final char[] HEX = "0123456789ABCDEF".toCharArray();

    private MiniBookFileAccessGuard() {}

    /**
     * Validates a local WebView server path ({@code https://localhost/...}) before it reaches
     * Capacitor's {@code WebViewLocalServer} / {@code AndroidProtocolHandler}:
     * <ul>
     *   <li>Rejects {@code ..}, {@code \}, and NUL/CR/LF across raw, percent-decoded, and leniently
     *       decoded paths (closing OTA {@code BASE_PATH + url.getPath()} traversal).</li>
     *   <li>Rejects {@code native-bridge.js} by basename (case-insensitive).</li>
     *   <li>Unconditionally rejects all {@code /_capacitor_content_} requests (0 callers in MiniBook).</li>
     *   <li>Confines {@code /_capacitor_file_} strictly to canonical non-symlink regular files inside
     *       {@code <filesDir>/MiniBookData} or {@code booksExportRoot}.</li>
     * </ul>
     */
    static boolean isAllowedWebViewLocalPath(
        @Nullable String encodedPath,
        @Nullable String decodedPath,
        @Nullable File filesDir,
        @Nullable File booksExportRoot
    ) {
        if ((encodedPath == null || encodedPath.isEmpty())
            && (decodedPath == null || decodedPath.isEmpty())) {
            return true;
        }
        String raw = encodedPath != null ? encodedPath : decodedPath;
        String decoded = decodedPath != null ? decodedPath : lenientPercentDecode(raw);
        String lenientRaw = lenientPercentDecode(raw);

        if (hasUnsafePathSyntax(raw)
            || hasUnsafePathSyntax(decoded)
            || hasUnsafePathSyntax(lenientRaw)) {
            return false;
        }

        if (isNativeBridgeAssetPath(raw)
            || isNativeBridgeAssetPath(decoded)
            || isNativeBridgeAssetPath(lenientRaw)) {
            return false;
        }

        String rawLower = raw.toLowerCase(Locale.ROOT);
        String decodedLower = decoded.toLowerCase(Locale.ROOT);
        String lenientLower = lenientRaw.toLowerCase(Locale.ROOT);

        // Unconditionally deny ALL /_capacitor_content_ requests (0 callers in MiniBook).
        if (rawLower.contains(CAPACITOR_CONTENT_PREFIX)
            || decodedLower.contains(CAPACITOR_CONTENT_PREFIX)
            || lenientLower.contains(CAPACITOR_CONTENT_PREFIX)) {
            return false;
        }

        boolean mentionsFilePrefix =
            rawLower.contains(CAPACITOR_FILE_PREFIX)
                || decodedLower.contains(CAPACITOR_FILE_PREFIX)
                || lenientLower.contains(CAPACITOR_FILE_PREFIX);
        if (mentionsFilePrefix) {
            if (!rawLower.startsWith(CAPACITOR_FILE_PREFIX)
                || !decodedLower.startsWith(CAPACITOR_FILE_PREFIX)) {
                return false;
            }
            String subPath = decoded.substring(CAPACITOR_FILE_PREFIX.length());
            if (!subPath.startsWith("/")) {
                return false;
            }
            return resolveAllowedWebViewFile(filesDir, booksExportRoot, subPath) != null;
        }

        return true;
    }

    /**
     * Resolves an absolute file path for {@code /_capacitor_file_} strictly to a canonical
     * non-symlink regular file under {@code <filesDir>/MiniBookData} or {@code booksExportRoot},
     * rejecting {@code vibe_ota}, {@code shared_prefs}, symlinks, directories, and outside paths.
     */
    @Nullable
    static File resolveAllowedWebViewFile(
        @Nullable File filesDir,
        @Nullable File booksExportRoot,
        @Nullable String absolutePath
    ) {
        if (absolutePath == null) return null;
        String trimmed = absolutePath.trim();
        if (trimmed.isEmpty() || !trimmed.startsWith("/") || hasUnsafePathSyntax(trimmed)) {
            return null;
        }
        if (trimmed.contains("://") || trimmed.toLowerCase(Locale.ROOT).startsWith("file:")) {
            return null;
        }

        List<File> allowedRoots = new ArrayList<>(2);
        if (filesDir != null) {
            allowedRoots.add(new File(filesDir, MINIBOOK_DATA_DIR_NAME));
        }
        if (booksExportRoot != null) {
            allowedRoots.add(booksExportRoot);
        }
        if (allowedRoots.isEmpty()) {
            return null;
        }
        return resolveRegularNonSymlinkFileUnderRoots(trimmed, allowedRoots);
    }

    /**
     * Confines {@code speechAttachAudio}'s {@code path} strictly to canonical non-symlink regular
     * files beneath {@code <cacheDir>/speech}.
     */
    @Nullable
    static File resolveAllowedSpeechAudioFile(@Nullable File cacheDir, @Nullable String rawPath) {
        if (cacheDir == null || rawPath == null) return null;
        String trimmed = rawPath.trim();
        if (trimmed.isEmpty() || !trimmed.startsWith("/") || hasUnsafePathSyntax(trimmed)) {
            return null;
        }
        if (trimmed.contains("://") || trimmed.toLowerCase(Locale.ROOT).startsWith("file:")) {
            return null;
        }
        File speechRoot = new File(cacheDir, SPEECH_CACHE_DIR_NAME);
        return resolveRegularNonSymlinkFileUnderRoots(trimmed, Collections.singletonList(speechRoot));
    }

    /**
     * Builds {@code <localBase>/_capacitor_file_<rfc3986-encoded-path>} using pure-Java UTF-8
     * path-segment encoding so filenames containing {@code #}, {@code %}, {@code ?}, spaces, or
     * non-ASCII characters decode cleanly in {@code WebViewLocalServer}.
     */
    static String buildFileUrl(@Nullable String localBase, String absolutePath) {
        String base = (localBase == null || localBase.trim().isEmpty())
            ? "https://localhost"
            : localBase.trim();
        while (base.endsWith("/")) {
            base = base.substring(0, base.length() - 1);
        }
        String normalizedPath = absolutePath.startsWith("/") ? absolutePath : ("/" + absolutePath);
        return base + CAPACITOR_FILE_PREFIX + encodePathSegmentsUtf8(normalizedPath);
    }

    /**
     * Pure-Java RFC 3986 UTF-8 path-segment percent-encoder (never relies on
     * {@code android.net.Uri.encode}). Preserves {@code /} separators and unreserved ASCII
     * characters ({@code A-Z a-z 0-9 - . _ ~}); percent-encodes all other UTF-8 bytes including
     * {@code #}, {@code %}, {@code ?}, spaces, and non-ASCII characters.
     */
    static String encodePathSegmentsUtf8(String path) {
        if (path == null || path.isEmpty()) {
            return "";
        }
        byte[] utf8 = path.getBytes(StandardCharsets.UTF_8);
        StringBuilder sb = new StringBuilder(utf8.length * 2);
        for (byte rawByte : utf8) {
            int b = rawByte & 0xFF;
            if (b == '/' || isRfc3986Unreserved(b)) {
                sb.append((char) b);
            } else {
                sb.append('%');
                sb.append(HEX[(b >>> 4) & 0x0F]);
                sb.append(HEX[b & 0x0F]);
            }
        }
        return sb.toString();
    }

    private static boolean isRfc3986Unreserved(int b) {
        return (b >= 'A' && b <= 'Z')
            || (b >= 'a' && b <= 'z')
            || (b >= '0' && b <= '9')
            || b == '-'
            || b == '.'
            || b == '_'
            || b == '~';
    }

    @Nullable
    private static File resolveRegularNonSymlinkFileUnderRoots(
        String absolutePath,
        List<File> allowedRoots
    ) {
        try {
            Path rawCandidate = new File(absolutePath).toPath().toAbsolutePath().normalize();
            Path canonicalTarget = canonicalizePath(rawCandidate);
            if (canonicalTarget == null) {
                return null;
            }
            if (hasProtectedSegment(canonicalTarget)) {
                return null;
            }
            if (!Files.isRegularFile(canonicalTarget, LinkOption.NOFOLLOW_LINKS)) {
                return null;
            }
            if (Files.isSymbolicLink(rawCandidate)) {
                return null;
            }

            for (File root : allowedRoots) {
                if (root == null) continue;
                Path rootRawAbs = root.toPath().toAbsolutePath().normalize();
                Path rootCanonical = canonicalizePath(rootRawAbs);
                if (rootCanonical == null) continue;
                if (!canonicalTarget.startsWith(rootCanonical)
                    || canonicalTarget.equals(rootCanonical)) {
                    continue;
                }
                if (containsSymlinkAtOrBeneathRoot(rawCandidate, rootRawAbs, rootCanonical)) {
                    return null;
                }
                return canonicalTarget.toFile();
            }
            return null;
        } catch (Exception e) {
            return null;
        }
    }

    private static boolean containsSymlinkAtOrBeneathRoot(
        Path rawCandidate,
        Path rootRawAbs,
        Path rootCanonical
    ) {
        Path cur = rawCandidate;
        while (true) {
            if (cur.equals(rootRawAbs) || cur.equals(rootCanonical)) {
                return false;
            }
            if (Files.isSymbolicLink(cur)) {
                return true;
            }
            if (Files.exists(cur, LinkOption.NOFOLLOW_LINKS)) {
                try {
                    if (cur.toRealPath().equals(rootCanonical)) {
                        return false;
                    }
                } catch (IOException e) {
                    return true;
                }
            }
            Path parent = cur.getParent();
            if (parent == null || parent.equals(cur)) {
                return true;
            }
            cur = parent;
        }
    }

    private static boolean hasProtectedSegment(Path canonicalPath) {
        for (int i = 0; i < canonicalPath.getNameCount(); i++) {
            String seg = canonicalPath.getName(i).toString();
            if (VIBE_OTA_DIR_NAME.equalsIgnoreCase(seg)
                || SHARED_PREFS_DIR_NAME.equalsIgnoreCase(seg)) {
                return true;
            }
        }
        return false;
    }

    private static boolean isNativeBridgeAssetPath(String path) {
        String trimmed = stripTrailingSeparator(path);
        int slash = trimmed.lastIndexOf('/');
        String lastSegment = slash >= 0 ? trimmed.substring(slash + 1) : trimmed;
        return NATIVE_BRIDGE_ASSET.equalsIgnoreCase(lastSegment);
    }

    private static String stripTrailingSeparator(String path) {
        String s = path;
        while (s.length() > 1 && s.endsWith("/")) {
            s = s.substring(0, s.length() - 1);
        }
        return s;
    }

    static String lenientPercentDecode(@Nullable String value) {
        if (value == null || value.indexOf('%') < 0) return value != null ? value : "";
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        ByteArrayOutputStream out = new ByteArrayOutputStream(bytes.length);
        int i = 0;
        while (i < bytes.length) {
            if (bytes[i] == '%' && i + 2 < bytes.length) {
                int hi = hexDigit(bytes[i + 1]);
                int lo = hexDigit(bytes[i + 2]);
                if (hi >= 0 && lo >= 0) {
                    out.write((hi << 4) | lo);
                    i += 3;
                    continue;
                }
            }
            out.write(bytes[i]);
            i++;
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static int hexDigit(byte b) {
        if (b >= '0' && b <= '9') return b - '0';
        if (b >= 'a' && b <= 'f') return b - 'a' + 10;
        if (b >= 'A' && b <= 'F') return b - 'A' + 10;
        return -1;
    }

    /**
     * Resolves symlinks from the nearest existing ancestor (also following dangling symlinks up
     * to {@value #MAX_SYMLINK_HOPS} hops) and re-appends non-existent trailing components.
     */
    @Nullable
    static Path canonicalizePath(Path input) {
        Path current = input.toAbsolutePath().normalize();
        List<Path> trailing = new ArrayList<>();
        int hops = 0;

        while (true) {
            if (Files.exists(current)) {
                try {
                    Path result = current.toRealPath();
                    for (int i = trailing.size() - 1; i >= 0; i--) {
                        result = result.resolve(trailing.get(i));
                    }
                    return result.normalize();
                } catch (IOException e) {
                    return null;
                }
            }
            if (Files.isSymbolicLink(current)) {
                hops++;
                if (hops > MAX_SYMLINK_HOPS) {
                    return null;
                }
                try {
                    Path linkDest = Files.readSymbolicLink(current);
                    Path parent = current.getParent();
                    Path resolvedParent = parent;
                    if (parent != null && Files.exists(parent, LinkOption.NOFOLLOW_LINKS)) {
                        try {
                            resolvedParent = parent.toRealPath();
                        } catch (IOException ignored) {
                            resolvedParent = parent;
                        }
                    }
                    Path target = linkDest.isAbsolute() || resolvedParent == null
                        ? linkDest
                        : resolvedParent.resolve(linkDest);
                    for (int i = trailing.size() - 1; i >= 0; i--) {
                        target = target.resolve(trailing.get(i));
                    }
                    current = target.toAbsolutePath().normalize();
                    trailing.clear();
                    continue;
                } catch (IOException e) {
                    return null;
                }
            }
            Path parent = current.getParent();
            Path fileName = current.getFileName();
            if (parent == null || fileName == null || parent.equals(current)) {
                Path result = current;
                for (int i = trailing.size() - 1; i >= 0; i--) {
                    result = result.resolve(trailing.get(i));
                }
                return result.normalize();
            }
            trailing.add(fileName);
            current = parent;
        }
    }

    static boolean hasUnsafePathSyntax(@Nullable String value) {
        if (value == null) return false;
        if (containsControlOrNul(value) || value.indexOf('\\') >= 0) {
            return true;
        }
        String[] parts = value.split("/");
        for (String part : parts) {
            if ("..".equals(part)) {
                return true;
            }
        }
        return false;
    }

    private static boolean containsControlOrNul(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '\0' || c == '\r' || c == '\n') {
                return true;
            }
        }
        return false;
    }
}
