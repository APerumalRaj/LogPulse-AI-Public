package io.logpulse;

import static io.logpulse.Domain.Scope;

import java.sql.Timestamp;
import java.time.Clock;
import java.time.Instant;
import java.util.Collection;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.Set;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
class CustomRuleService {
    record Rule(long id, String site, String matchCode, String category, String severity, String route,
                String recommendedAction, String source, boolean enabled, Instant createdAt) {}

    record RuleRequest(String site, String matchCode, String category, String severity, String route,
                       String recommendedAction, String source) {
        RuleRequest(String matchCode, String category, String severity, String route,
                    String recommendedAction, String source) {
            this("ALL", matchCode, category, severity, route, recommendedAction, source);
        }
    }

    private static final Set<String> VALID_SEVERITIES = Set.of("LOW", "MEDIUM", "HIGH", "CRITICAL");
    private static final Set<String> VALID_ROUTES = Set.of("KEEP_IN_LOG", "ANALYST_REVIEW", "ESCALATE_SUPPORT");
    private static final Set<String> VALID_SOURCES = Set.of("SUPPORT_CUSTOM", "LEARNED_DECISION");
    private static final Set<String> VALID_SITES = Set.of("ALL", "PRIMARY", "MADA");

    private final JdbcTemplate jdbc;
    private final Clock clock;

    CustomRuleService(JdbcTemplate jdbc, Clock clock) {
        this.jdbc = jdbc;
        this.clock = clock;
    }

    List<Rule> list(Scope scope) {
        return jdbc.query("""
                SELECT id, COALESCE(site, 'ALL') AS site, match_code, category, severity, route,
                       recommended_action, source, enabled, created_at
                FROM lp_site_rule WHERE scope = ? ORDER BY created_at DESC, id DESC
                """, (rs, rowNum) -> new Rule(
                rs.getLong("id"),
                rs.getString("site"),
                rs.getString("match_code"),
                rs.getString("category"),
                rs.getString("severity"),
                rs.getString("route"),
                rs.getString("recommended_action"),
                rs.getString("source"),
                rs.getBoolean("enabled"),
                rs.getTimestamp("created_at").toInstant()), scope.key());
    }

    Optional<Rule> findMatch(Scope scope, Collection<String> codes) {
        return findMatch(scope, "PRIMARY", codes);
    }

    Optional<Rule> findMatch(Scope scope, String site, Collection<String> codes) {
        if (codes == null || codes.isEmpty()) return Optional.empty();
        String normSite = (site == null || site.isBlank()) ? "PRIMARY" : site.trim().toUpperCase(Locale.ROOT);
        Set<String> normalized = codes.stream()
                .filter(c -> c != null && !c.isBlank())
                .map(c -> c.trim().toUpperCase(Locale.ROOT))
                .collect(java.util.stream.Collectors.toSet());
        if (normalized.isEmpty()) return Optional.empty();
        // Prefer exact site rule first, then ALL-site rule.
        List<Rule> matching = list(scope).stream()
                .filter(Rule::enabled)
                .filter(r -> normalized.contains(r.matchCode().toUpperCase(Locale.ROOT)))
                .filter(r -> "ALL".equalsIgnoreCase(r.site()) || normSite.equalsIgnoreCase(r.site()))
                .toList();
        return matching.stream()
                .filter(r -> normSite.equalsIgnoreCase(r.site()))
                .findFirst()
                .or(() -> matching.stream().findFirst());
    }

    Rule upsert(Scope scope, RuleRequest req) {
        if (req == null || req.matchCode() == null || req.matchCode().isBlank())
            throw new IllegalArgumentException("Error code is required.");
        String rawSite = cleanToken(req.site(), "ALL", 32);
        final String site = VALID_SITES.contains(rawSite) ? rawSite : "ALL";
        String code = req.matchCode().trim().toUpperCase(Locale.ROOT);
        if (code.length() > 64 || !code.matches("[A-Z0-9_.-]+"))
            throw new IllegalArgumentException("Error code must contain only letters, digits, '.', '-', or '_'.");
        String category = cleanToken(req.category(), "FINANCE_CONTROL", 32);
        String severity = cleanToken(req.severity(), "MEDIUM", 16);
        if (!VALID_SEVERITIES.contains(severity)) throw new IllegalArgumentException("Invalid severity.");
        String route = cleanToken(req.route(), "ANALYST_REVIEW", 32);
        if (!VALID_ROUTES.contains(route)) throw new IllegalArgumentException("Invalid route.");
        String source = cleanToken(req.source(), "SUPPORT_CUSTOM", 24);
        if (!VALID_SOURCES.contains(source)) source = "SUPPORT_CUSTOM";
        String action = req.recommendedAction() == null ? "" : req.recommendedAction().trim();
        if (action.isEmpty()) action = "Follow support runbook for " + code + ".";
        if (action.length() > 240) action = action.substring(0, 240);
        Instant now = clock.instant();

        int updated = jdbc.update("""
                UPDATE lp_site_rule
                SET category = ?, severity = ?, route = ?, recommended_action = ?, source = ?, enabled = TRUE, created_at = ?
                WHERE scope = ? AND site = ? AND match_code = ?
                """, category, severity, route, action, source, Timestamp.from(now), scope.key(), site, code);
        if (updated == 0) {
            jdbc.update("""
                    INSERT INTO lp_site_rule (scope, site, match_code, category, severity, route, recommended_action, source, enabled, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?)
                    """, scope.key(), site, code, category, severity, route, action, source, Timestamp.from(now));
        }
        return list(scope).stream()
                .filter(r -> r.site().equals(site) && r.matchCode().equals(code))
                .findFirst().orElseThrow();
    }

    boolean delete(Scope scope, long id) {
        return jdbc.update("DELETE FROM lp_site_rule WHERE scope = ? AND id = ?", scope.key(), id) > 0;
    }

    private static String cleanToken(String value, String fallback, int maxLen) {
        if (value == null || value.isBlank()) return fallback;
        String clean = value.trim().toUpperCase(Locale.ROOT).replaceAll("[^A-Z0-9_]", "_");
        return clean.length() > maxLen ? clean.substring(0, maxLen) : clean;
    }
}
