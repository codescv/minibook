package dev.minibook.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okio.Buffer;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class ApkUpdaterSupportTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private static byte[] buildMinimalApkBytes(boolean includeManifest) throws Exception {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        try (ZipOutputStream zos = new ZipOutputStream(baos)) {
            if (includeManifest) {
                zos.putNextEntry(new ZipEntry("AndroidManifest.xml"));
                zos.write("manifest-placeholder".getBytes(StandardCharsets.UTF_8));
                zos.closeEntry();
            }
            zos.putNextEntry(new ZipEntry("classes.dex"));
            byte[] pad = new byte[4096];
            int state = 0x12345678;
            for (int i = 0; i < pad.length; i++) {
                state = state * 1664525 + 1013904223;
                pad[i] = (byte) ((state >>> 24) & 0xFF);
            }
            zos.write(pad);
            zos.closeEntry();
        }
        return baos.toByteArray();
    }

    private static String sha256Hex(byte[] bytes) throws Exception {
        return ApkUpdaterSupport.bytesToHexLower(
            MessageDigest.getInstance("SHA-256").digest(bytes)
        );
    }

    @Test
    public void enforcesHttpsAndGithubHostAllowlist() throws Exception {
        ApkUpdaterSupport strict = new ApkUpdaterSupport();
        strict.validateAllowedUrl(
            new java.net.URL("https://github.com/codescv/minibook/releases/download/v0.2.17/minibook-v0.2.17.apk")
        );
        strict.validateAllowedUrl(
            new java.net.URL("https://release-assets.githubusercontent.com/github-production-release-asset/foo.apk")
        );
        strict.validateAllowedUrl(
            new java.net.URL("https://objects.githubusercontent.com/foo.apk")
        );

        try {
            strict.validateAllowedUrl(new java.net.URL("http://github.com/codescv/minibook/a.apk"));
            fail("Expected HTTP rejection");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("non-HTTPS"));
        }

        try {
            strict.validateAllowedUrl(new java.net.URL("https://evil.example.com/minibook.apk"));
            fail("Expected untrusted host rejection");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("untrusted host"));
        }

        try {
            strict.validateAllowedUrl(new java.net.URL("https://user:pass@github.com/codescv/minibook/a.apk"));
            fail("Expected userInfo rejection");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("userInfo"));
        }

        try {
            strict.validateAllowedUrl(new java.net.URL("https://github.com:8443/codescv/minibook/a.apk"));
            fail("Expected non-443 port rejection");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("non-443"));
        }
    }

    @Test
    public void parsesSha256SumsAndSanitizesVersionStrings() {
        String sums = "# comment\n"
            + "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90  dist/minibook-v0.2.17.apk\n"
            + "1111111111111111111111111111111111111111111111111111111111111111 *other.apk\n"
            + "not-a-valid-hash  bad.apk\n";
        Map<String, String> parsed = ApkUpdaterSupport.parseSha256Sums(sums);
        assertEquals(2, parsed.size());
        assertEquals(
            "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
            parsed.get("minibook-v0.2.17.apk")
        );
        assertEquals(
            "1111111111111111111111111111111111111111111111111111111111111111",
            parsed.get("other.apk")
        );
        assertEquals("0.2.17", ApkUpdaterSupport.sanitizeVersion("..0.2.17"));
        assertEquals("0.2.17_beta", ApkUpdaterSupport.sanitizeVersion("0.2.17/beta"));
    }

    @Test
    public void downloadsThroughRedirectVerifiesSha256AndManifestAndCleansStaleCache() throws Exception {
        byte[] apkBytes = buildMinimalApkBytes(true);
        String expectedSha = sha256Hex(apkBytes);

        File updatesDir = tmp.newFolder("updates");
        File staleApk = new File(updatesDir, "minibook-0.2.15.apk");
        try (FileOutputStream fos = new FileOutputStream(staleApk)) {
            fos.write(new byte[] { 1, 2, 3 });
        }

        try (MockWebServer server = new MockWebServer()) {
            server.start();
            // 1. SHA256SUMS.txt
            server.enqueue(
                new MockResponse()
                    .setResponseCode(200)
                    .setBody(expectedSha + "  minibook-v0.2.17.apk\n")
            );
            // 2. 302 Redirect -> APK
            server.enqueue(
                new MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", server.url("/assets/minibook-v0.2.17.apk").toString())
            );
            // 3. Final APK payload
            server.enqueue(
                new MockResponse()
                    .setResponseCode(200)
                    .addHeader("Content-Type", "application/vnd.android.package-archive")
                    .setBody(new Buffer().write(apkBytes))
            );

            ApkUpdaterSupport support = new ApkUpdaterSupport(true);
            AtomicBoolean validatorCalled = new AtomicBoolean(false);
            List<Integer> percents = new ArrayList<>();

            ApkUpdaterSupport.DownloadResult res = support.downloadAndVerifyApk(
                updatesDir,
                server.url("/download/minibook-v0.2.17.apk").toString(),
                "0.2.17",
                apkBytes.length,
                null,
                server.url("/download/SHA256SUMS.txt").toString(),
                "minibook-v0.2.17.apk",
                f -> {
                    assertTrue(f.getName().endsWith(".apk.tmp"));
                    validatorCalled.set(true);
                },
                (done, total, pct) -> percents.add(pct)
            );

            assertTrue(validatorCalled.get());
            assertEquals("minibook-0.2.17.apk", res.apkFile.getName());
            assertTrue(res.apkFile.isFile());
            assertEquals(apkBytes.length, res.sizeBytes);
            assertEquals(expectedSha, res.sha256Hex);
            assertFalse(new File(updatesDir, "minibook-0.2.17.apk.tmp").exists());
            assertFalse("Stale cached APK should be cleaned up", staleApk.exists());
            assertTrue(percents.contains(100));
        }
    }

    @Test
    public void rejectsSha256MismatchAndDeletesTempFile() throws Exception {
        byte[] apkBytes = buildMinimalApkBytes(true);
        File updatesDir = tmp.newFolder("updates_bad_sha");

        try (MockWebServer server = new MockWebServer()) {
            server.start();
            server.enqueue(
                new MockResponse()
                    .setResponseCode(200)
                    .setBody(new Buffer().write(apkBytes))
            );

            ApkUpdaterSupport support = new ApkUpdaterSupport(true);
            try {
                support.downloadAndVerifyApk(
                    updatesDir,
                    server.url("/minibook-v0.2.17.apk").toString(),
                    "0.2.17",
                    apkBytes.length,
                    "0000000000000000000000000000000000000000000000000000000000000000",
                    null,
                    null,
                    null,
                    null
                );
                fail("Expected SHA-256 mismatch rejection");
            } catch (SecurityException expected) {
                assertTrue(expected.getMessage().contains("SHA-256 mismatch"));
            }

            assertFalse(new File(updatesDir, "minibook-0.2.17.apk").exists());
            assertFalse(new File(updatesDir, "minibook-0.2.17.apk.tmp").exists());
        }
    }

    @Test
    public void rejectsHtmlResponseZipWithoutManifestAndExcessiveRedirects() throws Exception {
        File updatesDir = tmp.newFolder("updates_reject");
        ApkUpdaterSupport support = new ApkUpdaterSupport(true);

        try (MockWebServer server = new MockWebServer()) {
            server.start();

            // 1. text/html response
            server.enqueue(
                new MockResponse()
                    .setResponseCode(200)
                    .addHeader("Content-Type", "text/html; charset=utf-8")
                    .setBody("<html>Not found</html>")
            );
            try {
                support.downloadAndVerifyApk(
                    updatesDir, server.url("/html").toString(), "0.2.17", -1L, null, null, null, null, null
                );
                fail("Expected text/html rejection");
            } catch (Exception expected) {
                assertTrue(expected.getMessage().contains("text/html"));
            }

            // 2. ZIP missing AndroidManifest.xml
            byte[] noManifestZip = buildMinimalApkBytes(false);
            server.enqueue(
                new MockResponse()
                    .setResponseCode(200)
                    .setBody(new Buffer().write(noManifestZip))
            );
            try {
                support.downloadAndVerifyApk(
                    updatesDir, server.url("/nomanifest").toString(), "0.2.17", -1L, null, null, null, null, null
                );
                fail("Expected missing AndroidManifest.xml rejection");
            } catch (SecurityException expected) {
                assertTrue(expected.getMessage().contains("AndroidManifest.xml"));
            }

            // 3. >5 redirects
            for (int i = 0; i < 6; i++) {
                server.enqueue(
                    new MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", server.url("/hop" + i).toString())
                );
            }
            try {
                support.downloadAndVerifyApk(
                    updatesDir, server.url("/loop").toString(), "0.2.17", -1L, null, null, null, null, null
                );
                fail("Expected redirect cap rejection");
            } catch (Exception expected) {
                assertTrue(expected.getMessage().contains("Too many redirects"));
            }
        }
    }

    @Test
    public void resolveSafeCachedApkEnforcesCanonicalDirectoryBoundary() throws Exception {
        File root = tmp.newFolder("cache_root");
        File updatesDir = new File(root, "updates");
        File siblingEvil = new File(root, "updates-evil");
        assertTrue(updatesDir.mkdirs());
        assertTrue(siblingEvil.mkdirs());

        File goodApk = new File(updatesDir, "minibook-0.2.17.apk");
        File evilApk = new File(siblingEvil, "minibook-0.2.17.apk");
        File notApk = new File(updatesDir, "notes.txt");
        try (FileOutputStream f1 = new FileOutputStream(goodApk);
             FileOutputStream f2 = new FileOutputStream(evilApk);
             FileOutputStream f3 = new FileOutputStream(notApk)) {
            f1.write(1);
            f2.write(2);
            f3.write(3);
        }

        assertNotNull(ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, goodApk.getAbsolutePath()));
        assertNull(
            "Partial prefix sibling directory must be rejected",
            ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, evilApk.getAbsolutePath())
        );
        assertNull(
            "Path traversal outside updatesDir must be rejected",
            ApkUpdaterSupport.resolveSafeCachedApk(
                updatesDir,
                updatesDir.getAbsolutePath() + "/../updates-evil/minibook-0.2.17.apk"
            )
        );
        assertNull(
            "Non-.apk file must be rejected",
            ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, notApk.getAbsolutePath())
        );
    }
}
