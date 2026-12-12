package dev.minibook.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Test;

public class FeedbackEmailIntentBuilderTest {

    @Test
    public void plansZeroAttachmentsAsSendtoWithRfc822ChooserFallback() {
        List<FeedbackEmailIntentBuilder.Spec> specs = FeedbackEmailIntentBuilder.plan(
            Collections.emptyList(),
            Collections.emptyList()
        );
        assertEquals(2, specs.size());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.SENDTO, specs.get(0).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SENDTO, specs.get(0).action);
        assertFalse(specs.get(0).hasSelector());

        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, specs.get(1).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND, specs.get(1).action);
        assertEquals("message/rfc822", specs.get(1).type);
        assertFalse(specs.get(1).hasSelector());
    }

    @Test
    public void singleTextPlainLogNeverClampsToImageAndUsesActionSend() {
        assertEquals("text/plain", FeedbackEmailIntentBuilder.normalizeMime("text/plain"));
        assertEquals(
            Arrays.asList("text/plain", "text/*", "*/*", "message/rfc822"),
            FeedbackEmailIntentBuilder.sendMimeCandidates("text/plain")
        );

        List<FeedbackEmailIntentBuilder.ResolvedActivity> mailtoApps = Collections.singletonList(
            new FeedbackEmailIntentBuilder.ResolvedActivity("com.google.android.gm", "ComposeActivityGmail")
        );
        List<FeedbackEmailIntentBuilder.SendTarget> targets = FeedbackEmailIntentBuilder.resolveTargets(
            "com.google.android.gm",
            "ComposeActivityGmail",
            mailtoApps,
            "dev.minibook.app",
            Collections.singletonList("text/plain"),
            (pkg, action, mime) -> {
                assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND, action);
                assertFalse("Must never probe image/* for text/plain", mime.startsWith("image/"));
                if ("com.google.android.gm".equals(pkg) && "text/plain".equals(mime)) {
                    return Collections.singletonList(
                        new FeedbackEmailIntentBuilder.ResolvedActivity(pkg, "ComposeActivityGmailExternal")
                    );
                }
                return Collections.emptyList();
            }
        );

        assertEquals(1, targets.size());
        assertEquals("com.google.android.gm", targets.get(0).packageName);
        assertEquals("ComposeActivityGmailExternal", targets.get(0).className);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND, targets.get(0).action);
        assertEquals("text/plain", targets.get(0).type);

        List<FeedbackEmailIntentBuilder.Spec> specs = FeedbackEmailIntentBuilder.plan(
            targets,
            Collections.singletonList("text/plain")
        );
        assertEquals(2, specs.size());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.DIRECT_PACKAGE, specs.get(0).strategy);
        assertEquals("text/plain", specs.get(0).type);
        assertFalse(specs.get(0).hasSelector());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, specs.get(1).strategy);
        assertEquals("text/plain", specs.get(1).type);
        assertFalse(specs.get(1).hasSelector());
    }

    @Test
    public void multiAttachmentResolvesDifferentActivityClassAndFallsThroughWhenPackageLacksSendMultiple() {
        List<String> mixedMimes = Arrays.asList("image/png", "text/plain");
        assertEquals("*/*", FeedbackEmailIntentBuilder.commonMime(mixedMimes));
        assertEquals(
            Arrays.asList("*/*", "message/rfc822"),
            FeedbackEmailIntentBuilder.sendMultipleMimeCandidates(mixedMimes)
        );

        List<FeedbackEmailIntentBuilder.ResolvedActivity> mailtoApps = Arrays.asList(
            new FeedbackEmailIntentBuilder.ResolvedActivity("com.android.intentresolver", "ResolverActivity"),
            new FeedbackEmailIntentBuilder.ResolvedActivity("dev.minibook.app", "MainActivity"),
            new FeedbackEmailIntentBuilder.ResolvedActivity("com.legacy.mail", "LegacyMailtoActivity"),
            new FeedbackEmailIntentBuilder.ResolvedActivity("com.google.android.gm", "ComposeActivityGmail")
        );

        // Default mailto app (`com.legacy.mail`) does NOT declare ACTION_SEND_MULTIPLE -> must skip to Gmail!
        // Gmail declares a DIFFERENT activity class (`ComposeActivityMulti`) for ACTION_SEND_MULTIPLE.
        List<FeedbackEmailIntentBuilder.SendTarget> targets = FeedbackEmailIntentBuilder.resolveTargets(
            "com.legacy.mail",
            "LegacyMailtoActivity",
            mailtoApps,
            "dev.minibook.app",
            mixedMimes,
            (pkg, action, mime) -> {
                assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, action);
                if ("com.google.android.gm".equals(pkg) && "*/*".equals(mime)) {
                    return Collections.singletonList(
                        new FeedbackEmailIntentBuilder.ResolvedActivity(pkg, "ComposeActivityMulti")
                    );
                }
                return Collections.emptyList();
            }
        );

        assertEquals(1, targets.size());
        assertEquals("com.google.android.gm", targets.get(0).packageName);
        assertEquals("ComposeActivityMulti", targets.get(0).className);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, targets.get(0).action);
        assertEquals("*/*", targets.get(0).type);

        List<FeedbackEmailIntentBuilder.Spec> specs = FeedbackEmailIntentBuilder.plan(targets, mixedMimes);
        assertEquals(2, specs.size());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.DIRECT_PACKAGE, specs.get(0).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, specs.get(0).action);
        assertEquals("*/*", specs.get(0).type);
        assertFalse(specs.get(0).hasSelector());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, specs.get(1).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, specs.get(1).action);
        assertEquals("*/*", specs.get(1).type);
        assertFalse(specs.get(1).hasSelector());

        // When NO package handles ACTION_SEND_MULTIPLE -> chooser-only plan with ACTION_SEND_MULTIPLE
        List<FeedbackEmailIntentBuilder.SendTarget> none = FeedbackEmailIntentBuilder.resolveTargets(
            "com.legacy.mail",
            "LegacyMailtoActivity",
            mailtoApps,
            "dev.minibook.app",
            mixedMimes,
            (pkg, action, mime) -> Collections.emptyList()
        );
        assertTrue(none.isEmpty());
        List<FeedbackEmailIntentBuilder.Spec> chooserOnly = FeedbackEmailIntentBuilder.plan(none, mixedMimes);
        assertEquals(1, chooserOnly.size());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, chooserOnly.get(0).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, chooserOnly.get(0).action);
        assertEquals("*/*", chooserOnly.get(0).type);
        assertFalse(chooserOnly.get(0).hasSelector());
    }

    @Test
    public void validatesEmailsAndAttachmentNames() {
        assertTrue(FeedbackEmailIntentBuilder.isValidEmail("agent+vibe@example.com"));
        assertFalse(FeedbackEmailIntentBuilder.isValidEmail("bad\n@example.com"));
        assertEquals("screenshot.jpg", FeedbackAttachmentNames.sanitize("../../screenshot", "image/jpeg"));
        assertEquals("diag.txt", FeedbackAttachmentNames.sanitize("../diag", "text/plain"));
        assertEquals("text/plain", FeedbackAttachmentNames.normalizeMime("TEXT/PLAIN"));
        assertEquals("*/*", FeedbackAttachmentNames.normalizeMime("not-a-mime"));
        assertEquals("YWJj", FeedbackAttachmentNames.stripDataUrlPrefix("data:image/png;base64,YWJj"));
    }
}
