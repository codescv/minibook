package dev.minibook.app.ota;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import dev.minibook.app.MiniBookOtaConfig;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class VibeOtaManagerTest {
    private File tempDir;
    private KeyPair keyPair;
    private String pubKeySpkiB64;

    @Before
    public void setUp() throws Exception {
        tempDir = Files.createTempDirectory("minibook-vibe-ota-test").toFile();
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
        kpg.initialize(new ECGenParameterSpec("secp256r1"));
        keyPair = kpg.generateKeyPair();
        pubKeySpkiB64 = Base64.getEncoder().encodeToString(keyPair.getPublic().getEncoded());
    }

    @After
    public void tearDown() {
        VibeOtaManager.deleteRecursively(tempDir);
    }

    @Test
    public void miniBookOtaConfigConstantsAndSpkiPublicKeyAreValid() throws Exception {
        assertEquals("dev.minibook.app", MiniBookOtaConfig.APP_ID);
        assertTrue(MiniBookOtaConfig.NATIVE_BRIDGE_VERSION >= 1);
        assertEquals(
            "https://github.com/codescv/minibook/releases/download/ota-latest/ota-manifest.json",
            MiniBookOtaConfig.MANIFEST_URL
        );
        assertTrue(MiniBookOtaConfig.ALLOWED_BUNDLE_HOSTS.contains("github.com"));
        assertTrue(MiniBookOtaConfig.ALLOWED_BUNDLE_HOSTS.contains("objects.githubusercontent.com"));
        assertTrue(MiniBookOtaConfig.ALLOWED_BUNDLE_HOSTS.contains("release-assets.githubusercontent.com"));

        byte[] der = Base64.getDecoder().decode(MiniBookOtaConfig.PUBLIC_KEY_SPKI_BASE64);
        PublicKey pub = KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(der));
        assertEquals("EC", pub.getAlgorithm());
    }

    @Test
    public void nodeReleaseOtaScriptManifestAndZipCrossVerifyInJava() throws Exception {
        // Real test-only vector emitted by `scripts/release-ota.mjs` (`buildZipBuffer` +
        // `signOtaManifest` using Node `node:crypto` ECDSA P-256 / SHA-256).
        String nodePubKeyB64 =
            "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEYHsw03y2W4gIbo98TiIe3BWgQHebOjvkw2FChaQEPtr8erhv0THLMncPXOW+DDykWANnSwNPlBY/sFF5n26DUw==";
        String nodeZipB64 =
            "UEsDBBQAAAgAAAAAIQCikE7kHAAAABwAAAANAAAAYXNzZXRzL2FwcC5qc2NvbnNvbGUubG9nKCJub2RlLXRvLWphdmEiKTtQSwMEFAAACAgAAAAhAMJD1EwsAAAALgAAAAoAAABpbmRleC5odG1ss1FMyU8uqSxIVcgoyc2xsynJLMlJtfPNzMt0ys/PVvDLT0mNyiyw0YeIAwBQSwMEFAAACAAAAAAhAOzo1bcGAAAABgAAABUAAABrb2tvcm8tZzJwL3YxL3Rlc3QuZ3ofiwgAAQJQSwECFAMUAAAIAAAAACEAopBO5BwAAAAcAAAADQAAAAAAAAAAAAAApIEAAAAAYXNzZXRzL2FwcC5qc1BLAQIUAxQAAAgIAAAAIQDCQ9RMLAAAAC4AAAAKAAAAAAAAAAAAAACkgUcAAABpbmRleC5odG1sUEsBAhQDFAAACAAAAAAhAOzo1bcGAAAABgAAABUAAAAAAAAAAAAAAKSBmwAAAGtva29yby1nMnAvdjEvdGVzdC5nelBLBQYAAAAAAwADALYAAADUAAAAAAA=";
        String nodeManifestJson = "{\n"
            + "  \"schema\": 1,\n"
            + "  \"appId\": \"dev.minibook.app\",\n"
            + "  \"webVersion\": \"0.2.16\",\n"
            + "  \"minNativeBridgeVersion\": 1,\n"
            + "  \"bundleUrl\": \"https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.16.zip\",\n"
            + "  \"sha256\": \"ff69b5a4150a005ba7973cec340b32b72b168300e50858dbe8de4ed0ae6820ea\",\n"
            + "  \"sizeBytes\": 416,\n"
            + "  \"publishedAt\": \"2026-12-25T09:00:00Z\",\n"
            + "  \"signature\": \"MEQCIDeE8DoIsT8JUto5wGkL0FLXaCGwmSgZD+b3BmKZ5zjgAiBLaLUkMQbCwh8DnVROF02qRgnziSY6dobizDJglDTsgg==\"\n"
            + "}\n";

        byte[] zipBytes = Base64.getDecoder().decode(nodeZipB64);
        VibeOtaConfig cfg = new VibeOtaConfig(
            "dev.minibook.app",
            "0.2.15",
            1,
            MiniBookOtaConfig.MANIFEST_URL,
            nodePubKeyB64,
            MiniBookOtaConfig.ALLOWED_BUNDLE_HOSTS,
            new File(tempDir, "node-cross-verify")
        );

        VibeOtaManifest manifest = VibeOtaManifest.parseAndVerify(nodeManifestJson, cfg);
        assertEquals("0.2.16", manifest.webVersion);
        assertEquals(zipBytes.length, manifest.sizeBytes);
        assertEquals(manifest.sha256, VibeOtaCrypto.sha256Hex(zipBytes));

        File zipFile = writeTempFile("node-built.zip", zipBytes);
        File extractDir = new File(tempDir, "node-extracted");
        VibeOtaZip.extractSafe(zipFile, extractDir, cfg);

        assertEquals(
            "<!doctype html><title>MiniBook NodeZip</title>",
            new String(Files.readAllBytes(new File(extractDir, "index.html").toPath()), StandardCharsets.UTF_8)
        );
        assertEquals(
            "console.log(\"node-to-java\");",
            new String(Files.readAllBytes(new File(extractDir, "assets/app.js").toPath()), StandardCharsets.UTF_8)
        );
        assertArrayEquals(
            new byte[] { 0x1f, (byte) 0x8b, 0x08, 0x00, 0x01, 0x02 },
            Files.readAllBytes(new File(extractDir, "kokoro-g2p/v1/test.gz").toPath())
        );
    }

    @Test
    public void semverValidationAndComparison() {
        assertTrue(VibeOtaSemver.isValid("0.2.15"));
        assertTrue(VibeOtaSemver.isValid("1.2.3-rc.1"));
        assertFalse(VibeOtaSemver.isValid("../0.2.15"));
        assertFalse(VibeOtaSemver.isValid("0.2.15/evil"));
        assertFalse(VibeOtaSemver.isValid("0.2"));
        assertFalse(VibeOtaSemver.isValid(""));

        assertTrue(VibeOtaSemver.compare("0.2.16", "0.2.15") > 0);
        assertTrue(VibeOtaSemver.compare("0.2.16", "0.2.16-rc.1") > 0);
        assertTrue(VibeOtaSemver.compare("0.2.16-rc.1", "0.2.15") > 0);
        assertTrue(VibeOtaSemver.compare("0.2.16-rc.10", "0.2.16-rc.2") > 0);
        assertEquals(0, VibeOtaSemver.compare("v0.2.15", "0.2.15"));
    }

    @Test
    public void manifestRejectsTamperedSignatureWrongAppAndDisallowedHost() throws Exception {
        byte[] zip = makeZip(Collections.singletonMap("index.html", "<html>ok</html>"));
        String sha = VibeOtaCrypto.sha256Hex(zip);
        String goodUrl = "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.16.zip";
        VibeOtaConfig cfg = makeConfig("0.2.15", 1, MiniBookOtaConfig.MANIFEST_URL, false);

        String validJson = signManifestJson("dev.minibook.app", "0.2.16", 1, goodUrl, sha, zip.length);
        VibeOtaManifest parsed = VibeOtaManifest.parseAndVerify(validJson, cfg);
        assertEquals("0.2.16", parsed.webVersion);

        // Tamper with webVersion after signing.
        String tampered = validJson.replace("\"0.2.16\"", "\"0.2.99\"");
        try {
            VibeOtaManifest.parseAndVerify(tampered, cfg);
            fail("Expected SecurityException for tampered manifest");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("signature"));
        }

        // Wrong appId signed with same key must be rejected.
        String wrongApp = signManifestJson("dev.other.app", "0.2.16", 1, goodUrl, sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(wrongApp, cfg);
            fail("Expected SecurityException for wrong appId");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("appId"));
        }

        // Disallowed host must be rejected.
        String evilHost = signManifestJson("dev.minibook.app", "0.2.16", 1, "https://evil.example.com/bundle.zip", sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(evilHost, cfg);
            fail("Expected SecurityException for disallowed host");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("host"));
        }

        // Plain HTTP in production mode must be rejected.
        String plainHttp = signManifestJson("dev.minibook.app", "0.2.16", 1, "http://github.com/bundle.zip", sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(plainHttp, cfg);
            fail("Expected SecurityException for plain HTTP");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("non-HTTPS"));
        }
    }

    @Test
    public void zipExtractorRejectsTraversalSymlinkNativeBridgeMissingIndexAndZipBomb() throws Exception {
        VibeOtaConfig cfg = makeConfig("0.2.15", 1, "https://github.com/test/ota-manifest.json", false);

        // 1. Zip Slip ../
        File slipZip = writeTempFile("slip.zip", makeZip(Collections.singletonMap("../escape.txt", "pwn")));
        try {
            VibeOtaZip.extractSafe(slipZip, new File(tempDir, "out-slip"), cfg);
            fail("Expected SecurityException for Zip Slip");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("traversal"));
        }

        // 2. Unix symlink entry (S_IFLNK)
        File symlinkZip = writeTempFile("symlink.zip", makeUnixSymlinkZip("link.html", "/etc/passwd"));
        try {
            VibeOtaZip.extractSafe(symlinkZip, new File(tempDir, "out-symlink"), cfg);
            fail("Expected SecurityException for symlink entry");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().toLowerCase().contains("symlink"));
        }

        // 2b. Encrypted ZIP entry (GP bit 0)
        File encryptedZip = writeTempFile("encrypted.zip", makeEncryptedEntryZip("index.html", "<html>secret</html>"));
        try {
            VibeOtaZip.extractSafe(encryptedZip, new File(tempDir, "out-encrypted"), cfg);
            fail("Expected SecurityException for encrypted ZIP entry");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().toLowerCase().contains("encrypted"));
        }

        // 3. native-bridge.js forbidden (both root and nested)
        Map<String, String> withBridge = new LinkedHashMap<>();
        withBridge.put("index.html", "<html>hi</html>");
        withBridge.put("native-bridge.js", "evil()");
        File bridgeZip = writeTempFile("bridge.zip", makeZip(withBridge));
        try {
            VibeOtaZip.extractSafe(bridgeZip, new File(tempDir, "out-bridge"), cfg);
            fail("Expected SecurityException for native-bridge.js");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("native-bridge.js"));
        }

        Map<String, String> withNestedBridge = new LinkedHashMap<>();
        withNestedBridge.put("index.html", "<html>hi</html>");
        withNestedBridge.put("assets/native-bridge.js", "evil()");
        File nestedBridgeZip = writeTempFile("nested-bridge.zip", makeZip(withNestedBridge));
        try {
            VibeOtaZip.extractSafe(nestedBridgeZip, new File(tempDir, "out-nested-bridge"), cfg);
            fail("Expected SecurityException for nested assets/native-bridge.js");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("native-bridge.js"));
        }

        // 4. Missing index.html
        File noIndexZip = writeTempFile("noindex.zip", makeZip(Collections.singletonMap("assets/app.js", "console.log(1)")));
        try {
            VibeOtaZip.extractSafe(noIndexZip, new File(tempDir, "out-noindex"), cfg);
            fail("Expected IOException for missing index.html");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().contains("index.html"));
        }

        // 5. Uncompressed byte cap
        VibeOtaConfig tinyCfg = new VibeOtaConfig(
            "dev.minibook.app",
            "0.2.15",
            1,
            "https://github.com/test/ota-manifest.json",
            pubKeySpkiB64,
            Arrays.asList("github.com"),
            new File(tempDir, "tiny-ota"),
            1024L * 1024L,
            64L,
            64L,
            10,
            10_000L,
            false
        );
        String bigBody = new String(new char[200]).replace('\0', 'a');
        File bombZip = writeTempFile("bomb.zip", makeZip(Collections.singletonMap("index.html", bigBody)));
        try {
            VibeOtaZip.extractSafe(bombZip, new File(tempDir, "out-bomb"), tinyCfg);
            fail("Expected SecurityException for size cap");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("cap"));
        }
    }

    @Test
    public void fullSilentNextLaunchLifecycleOverLoopbackHttp() throws Exception {
        Map<String, String> v16Files = new LinkedHashMap<>();
        v16Files.put("index.html", "<!doctype html><title>v0.2.16</title>");
        v16Files.put("assets/index-abc.js", "/* clang-format off */\nconsole.log('0.2.16');");
        byte[] v16Zip = makeZip(v16Files);
        String v16Sha = VibeOtaCrypto.sha256Hex(v16Zip);

        Map<String, byte[]> routes = new LinkedHashMap<>();
        ServerSocket server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        int port = server.getLocalPort();
        String baseUrl = "http://127.0.0.1:" + port;
        String manifestJson = signManifestJson(
            "dev.minibook.app", "0.2.16", 1, baseUrl + "/minibook-web-0.2.16.zip", v16Sha, v16Zip.length
        );
        routes.put("/ota-manifest.json", manifestJson.getBytes(StandardCharsets.UTF_8));
        routes.put("/minibook-web-0.2.16.zip", v16Zip);

        Thread serverThread = new Thread(() -> {
            while (!server.isClosed()) {
                try (Socket sock = server.accept()) {
                    BufferedReader br = new BufferedReader(
                        new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8)
                    );
                    String reqLine = br.readLine();
                    if (reqLine == null) continue;
                    String line;
                    while ((line = br.readLine()) != null && !line.isEmpty()) {
                        // drain request headers
                    }
                    String[] parts = reqLine.split(" ");
                    String reqPath = parts.length >= 2 ? parts[1] : "/";
                    byte[] body = routes.get(reqPath);
                    OutputStream out = sock.getOutputStream();
                    if (body == null) {
                        out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .getBytes(StandardCharsets.US_ASCII));
                    } else {
                        String hdr = "HTTP/1.1 200 OK\r\nContent-Length: " + body.length
                            + "\r\nConnection: close\r\n\r\n";
                        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
                        out.write(body);
                    }
                    out.flush();
                } catch (IOException ignored) {
                    if (server.isClosed()) break;
                }
            }
        });
        serverThread.setDaemon(true);
        serverThread.start();

        try {
            VibeOtaConfig cfg = makeConfig("0.2.15", 1, baseUrl + "/ota-manifest.json", true);
            VibeOtaManager launch1 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);

            // Launch 1: boots bundled 0.2.15, syncs silently, stages 0.2.16 for next launch.
            VibeOtaManager.LaunchDecision d1 = launch1.prepareLaunch();
            assertFalse(d1.isOtaActive());
            assertEquals("0.2.15", d1.activeVersion);
            assertFalse(d1.needsConfirmation);

            VibeOtaManager.SyncResult sync1 = launch1.sync();
            assertEquals("staged", sync1.status);
            assertEquals("0.2.15", sync1.activeVersion); // still running 0.2.15 silently!
            assertEquals("0.2.16", sync1.pendingVersion);

            // Repeat sync sees already_staged without re-downloading.
            VibeOtaManager.SyncResult sync2 = launch1.sync();
            assertEquals("already_staged", sync2.status);

            // Launch 2: promotes 0.2.16 silently and requires confirmation.
            VibeOtaManager launch2 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d2 = launch2.prepareLaunch();
            assertTrue(d2.isOtaActive());
            assertEquals("0.2.16", d2.activeVersion);
            assertTrue(d2.needsConfirmation);
            assertTrue(new File(d2.otaDirectory, "index.html").isFile());
            assertTrue(new File(d2.otaDirectory, "assets/index-abc.js").isFile());

            VibeOtaManager.Status readyStatus = launch2.notifyAppReady();
            assertEquals("0.2.16", readyStatus.activeVersion);
            assertTrue(readyStatus.isOtaActive);
            assertNull(readyStatus.pendingVersion);

            // Launch 3: confirmed OTA boots with needsConfirmation == false.
            VibeOtaManager launch3 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d3 = launch3.prepareLaunch();
            assertTrue(d3.isOtaActive());
            assertEquals("0.2.16", d3.activeVersion);
            assertFalse(d3.needsConfirmation);

            // Launch 4: user upgrades native APK to 0.2.17 -> older OTA 0.2.16 is superseded!
            VibeOtaConfig upgradedCfg = makeConfig("0.2.17", 2, baseUrl + "/ota-manifest.json", true);
            VibeOtaManager launch4 = new VibeOtaManager(upgradedCfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d4 = launch4.prepareLaunch();
            assertFalse(d4.isOtaActive());
            assertEquals("0.2.17", d4.activeVersion);
            assertFalse(new File(cfg.otaRootDir, "bundles/0.2.16").exists());
        } finally {
            server.close();
        }
    }

    @Test
    public void watchdogRollbackAndCrashLoopRollbackBlockBadVersion() throws Exception {
        byte[] v16Zip = makeZip(Collections.singletonMap("index.html", "<html>0.2.16-good</html>"));
        byte[] v17Zip = makeZip(Collections.singletonMap("index.html", "<html>0.2.17-broken</html>"));
        String v16Sha = VibeOtaCrypto.sha256Hex(v16Zip);
        String v17Sha = VibeOtaCrypto.sha256Hex(v17Zip);

        final String[] currentManifest = new String[1];
        final byte[][] currentZip = new byte[1][];

        VibeOtaHttp mockHttp = new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return currentManifest[0];
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes)
                throws IOException {
                try (FileOutputStream out = new FileOutputStream(targetFile)) {
                    out.write(currentZip[0]);
                }
                return currentZip[0].length;
            }
        };

        VibeOtaConfig cfg = makeConfig("0.2.15", 1, MiniBookOtaConfig.MANIFEST_URL, false);

        // Stage & confirm 0.2.16 first.
        currentManifest[0] = signManifestJson("dev.minibook.app", "0.2.16", 1, "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.16.zip", v16Sha, v16Zip.length);
        currentZip[0] = v16Zip;
        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.2.16", m2.prepareLaunch().activeVersion);
        m2.notifyAppReady();

        // Stage broken 0.2.17.
        currentManifest[0] = signManifestJson("dev.minibook.app", "0.2.17", 1, "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.17.zip", v17Sha, v17Zip.length);
        currentZip[0] = v17Zip;
        assertEquals("staged", m2.sync().status);

        // Launch 0.2.17, do NOT call notifyAppReady -> watchdog triggers rollback to 0.2.16!
        VibeOtaManager m3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision d3 = m3.prepareLaunch();
        assertEquals("0.2.17", d3.activeVersion);
        assertTrue(d3.needsConfirmation);

        VibeOtaManager.RollbackResult rb = m3.rollbackUnconfirmedLaunch("watchdog-timeout");
        assertTrue(rb.rolledBack);
        assertEquals("0.2.17", rb.failedVersion);
        assertEquals("0.2.16", rb.targetVersion);
        assertNotNull(rb.targetDirectory);
        assertTrue(rb.needsConfirmation);
        assertFalse(new File(cfg.otaRootDir, "bundles/0.2.17").exists());
        m3.notifyAppReady();

        // Subsequent sync must refuse blocked 0.2.17.
        assertEquals("blocked_version", m3.sync().status);

        // Now test crash-loop rollback on 2 consecutive unconfirmed launches (without watchdog firing).
        byte[] v18Zip = makeZip(Collections.singletonMap("index.html", "<html>0.2.18-crash</html>"));
        currentManifest[0] = signManifestJson("dev.minibook.app", "0.2.18", 1, "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.18.zip", VibeOtaCrypto.sha256Hex(v18Zip), v18Zip.length);
        currentZip[0] = v18Zip;
        assertEquals("staged", m3.sync().status);

        VibeOtaManager crash1 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.2.18", crash1.prepareLaunch().activeVersion);
        VibeOtaManager crash2 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.2.18", crash2.prepareLaunch().activeVersion);
        VibeOtaManager crash3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision recovered = crash3.prepareLaunch();
        assertEquals("0.2.18", recovered.rolledBackFromVersion);
        assertEquals("0.2.16", recovered.activeVersion);
        assertTrue(recovered.needsConfirmation);
        assertEquals("blocked_version", crash3.sync().status);

        // If fallback 0.2.16 ALSO fails watchdog, it falls back to immutable bundled 0.2.15.
        VibeOtaManager.RollbackResult toBundled = crash3.rollbackUnconfirmedLaunch("fallback-timeout");
        assertTrue(toBundled.rolledBack);
        assertEquals("0.2.16", toBundled.failedVersion);
        assertEquals("0.2.15", toBundled.targetVersion);
        assertNull(toBundled.targetDirectory);
        assertFalse(toBundled.needsConfirmation);
    }

    @Test
    public void preventsStagedDowngradeDeepJsonCrashAndUnsafeUrlFeatures() throws Exception {
        // 1. Deeply nested JSON must throw IllegalArgumentException (not StackOverflowError).
        StringBuilder deep = new StringBuilder();
        for (int i = 0; i < 200; i++) deep.append("{\"a\":");
        deep.append("1");
        for (int i = 0; i < 200; i++) deep.append("}");
        try {
            VibeOtaJson.parseObject(deep.toString());
            fail("Expected IllegalArgumentException for deeply nested JSON");
        } catch (IllegalArgumentException expected) {
            assertTrue(expected.getMessage().contains("nesting"));
        }

        // 2. Empty allowedBundleHosts fails closed; userinfo & non-443 port rejected.
        VibeOtaConfig emptyHosts = new VibeOtaConfig(
            "dev.minibook.app", "0.2.15", 1,
            "https://github.com/test/ota-manifest.json", pubKeySpkiB64,
            Collections.emptyList(), new File(tempDir, "empty-hosts")
        );
        try {
            VibeOtaManifest.validateUrl("https://github.com/bundle.zip", emptyHosts);
            fail("Expected fail-closed rejection on empty allowedBundleHosts");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("host"));
        }

        VibeOtaConfig cfg = makeConfig("0.2.15", 1, MiniBookOtaConfig.MANIFEST_URL, false);
        for (String badUrl : Arrays.asList(
            "https://user:pass@github.com/bundle.zip",
            "https://github.com:8443/bundle.zip",
            " https://github.com/bundle.zip"
        )) {
            try {
                VibeOtaManifest.validateUrl(badUrl, cfg);
                fail("Expected SecurityException for " + badUrl);
            } catch (SecurityException expected) {
                // expected
            }
        }

        // 3. Staged 0.2.17 cannot be downgraded to validly signed 0.2.16.
        byte[] v17 = makeZip(Collections.singletonMap("index.html", "<html>0.2.17</html>"));
        byte[] v16 = makeZip(Collections.singletonMap("index.html", "<html>0.2.16</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return manifestHolder[0];
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes)
                throws IOException {
                try (FileOutputStream out = new FileOutputStream(targetFile)) {
                    out.write(zipHolder[0]);
                }
                return zipHolder[0].length;
            }
        };

        VibeOtaManager mgr = new VibeOtaManager(cfg, mockHttp, null);
        mgr.prepareLaunch();
        manifestHolder[0] = signManifestJson("dev.minibook.app", "0.2.17", 1, "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.17.zip", VibeOtaCrypto.sha256Hex(v17), v17.length);
        zipHolder[0] = v17;
        assertEquals("staged", mgr.sync().status);
        assertEquals("0.2.17", mgr.getStatus().pendingVersion);

        manifestHolder[0] = signManifestJson("dev.minibook.app", "0.2.16", 1, "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.16.zip", VibeOtaCrypto.sha256Hex(v16), v16.length);
        zipHolder[0] = v16;
        assertEquals("up_to_date", mgr.sync().status);
        assertEquals("0.2.17", mgr.getStatus().pendingVersion);
    }

    @Test
    public void minNativeBridgeVersionBlocksIncompatibleOta() throws Exception {
        byte[] zip = makeZip(Collections.singletonMap("index.html", "<html>v2</html>"));
        String manifest = signManifestJson(
            "dev.minibook.app",
            "0.3.0",
            2,
            "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.3.0.zip",
            VibeOtaCrypto.sha256Hex(zip),
            zip.length
        );
        VibeOtaHttp mockHttp = new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return manifest;
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes) {
                throw new AssertionError("Should not download incompatible bridge bundle");
            }
        };
        VibeOtaConfig cfg = makeConfig("0.2.15", 1, MiniBookOtaConfig.MANIFEST_URL, false);
        VibeOtaManager mgr = new VibeOtaManager(cfg, mockHttp, null);
        mgr.prepareLaunch();
        VibeOtaManager.SyncResult res = mgr.sync();
        assertEquals("incompatible_bridge", res.status);
        assertEquals(Integer.valueOf(2), res.minNativeBridgeVersion);
        assertNull(res.pendingVersion);
    }

    @Test
    public void currentLaunchDecisionDoesNotBumpCountersOrPromotePending() throws Exception {
        byte[] v16Zip = makeZip(Collections.singletonMap("index.html", "<html>0.2.16</html>"));
        byte[] v17Zip = makeZip(Collections.singletonMap("index.html", "<html>0.2.17</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig("0.2.15", 1, MiniBookOtaConfig.MANIFEST_URL, false);

        // Stage 0.2.16 on initial bundled launch.
        manifestHolder[0] = signManifestJson(
            "dev.minibook.app",
            "0.2.16",
            1,
            "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.16.zip",
            VibeOtaCrypto.sha256Hex(v16Zip),
            v16Zip.length
        );
        zipHolder[0] = v16Zip;
        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        // Cold launch promotes 0.2.16 as unconfirmed (bootAttempts == 1).
        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision initial = m2.prepareLaunch();
        assertTrue(initial.isOtaActive());
        assertEquals("0.2.16", initial.activeVersion);
        assertTrue(initial.needsConfirmation);

        // Stage newer 0.2.17 while 0.2.16 is running unconfirmed.
        manifestHolder[0] = signManifestJson(
            "dev.minibook.app",
            "0.2.17",
            1,
            "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.17.zip",
            VibeOtaCrypto.sha256Hex(v17Zip),
            v17Zip.length
        );
        zipHolder[0] = v17Zip;
        assertEquals("staged", m2.sync().status);

        // Repeated same-process currentLaunchDecision() calls (e.g. Activity recreations) must keep
        // returning 0.2.16 without incrementing unconfirmedBootAttempts or promoting 0.2.17.
        for (int i = 0; i < 3; i++) {
            VibeOtaManager.LaunchDecision live = m2.currentLaunchDecision();
            assertTrue(live.isOtaActive());
            assertEquals("0.2.15", live.bundledVersion);
            assertEquals("0.2.16", live.activeVersion);
            assertEquals(initial.otaDirectory, live.otaDirectory);
            assertTrue(live.needsConfirmation);
            assertNull(live.rolledBackFromVersion);
        }
        assertEquals("0.2.17", m2.getStatus().pendingVersion);
        VibeOtaState persisted = VibeOtaState.load(new File(cfg.otaRootDir, "ota-state.json"));
        assertEquals(1, persisted.unconfirmedBootAttempts);
        assertEquals("0.2.17", persisted.pendingVersion);

        // Next cold launch sees attempt 2 (still boots 0.2.16, proving counters were not bumped).
        VibeOtaManager m3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision nextCold = m3.prepareLaunch();
        assertEquals("0.2.16", nextCold.activeVersion);
        assertTrue(nextCold.needsConfirmation);
        assertNull(nextCold.rolledBackFromVersion);
    }

    @Test
    public void currentLaunchDecisionAfterRollbackToBundledNeverReturnsDeletedDir() throws Exception {
        byte[] v16Zip = makeZip(Collections.singletonMap("index.html", "<html>0.2.16-bad</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig("0.2.15", 1, MiniBookOtaConfig.MANIFEST_URL, false);

        manifestHolder[0] = signManifestJson(
            "dev.minibook.app",
            "0.2.16",
            1,
            "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.16.zip",
            VibeOtaCrypto.sha256Hex(v16Zip),
            v16Zip.length
        );
        zipHolder[0] = v16Zip;

        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision launched = m2.prepareLaunch();
        assertEquals("0.2.16", launched.activeVersion);
        assertNotNull(launched.otaDirectory);
        assertTrue(launched.otaDirectory.isDirectory());
        assertTrue(launched.needsConfirmation);

        // Watchdog rolls back to bundled and GC deletes bundles/0.2.16.
        VibeOtaManager.RollbackResult rb = m2.rollbackUnconfirmedLaunch("watchdog-timeout");
        assertTrue(rb.rolledBack);
        assertEquals("0.2.16", rb.failedVersion);
        assertEquals("0.2.15", rb.targetVersion);
        assertNull(rb.targetDirectory);
        assertFalse(rb.needsConfirmation);
        assertFalse(launched.otaDirectory.exists());

        // Same-process Activity recreate must receive bundled assets, never deleted bundles/0.2.16.
        VibeOtaManager.LaunchDecision afterRollback = m2.currentLaunchDecision();
        assertNull(afterRollback.otaDirectory);
        assertFalse(afterRollback.isOtaActive());
        assertEquals("0.2.15", afterRollback.bundledVersion);
        assertEquals("0.2.15", afterRollback.activeVersion);
        assertFalse(afterRollback.needsConfirmation);
        assertEquals("0.2.16", afterRollback.rolledBackFromVersion);
    }

    @Test
    public void currentLaunchDecisionTracksFallbackOtaConfirmationAndResetToBundled() throws Exception {
        byte[] v16Zip = makeZip(Collections.singletonMap("index.html", "<html>0.2.16-good</html>"));
        byte[] v17Zip = makeZip(Collections.singletonMap("index.html", "<html>0.2.17-bad</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig("0.2.15", 1, MiniBookOtaConfig.MANIFEST_URL, false);

        // Stage and confirm 0.2.16 first.
        manifestHolder[0] = signManifestJson(
            "dev.minibook.app",
            "0.2.16",
            1,
            "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.16.zip",
            VibeOtaCrypto.sha256Hex(v16Zip),
            v16Zip.length
        );
        zipHolder[0] = v16Zip;
        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.2.16", m2.prepareLaunch().activeVersion);
        m2.notifyAppReady();

        // Stage broken 0.2.17 and launch it unconfirmed.
        manifestHolder[0] = signManifestJson(
            "dev.minibook.app",
            "0.2.17",
            1,
            "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.17.zip",
            VibeOtaCrypto.sha256Hex(v17Zip),
            v17Zip.length
        );
        zipHolder[0] = v17Zip;
        assertEquals("staged", m2.sync().status);

        VibeOtaManager m3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision badLaunch = m3.prepareLaunch();
        assertEquals("0.2.17", badLaunch.activeVersion);
        assertTrue(badLaunch.needsConfirmation);

        // Rollback from bad 0.2.17 to previous OTA 0.2.16 (unconfirmed).
        VibeOtaManager.RollbackResult rb = m3.rollbackUnconfirmedLaunch("watchdog-timeout");
        assertTrue(rb.rolledBack);
        assertEquals("0.2.16", rb.targetVersion);
        assertTrue(rb.needsConfirmation);
        assertFalse(badLaunch.otaDirectory.exists());

        File dir16 = new File(cfg.otaRootDir, "bundles/0.2.16");
        VibeOtaManager.LaunchDecision onFallback = m3.currentLaunchDecision();
        assertTrue(onFallback.isOtaActive());
        assertEquals("0.2.16", onFallback.activeVersion);
        assertEquals(dir16, onFallback.otaDirectory);
        assertTrue(onFallback.otaDirectory.isDirectory());
        assertTrue(onFallback.needsConfirmation);
        assertEquals("0.2.17", onFallback.rolledBackFromVersion);

        // After notifyAppReady(), needsConfirmation flips to false so recreate will not re-arm watchdog.
        m3.notifyAppReady();
        VibeOtaManager.LaunchDecision confirmed = m3.currentLaunchDecision();
        assertTrue(confirmed.isOtaActive());
        assertEquals("0.2.16", confirmed.activeVersion);
        assertEquals(dir16, confirmed.otaDirectory);
        assertFalse(confirmed.needsConfirmation);

        // resetToBundled() keeps runningOtaDir on disk for this session while next launch uses bundled.
        m3.resetToBundled();
        assertTrue(dir16.isDirectory());
        VibeOtaManager.LaunchDecision afterReset = m3.currentLaunchDecision();
        assertTrue(afterReset.isOtaActive());
        assertEquals("0.2.16", afterReset.activeVersion);
        assertEquals(dir16, afterReset.otaDirectory);
        assertFalse(afterReset.needsConfirmation);

        VibeOtaManager m4 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision nextLaunch = m4.prepareLaunch();
        assertFalse(nextLaunch.isOtaActive());
        assertEquals("0.2.15", nextLaunch.activeVersion);
        assertNull(nextLaunch.otaDirectory);
    }

    @Test
    public void currentLaunchDecisionFallsBackToBundledWhenRunningDirMissingOnDisk() throws Exception {
        byte[] v16Zip = makeZip(Collections.singletonMap("index.html", "<html>0.2.16</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig("0.2.15", 1, MiniBookOtaConfig.MANIFEST_URL, false);

        manifestHolder[0] = signManifestJson(
            "dev.minibook.app",
            "0.2.16",
            1,
            "https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.16.zip",
            VibeOtaCrypto.sha256Hex(v16Zip),
            v16Zip.length
        );
        zipHolder[0] = v16Zip;

        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision launched = m2.prepareLaunch();
        assertEquals("0.2.16", launched.activeVersion);
        assertNotNull(launched.otaDirectory);
        assertTrue(launched.otaDirectory.isDirectory());

        // Simulate external deletion of the running OTA bundle directory.
        VibeOtaManager.deleteRecursively(launched.otaDirectory);
        assertFalse(launched.otaDirectory.exists());

        VibeOtaManager.LaunchDecision fallback = m2.currentLaunchDecision();
        assertNull(fallback.otaDirectory);
        assertFalse(fallback.isOtaActive());
        assertEquals("0.2.15", fallback.bundledVersion);
        assertEquals("0.2.15", fallback.activeVersion);
        assertFalse(fallback.needsConfirmation);
        assertFalse(m2.getStatus().isOtaActive);
        assertEquals("0.2.15", m2.getStatus().activeVersion);
    }

    private static VibeOtaHttp makeMockHttp(String[] manifestHolder, byte[][] zipHolder) {
        return new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return manifestHolder[0];
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes)
                throws IOException {
                try (FileOutputStream out = new FileOutputStream(targetFile)) {
                    out.write(zipHolder[0]);
                }
                return zipHolder[0].length;
            }
        };
    }

    private VibeOtaConfig makeConfig(String bundledVersion, int bridgeVersion, String manifestUrl, boolean loopback) {
        return new VibeOtaConfig(
            "dev.minibook.app",
            bundledVersion,
            bridgeVersion,
            manifestUrl,
            pubKeySpkiB64,
            Arrays.asList("github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"),
            new File(tempDir, "ota"),
            VibeOtaConfig.DEFAULT_MAX_BUNDLE_BYTES,
            VibeOtaConfig.DEFAULT_MAX_UNCOMPRESSED_BYTES,
            VibeOtaConfig.DEFAULT_MAX_ENTRY_BYTES,
            VibeOtaConfig.DEFAULT_MAX_ENTRY_COUNT,
            VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS,
            loopback
        );
    }

    private String signManifestJson(
        String appId,
        String webVersion,
        int minBridge,
        String bundleUrl,
        String sha256,
        long sizeBytes
    ) throws Exception {
        String publishedAt = "2026-12-25T09:00:00Z";
        byte[] payload = VibeOtaCrypto.canonicalSigningPayload(
            appId, webVersion, minBridge, bundleUrl, sha256, sizeBytes, publishedAt
        );
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(keyPair.getPrivate());
        signer.update(payload);
        String sigB64 = Base64.getEncoder().encodeToString(signer.sign());

        Map<String, Object> obj = new LinkedHashMap<>();
        obj.put("schema", 1);
        obj.put("appId", appId);
        obj.put("webVersion", webVersion);
        obj.put("minNativeBridgeVersion", minBridge);
        obj.put("bundleUrl", bundleUrl);
        obj.put("sha256", sha256);
        obj.put("sizeBytes", sizeBytes);
        obj.put("publishedAt", publishedAt);
        obj.put("signature", sigB64);
        return VibeOtaJson.stringifyObject(obj);
    }

    private static byte[] makeZip(Map<String, String> entries) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        try (ZipOutputStream zos = new ZipOutputStream(baos)) {
            for (Map.Entry<String, String> e : entries.entrySet()) {
                zos.putNextEntry(new ZipEntry(e.getKey()));
                zos.write(e.getValue().getBytes(StandardCharsets.UTF_8));
                zos.closeEntry();
            }
        }
        return baos.toByteArray();
    }

    private static byte[] makeUnixSymlinkZip(String name, String linkTarget) throws IOException {
        return makeCustomCentralDirZip(name, linkTarget, (short) 0x0800, (short) ((3 << 8) | 20), 0120777 << 16);
    }

    private static byte[] makeEncryptedEntryZip(String name, String content) throws IOException {
        return makeCustomCentralDirZip(name, content, (short) 0x0801, (short) 20, 0);
    }

    private static byte[] makeCustomCentralDirZip(
        String name,
        String content,
        short gpFlags,
        short versionMadeBy,
        int externalAttrs
    ) throws IOException {
        byte[] nameBytes = name.getBytes(StandardCharsets.UTF_8);
        byte[] dataBytes = content.getBytes(StandardCharsets.UTF_8);
        CRC32 crc = new CRC32();
        crc.update(dataBytes);
        int crcVal = (int) crc.getValue();

        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ByteBuffer local = ByteBuffer.allocate(30).order(ByteOrder.LITTLE_ENDIAN);
        local.putInt(0x04034B50);
        local.putShort((short) 20);
        local.putShort(gpFlags);
        local.putShort((short) 0); // store
        local.putShort((short) 0);
        local.putShort((short) 0x21);
        local.putInt(crcVal);
        local.putInt(dataBytes.length);
        local.putInt(dataBytes.length);
        local.putShort((short) nameBytes.length);
        local.putShort((short) 0);
        out.write(local.array());
        out.write(nameBytes);
        out.write(dataBytes);
        int cdOffset = out.size();

        ByteBuffer cd = ByteBuffer.allocate(46).order(ByteOrder.LITTLE_ENDIAN);
        cd.putInt(0x02014B50);
        cd.putShort(versionMadeBy);
        cd.putShort((short) 20);
        cd.putShort(gpFlags);
        cd.putShort((short) 0);
        cd.putShort((short) 0);
        cd.putShort((short) 0x21);
        cd.putInt(crcVal);
        cd.putInt(dataBytes.length);
        cd.putInt(dataBytes.length);
        cd.putShort((short) nameBytes.length);
        cd.putShort((short) 0);
        cd.putShort((short) 0);
        cd.putShort((short) 0);
        cd.putShort((short) 0);
        cd.putInt(externalAttrs);
        cd.putInt(0);
        out.write(cd.array());
        out.write(nameBytes);
        int cdSize = out.size() - cdOffset;

        ByteBuffer eocd = ByteBuffer.allocate(22).order(ByteOrder.LITTLE_ENDIAN);
        eocd.putInt(0x06054B50);
        eocd.putShort((short) 0);
        eocd.putShort((short) 0);
        eocd.putShort((short) 1);
        eocd.putShort((short) 1);
        eocd.putInt(cdSize);
        eocd.putInt(cdOffset);
        eocd.putShort((short) 0);
        out.write(eocd.array());
        return out.toByteArray();
    }

    private File writeTempFile(String name, byte[] bytes) throws IOException {
        File f = new File(tempDir, name);
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(bytes);
        }
        return f;
    }
}
