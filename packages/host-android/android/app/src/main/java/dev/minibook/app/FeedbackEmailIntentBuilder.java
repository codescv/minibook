package dev.minibook.app;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Pure-Java (JVM unit-testable) resolver & planner for Agent Feedback email intents across
 * 0, 1, and 2+ attachments ({@code ACTION_SENDTO}, {@code ACTION_SEND}, and
 * {@code ACTION_SEND_MULTIPLE}).
 *
 * <p>Never clamps {@code text/plain} to {@code image/*} and never attaches a {@code mailto:}
 * selector onto typed {@code ACTION_SEND} / {@code ACTION_SEND_MULTIPLE} intents.
 */
final class FeedbackEmailIntentBuilder {
    static final String GMAIL_PACKAGE = "com.google.android.gm";
    static final String ACTION_SENDTO = "android.intent.action.SENDTO";
    static final String ACTION_SEND = "android.intent.action.SEND";
    static final String ACTION_SEND_MULTIPLE = "android.intent.action.SEND_MULTIPLE";

    private static final Set<String> SYSTEM_RESOLVER_PACKAGES = new LinkedHashSet<>();

    static {
        SYSTEM_RESOLVER_PACKAGES.add("android");
        SYSTEM_RESOLVER_PACKAGES.add("com.android.intentresolver");
        SYSTEM_RESOLVER_PACKAGES.add("com.android.internal.app");
        SYSTEM_RESOLVER_PACKAGES.add("com.google.android.intentresolver");
        SYSTEM_RESOLVER_PACKAGES.add("com.oplus.resolver");
        SYSTEM_RESOLVER_PACKAGES.add("com.coloros.resolver");
        SYSTEM_RESOLVER_PACKAGES.add("com.huawei.android.internal.app");
        SYSTEM_RESOLVER_PACKAGES.add("com.miui.intentresolver");
    }

    enum Strategy {
        SENDTO,
        DIRECT_PACKAGE,
        CHOOSER
    }

    static final class ResolvedActivity {
        final String packageName;
        final String className;

        ResolvedActivity(String packageName, String className) {
            this.packageName = packageName;
            this.className = className;
        }
    }

    interface QuerySendCallback {
        List<ResolvedActivity> querySend(String packageName, String action, String mimeType);
    }

    static final class SendTarget {
        final String packageName;
        final String className;
        final String action;
        final String type;

        SendTarget(String packageName, String className, String action, String type) {
            this.packageName = packageName;
            this.className = className;
            this.action = action;
            this.type = type;
        }
    }

    static final class Spec {
        final Strategy strategy;
        final String action;
        final String type;
        final String packageName;
        final String className;

        Spec(Strategy strategy, String action, String type, String packageName, String className) {
            if (className != null && packageName == null) {
                throw new IllegalStateException("className requires packageName");
            }
            this.strategy = strategy;
            this.action = action;
            this.type = type;
            this.packageName = packageName;
            this.className = className;
        }

        boolean hasType() {
            return type != null;
        }

        /** Always false: typed SEND / SEND_MULTIPLE intents must never carry a mailto: selector. */
        boolean hasSelector() {
            return false;
        }

        String mode() {
            return strategy == Strategy.CHOOSER ? "chooser" : "email";
        }
    }

    private FeedbackEmailIntentBuilder() {}

    static String normalizeMime(String mimeType) {
        return FeedbackAttachmentNames.normalizeMime(mimeType);
    }

    static String mailtoUri(String to) {
        String recipient = to == null ? "" : to.trim();
        return "mailto:" + encodeRecipient(recipient);
    }

    static String sanitizeSingleLine(String value) {
        if (value == null) return "";
        return value.replaceAll("[\\r\\n\\u0000]+", " ").trim();
    }

    static boolean isValidEmail(String email) {
        if (email == null) return false;
        String trimmed = email.trim();
        if (trimmed.isEmpty() || trimmed.length() > 254) return false;
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c <= 0x20 || c == '<' || c == '>') return false;
        }
        int at = trimmed.indexOf('@');
        return at > 0 && at == trimmed.lastIndexOf('@') && trimmed.indexOf('.', at) > at + 1 && !trimmed.endsWith(".");
    }

    static boolean isConcreteEmailApp(String packageName, String activityName, String selfPackage) {
        if (packageName == null || packageName.trim().isEmpty()) return false;
        String pkg = packageName.trim();
        if (SYSTEM_RESOLVER_PACKAGES.contains(pkg)) return false;
        String lowerPkg = pkg.toLowerCase(Locale.ROOT);
        if (lowerPkg.endsWith(".intentresolver") || lowerPkg.endsWith(".resolver")) return false;
        if (selfPackage != null && selfPackage.equals(pkg)) return false;
        if (activityName != null) {
            String lower = activityName.toLowerCase(Locale.ROOT);
            if (lower.endsWith("resolveractivity") || lower.endsWith("chooseractivity")) return false;
        }
        return true;
    }

    static List<String> orderEmailPackages(
        String defaultPackage,
        String defaultActivity,
        List<String> candidatePackages,
        String selfPackage
    ) {
        LinkedHashSet<String> ordered = new LinkedHashSet<>();
        if (isConcreteEmailApp(defaultPackage, defaultActivity, selfPackage)) {
            ordered.add(defaultPackage.trim());
        }
        List<String> candidates = candidatePackages == null ? Collections.emptyList() : candidatePackages;
        for (String pkg : candidates) {
            if (GMAIL_PACKAGE.equals(pkg) && isConcreteEmailApp(pkg, null, selfPackage)) {
                ordered.add(pkg);
            }
        }
        for (String pkg : candidates) {
            if (isConcreteEmailApp(pkg, null, selfPackage)) {
                ordered.add(pkg.trim());
            }
        }
        return new ArrayList<>(ordered);
    }

    /**
     * MIME probe order for single-attachment {@code ACTION_SEND}:
     * {@code [primary, "<type>/*" (if concrete subtype), "*\/*", "message/rfc822"]}.
     * Never probes {@code image/*} for {@code text/plain}.
     */
    static List<String> sendMimeCandidates(String mimeType) {
        LinkedHashSet<String> types = new LinkedHashSet<>();
        String normalized = normalizeMime(mimeType);
        types.add(normalized);
        int slash = normalized.indexOf('/');
        if (slash > 0) {
            String primary = normalized.substring(0, slash);
            String sub = normalized.substring(slash + 1);
            if (!"*".equals(primary) && !"*".equals(sub)) {
                types.add(primary + "/*");
            }
        }
        types.add("*/*");
        types.add("message/rfc822");
        return new ArrayList<>(types);
    }

    static String commonMime(List<String> mimeTypes) {
        if (mimeTypes == null || mimeTypes.isEmpty()) return "*/*";
        String first = normalizeMime(mimeTypes.get(0));
        if (mimeTypes.size() == 1) return first;
        boolean allEqual = true;
        String firstPrimary = primaryType(first);
        boolean samePrimary = !"*".equals(firstPrimary);
        for (int i = 1; i < mimeTypes.size(); i++) {
            String cur = normalizeMime(mimeTypes.get(i));
            if (!cur.equals(first)) allEqual = false;
            if (!firstPrimary.equals(primaryType(cur))) samePrimary = false;
        }
        if (allEqual) return first;
        if (samePrimary) return firstPrimary + "/*";
        return "*/*";
    }

    /**
     * MIME probe order for multi-attachment {@code ACTION_SEND_MULTIPLE}:
     * {@code [commonMime ("*\/*" if mixed types), "*\/*", "message/rfc822"]}.
     */
    static List<String> sendMultipleMimeCandidates(List<String> mimeTypes) {
        LinkedHashSet<String> types = new LinkedHashSet<>();
        types.add(commonMime(mimeTypes));
        types.add("*/*");
        types.add("message/rfc822");
        return new ArrayList<>(types);
    }

    /**
     * Action-aware email activity resolver supporting both {@code ACTION_SEND} (1 attachment) and
     * {@code ACTION_SEND_MULTIPLE} (2+ attachments).
     */
    static List<SendTarget> resolveTargets(
        String defaultMailtoPackage,
        String defaultMailtoActivity,
        List<ResolvedActivity> mailtoActivities,
        String selfPackage,
        List<String> attachmentMimes,
        QuerySendCallback querySend
    ) {
        if (attachmentMimes == null || attachmentMimes.isEmpty() || querySend == null) {
            return Collections.emptyList();
        }
        List<String> candidatePackages = new ArrayList<>();
        Map<String, Set<String>> mailtoClassesByPkg = new LinkedHashMap<>();
        if (mailtoActivities != null) {
            for (ResolvedActivity ra : mailtoActivities) {
                if (ra == null || !isConcreteEmailApp(ra.packageName, ra.className, selfPackage)) {
                    continue;
                }
                String pkg = ra.packageName.trim();
                if (!candidatePackages.contains(pkg)) candidatePackages.add(pkg);
                if (ra.className != null && !ra.className.trim().isEmpty()) {
                    mailtoClassesByPkg.computeIfAbsent(pkg, k -> new LinkedHashSet<>()).add(ra.className.trim());
                }
            }
        }

        List<String> orderedPackages = orderEmailPackages(
            defaultMailtoPackage,
            defaultMailtoActivity,
            candidatePackages,
            selfPackage
        );

        boolean multiple = attachmentMimes.size() > 1;
        String action = multiple ? ACTION_SEND_MULTIPLE : ACTION_SEND;
        List<String> mimeCandidates = multiple
            ? sendMultipleMimeCandidates(attachmentMimes)
            : sendMimeCandidates(attachmentMimes.get(0));

        List<SendTarget> targets = new ArrayList<>();
        for (String pkg : orderedPackages) {
            Set<String> preferredMailtoClasses = mailtoClassesByPkg.get(pkg);
            for (String mime : mimeCandidates) {
                List<ResolvedActivity> resolved = querySend.querySend(pkg, action, mime);
                if (resolved == null || resolved.isEmpty()) continue;

                String chosenClass = null;
                String firstConcreteClass = null;
                for (ResolvedActivity act : resolved) {
                    if (act == null || !isConcreteEmailApp(act.packageName, act.className, selfPackage)) {
                        continue;
                    }
                    if (!pkg.equals(act.packageName.trim())) continue;
                    String cls = act.className != null ? act.className.trim() : null;
                    if (firstConcreteClass == null && cls != null && !cls.isEmpty()) {
                        firstConcreteClass = cls;
                    }
                    if (cls != null && preferredMailtoClasses != null && preferredMailtoClasses.contains(cls)) {
                        chosenClass = cls;
                        break;
                    }
                }
                if (chosenClass == null) {
                    chosenClass = firstConcreteClass;
                }
                if (chosenClass != null || hasMatchingPackage(resolved, pkg, selfPackage)) {
                    targets.add(new SendTarget(pkg, chosenClass, action, mime));
                    break;
                }
            }
        }
        return targets;
    }

    static List<Spec> plan(List<SendTarget> directTargets, List<String> attachmentMimes) {
        List<Spec> specs = new ArrayList<>();
        int count = attachmentMimes == null ? 0 : attachmentMimes.size();
        if (count == 0) {
            specs.add(new Spec(Strategy.SENDTO, ACTION_SENDTO, null, null, null));
            specs.add(new Spec(Strategy.CHOOSER, ACTION_SEND, "message/rfc822", null, null));
            return specs;
        }

        boolean multiple = count > 1;
        String action = multiple ? ACTION_SEND_MULTIPLE : ACTION_SEND;
        String fallbackType = multiple ? commonMime(attachmentMimes) : normalizeMime(attachmentMimes.get(0));

        if (directTargets != null) {
            for (SendTarget target : directTargets) {
                if (target != null && target.packageName != null) {
                    specs.add(new Spec(
                        Strategy.DIRECT_PACKAGE,
                        target.action != null ? target.action : action,
                        target.type != null ? target.type : fallbackType,
                        target.packageName,
                        target.className
                    ));
                }
            }
        }
        specs.add(new Spec(Strategy.CHOOSER, action, fallbackType, null, null));
        return specs;
    }

    private static boolean hasMatchingPackage(
        List<ResolvedActivity> resolved,
        String pkg,
        String selfPackage
    ) {
        for (ResolvedActivity act : resolved) {
            if (act != null && pkg.equals(act.packageName) && isConcreteEmailApp(act.packageName, act.className, selfPackage)) {
                return true;
            }
        }
        return false;
    }

    private static String primaryType(String normalizedMime) {
        int slash = normalizedMime.indexOf('/');
        return slash > 0 ? normalizedMime.substring(0, slash) : "*";
    }

    private static String encodeRecipient(String value) {
        StringBuilder sb = new StringBuilder();
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        for (byte b : bytes) {
            int c = b & 0xff;
            boolean unreserved = (c >= 'A' && c <= 'Z')
                || (c >= 'a' && c <= 'z')
                || (c >= '0' && c <= '9')
                || c == '-' || c == '_' || c == '.' || c == '~' || c == '@' || c == '+';
            if (unreserved) {
                sb.append((char) c);
            } else {
                sb.append('%').append(String.format(Locale.ROOT, "%02X", c));
            }
        }
        return sb.toString();
    }
}
