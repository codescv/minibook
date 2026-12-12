package dev.minibook.app;

import java.util.Locale;

/** Pure-Java attachment filename & MIME normalization helpers for Agent Feedback. */
final class FeedbackAttachmentNames {
    static final int MAX_NAME_LENGTH = 80;

    private FeedbackAttachmentNames() {}

    static String sanitize(String name, String mimeType) {
        String base = name == null ? "" : name.trim();
        int slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
        if (slash >= 0) base = base.substring(slash + 1);
        base = base.replaceAll("[^A-Za-z0-9._-]", "_");
        base = base.replaceAll("^[._]+", "");
        String defaultStem = isTextMime(mimeType) ? "feedback_log" : "feedback_image";
        if (base.isEmpty() || base.replace("_", "").isEmpty()) base = defaultStem;

        String ext;
        int dot = base.lastIndexOf('.');
        if (dot > 0 && dot < base.length() - 1) {
            ext = base.substring(dot);
            base = base.substring(0, dot);
        } else {
            if (dot == base.length() - 1) base = base.substring(0, dot);
            ext = extensionForMime(mimeType);
        }
        int maxBase = Math.max(1, MAX_NAME_LENGTH - ext.length());
        if (base.length() > maxBase) base = base.substring(0, maxBase);
        return base + ext;
    }

    static String extensionForMime(String mimeType) {
        if (mimeType == null) return ".png";
        switch (mimeType.trim().toLowerCase(Locale.ROOT)) {
            case "text/plain":
                return ".txt";
            case "image/jpeg":
            case "image/jpg":
                return ".jpg";
            case "image/gif":
                return ".gif";
            case "image/webp":
                return ".webp";
            case "image/heic":
                return ".heic";
            case "image/heif":
                return ".heif";
            case "image/bmp":
                return ".bmp";
            case "image/png":
            default:
                return isTextMime(mimeType) ? ".txt" : ".png";
        }
    }

    /** Preserves any valid MIME type (including {@code text/plain}); never clamps to {@code image/*}. */
    static String normalizeMime(String mimeType) {
        if (mimeType == null) return "*/*";
        String trimmed = mimeType.trim().toLowerCase(Locale.ROOT);
        return trimmed.matches("^[a-z0-9.*+-]+/[a-z0-9.*+-]+$") ? trimmed : "*/*";
    }

    static String stripDataUrlPrefix(String base64) {
        if (base64 == null) return "";
        String trimmed = base64.trim();
        if (trimmed.startsWith("data:")) {
            int comma = trimmed.indexOf(',');
            if (comma >= 0) return trimmed.substring(comma + 1);
        }
        return trimmed;
    }

    private static boolean isTextMime(String mimeType) {
        return mimeType != null && mimeType.trim().toLowerCase(Locale.ROOT).startsWith("text/");
    }
}
