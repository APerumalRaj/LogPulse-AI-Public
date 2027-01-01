package io.logpulse;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Dynamically extracts ordered PL/SQL package/object stack frames from Oracle MSG_STACK text.
 * Supports quoted ("OWNER.OBJ", "OWNER"."OBJ", "OBJ") and unquoted frames, up to 7-digit line numbers,
 * and distinguishes missing traces from anonymous-block-only traces.
 * Retains only validated identifier names and line numbers; never retains raw stack text, SQL, or customer data.
 */
final class StackFrameParser {
    private static final int MAX_FRAMES = 10;
    private static final Pattern IDENT = Pattern.compile("[A-Z][A-Z0-9_$#]{0,127}");
    private static final Pattern ANY_ORA_06512 = Pattern.compile("(?i)\\bORA-06512\\b");
    // Matches:
    //   ORA-06512: at "OWNER.PACKAGE", line 436
    //   ORA-06512: at "OWNER"."PACKAGE", line 436
    //   ORA-06512: at OWNER.PACKAGE, line 436
    //   ORA-06512: at "PACKAGE", line 44
    private static final Pattern FRAME = Pattern.compile(
            "(?i)\\bORA-06512\\s*:\\s*at\\s+\"?([A-Za-z][A-Za-z0-9_$#]{0,127})\"?(?:\\.\"?([A-Za-z][A-Za-z0-9_$#]{0,127})\"?)?\\s*,\\s*line\\s+([0-9]{1,7})(?:[^0-9]|$)");

    record Frame(String owner, String objectName, int line) {
        Frame {
            owner = owner == null || owner.isBlank() ? "" : owner.trim().toUpperCase(Locale.ROOT);
            objectName = objectName == null ? "" : objectName.trim().toUpperCase(Locale.ROOT);
            if ((!owner.isEmpty() && !IDENT.matcher(owner).matches())
                    || !IDENT.matcher(objectName).matches()
                    || line < 1 || line > 5_000_000) {
                throw new IllegalArgumentException("Invalid stack frame");
            }
        }

        String token() {
            return (owner.isEmpty() ? objectName : owner + "." + objectName) + ":" + line;
        }
    }

    private StackFrameParser() {}

    static boolean hasAnyBacktrace(String message) {
        return message != null && ANY_ORA_06512.matcher(message).find();
    }

    static List<Frame> extract(String message) {
        if (message == null || message.isBlank()) return List.of();
        var seen = new LinkedHashSet<Frame>();
        Matcher m = FRAME.matcher(message);
        while (m.find() && seen.size() < MAX_FRAMES) {
            String first = m.group(1);
            String second = m.group(2);
            int line;
            try { line = Integer.parseInt(m.group(3)); } catch (NumberFormatException e) { continue; }
            if (line < 1 || line > 5_000_000) continue;
            String owner = second == null ? "" : first;
            String objectName = second == null ? first : second;
            try {
                seen.add(new Frame(owner, objectName, line));
            } catch (IllegalArgumentException ignored) {
                // Skip invalid identifier tokens safely.
            }
        }
        return List.copyOf(seen);
    }

    static String encode(List<Frame> frames) {
        if (frames == null || frames.isEmpty()) return null;
        var sb = new StringBuilder();
        for (Frame f : frames) {
            String tok = f.token();
            if (sb.length() + tok.length() + 1 > 1000) break;
            if (sb.length() > 0) sb.append('|');
            sb.append(tok);
        }
        return sb.isEmpty() ? null : sb.toString();
    }

    static List<Frame> decode(String encoded) {
        if (encoded == null || encoded.isBlank()) return List.of();
        var out = new ArrayList<Frame>();
        for (String part : encoded.split("\\|")) {
            int colon = part.lastIndexOf(':');
            if (colon <= 0 || colon >= part.length() - 1) continue;
            String target = part.substring(0, colon);
            int line;
            try { line = Integer.parseInt(part.substring(colon + 1)); } catch (NumberFormatException e) { continue; }
            int dot = target.indexOf('.');
            String owner = dot > 0 ? target.substring(0, dot) : "";
            String objectName = dot > 0 ? target.substring(dot + 1) : target;
            try {
                out.add(new Frame(owner, objectName, line));
            } catch (IllegalArgumentException ignored) {}
            if (out.size() >= MAX_FRAMES) break;
        }
        return List.copyOf(out);
    }
}
