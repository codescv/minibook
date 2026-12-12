package dev.minibook.app;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Unified, strictly idempotent secret redactor for diagnostic logs.
 *
 * <p>Invariant: {@code redact(redact(x)).equals(redact(x))} for all inputs.
 * Uses unrolled possessive sub-patterns so very long values (4 KiB+) never overflow JVM regex stacks,
 * and includes {@code (?<=\\n)} lookbehind alternatives as defense in depth for escaped multi-line text.
 */
final class DiagnosticLogRedactor {
    static final String REDACTED = "<redacted>";
    static final String ELLIPSIS = "\u2026";
    static final int TOKEN_PREFIX_CHARS = 4;

    private static final String SECRET_KEY =
        "(?:[A-Za-z0-9]+[_-])*(?:pass|password|passwd|pwd|passphrase|psk|secret|client[_-]?secret|"
            + "access[_-]?token|refresh[_-]?token|id[_-]?token|device[_-]?token|auth[_-]?token|"
            + "api[_-]?key|apikey|x[_-]api[_-]key|x[_-]goog[_-]api[_-]key|pin)";

    private static final String UNQUOTED_VALUE = "(?:[^\\s&;,\"'()}\\]\\\\]++|\\\\(?!n))++";
    private static final String DQ_INNER = "[^\"\\\\]*+(?:\\\\.[^\"\\\\]*+)*+";
    private static final String SQ_INNER = "[^'\\\\]*+(?:\\\\.[^'\\\\]*+)*+";
    private static final String ESC_BOUNDARY = "(?:(?<=\\\\n)|\\b)";
    private static final String ESC_KEY_LEAD = "(?:(?<=\\\\n)|(?<![A-Za-z0-9_-]))";

    private static final Pattern WIFI_PASSWORD = Pattern.compile(
        "(WIFI:(?:[A-Za-z]{1,8}:[^;\\\\]*+(?:\\\\.[^;\\\\]*+)*+;)*?P:)[^;\\\\]*+(?:\\\\.[^;\\\\]*+)*+",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern URL_CREDENTIAL = Pattern.compile(
        ESC_BOUNDARY + "(https?|ftps?|webdavs?|wss?)://([^/\\s:@]+):([^/\\s@]+)@",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern AUTH_HEADER = Pattern.compile(
        ESC_KEY_LEAD + "(Authorization\\s*:\\s*(?:Bearer|Basic)\\s+)(?!<redacted>)" + UNQUOTED_VALUE,
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern AUTH_SCHEME = Pattern.compile(
        ESC_BOUNDARY + "(Bearer|Basic)\\s+(?!<redacted>)[A-Za-z0-9._~+/=-]{8,}",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern JSON_SECRET_DQ = Pattern.compile(
        "(\"" + SECRET_KEY + "\"\\s*:\\s*)\"" + DQ_INNER + "\"",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern JSON_SECRET_SQ = Pattern.compile(
        "('" + SECRET_KEY + "'\\s*:\\s*)'" + SQ_INNER + "'",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern KV_SECRET = Pattern.compile(
        ESC_KEY_LEAD + "(" + SECRET_KEY + ")(\\s*[=:]\\s*)"
            + "(?:\"(" + DQ_INNER + ")\"|'(" + SQ_INNER + ")'|(?!<redacted>)(" + UNQUOTED_VALUE + "))",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern QUERY_SECRET = Pattern.compile(
        "(?<=[?&])(key|api_key|apikey|access_token|refresh_token|id_token|client_secret|"
            + "password|passwd|pwd|secret|code)=(?!<redacted>)(?:[^\\s&#,\"'()}\\]\\\\]++|\\\\(?!n))++",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern GOOGLE_API_KEY = Pattern.compile(
        ESC_BOUNDARY + "AIza[0-9A-Za-z_-]{20,}(?![0-9A-Za-z_-])"
    );

    private static final Pattern JSON_TOKEN_DQ = Pattern.compile(
        "(\"(?:tok|token)\"\\s*:\\s*)\"(" + DQ_INNER + ")\"",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern JSON_TOKEN_SQ = Pattern.compile(
        "('(?:tok|token)'\\s*:\\s*)'(" + SQ_INNER + ")'",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern KV_TOKEN = Pattern.compile(
        ESC_KEY_LEAD + "(tok|token)"
            + "(?:(\\s*=\\s*)(?:\"(" + DQ_INNER + ")\"|'(" + SQ_INNER + ")'|(" + UNQUOTED_VALUE + "))"
            + "|(\\s*:\\s*)(?:\"(" + DQ_INNER + ")\"|'(" + SQ_INNER + ")'))",
        Pattern.CASE_INSENSITIVE
    );

    private DiagnosticLogRedactor() {}

    static String redact(String input) {
        if (input == null || input.isEmpty()) {
            return input == null ? "" : input;
        }
        String s = input;
        s = replaceGroup1(WIFI_PASSWORD, s, REDACTED);
        s = replaceUrlCredentials(s);
        s = replaceGroup1(AUTH_HEADER, s, REDACTED);
        s = replaceAuthScheme(s);
        s = replaceGroup1(JSON_SECRET_DQ, s, "\"" + REDACTED + "\"");
        s = replaceGroup1(JSON_SECRET_SQ, s, "'" + REDACTED + "'");
        s = replaceKvSecret(s);
        s = replaceQuerySecret(s);
        s = GOOGLE_API_KEY.matcher(s).replaceAll(Matcher.quoteReplacement(REDACTED));
        s = replaceJsonToken(JSON_TOKEN_DQ, s, "\"");
        s = replaceJsonToken(JSON_TOKEN_SQ, s, "'");
        s = replaceKvToken(s);
        return s;
    }

    static String tokenPrefix(String token) {
        if (token == null || token.isEmpty()) return "";
        if (REDACTED.equals(token)) return token;
        if (token.endsWith(ELLIPSIS) && token.length() <= TOKEN_PREFIX_CHARS + ELLIPSIS.length()) {
            return token;
        }
        if (token.length() <= TOKEN_PREFIX_CHARS) {
            return ELLIPSIS;
        }
        return token.substring(0, TOKEN_PREFIX_CHARS) + ELLIPSIS;
    }

    private static String replaceGroup1(Pattern p, String s, String suffix) {
        Matcher m = p.matcher(s);
        if (!m.find()) return s;
        StringBuffer sb = new StringBuffer();
        do {
            m.appendReplacement(sb, Matcher.quoteReplacement(m.group(1) + suffix));
        } while (m.find());
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceUrlCredentials(String s) {
        Matcher m = URL_CREDENTIAL.matcher(s);
        if (!m.find()) return s;
        StringBuffer sb = new StringBuffer();
        do {
            String replacement = m.group(1) + "://" + m.group(2) + ":" + REDACTED + "@";
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        } while (m.find());
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceAuthScheme(String s) {
        Matcher m = AUTH_SCHEME.matcher(s);
        if (!m.find()) return s;
        StringBuffer sb = new StringBuffer();
        do {
            m.appendReplacement(sb, Matcher.quoteReplacement(m.group(1) + " " + REDACTED));
        } while (m.find());
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceKvSecret(String s) {
        Matcher m = KV_SECRET.matcher(s);
        if (!m.find()) return s;
        StringBuffer sb = new StringBuffer();
        do {
            String replacement;
            if (m.group(3) != null) {
                replacement = m.group(1) + m.group(2) + "\"" + REDACTED + "\"";
            } else if (m.group(4) != null) {
                replacement = m.group(1) + m.group(2) + "'" + REDACTED + "'";
            } else {
                replacement = m.group(1) + m.group(2) + REDACTED;
            }
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        } while (m.find());
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceQuerySecret(String s) {
        Matcher m = QUERY_SECRET.matcher(s);
        if (!m.find()) return s;
        StringBuffer sb = new StringBuffer();
        do {
            m.appendReplacement(sb, Matcher.quoteReplacement(m.group(1) + "=" + REDACTED));
        } while (m.find());
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceJsonToken(Pattern p, String s, String quote) {
        Matcher m = p.matcher(s);
        if (!m.find()) return s;
        StringBuffer sb = new StringBuffer();
        do {
            String replacement = m.group(1) + quote + tokenPrefix(m.group(2)) + quote;
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        } while (m.find());
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceKvToken(String s) {
        Matcher m = KV_TOKEN.matcher(s);
        if (!m.find()) return s;
        StringBuffer sb = new StringBuffer();
        do {
            String replacement;
            if (m.group(2) != null) {
                if (m.group(3) != null) {
                    replacement = m.group(1) + m.group(2) + "\"" + tokenPrefix(m.group(3)) + "\"";
                } else if (m.group(4) != null) {
                    replacement = m.group(1) + m.group(2) + "'" + tokenPrefix(m.group(4)) + "'";
                } else {
                    replacement = m.group(1) + m.group(2) + tokenPrefix(m.group(5));
                }
            } else if (m.group(7) != null) {
                replacement = m.group(1) + m.group(6) + "\"" + tokenPrefix(m.group(7)) + "\"";
            } else {
                replacement = m.group(1) + m.group(6) + "'" + tokenPrefix(m.group(8)) + "'";
            }
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        } while (m.find());
        m.appendTail(sb);
        return sb.toString();
    }
}
