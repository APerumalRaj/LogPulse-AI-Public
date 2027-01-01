package io.logpulse;

import static io.logpulse.Domain.*;

import java.time.LocalDateTime;
import java.util.EnumSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TreeSet;
import java.util.regex.Pattern;
import logpulse.triage.Triage.Operation;
import logpulse.triage.Triage.Signal;

final class EventParser {
    private static final Pattern LEADING = Pattern.compile("^\\s*(ORA-[0-9]{5})\\b", Pattern.CASE_INSENSITIVE);
    private static final String CODE = "(20039015|20048214)\\b";
    private static final Pattern MARKER = Pattern.compile(
            "(?i)(?<![\\w/-])(?:01-|(?:application[ _-]?code|error[ _-]?code)\\s*[:=]\\s*)" + CODE);
    // The original local fixtures also have an ordered, bare code header before the message.
    private static final Pattern HEADER = Pattern.compile(
            "(?i)^\\s*(?:ORA-[0-9]{5}[: ]\\s*)?" + CODE + "\\s+" + CODE + "(?=\\s+premium\\b)");
    private static final Set<String> APPROVED = Set.of("20039015", "20048214", "ORA-06502", "ORA-01086",
            "ORA-01652", "ORA-01653", "ORA-01654", "ORA-03113", "ORA-03114", "ORA-12541", "ORA-12514",
            "ORA-20001", GlSignature.OUTER, GlSignature.INNER);
    private static final Pattern PREMIUM = Pattern.compile("\\bpremium\\s+details\\s+not\\s+found\\b",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CHARACTER_CLASS);
    private static final Pattern JAVA = Pattern.compile("(?i)\\b(?:java[. ](?:[a-z]+\\.)*\\w*exception|\\w+Exception)\\b");

    private EventParser() {}

    static boolean approved(String code) { return APPROVED.contains(code); }

    static Event parse(Scope scope, LocalDateTime at, String identity, String fingerprint,
                       String text, String maskedLabel) {
        // Extract only validated OWNER.OBJECT:LINE frames before PRIVATE_FIELDS line filtering,
        // so an inline reference token on the same line cannot strip a valid ORA-06512 backtrace.
        String stackFrames = StackFrameParser.encode(StackFrameParser.extract(text));
        var evidence = new GlSignature.Evidence(text);
        String message = evidence.text;
        var leading = LEADING.matcher(message);
        String firstCode = leading.find() ? leading.group(1).toUpperCase(Locale.ROOT) : null;
        var codes = new TreeSet<String>();
        var gl = evidence.signature;
        if (gl.kind() != GlSignature.Kind.OTHER) {
            var symptoms = EnumSet.noneOf(Signal.class);
            if (gl.wrapper()) {
                codes.add(GlSignature.OUTER);
                symptoms.add(Signal.FINANCE_HEADER_FAILED);
            }
            if (gl.inner()) codes.add(GlSignature.INNER);
            if (gl.phrase()) symptoms.add(Signal.DEBIT_CREDIT_MESSAGE);
            if (gl.kind() != GlSignature.Kind.FULL) symptoms.add(Signal.INCOMPLETE_POSTING_SIGNATURE);
            Category category = gl.kind() == GlSignature.Kind.FULL ? Category.GL_REJECTION
                    : gl.kind() == GlSignature.Kind.PARTIAL ? Category.GL_PARTIAL : Category.GL_WRAPPER;
            return new Event(scope, at, identity, fingerprint, firstCode, List.copyOf(codes), category,
                    null, Operation.FINANCIAL_POSTING, symptoms, stackFrames);
        }
        MARKER.matcher(message).results().forEach(hit -> codes.add(hit.group(1)));
        var header = HEADER.matcher(message);
        if (header.find()) {
            codes.add(header.group(1));
            codes.add(header.group(2));
        }
        Category category = category(message);
        String lower = message.toLowerCase(Locale.ROOT);
        Operation operation = operation(lower, category);
        var tags = EnumSet.noneOf(Signal.class);
        if (category == Category.PREMIUM_DETAILS) tags.add(Signal.PREMIUM_DETAILS_MISSING);
        if (category == Category.USER_LIMIT) tags.add(Signal.SUM_INSURED_LIMIT);
        if (category == Category.DIVISION || lower.contains("invalid input")) tags.add(Signal.INVALID_INPUT);
        if (lower.contains("required field") || lower.contains("mandatory field") || lower.contains("field is required"))
            tags.add(Signal.REQUIRED_FIELD);
        if (lower.contains("placement limit")) tags.add(Signal.PLACEMENT_LIMIT);
        if (operation == Operation.DOCUMENT_PRINT) tags.add(Signal.PRINT_FAILED);
        if (lower.contains("approval failed") || lower.contains("failed to approve")) tags.add(Signal.APPROVAL_FAILED);
        if ("ORA-01652".equals(firstCode) || "ORA-01653".equals(firstCode) || "ORA-01654".equals(firstCode)
                || lower.contains("unable to extend temp")) tags.add(Signal.TEMP_ALLOCATION_ERROR);
        if (lower.contains("connection failed") || lower.contains("connection refused") || lower.contains("connection error")
                || "ORA-03113".equals(firstCode) || "ORA-03114".equals(firstCode)
                || "ORA-12541".equals(firstCode) || "ORA-12514".equals(firstCode)) tags.add(Signal.CONNECTION_ERROR);
        if (JAVA.matcher(message).find()) tags.add(Signal.JAVA_EXCEPTION);
        if (tags.isEmpty()) tags.add(Signal.OTHER);
        return new Event(scope, at, identity, fingerprint, firstCode, List.copyOf(codes), category, maskedLabel,
                operation, tags, stackFrames);
    }

    private static Operation operation(String lower, Category category) {
        if (category == Category.PREMIUM_DETAILS || lower.contains("premium allocation")) return Operation.PREMIUM_ALLOCATION;
        if (lower.contains("month end") || lower.contains("month-end")) return Operation.MONTH_END;
        if (lower.contains("docprint") || lower.contains("document print")) return Operation.DOCUMENT_PRINT;
        if (lower.contains("report")) return Operation.REPORT;
        if (lower.contains("fac approval") || lower.contains("fac placement")) return Operation.FAC_APPROVAL;
        if (lower.contains("policy approval") || lower.contains("approve policy")) return Operation.POLICY_APPROVAL;
        if (lower.contains("login") || lower.contains("log in")) return Operation.LOGIN;
        return Operation.OTHER;
    }

    private static Category category(String text) {
        if (PREMIUM.matcher(text).find()) return Category.PREMIUM_DETAILS;
        String lower = text.toLowerCase(Locale.ROOT);
        if (lower.contains("sum insured exceeds user limit")) return Category.USER_LIMIT;
        if (lower.contains("savepoint invalid or missing")) return Category.SAVEPOINT;
        if (lower.contains("invalid division code")) return Category.DIVISION;
        return Category.OTHER;
    }
}
