package io.logpulse;

import static logpulse.triage.Triage.*;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.time.Instant;
import java.util.*;
import java.util.function.Consumer;
import java.util.function.Supplier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/** Builds the entire local case binding. Only Context.facts and the typed findings enter a model call. */
@Component
final class CaseEvidence {
    private final LogSource source;
    private final JdbcTemplate jdbc;
    private final IncidentStore store;
    private final EvidencePolicy policy;
    private final TriageRules rules;
    private final PackageReview packages;
    private final Path impactFile;
    private final boolean impactApproved;
    private String providerTag = "";

    CaseEvidence(LogSource source, JdbcTemplate jdbc, IncidentStore store, EvidencePolicy policy, TriageRules rules,
                 PackageReview packages, @Value("${logpulse.state-dir:./private}") Path state,
                 @Value("${LP_IMPACT_REVIEWED:false}") boolean impactApproved) {
        this.source = source;
        this.jdbc = jdbc;
        this.store = store;
        this.policy = policy;
        this.rules = rules;
        this.packages = packages;
        this.impactFile = state.resolve("verified-impact.json");
        this.impactApproved = impactApproved;
    }

    @org.springframework.beans.factory.annotation.Autowired(required = false)
    void model(InvestigationModel model) {
        if (model != null && model.origin() != Origin.RULE_FALLBACK) {
            this.providerTag = "|" + model.cacheTag() + "|" + logpulse.triage.GeminiTriage.SCHEMA_VERSION;
        }
    }

    record Snapshot(Domain.Scope scope, Domain.Incident incident, Facts facts, boolean trusted, boolean simulated, int maxLevel,
                    String ruleVersion, TriageRules.Policy rule, Map<Check, Finding> known, Set<Check> enabled,
                    PackageReview.Baseline baseline, FinanceEvidence.Assessment finance, String stamp) {
        Context context(long revision) {
            Scope binding = new Scope(Mode.valueOf(scope.mode().name()), scope.key(),
                    incident.id() + ":" + incident.episode(), revision, simulated);
            return new Context(binding, facts, enabled, known, rule.floor(), rule.attention());
        }
        Context context(long revision, boolean urgent) {
            Context current = context(revision);
            if (!urgent || immediateAlertCandidate(current)) return current;
            return new Context(current.scope(), facts, enabled, known, rule.floor(), true, true);
        }
    }

    private record Extract(String operation, String signals, String leading, String codes) {}

    Snapshot snapshot(Domain.Incident incident) {
        Domain.Scope scope = source.scope();
        var extracts = jdbc.query("""
                SELECT DISTINCT e.operation_code,e.signal_tags,e.leading_code,e.app_codes
                FROM lp_event e JOIN lp_member m ON m.scope=e.scope AND m.source_key=e.source_key
                WHERE e.scope=? AND m.incident_id=?
                """, (rs, n) -> new Extract(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4)),
                scope.key(), incident.id());
        if (extracts.isEmpty()) throw new IllegalArgumentException("Unbound episode");
        var codes = new TreeSet<String>();
        var signals = EnumSet.noneOf(Signal.class);
        var operations = EnumSet.noneOf(Operation.class);
        boolean trusted = true;
        for (Extract row : extracts) {
            if (row.operation == null || row.signals == null) {
                trusted = false;
                continue;
            }
            operations.add(Operation.valueOf(row.operation));
            for (String name : row.signals.split(",")) signals.add(Signal.valueOf(name));
            if (row.leading != null && EventParser.approved(row.leading)) codes.add(row.leading);
            for (String code : row.codes.split(",")) if (EventParser.approved(code)) codes.add(code);
        }
        boolean family = Domain.FAMILY.equals(incident.family());
        if (!trusted && family && scope.mode() != Domain.Mode.CONNECTED) {
            // The two immutable local exercises also predate these fields. Never reconstruct live source codes.
            operations.add(Operation.PREMIUM_ALLOCATION);
            signals.add(Signal.PREMIUM_DETAILS_MISSING);
            codes.addAll(Set.of("20039015", "20048214"));
        }
        if (signals.isEmpty()) signals.add(Signal.OTHER);
        int span = (int) Math.min(Integer.MAX_VALUE, Duration.between(incident.firstSeen(), incident.lastSeen()).getSeconds());
        Facts facts = new Facts(operations.size() == 1 ? operations.iterator().next() : Operation.OTHER,
                codes, signals, incident.occurrences(), incident.labels(), span);
        TriageRules.Policy rule = rules.effective(scope, facts);
        String version = rule.version();
        if (family) {
            var next = store.premiumRule(scope, incident);
            version += "/" + next.layer() + ":" + next.nextCheck();
        }
        var known = new EnumMap<Check, Finding>(Check.class);
        var enabled = EnumSet.noneOf(Check.class);
        var assessment = policy.assess(scope, incident);
        PackageReview.Baseline baseline = null;
        FinanceEvidence.Assessment finance = null;
        if (scope.mode() != Domain.Mode.HISTORICAL) {
            if (rule.validation()) known.put(Check.VALIDATION_RULE, Finding.EXPECTED_RULE_CONFIRMED);
            if (trusted && facts.premium() && source instanceof OracleSource) {
                baseline = packages.baseline();
                if (baseline != null) enabled.add(Check.PACKAGE_RULE);
                if (policy.comparisonEnabled()) {
                    enabled.add(Check.ENDORSEMENT_PAIR);
                    if (assessment.level() == 3) known.put(Check.ENDORSEMENT_PAIR, Finding.PAIR_CONFIRMED_BY_EXISTING_POLICY);
                    if (assessment.contradictory()) known.put(Check.ENDORSEMENT_PAIR, Finding.PAIR_CONTRADICTS);
                }
            }
            if (trusted && facts.finance() && source instanceof OracleSource) {
                baseline = packages.baseline(true);
                if (baseline != null) enabled.add(Check.GL_PACKAGE_RULE);
                if (policy.financeReviewed) enabled.add(Check.FINANCE_RECONCILIATION);
                finance = policy.finance(source, incident, baseline);
                if (finance != null && finance.impact() != null) known.put(Check.TRANSACTION_IMPACT, finance.impact());
            }
            if (trusted && source instanceof OracleSource && !source.simulated()) {
                enabled.add(Check.DYNAMIC_PACKAGE_SOURCE);
            }
            if (source instanceof SyntheticSource synthetic && synthetic.simulatedOutage(incident)
                    && facts.operation() == Operation.LOGIN)
                known.put(Check.SERVICE_HEALTH, Finding.APPLICATION_OUTAGE_CONFIRMED);
            if (source instanceof OracleSource && impactApproved) loadImpact(incident, facts, known);
            enabled.addAll(known.keySet());
        }
        // A changed case, extraction, linkage, rule, provider/model or approved deployment invalidates work already in flight.
        String stamp = digest(scope.key() + "|" + incident.id() + "|" + incident.episode() + "|" + incident.firstSeen()
                + "|" + incident.lastSeen() + "|" + facts.events() + "|" + facts.referenceLabels() + "|" + operations
                + "|" + codes + "|" + signals + "|" + trusted + "|" + source.simulated() + "|" + version + "|" + rule + "|" + assessment
                + "|" + known + "|" + enabled + "|" + baseline + (facts.finance() ? "|" + finance : "") + providerTag);
        int maximum = family ? assessment.level()
                : finance != null && finance.comparison() == Finding.GROUP_DIFFERENCE_REPRODUCED ? 3 : 2;
        return new Snapshot(scope, incident, facts, trusted, source.simulated(), maximum, version,
                rule, Map.copyOf(known), Set.copyOf(enabled), baseline, finance, stamp);
    }

    private static String digest(String value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("Local digest unavailable");
        }
    }

    // These are reviewed, independently linked observations, not strings extracted from an exception.
    enum Health { UNKNOWN, MONITOR_LOST, HEALTHY, APP_OUTAGE, APP_DB_FAILURE }
    enum Space { UNKNOWN, NOT_EXHAUSTED, ALLOCATION_DENIED_AT_EVENT }
    record Impact(String scope, long incidentId, int episode, int events, String eventTime,
                  boolean independent, boolean timeAligned, Health health, Space capacity,
                  int failedApprovals, boolean distinctPolicies) {}

    private void loadImpact(Domain.Incident incident, Facts facts, Map<Check, Finding> known) {
        Impact data = ReviewedInput.read(impactFile, Impact.class);
        if (data == null || !source.scope().key().equals(data.scope) || data.incidentId != incident.id()
                || incident.episode() != data.episode || data.events != facts.events()
                || !incident.lastSeen().toString().equals(data.eventTime) || !data.independent || !data.timeAligned
                || data.health == null || data.capacity == null || data.failedApprovals < 0 || data.failedApprovals > data.events)
            return;
        int links = jdbc.queryForObject("""
                SELECT COUNT(*) FROM lp_member m JOIN lp_event e ON m.scope=e.scope AND m.source_key=e.source_key
                WHERE m.scope=? AND m.incident_id=? AND e.event_time=?
                """, Integer.class, data.scope, incident.id(), incident.lastSeen());
        if (links != 1) return;
        switch (data.health) {
            case APP_OUTAGE -> known.put(Check.SERVICE_HEALTH, Finding.APPLICATION_OUTAGE_CONFIRMED);
            case APP_DB_FAILURE -> known.put(Check.SERVICE_HEALTH, Finding.APPLICATION_DB_CONNECTION_FAILURE_CONFIRMED);
            case HEALTHY -> known.put(Check.SERVICE_HEALTH, Finding.SERVICE_HEALTHY);
            case MONITOR_LOST -> known.put(Check.SERVICE_HEALTH, Finding.MONITOR_UNREACHABLE);
            case UNKNOWN -> {}
        }
        if (data.capacity != Space.UNKNOWN && facts.signals().contains(Signal.TEMP_ALLOCATION_ERROR))
            known.put(Check.CAPACITY_AT_EVENT, data.capacity == Space.ALLOCATION_DENIED_AT_EVENT
                    ? Finding.SPACE_EXHAUSTION_AT_EVENT : Finding.NO_MATCHING_SPACE_EVIDENCE);
        if (facts.operation() == Operation.POLICY_APPROVAL || facts.operation() == Operation.FAC_APPROVAL) {
            if (data.failedApprovals == 1) known.put(Check.TRANSACTION_IMPACT, Finding.SINGLE_FAILURE);
            if (data.failedApprovals > 1 && data.distinctPolicies)
                known.put(Check.TRANSACTION_IMPACT, Finding.MULTIPLE_APPROVALS_FAILED);
        }
    }

    Reader reader(Snapshot snapshot, long revision) {
        return reader(snapshot, revision, ignored -> {}, ignored -> {});
    }

    Reader reader(Snapshot snapshot, long revision, Consumer<Instant> packageDeadline) {
        return reader(snapshot, revision, packageDeadline, ignored -> {});
    }

    Reader reader(Snapshot snapshot, long revision, Consumer<Instant> packageDeadline,
                  Consumer<DynamicPackageInspector.Inspection> dynamicAudit) {
        Scope binding = snapshot.context(revision).scope();
        Map<Check, Supplier<Finding>> readers = Map.of(
                Check.GL_PACKAGE_RULE, () -> packages.inspect(snapshot.baseline(), packageDeadline),
                Check.FINANCE_RECONCILIATION, () -> snapshot.finance == null
                        ? Finding.CHECK_UNAVAILABLE : snapshot.finance.comparison(),
                Check.PACKAGE_RULE, () -> packages.inspect(snapshot.baseline(), packageDeadline),
                Check.ENDORSEMENT_PAIR, () -> snapshot.known.getOrDefault(Check.ENDORSEMENT_PAIR, Finding.PAIR_INCONCLUSIVE),
                Check.VALIDATION_RULE, () -> snapshot.known.get(Check.VALIDATION_RULE),
                Check.SERVICE_HEALTH, () -> snapshot.known.get(Check.SERVICE_HEALTH),
                Check.TRANSACTION_IMPACT, () -> snapshot.known.get(Check.TRANSACTION_IMPACT),
                Check.CAPACITY_AT_EVENT, () -> snapshot.known.get(Check.CAPACITY_AT_EVENT),
                Check.DYNAMIC_PACKAGE_SOURCE, () -> {
                    var inspection = inspectDynamicSource(snapshot);
                    if (dynamicAudit != null) dynamicAudit.accept(inspection);
                    return inspection.finding();
                });
        return (scope, check) -> {
            if (!binding.equals(scope) || !source.scope().equals(snapshot.scope) || !snapshot.enabled.contains(check))
                return new Observation(binding, check, Finding.CHECK_UNAVAILABLE);
            Finding result = readers.get(check).get();
            return new Observation(binding, check, result == null ? Finding.CHECK_UNAVAILABLE : result);
        };
    }

    private record EventRef(String sourceKey, java.time.LocalDateTime eventTime, String fingerprint, String stackFrames) {}

    private DynamicPackageInspector.Inspection inspectDynamicSource(Snapshot snapshot) {
        if (!(source instanceof OracleSource oracle)) {
            return DynamicPackageInspector.Inspection.empty(Finding.CHECK_UNAVAILABLE, "NO_VISIBLE_SOURCE");
        }
        var refs = jdbc.query("""
                SELECT e.source_key, e.event_time, e.fingerprint, e.stack_frames
                FROM lp_event e JOIN lp_member m ON m.scope=e.scope AND m.source_key=e.source_key
                WHERE e.scope=? AND m.incident_id=?
                ORDER BY e.event_time DESC FETCH FIRST 5 ROWS ONLY
                """, (rs, n) -> new EventRef(rs.getString(1), rs.getObject(2, java.time.LocalDateTime.class),
                rs.getString(3), rs.getString(4)), snapshot.scope.key(), snapshot.incident.id());
        if (refs.isEmpty()) return DynamicPackageInspector.Inspection.empty(Finding.NO_STACK_TO_INSPECT, "NO_STACK");
        var frames = new ArrayList<StackFrameParser.Frame>();
        for (EventRef ref : refs) {
            if (ref.stackFrames != null && !ref.stackFrames.isBlank()) {
                frames.addAll(StackFrameParser.decode(ref.stackFrames));
                if (!frames.isEmpty()) break;
            }
        }
        EventRef latest = refs.get(0);
        return oracle.inspectDynamicPackage(frames, latest.eventTime, latest.fingerprint, recovered -> {
            jdbc.update("UPDATE lp_event SET stack_frames=? WHERE scope=? AND source_key=? AND stack_frames IS NULL",
                    recovered, snapshot.scope.key(), latest.sourceKey);
        });
    }
}
