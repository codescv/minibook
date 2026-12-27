package dev.minibook.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.junit.Test;

/**
 * Verifies Android host security configuration invariants:
 * <ul>
 *   <li>{@link LockedWebViewPlugin} shadows Capacitor's built-in {@code WebView} plugin and
 *       exposes locked overrides for all 4 methods without leaking internal paths.</li>
 *   <li>{@code file_paths.xml} removes wildcard {@code path="."} grants and keeps only scoped
 *       app directories.</li>
 *   <li>{@code backup_rules.xml} and {@code data_extraction_rules.xml} exclude
 *       {@code minibook_secrets.xml} from both cloud backup and device transfer.</li>
 *   <li>{@code capacitor.config.ts} disables {@code resolveServiceWorkerRequests}.</li>
 * </ul>
 */
public class MiniBookSecurityConfigTest {
    private static File projectFile(String relPath) {
        File direct = new File(relPath);
        if (direct.isFile()) return direct;
        File fromApp = new File("src/main/" + relPath);
        if (fromApp.isFile()) return fromApp;
        return new File("app/src/main/" + relPath);
    }

    @Test
    public void lockedWebViewPluginShadowsCoreWebViewPluginMethods() throws Exception {
        CapacitorPlugin ann = LockedWebViewPlugin.class.getAnnotation(CapacitorPlugin.class);
        assertNotNull(ann);
        assertEquals("WebView", ann.name());

        for (String methodName : new String[] {
            "setServerAssetPath",
            "setServerBasePath",
            "persistServerBasePath",
            "getServerBasePath"
        }) {
            Method m = LockedWebViewPlugin.class.getDeclaredMethod(methodName, PluginCall.class);
            assertNotNull("Expected @PluginMethod on " + methodName, m.getAnnotation(PluginMethod.class));
        }
        assertEquals("", LockedWebViewPlugin.safeServerBasePath());
    }

    @Test
    public void filePathsXmlExposesOnlyScopedDirectoriesWithoutWildcardDot() throws Exception {
        File xml = projectFile("res/xml/file_paths.xml");
        assertTrue("Missing file_paths.xml at " + xml.getAbsolutePath(), xml.isFile());
        String content = new String(Files.readAllBytes(xml.toPath()), StandardCharsets.UTF_8);

        assertFalse("file_paths.xml must not expose path=\".\"", content.contains("path=\".\""));
        assertTrue(content.contains("name=\"exported_books\" path=\"Books\""));
        assertTrue(content.contains("name=\"external_books\" path=\"Books\""));
        assertTrue(content.contains("name=\"minibook_data\" path=\"MiniBookData/\""));
        assertTrue(content.contains("name=\"internal_books\" path=\"Books/\""));
        assertTrue(content.contains("name=\"feedback\" path=\"feedback/\""));
        assertTrue(content.contains("name=\"updates\" path=\"updates/\""));
    }

    @Test
    public void backupAndExtractionRulesExcludeMiniBookSecretsSharedPrefs() throws Exception {
        File backupXml = projectFile("res/xml/backup_rules.xml");
        assertTrue(backupXml.isFile());
        String backup = new String(Files.readAllBytes(backupXml.toPath()), StandardCharsets.UTF_8);
        assertTrue(backup.contains("<exclude domain=\"sharedpref\" path=\"minibook_secrets.xml\""));

        File extractionXml = projectFile("res/xml/data_extraction_rules.xml");
        assertTrue(extractionXml.isFile());
        String extraction =
            new String(Files.readAllBytes(extractionXml.toPath()), StandardCharsets.UTF_8);
        int cloudIdx = extraction.indexOf("<cloud-backup>");
        int cloudEnd = extraction.indexOf("</cloud-backup>");
        int transferIdx = extraction.indexOf("<device-transfer>");
        int transferEnd = extraction.indexOf("</device-transfer>");
        assertTrue(cloudIdx >= 0 && cloudEnd > cloudIdx);
        assertTrue(transferIdx >= 0 && transferEnd > transferIdx);
        assertTrue(
            extraction
                .substring(cloudIdx, cloudEnd)
                .contains("<exclude domain=\"sharedpref\" path=\"minibook_secrets.xml\"")
        );
        assertTrue(
            extraction
                .substring(transferIdx, transferEnd)
                .contains("<exclude domain=\"sharedpref\" path=\"minibook_secrets.xml\"")
        );
    }

    @Test
    public void capacitorConfigDisablesServiceWorkerRequestResolution() throws Exception {
        File capConfig = new File("../../capacitor.config.ts");
        if (!capConfig.isFile()) {
            capConfig = new File("../capacitor.config.ts");
        }
        assertTrue("Missing capacitor.config.ts at " + capConfig.getAbsolutePath(), capConfig.isFile());
        String ts = new String(Files.readAllBytes(capConfig.toPath()), StandardCharsets.UTF_8);
        assertTrue(ts.contains("resolveServiceWorkerRequests: false"));
    }
}
