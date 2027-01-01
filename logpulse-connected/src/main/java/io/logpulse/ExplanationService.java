package io.logpulse;

import static io.logpulse.Domain.*;
import static io.logpulse.SupportBrief.*;

import java.io.IOException;
import java.net.http.HttpTimeoutException;
import java.time.Clock;
import java.util.concurrent.TimeUnit;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
class ExplanationService {
    @FunctionalInterface
    interface Guard {
        void commit(Runnable write);
        default void check() { commit(() -> {}); }
    }

    private final GeminiClient client;
    private final JdbcTemplate jdbc;
    private final Clock clock;
    private boolean preflightPassed;

    ExplanationService(GeminiClient client, JdbcTemplate jdbc, Clock clock) {
        this.client = client;
        this.jdbc = jdbc;
        this.clock = clock;
    }

    boolean enabled() { return client.enabled(); }

    SupportBrief current(Incident incident, int level, String binding) {
        if (!enabled()) return deterministic(incident, level, "DISABLED", null);
        return jdbc.query("""
                SELECT * FROM lp_generation WHERE incident_id=? AND occurrences=? AND labels=? AND evidence_level=?
                AND evidence_binding=? AND (NOT preflight OR outcome<>'OK') ORDER BY id DESC FETCH FIRST 1 ROW ONLY
                """, (rs, n) -> {
            String outcome = rs.getString("outcome");
            long ms = rs.getLong("latency_ms");
            if (!"OK".equals(outcome)) return deterministic(incident, level, outcome, ms);
            String provider = rs.getString("provider_origin");
            String origin = "GEMINI".equals(provider) ? "Gemini"
                    : "TEST_DOUBLE".equals(provider) ? "Simulated model" : "Origin unverified";
            return new SupportBrief(new Content(rs.getString("summary"), rs.getString("hypothesis"),
                    rs.getString("missing_evidence"), rs.getString("suggested_check")), origin, outcome, ms);
        }, incident.id(), incident.occurrences(), incident.labels(), level, binding).stream().findFirst()
                .orElseGet(() -> deterministic(incident, level, "READY", null));
    }

    // Generation is explicit, never a side effect of polling, opening an incident or refreshing the page.
    synchronized SupportBrief explain(Incident incident, int level, String binding, Guard guard) {
        if (!enabled()) return deterministic(incident, level, "DISABLED", null);
        if (!preflightPassed) {
            preflightPassed = attempt(incident, level, true, binding, guard);
            if (!preflightPassed) return current(incident, level, binding);
        }
        attempt(incident, level, false, binding, guard);
        return current(incident, level, binding);
    }

    private boolean attempt(Incident incident, int level, boolean probe, String binding, Guard guard) {
        Facts input = probe ? new Facts(2, 1, 2) : new Facts(incident.occurrences(), incident.labels(), level);
        guard.check();
        long start = System.nanoTime();
        String outcome;
        Content result = null;
        try {
            result = client.generate(input);
            outcome = "OK";
        } catch (GeminiClient.Rejected invalid) {
            outcome = "REJECTED";
        } catch (HttpTimeoutException timeout) {
            outcome = "TIMEOUT";
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            outcome = "INTERRUPTED";
        } catch (GeminiClient.ProviderFailure failure) {
            outcome = failure.status();
        } catch (IOException | RuntimeException failure) {
            outcome = "UNAVAILABLE";
        }
        long ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
        boolean passed = result != null;
        Content saved = probe ? null : result;
        String status = probe && !passed ? "PREFLIGHT_" + outcome : outcome;
        guard.commit(() -> jdbc.update("""
                INSERT INTO lp_generation(incident_id,recorded_at,preflight,occurrences,labels,evidence_level,
                    outcome,latency_ms,summary,hypothesis,missing_evidence,suggested_check,provider_origin,evidence_binding)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """, incident.id(), clock.instant(), probe, incident.occurrences(), incident.labels(), level,
                status, ms, saved == null ? null : saved.summary(), saved == null ? null : saved.hypothesis(),
                saved == null ? null : saved.missingEvidence(), saved == null ? null : saved.suggestedCheck(),
                client.origin().name(), binding));
        return passed;
    }
}
