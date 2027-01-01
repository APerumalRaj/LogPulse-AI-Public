package io.logpulse;

import static io.logpulse.Domain.Scope;

import java.sql.Timestamp;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
class RcaHistoryService {
    record Entry(long id, String signatureKey, String site, String classification, String severity,
                 String route, String rcaSummary, String recommendedAction, String source,
                 int hitCount, Instant lastUsedAt) {}

    private final JdbcTemplate jdbc;
    private final Clock clock;

    RcaHistoryService(JdbcTemplate jdbc, Clock clock) {
        this.jdbc = jdbc;
        this.clock = clock;
    }

    List<Entry> list(Scope scope) {
        return jdbc.query("""
                SELECT id, signature_key, site, classification, severity, route, rca_summary,
                       recommended_action, source, hit_count, last_used_at
                FROM lp_rca_cache WHERE scope = ? ORDER BY last_used_at DESC, id DESC LIMIT 40
                """, (rs, n) -> map(rs), scope.key());
    }

    Optional<Entry> lookupAndRecordHit(Scope scope, String site, String signatureKey) {
        String normSite = normSite(site);
        String key = clean(signatureKey, 120);
        if (key.isEmpty()) return Optional.empty();
        var existing = jdbc.query("""
                SELECT id, signature_key, site, classification, severity, route, rca_summary,
                       recommended_action, source, hit_count, last_used_at
                FROM lp_rca_cache WHERE scope = ? AND site = ? AND signature_key = ?
                """, (rs, n) -> map(rs), scope.key(), normSite, key).stream().findFirst();
        if (existing.isEmpty()) return Optional.empty();
        Instant now = clock.instant();
        jdbc.update("""
                UPDATE lp_rca_cache SET hit_count = hit_count + 1, last_used_at = ?
                WHERE scope = ? AND site = ? AND signature_key = ?
                """, Timestamp.from(now), scope.key(), normSite, key);
        Entry e = existing.get();
        Entry updated = new Entry(e.id(), e.signatureKey(), e.site(), e.classification(), e.severity(),
                e.route(), e.rcaSummary(), e.recommendedAction(), e.source(), e.hitCount() + 1, now);
        System.out.println("LP_HISTORY | SITE=" + normSite + " | SIGNATURE=" + key
                + " | CACHE_HIT=YES | HITS=" + updated.hitCount() + " | AI_SAVED=YES");
        return Optional.of(updated);
    }

    Entry record(Scope scope, String signatureKey, String site, String classification, String severity,
                 String route, String rcaSummary, String recommendedAction, String source) {
        String normSite = normSite(site);
        String key = clean(signatureKey, 120);
        Instant now = clock.instant();
        int updated = jdbc.update("""
                UPDATE lp_rca_cache
                SET classification = ?, severity = ?, route = ?, rca_summary = ?,
                    recommended_action = ?, source = ?, hit_count = hit_count + 1, last_used_at = ?
                WHERE scope = ? AND site = ? AND signature_key = ?
                """, clean(classification, 32), clean(severity, 16), clean(route, 32),
                clean(rcaSummary, 400), clean(recommendedAction, 320), clean(source, 32),
                Timestamp.from(now), scope.key(), normSite, key);
        if (updated == 0) {
            jdbc.update("""
                    INSERT INTO lp_rca_cache
                    (scope, site, signature_key, classification, severity, route, rca_summary, recommended_action, source, hit_count, last_used_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                    """, scope.key(), normSite, key, clean(classification, 32), clean(severity, 16),
                    clean(route, 32), clean(rcaSummary, 400), clean(recommendedAction, 320),
                    clean(source, 32), Timestamp.from(now));
        }
        return jdbc.query("""
                SELECT id, signature_key, site, classification, severity, route, rca_summary,
                       recommended_action, source, hit_count, last_used_at
                FROM lp_rca_cache WHERE scope = ? AND site = ? AND signature_key = ?
                """, (rs, n) -> map(rs), scope.key(), normSite, key).stream().findFirst().orElseThrow();
    }

    private static Entry map(java.sql.ResultSet rs) throws java.sql.SQLException {
        return new Entry(
                rs.getLong("id"),
                rs.getString("signature_key"),
                rs.getString("site"),
                rs.getString("classification"),
                rs.getString("severity"),
                rs.getString("route"),
                rs.getString("rca_summary"),
                rs.getString("recommended_action"),
                rs.getString("source"),
                rs.getInt("hit_count"),
                rs.getTimestamp("last_used_at").toInstant());
    }

    private static String normSite(String site) {
        String s = clean(site, 32).toUpperCase();
        return s.isEmpty() ? "PRIMARY" : s;
    }

    private static String clean(String v, int max) {
        if (v == null) return "";
        String t = v.replaceAll("[\\r\\n\\t]+", " ").trim();
        return t.length() > max ? t.substring(0, max) : t;
    }
}
