package io.logpulse;

import java.util.Locale;
import java.util.Set;
import java.util.function.Consumer;

/**
 * Sanitized console diagnostics for AI provider calls (LP_AI) and dynamic package evidence (LP_EVIDENCE).
 * Emits only allowlisted uppercase tokens, numeric HTTP/JDBC status codes, byte counts, and durations.
 * Never logs keys, headers, endpoints, raw bodies, exceptions, prompts, SQL, identifiers, or case data.
 */
final class AiDiagnostic {
    private static final Set<String> ALLOWED_TOKENS = Set.of(
            "PREFLIGHT", "PLAN", "FINAL",
            "MISS", "REUSED", "SKIPPED",
            "ACCEPTED", "REJECTED", "SCHEMA_REJECTED", "QUOTA_EXCEEDED", "API_PERMISSION",
            "UNSUPPORTED_MODEL", "TIMEOUT", "NETWORK_ERROR", "UNAVAILABLE", "INTERRUPTED", "TRANSPORT_ERROR",
            "DISABLED", "NOT_RUN", "NONE",
            "HTTP_400_SCHEMA_REJECTED", "HTTP_401_403_API_PERMISSION", "HTTP_404_UNSUPPORTED_MODEL",
            "HTTP_429_QUOTA_EXCEEDED", "HTTP_500_INTERNAL", "HTTP_502_BAD_GATEWAY",
            "HTTP_503_UNAVAILABLE", "HTTP_504_GATEWAY_TIMEOUT", "HTTP_5XX_UNAVAILABLE", "HTTP_OTHER_ERROR",
            "BUDGET_EXHAUSTED", "CALL_CAP_EXHAUSTED", "CONSENT_EXPIRED",
            "RESPONSE_TOO_LARGE", "MALFORMED_ENVELOPE", "CANDIDATE_COUNT", "FINISH_REASON_MAX_TOKENS",
            "FINISH_REASON_SAFETY", "FINISH_REASON_OTHER", "MISSING_PARTS", "NO_OUTPUT_PART",
            "MULTIPLE_OUTPUT_PARTS", "NON_TEXT_PART_KEY", "MISSING_TEXT_FIELD", "MALFORMED_INNER_JSON",
            "NON_OBJECT_JSON", "INVALID_PROPOSAL_SHAPE", "INVALID_ENUM_VALUE", "UNAPPROVED_CHECK",
            "CASE_POLICY_MISMATCH", "UNSAFE_MODEL_TEXT", "DISCLOSURE_POLICY", "PROVIDER_DISABLED",
            "UNKNOWN_REJECTION"
    );

    private static final Set<String> ALLOWED_EVIDENCE_OUTCOMES = Set.of(
            "NO_STACK", "NO_NAMED_FRAME", "OWNER_OUT_OF_SCOPE", "CHECK_NOT_SELECTED",
            "NO_VISIBLE_SOURCE", "LINE_MISSING", "WRAPPED", "PROPAGATION_ONLY", "INCONCLUSIVE",
            "AMBIGUOUS_TRACE", "TIMEOUT", "SQL_ERROR", "NOT_EXECUTED",
            "SOURCE_VALIDATION_CONDITION", "SOURCE_EXCEPTION_PROPAGATION", "SOURCE_MISSING_CONFIGURATION",
            "SOURCE_INCORRECT_DATA", "SOURCE_CALCULATION_FAILURE", "SOURCE_APPLICATION_DEFECT",
            "SOURCE_WRAPPED", "SOURCE_INCONCLUSIVE", "CHECK_UNAVAILABLE"
    );

    private static volatile Consumer<String> sink = System.out::println;

    private AiDiagnostic() {}

    static void setSink(Consumer<String> customSink) {
        sink = customSink == null ? System.out::println : customSink;
    }

    static void resetSink() {
        sink = System.out::println;
    }

    private static String safe(String token) {
        if (token == null) return "UNKNOWN_REJECTION";
        String upper = token.trim().toUpperCase(Locale.ROOT);
        return ALLOWED_TOKENS.contains(upper) ? upper : "UNKNOWN_REJECTION";
    }

    private static String safeGroup(String group) {
        return group != null && group.matches("[a-f0-9]{8}") ? group : "00000000";
    }

    private static String safeSchema(String version) {
        return version != null && version.matches("v[0-9]{1,3}") ? version : "v2";
    }

    static void call(String stage, int attempt, int maxAttempts, String group, String cache,
                     Integer httpStatus, long elapsedMs, int requestBytes, String schemaVersion,
                     String result, String cause, Integer retryAfterSeconds) {
        String httpToken = (httpStatus != null && httpStatus >= 100 && httpStatus <= 599)
                ? Integer.toString(httpStatus) : "NONE";
        var line = new StringBuilder();
        line.append("LP_AI | STAGE=").append(safe(stage))
                .append(" | ATTEMPT=").append(Math.max(0, attempt)).append('/').append(Math.max(1, maxAttempts))
                .append(" | GROUP=").append(safeGroup(group))
                .append(" | CACHE=").append(safe(cache))
                .append(" | HTTP_STATUS=").append(httpToken)
                .append(" | ELAPSED_MS=").append(Math.max(0L, elapsedMs))
                .append(" | REQ_BYTES=").append(Math.max(0, requestBytes))
                .append(" | SCHEMA=").append(safeSchema(schemaVersion))
                .append(" | RESULT=").append(safe(result));
        if (cause != null && !cause.isBlank()) {
            line.append(" | CAUSE=").append(safe(cause));
        }
        if (retryAfterSeconds != null && retryAfterSeconds >= 0 && retryAfterSeconds <= 120) {
            line.append(" | RETRY_AFTER_S=").append(retryAfterSeconds);
        }
        sink.accept(line.toString());
    }

    static void evidence(boolean offered, boolean requested, boolean executed, int rowsFetched,
                         String outcome, Integer jdbcCode, boolean refreshed, boolean includedInFinal) {
        String safeOutcome = outcome != null && ALLOWED_EVIDENCE_OUTCOMES.contains(outcome.toUpperCase(Locale.ROOT))
                ? outcome.toUpperCase(Locale.ROOT) : "CHECK_UNAVAILABLE";
        var line = new StringBuilder();
        line.append("LP_EVIDENCE | CHECK=DYNAMIC_PACKAGE_SOURCE")
                .append(" | OFFERED=").append(offered ? "YES" : "NO")
                .append(" | REQUESTED=").append(requested ? "YES" : "NO")
                .append(" | EXECUTED=").append(executed ? "YES" : "NO")
                .append(" | ROWS=").append(Math.max(0, rowsFetched))
                .append(" | OUTCOME=").append(safeOutcome);
        if (jdbcCode != null && jdbcCode > 0 && jdbcCode < 100_000) {
            line.append(" | JDBC_CODE=").append(jdbcCode);
        }
        line.append(" | REFRESHED=").append(refreshed ? "YES" : "NO")
                .append(" | INCLUDED_IN_FINAL=").append(includedInFinal ? "YES" : "NO");
        sink.accept(line.toString());
    }

    static String failureCodeForHttp(int statusCode) {
        return switch (statusCode) {
            case 400 -> "HTTP_400_SCHEMA_REJECTED";
            case 401, 403 -> "HTTP_401_403_API_PERMISSION";
            case 404 -> "HTTP_404_UNSUPPORTED_MODEL";
            case 429 -> "HTTP_429_QUOTA_EXCEEDED";
            case 500 -> "HTTP_500_INTERNAL";
            case 502 -> "HTTP_502_BAD_GATEWAY";
            case 503 -> "HTTP_503_UNAVAILABLE";
            case 504 -> "HTTP_504_GATEWAY_TIMEOUT";
            default -> statusCode >= 500 && statusCode <= 599 ? "HTTP_5XX_UNAVAILABLE" : "HTTP_OTHER_ERROR";
        };
    }
}
