package io.logpulse;

import java.time.Clock;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/**
 * Persistent H2-backed enforcement for time-limited live DEV consent and total AI provider call caps.
 * Survives application rebuilds and restarts without resetting used call counts or extending expiry.
 * Tracks only non-secret run metadata (runId, alias, epoch expiry, integer counts).
 */
@Component
final class LiveConsentGuard {
    static final class ConsentExpired extends RuntimeException {
        ConsentExpired() { super("CONSENT_EXPIRED"); }
    }

    private final JdbcTemplate jdbc;
    private final Clock clock;
    private volatile boolean active;
    private volatile String runId;
    private volatile String alias;
    private volatile long expiresUtc;
    private volatile int maxCalls;

    LiveConsentGuard(JdbcTemplate jdbc, Clock clock) {
        this.jdbc = jdbc;
        this.clock = clock;
    }

    synchronized void activate(String runId, String alias, long expiresUtc, int maxCalls) {
        this.runId = runId;
        this.alias = alias;
        this.expiresUtc = expiresUtc;
        this.maxCalls = maxCalls;
        this.active = true;
        OffsetDateTime now = clock.instant().atOffset(ZoneOffset.UTC);
        var existing = jdbc.query(
                "SELECT expires_utc, max_calls, used_calls FROM lp_live_budget WHERE run_id=?",
                (rs, n) -> new long[]{rs.getLong(1), rs.getInt(2), rs.getInt(3)}, runId);
        if (existing.isEmpty()) {
            jdbc.update("""
                    INSERT INTO lp_live_budget (run_id, alias, expires_utc, max_calls, used_calls, updated_at)
                    VALUES (?,?,?,?,0,?)
                    """, runId, alias, expiresUtc, maxCalls, now);
            System.out.println("LP_LIVE_BUDGET | RUN_ID=" + runId + " | USED=0/" + maxCalls
                    + " | REMAINING_S=" + Math.max(0L, expiresUtc - clock.instant().getEpochSecond()));
        } else {
            // Never silently extend expiry or raise call cap for an existing runId.
            long persistedExpiry = Math.min(existing.get(0)[0], expiresUtc);
            int persistedMax = (int) Math.min(existing.get(0)[1], maxCalls);
            int used = (int) existing.get(0)[2];
            this.expiresUtc = persistedExpiry;
            this.maxCalls = persistedMax;
            System.out.println("LP_LIVE_BUDGET | RUN_ID=" + runId + " | USED=" + used + "/" + persistedMax
                    + " | REMAINING_S=" + Math.max(0L, persistedExpiry - clock.instant().getEpochSecond()) + " | RESUMED=YES");
        }
    }

    boolean active() { return active; }
    String runId() { return runId; }
    long expiresUtc() { return expiresUtc; }
    int maxCalls() { return maxCalls; }

    synchronized int usedCalls() {
        if (!active) return 0;
        Integer used = jdbc.queryForObject("SELECT used_calls FROM lp_live_budget WHERE run_id=?", Integer.class, runId);
        return used == null ? 0 : used;
    }

    void checkConsentActive() {
        if (!active) return;
        long now = clock.instant().getEpochSecond();
        if (now >= expiresUtc) {
            System.out.println("LP_LIVE_BUDGET | RUN_ID=" + runId + " | STATUS=CONSENT_EXPIRED");
            throw new ConsentExpired();
        }
    }

    synchronized void consumeProviderCall() throws GeminiClient.ProviderFailure {
        if (!active) return;
        long now = clock.instant().getEpochSecond();
        if (now >= expiresUtc) {
            System.out.println("LP_LIVE_BUDGET | RUN_ID=" + runId + " | STATUS=CONSENT_EXPIRED");
            throw new GeminiClient.ProviderFailure("CONSENT_EXPIRED");
        }
        int used = usedCalls();
        if (used >= maxCalls) {
            System.out.println("LP_LIVE_BUDGET | RUN_ID=" + runId + " | USED=" + used + "/" + maxCalls + " | STATUS=CALL_CAP_EXHAUSTED");
            throw new GeminiClient.ProviderFailure("CALL_CAP_EXHAUSTED");
        }
        int next = used + 1;
        jdbc.update("UPDATE lp_live_budget SET used_calls=?, updated_at=? WHERE run_id=?",
                next, clock.instant().atOffset(ZoneOffset.UTC), runId);
        long rem = Math.max(0L, expiresUtc - now);
        System.out.println("LP_LIVE_BUDGET | RUN_ID=" + runId + " | USED=" + next + "/" + maxCalls + " | REMAINING_S=" + rem);
    }
}
