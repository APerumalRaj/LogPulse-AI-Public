package io.logpulse;

import java.util.regex.Pattern;

/** Shared per-record recognizer. Never combine symptoms from separate messages or chained exceptions. */
record GlSignature(boolean wrapper, boolean inner, boolean phrase) {
    static final String OUTER = "01-30000064";
    static final String INNER = "FP-210023";
    enum Kind { FULL, PARTIAL, WRAPPER_ONLY, OTHER }
    private static final Pattern PRIVATE_FIELDS = Pattern.compile(
            "(?i)\\b(?:reference(?: number)?|policy (?:number|no|ref)|user[ _-]?input|entered value|payload)\\b[^\\r\\n]*");
    private static final String BEFORE = "(?i)(?<![\\p{L}\\p{N}_])";
    private static final String AFTER = "(?![\\p{L}\\p{N}_])";
    private static final String CODE_START = BEFORE + "(?<![/-])";
    private static final Pattern HEADER = Pattern.compile(CODE_START + OUTER + AFTER);
    private static final Pattern FINANCE = Pattern.compile(CODE_START + "FP-[0-9]++" + AFTER);
    private static final Pattern MISMATCH = Pattern.compile(BEFORE
            + "debit\\s+and\\s+credit\\s+not\\s+tallying(?:ERR[0-9])*+" + AFTER);

    // Both routes inspect the same line-filtered record. The collector also needs its non-GL fields.
    static final class Evidence {
        final String text;
        final GlSignature signature;

        Evidence(String message) {
            text = message == null ? "" : PRIVATE_FIELDS.matcher(message).replaceAll(" ");
            signature = new GlSignature(HEADER.matcher(text).find(), unambiguousInner(text), MISMATCH.matcher(text).find());
        }
    }

    private static boolean unambiguousInner(String text) {
        var codes = FINANCE.matcher(text);
        boolean found = false;
        while (codes.find()) {
            if (!INNER.equalsIgnoreCase(codes.group())) return false;
            found = true;
        }
        return found;
    }

    static GlSignature parse(String message) {
        return new Evidence(message).signature;
    }
    Kind kind() {
        if (wrapper && inner && phrase) return Kind.FULL;
        if (inner || phrase) return Kind.PARTIAL;
        return wrapper ? Kind.WRAPPER_ONLY : Kind.OTHER;
    }
}
