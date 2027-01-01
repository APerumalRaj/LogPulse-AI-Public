package io.logpulse;

import static logpulse.triage.Triage.*;

import java.io.IOException;
import java.net.http.HttpTimeoutException;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.LongSupplier;
import logpulse.triage.GeminiTriage;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** One typed, fictitious generation per process before disclosing any investigation aggregates. */
@Component
final class InvestigationModel {
    private static final SecureRandom RNG = new SecureRandom();
    private static final long MIN_RETRY_BUDGET_MS = 2_000L;

    @FunctionalInterface interface Sleeper { void sleep(long millis) throws InterruptedException; }

    record Probe(String status, long latencyMs, Origin origin) {}
    record Stage(String status, long latencyMs, Probe preflight, int attempts, Integer httpStatus, String cause) {
        Stage(String status, long latencyMs) { this(status, latencyMs, null, 0, null, null); }
        Stage(String status, long latencyMs, Probe preflight) { this(status, latencyMs, preflight, 0, null, null); }
    }

    private final Origin origin;
    private final String cacheTag;
    private final Model provider;
    private final int finalMaxRetries;
    private final long finalBudgetMs;
    private final LongSupplier clockNanos;
    private final Sleeper sleeper;
    private Probe successfulProbe;

    InvestigationModel(ModelProvider selected, LogSource source, boolean approved) {
        this(selected, source, approved, 2, 45_000L, System::nanoTime, Thread::sleep);
    }

    InvestigationModel(GeminiClient client, LogSource source, boolean approved) {
        this(ModelProvider.fromGemini(client, null), source, approved, 2, 45_000L, System::nanoTime, Thread::sleep);
    }

    InvestigationModel(GeminiClient client, LogSource source, boolean approved,
                       int finalMaxRetries, long finalBudgetMs, LongSupplier clockNanos, Sleeper sleeper) {
        this(ModelProvider.fromGemini(client, null), source, approved, finalMaxRetries, finalBudgetMs, clockNanos, sleeper);
    }

    @Autowired
    InvestigationModel(ModelProvider selected, LogSource source,
                       LiveProfileReader live,
                       @Value("${LP_TRIAGE_FACTS_APPROVED:false}") boolean approved,
                       @Value("${LP_AI_FINAL_RETRIES:2}") int finalMaxRetries,
                       @Value("${LP_AI_CALL_BUDGET_MS:45000}") long finalBudgetMs) {
        this(selected, source, approved || (live != null && live.maskedTriageApproved()),
                finalMaxRetries, finalBudgetMs, System::nanoTime, Thread::sleep);
    }

    private InvestigationModel(ModelProvider selected, LogSource source, boolean approved,
                               int finalMaxRetries, long finalBudgetMs, LongSupplier clockNanos, Sleeper sleeper) {
        boolean permitted = source.scope().mode() == Domain.Mode.SYNTHETIC || (source instanceof OracleSource && approved);
        origin = permitted && selected != null ? selected.origin() : Origin.RULE_FALLBACK;
        cacheTag = origin == Origin.RULE_FALLBACK || selected == null ? "RULE_FALLBACK:NONE" : selected.cacheTag();
        provider = origin == Origin.RULE_FALLBACK || selected == null ? null : selected.model();
        this.finalMaxRetries = Math.max(0, Math.min(2, finalMaxRetries));
        this.finalBudgetMs = Math.max(1_000L, Math.min(120_000L, finalBudgetMs));
        this.clockNanos = clockNanos == null ? System::nanoTime : clockNanos;
        this.sleeper = sleeper == null ? Thread::sleep : sleeper;
    }

    Origin origin() { return origin; }
    String cacheTag() { return cacheTag; }

    private static String newGroupTag() {
        byte[] bytes = new byte[4];
        RNG.nextBytes(bytes);
        return HexFormat.of().formatHex(bytes);
    }

    private synchronized Probe preflight(Session session) throws Exception {
        session.check();
        if (successfulProbe != null) {
            AiDiagnostic.call("PREFLIGHT", 0, 1, session.group, "REUSED", null, 0, 0,
                    GeminiTriage.SCHEMA_VERSION, "ACCEPTED", null, null);
            return new Probe("REUSED", successfulProbe.latencyMs(), successfulProbe.origin());
        }
        var sample = new Facts(Operation.POLICY_APPROVAL, Set.of(), Set.of(Signal.REQUIRED_FIELD), 1, 0, 0);
        long start = clockNanos.getAsLong();
        GeminiClient.clearLastTelemetry();
        try {
            provider.propose(new ModelInput(sample, Set.of(), Map.of(), Opinion.NOT_CONSULTED, null, false));
            long elapsed = TimeUnit.NANOSECONDS.toMillis(clockNanos.getAsLong() - start);
            session.check();
            var tel = GeminiClient.lastTelemetry();
            AiDiagnostic.call("PREFLIGHT", 1, 1, session.group, "MISS",
                    tel == null ? null : tel.httpStatus(), elapsed, tel == null ? 0 : tel.requestBytes(),
                    GeminiTriage.SCHEMA_VERSION, "ACCEPTED", null, null);
            successfulProbe = new Probe("ACCEPTED", elapsed, origin);
            return successfulProbe;
        } catch (Exception ex) {
            long elapsed = TimeUnit.NANOSECONDS.toMillis(clockNanos.getAsLong() - start);
            var tel = GeminiClient.lastTelemetry();
            Integer http = extractHttpStatus(ex, tel);
            Integer retryAfter = extractRetryAfter(ex, tel);
            AiDiagnostic.call("PREFLIGHT", 1, 1, session.group, "MISS", http, elapsed,
                    tel == null ? 0 : tel.requestBytes(), GeminiTriage.SCHEMA_VERSION,
                    classifyStatus(ex), classifyReason(ex), retryAfter);
            throw ex;
        } finally {
            GeminiClient.clearLastTelemetry();
        }
    }

    private static Integer extractHttpStatus(Exception ex, GeminiClient.CallTelemetry tel) {
        if (ex instanceof GeminiClient.ProviderFailure pf && pf.httpStatus() > 0) return pf.httpStatus();
        return tel == null ? null : tel.httpStatus();
    }

    private static Integer extractRetryAfter(Exception ex, GeminiClient.CallTelemetry tel) {
        if (ex instanceof GeminiClient.ProviderFailure pf && pf.retryAfterSeconds() != null) return pf.retryAfterSeconds();
        return tel == null ? null : tel.retryAfterSeconds();
    }

    private static String classifyStatus(Exception ex) {
        if (ex instanceof HttpTimeoutException) return "TIMEOUT";
        if (ex instanceof InterruptedException) return "INTERRUPTED";
        if (ex instanceof GeminiClient.ProviderFailure pf) return pf.status();
        if (ex instanceof IOException) return "UNAVAILABLE";
        return "REJECTED";
    }

    private static String classifyReason(Exception ex) {
        if (ex instanceof GeminiClient.Rejected r) return r.reason();
        if (ex instanceof GeminiClient.ProviderFailure pf) {
            return pf.httpStatus() > 0 ? AiDiagnostic.failureCodeForHttp(pf.httpStatus()) : pf.status();
        }
        if (ex instanceof HttpTimeoutException) return "TIMEOUT";
        if (ex instanceof InterruptedException) return "INTERRUPTED";
        if (ex instanceof IOException) return "UNAVAILABLE";
        if (ex instanceof IllegalArgumentException iae) {
            String msg = iae.getMessage();
            if ("INVALID_PROPOSAL_SHAPE".equals(msg) || "INVALID_ENUM_VALUE".equals(msg)
                    || "UNAPPROVED_CHECK".equals(msg) || "UNSAFE_MODEL_TEXT".equals(msg)) {
                return msg;
            }
            if (msg != null && msg.contains("not supported by the case")) return "CASE_POLICY_MISMATCH";
            if (msg != null && msg.contains("disclosure policy")) return "DISCLOSURE_POLICY";
            return "INVALID_PROPOSAL_SHAPE";
        }
        return "UNKNOWN_REJECTION";
    }

    private static long computeBackoffMs(int failedAttempt, Integer retryAfterSeconds) {
        long base = failedAttempt == 1 ? 1_000L : 2_500L;
        // +/- 25% bounded jitter
        long jitter = (long) ((RNG.nextDouble() * 0.5 - 0.25) * base);
        long delay = Math.max(250L, base + jitter);
        if (retryAfterSeconds != null && retryAfterSeconds > 0) {
            delay = Math.max(delay, retryAfterSeconds * 1_000L);
        }
        return delay;
    }

    /** The session records only safe phase codes, attempt counts, numeric HTTP statuses and durations. */
    final class Session implements Model {
        private final BooleanSupplier current;
        private final String group = newGroupTag();
        Session() { this(() -> true); }
        Session(BooleanSupplier current) { this.current = current; }
        private void check() {
            if (!current.getAsBoolean()) throw new InvestigationStore.Conflict();
        }

        private Stage plan = new Stage("NOT_RUN", 0);
        private Stage decision = new Stage("NOT_RUN", 0);
        Stage plan() { return plan; }
        Stage decision() { return decision; }
        String group() { return group; }

        @Override public Proposal propose(ModelInput input) throws Exception {
            String stageName = input.finalPass() ? "FINAL" : "PLAN";
            int maxAttempts = input.finalPass() ? 1 + finalMaxRetries : 1;
            long overallStart = clockNanos.getAsLong();
            Probe probe = null;
            String status = "REJECTED";
            String failureReason = null;
            Integer lastHttp = null;
            int attemptsMade = 0;

            try {
                if (origin == Origin.RULE_FALLBACK || !input.facts().codes().stream().allMatch(EventParser::approved)) {
                    AiDiagnostic.call(stageName, 0, maxAttempts, group, "SKIPPED", null, 0, 0,
                            GeminiTriage.SCHEMA_VERSION, "REJECTED", "DISCLOSURE_POLICY", null);
                    throw new IllegalArgumentException("Outside disclosure policy");
                }
                probe = preflight(this);
                check();
                overallStart = clockNanos.getAsLong();

                for (int attempt = 1; attempt <= maxAttempts; attempt++) {
                    check();
                    attemptsMade = attempt;
                    long attemptStart = clockNanos.getAsLong();
                    GeminiClient.clearLastTelemetry();
                    try {
                        Proposal accepted = provider.propose(input).checkedFor(input.facts());
                        check();
                        long attemptMs = TimeUnit.NANOSECONDS.toMillis(clockNanos.getAsLong() - attemptStart);
                        var tel = GeminiClient.lastTelemetry();
                        lastHttp = tel == null ? null : tel.httpStatus();
                        AiDiagnostic.call(stageName, attempt, maxAttempts, group, "MISS", lastHttp,
                                attemptMs, tel == null ? 0 : tel.requestBytes(),
                                GeminiTriage.SCHEMA_VERSION, "ACCEPTED", null, null);
                        status = "ACCEPTED";
                        failureReason = null;
                        return accepted;
                    } catch (Exception ex) {
                        long attemptMs = TimeUnit.NANOSECONDS.toMillis(clockNanos.getAsLong() - attemptStart);
                        var tel = GeminiClient.lastTelemetry();
                        lastHttp = extractHttpStatus(ex, tel);
                        Integer retryAfter = extractRetryAfter(ex, tel);
                        status = classifyStatus(ex);
                        failureReason = classifyReason(ex);

                        boolean canRetry5xx = input.finalPass()
                                && attempt < maxAttempts
                                && ex instanceof GeminiClient.ProviderFailure pf
                                && pf.isTransientFinal5xx();

                        if (canRetry5xx) {
                            long elapsedTotal = TimeUnit.NANOSECONDS.toMillis(clockNanos.getAsLong() - overallStart);
                            long remainingMs = finalBudgetMs - elapsedTotal;
                            long delayMs = computeBackoffMs(attempt, retryAfter);
                            if (remainingMs > delayMs + MIN_RETRY_BUDGET_MS) {
                                AiDiagnostic.call(stageName, attempt, maxAttempts, group, "MISS", lastHttp,
                                        attemptMs, tel == null ? 0 : tel.requestBytes(),
                                        GeminiTriage.SCHEMA_VERSION, status, failureReason, retryAfter);
                                sleeper.sleep(delayMs);
                                continue;
                            }
                            failureReason = "BUDGET_EXHAUSTED";
                        }

                        AiDiagnostic.call(stageName, attempt, maxAttempts, group, "MISS", lastHttp,
                                attemptMs, tel == null ? 0 : tel.requestBytes(),
                                GeminiTriage.SCHEMA_VERSION, status, failureReason, retryAfter);
                        throw ex;
                    } finally {
                        GeminiClient.clearLastTelemetry();
                    }
                }
                throw new IOException("Generation unavailable");
            } catch (Exception e) {
                if (probe == null && !(e instanceof IllegalArgumentException && "Outside disclosure policy".equals(e.getMessage()))) {
                    status = classifyStatus(e);
                    failureReason = classifyReason(e);
                    lastHttp = extractHttpStatus(e, GeminiClient.lastTelemetry());
                }
                throw e;
            } finally {
                GeminiClient.clearLastTelemetry();
                long elapsed = TimeUnit.NANOSECONDS.toMillis(clockNanos.getAsLong() - overallStart);
                Stage stage = probe == null
                        ? new Stage("PREFLIGHT_" + status, 0, new Probe(status, elapsed, origin), 1, lastHttp, failureReason)
                        : new Stage(status, elapsed, probe, attemptsMade, lastHttp, failureReason);
                if (input.finalPass()) decision = stage; else plan = stage;
            }
        }
    }
}
