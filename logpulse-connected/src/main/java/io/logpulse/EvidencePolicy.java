package io.logpulse;

import static io.logpulse.Domain.*;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.LocalDateTime;
import java.time.format.DateTimeParseException;
import java.util.List;
import java.util.Set;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
class EvidencePolicy {
    record Assessment(int level, String basis, String limitation, boolean testerAssisted,
                      LocalDateTime caseTime, boolean contradictory) {}

    private static final List<String> REQUIRED = List.of("observed_failure", "independent_success", "same_release",
            "comparable_operation", "distinct_tuples", "parents_confirmed", "keys_complete", "time_aligned");
    private static final Set<String> LINKS = Set.of("automatic", "tester-assisted");
    private static final ObjectMapper STRICT = new ObjectMapper()
            .enable(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY, DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    private final JdbcTemplate jdbc;
    private final Path reviewed;
    private final boolean enabled;
    @Value("${LP_FINANCE_REVIEWED:false}") boolean financeReviewed;
    @Value("${LP_RUNNER_OBSERVATION_APPROVED:false}") private boolean showRunner;

    EvidencePolicy(JdbcTemplate jdbc, @Value("${logpulse.state-dir:./private}") Path directory,
                   @Value("${LP_CASE_REVIEWED:false}") boolean enabled) {
        this.jdbc = jdbc;
        this.reviewed = directory.resolve("verified-comparison.json");
        this.enabled = enabled;
    }

    // Only the inputs are evaluated. A null count is not zero; an endorsement index of zero is valid.
    static int level(Mode mode, JsonNode facts, boolean mappingsVerified, boolean exactLocalBinds) {
        return comparable(mode, facts, mappingsVerified, exactLocalBinds)
                && number(facts, "failed_detail_count") == 0 ? 3 : 2;
    }

    private static boolean comparable(Mode mode, JsonNode facts, boolean mappingsVerified, boolean exactLocalBinds) {
        if (mode == Mode.HISTORICAL || !mappingsVerified || !exactLocalBinds || facts == null || !facts.isObject()) return false;
        String origin = mode == Mode.CONNECTED ? "connected" : "synthetic";
        if (!origin.equals(facts.path("evidence_origin").asText()) || facts.size() != REQUIRED.size() + 8) return false;
        for (String name : REQUIRED) if (!facts.path(name).isBoolean() || !facts.path(name).booleanValue()) return false;
        return number(facts, "failure_candidates") == 1 && number(facts, "success_candidates") == 1
                && LINKS.contains(facts.path("failure_link").asText()) && LINKS.contains(facts.path("control_link").asText())
                && number(facts, "failed_index") >= 0 && number(facts, "failed_detail_count") >= 0
                && number(facts, "successful_detail_count") > 0;
    }

    private static long number(JsonNode facts, String name) {
        JsonNode value = facts.path(name);
        return value.isIntegralNumber() && value.canConvertToLong() && value.longValue() <= 9_007_199_254_740_991L
                ? value.longValue() : -1;
    }

    boolean comparisonEnabled() { return enabled; }

    FinanceEvidence.Run runner(LogSource source) {
        if (!showRunner || !(source instanceof OracleSource oracle) || !oracle.permitted()) return null;
        return FinanceEvidence.observation(Path.of(System.getProperty("user.home"), ".logpulse-gl01"), oracle.releaseKey());
    }

    FinanceEvidence.Assessment finance(LogSource source, Incident incident, PackageReview.Baseline baseline) {
        if (!financeReviewed || !(source instanceof OracleSource)) return null;
        return FinanceEvidence.assess(reviewed.resolveSibling("verified-finance.json"), jdbc,
                source.scope(), incident, baseline, runner(source));
    }

    Assessment assess(Scope scope, Incident incident) {
        if (GL_FAMILY.equals(incident.family()))
            return new Assessment(2, "A single record contains the finance header wrapper, inner validation and reported mismatch.",
                    "The message does not prove a specific accounting difference, transaction count or upstream cause.",
                    false, null, false);
        if (!FAMILY.equals(incident.family())) {
            return new Assessment(1, "Separate candidate. Review the recorded symptoms.",
                    "The premium comparison does not apply.", false, null, false);
        }
        String limit = switch (scope.mode()) {
            case HISTORICAL -> "The replay cannot establish January transaction state. The source time zone is unknown.";
            case SYNTHETIC -> "Fictitious workflow only. These events do not verify a Premia transaction.";
            case CONNECTED -> "No qualifying comparison for this case. A later snapshot or a reference alone is insufficient.";
        };
        Assessment supported = new Assessment(2,
                "Both application codes and the phrase occur together. The reviewed inner check looks for zero matching details; the outer code wraps errors.",
                limit, false, null, false);
        if (!enabled || scope.mode() != Mode.CONNECTED || !Files.isRegularFile(reviewed, LinkOption.NOFOLLOW_LINKS)) {
            return supported;
        }

        // A tester may supply only the private worksheet's reviewed, linked result. No tuples, SQL or UI overrides.
        try (var file = Files.newInputStream(reviewed)) {
            byte[] bytes = file.readNBytes(8193);
            if (bytes.length > 8192) return supported;
            JsonNode report = STRICT.readTree(bytes);
            if (report == null || report.size() != 6 || !scope.key().equals(report.path("scope").asText())
                    || number(report, "incident_id") != incident.id()
                    || !comparable(scope.mode(), report.path("inputs"), report.path("mappings_verified").booleanValue(),
                    report.path("exact_local_binds").booleanValue())) return supported;
            LocalDateTime time = LocalDateTime.parse(report.path("event_time").asText());
            int candidates = jdbc.queryForObject("""
                    SELECT COUNT(*) FROM lp_event e JOIN lp_member m ON e.scope=m.scope AND e.source_key=m.source_key
                    WHERE e.scope=? AND m.incident_id=? AND e.event_time=?
                    """, Integer.class, scope.key(), incident.id(), time);
            if (candidates == 1) {
                if (level(scope.mode(), report.path("inputs"), true, true) != 3) {
                    return new Assessment(2, "The linked failure also had matching details.",
                            "This contradicts the proposed zero-match condition. Review the linked evidence.", true, time, true);
                }
                return new Assessment(3,
                        "Tester-reviewed comparison: zero detail matches on the linked failure and a positive count on the independent success.",
                        "Only the immediate condition for this one case is corroborated. Why the detail was missing is unknown.",
                        true, time, false);
            }
        } catch (IOException | DateTimeParseException ignored) {
            // Invalid or stale private evidence cannot raise the level.
        }
        return supported;
    }
}
