package io.logpulse;

import static io.logpulse.Domain.*;

import java.io.IOException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
class Collector implements ApplicationRunner {
    static final long DEFAULT_INTERVAL_MS = 300_000L;
    private final LogSource source;
    private final IncidentStore store;
    private final IncidentQuery query;
    private final AtomicBoolean running = new AtomicBoolean();
    private final AtomicLong revision = new AtomicLong();
    private final long pollIntervalMs;
    private volatile boolean controlledReadPassed;
    private volatile boolean profileMismatch;
    private InvestigationJobs investigations;

    Collector(LogSource source, IncidentStore store, IncidentQuery query) {
        this(source, store, query, DEFAULT_INTERVAL_MS);
    }

    @Autowired
    Collector(LogSource source, IncidentStore store, IncidentQuery query,
              @Value("${logpulse.poll-interval-ms:300000}") long configuredIntervalMs) {
        this.source = source;
        this.store = store;
        this.query = query;
        // Never inherit a short lab-only poll interval in CONNECTED Oracle mode.
        long minInterval = source instanceof BlindInboxSource ? 1_000L : DEFAULT_INTERVAL_MS;
        this.pollIntervalMs = Math.max(minInterval, configuredIntervalMs);
    }

    long pollIntervalSeconds() { return Math.max(1L, pollIntervalMs / 1_000L); }
    long localRevision() { return revision.get(); }

    @Autowired
    void investigations(InvestigationJobs jobs) { investigations = jobs; }

    @Override public void run(ApplicationArguments args) {
        if (source instanceof BlindInboxSource blind) {
            try { blind.establishBaseline(); } catch (IOException ignored) {}
        }
        if (source.scope().mode() == Mode.CONNECTED && source instanceof SourceConfiguration.Disabled disabled
                && disabled.diagnostic() != null) {
            System.out.println(disabled.diagnostic());
        }
        if (source.scope().mode() != Mode.CONNECTED || source instanceof SourceConfiguration.Disabled) poll(Trigger.STARTUP);
    }

    OracleSource.Monitor monitor() {
        if (profileMismatch) return new OracleSource.Monitor("UNAVAILABLE", false, false, false, null,
                "This site alias belongs to different or unverified history. Restart with a distinct reviewed profile.");
        if (source instanceof OracleSource oracle) return oracle.monitor();
        if (source instanceof SourceConfiguration.Disabled disabled)
            return new OracleSource.Monitor("UNAVAILABLE", false, false, false, null, disabled.reason());
        return null;
    }

    boolean visible() {
        return source.scope().mode() != Mode.CONNECTED
                || (source instanceof OracleSource oracle && oracle.permitted() && !profileMismatch);
    }

    boolean connection(boolean connect) {
        if (connect && source instanceof SourceConfiguration.Disabled disabled) {
            if (disabled.diagnostic() != null) System.out.println(disabled.diagnostic());
            return false;
        }
        if (!(source instanceof OracleSource oracle) || !running.compareAndSet(false, true)) return false;
        try {
            controlledReadPassed = false;
            if (investigations != null) investigations.disconnected();
            oracle.disconnect();
            if (connect) {
                if (oracle.profileId() != null) {
                    var check = store.verifyProfileBinding(source.scope(), oracle.profileId(),
                            oracle.releaseKey(), oracle.keyTag(), oracle.fieldDigests());
                    if (check.outcome() != IncidentStore.BindOutcome.BOUND) {
                        profileMismatch = true;
                        ProbeDiagnostic.Reason reason = switch (check.outcome()) {
                            case FINGERPRINT_BINDING -> ProbeDiagnostic.Reason.FINGERPRINT_BINDING;
                            case WRONG_STATE_DIR -> ProbeDiagnostic.Reason.WRONG_STATE_DIR;
                            default -> ProbeDiagnostic.Reason.TARGET_BINDING;
                        };
                        var fields = check.mismatchFields().stream()
                                .map(ProbeDiagnostic::parseField)
                                .filter(java.util.Objects::nonNull)
                                .toList();
                        if (fields.isEmpty() && check.outcome() == IncidentStore.BindOutcome.FINGERPRINT_BINDING) {
                            fields = java.util.List.of(ProbeDiagnostic.Field.LP_FINGERPRINT_KEY);
                        }
                        oracle.emitDiagnostic(ProbeDiagnostic.failureWithFields(
                                ProbeDiagnostic.Stage.PROFILE, reason, fields, ProbeDiagnostic.OpenAttempted.NO));
                        return true;
                    }
                }
                oracle.probe();
                if (oracle.permitted() && oracle.profileId() != null) {
                    var committed = store.commitProfileBinding(source.scope(), oracle.profileId(),
                            oracle.releaseKey(), oracle.keyTag(), oracle.fieldDigests());
                    if (committed.outcome() != IncidentStore.BindOutcome.BOUND) {
                        profileMismatch = true;
                        oracle.disconnect();
                    }
                }
            }
            return true;
        } finally {
            running.set(false);
        }
    }

    boolean scheduleEnabled() {
        return source.scheduled() && visible() && (source.scope().mode() != Mode.CONNECTED || controlledReadPassed);
    }

    @Scheduled(initialDelayString = "${logpulse.poll-interval-ms:300000}", fixedDelayString = "${logpulse.poll-interval-ms:300000}")
    void scheduled() {
        if (scheduleEnabled()) poll(Trigger.SCHEDULED);
    }

    boolean poll(Trigger trigger) {
        if (!running.compareAndSet(false, true)) return false;
        try {
            Scope scope = source.scope();
            if (source instanceof OracleSource && !visible()) return false;
            if (trigger == Trigger.SCHEDULED && !scheduleEnabled()) return false;
            Batch batch;
            try {
                batch = source.read(query.poll(scope).checkpoint());
            } catch (IOException | RuntimeException ex) {
                // Neither log nor return source exceptions: they may contain a stack or connection details.
                batch = Batch.unavailable("Source read failed. The last complete checkpoint is unchanged.");
            }
            store.accept(scope, trigger, batch);
            if (scope.mode() == Mode.CONNECTED) {
                Poll result = query.poll(scope);
                if (source instanceof OracleSource oracle) oracle.collection(result);
                controlledReadPassed = result.quality() == Quality.COMPLETE || result.quality() == Quality.EMPTY;
            }
            revision.incrementAndGet();
            // The event/checkpoint transaction has committed. Never make a remote investigation call on this thread.
            if (investigations != null) investigations.afterCollection();
            return true;
        } finally {
            running.set(false);
        }
    }
}
