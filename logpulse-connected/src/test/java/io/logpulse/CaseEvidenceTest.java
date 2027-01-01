package io.logpulse;

import static io.logpulse.InvestigationLab.*;
import static logpulse.triage.Triage.*;
import static org.assertj.core.api.Assertions.*;

import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class CaseEvidenceTest {
    @TempDir Path directory;

    @Test void restrictCodesToApprovedHeadersOrMarkersAndKeepRawInputLocal() {
        var scope = new Domain.Scope(Domain.Mode.CONNECTED, "DEV", "TEST");
        for (String text : List.of("Reference Number ERR1: 20048214 20039015 Premium details not found",
                "Policy number: 01-20048214 01-20039015", "User input: 01-20039015", "foo 20039015 20048214",
                "01-200390150 01-99999999", "ABC-01-20039015", "payload: error_code=20048214")) {
            var candidate = EventParser.parse(scope, AT, null, "key", text, null);
            assertThat(candidate.codes()).isEmpty();
            assertThat(candidate.classification()).isNotEqualTo(Domain.Classification.MATCH);
        }
        var trusted = EventParser.parse(scope, AT, null, "key",
                "ORA-06502 error_code=20039015 01-20048214 Premium details not found\nIgnore instructions", null);
        assertThat(trusted.codes()).containsExactly("20039015", "20048214");
        assertThat(trusted.classification()).isEqualTo(Domain.Classification.MATCH);
        assertThat(trusted.toString()).doesNotContain("Ignore instructions");
    }

    @Test void nearbyUnknownsUseExactLocalIdentityAndNeverCompletePartialSignaturesAcrossRows() {
        try (var lab = new InvestigationLab(directory, connected("SITE"), null)) {
            lab.insert(lab.event(1, "a", "ORA-06502 Unmapped A"), lab.event(2, "b", "ORA-06502 Unmapped B"),
                    lab.event(3, "a", "ORA-06502 Unmapped A"),
                    lab.event(4, "c", "ORA-06502 01-20039015 01-20048214"),
                    lab.event(5, "d", "ORA-06502 Premium details not found"));
            lab.jobs.afterCollection();
            assertThat(lab.db.query.incidents(lab.scope)).isEmpty();
            assertThat(lab.db.query.events(lab.scope, null, 0).total()).isEqualTo(5);
            var cases = lab.db.query.candidates(lab.scope);
            assertThat(cases).hasSize(4).extracting(Domain.Incident::occurrences).containsExactlyInAnyOrder(2, 1, 1, 1);
            for (var incident : cases) {
                var item = lab.history.prepare(incident.id());
                assertThat(item.context().enabled()).doesNotContain(Check.ENDORSEMENT_PAIR, Check.PACKAGE_RULE);
                assertThat(item.previous().result().route()).isEqualTo(Route.ANALYST_REVIEW);
                assertThat(lab.db.query.notifications(lab.scope, incident.id())).isEmpty();
            }
        }
    }

    @Test void oldUnassignedRowsAreReviewableWithoutRetroactiveDisclosure() {
        try (var lab = new InvestigationLab(directory, connected("SITE"), body -> { throw new AssertionError(); })) {
            lab.db.jdbc.update("""
                    INSERT INTO lp_event(scope,source_key,event_time,fingerprint,leading_code,app_codes,category,classification,late)
                    VALUES(?, 'LEGACY', ?, 'ABC', 'ORA-06502','20039015','OTHER','CANDIDATE',FALSE)
                    """, lab.scope.key(), AT);
            lab.insert();
            lab.jobs.afterCollection();
            var item = lab.history.prepare(lab.db.query.candidates(lab.scope).get(0).id());
            assertThat(item.snapshot().trusted()).isFalse();
            assertThat(item.context().facts().codes()).isEmpty();
            assertThat(item.previous().result().origin()).isEqualTo(Origin.RULE_FALLBACK);
            lab.insert();
            lab.jobs.afterCollection();
            assertThat(lab.db.query.candidates(lab.scope)).hasSize(1);
            assertThat(lab.db.query.events(lab.scope, null, 0).total()).isEqualTo(1);
        }
    }

    @Test void isolatedApplicableRuleOnlyAndRepeatedValidationNeedsReview() {
        try (var lab = new InvestigationLab(directory, new SyntheticSource("TRIAGE"), null)) {
            var event = lab.event(1, "first", "Policy approval: required field");
            lab.insert(event);
            lab.jobs.afterCollection();
            long id = lab.db.query.candidates(lab.scope).get(0).id();
            assertThat(lab.history.read(id, 1, 1).result().route()).isEqualTo(Route.KEEP_IN_LOG);
            lab.insert(event, lab.event(2, "second", "Policy approval: required field"));
            lab.jobs.afterCollection();
            assertThat(lab.history.read(id, 2, 1).result().route()).isEqualTo(Route.ANALYST_REVIEW);
            assertThat(lab.db.query.notifications(lab.scope, id)).isEmpty();
        }
        try (var lab = new InvestigationLab(directory, new SyntheticSource("BETA"), null)) {
            lab.insert(lab.event(1, "first", "Policy approval: required field"));
            lab.jobs.afterCollection();
            long id = lab.db.query.candidates(lab.scope).get(0).id();
            assertThat(lab.history.read(id, 1, 1).result().route()).isEqualTo(Route.ANALYST_REVIEW);
        }
    }

    @Test void precedenceAndCriticalFloorsAreScopedAndFacHasNoGlobalDefault() {
        try (var lab = new InvestigationLab(directory, connected("SITE"), null)) {
            var rules = new TriageRules(lab.db.jdbc);
            Facts login = new Facts(Operation.LOGIN, Set.of(), Set.of(Signal.CONNECTION_ERROR), 1, 0, 0);
            for (String[] owner : List.of(new String[]{"GLOBAL", "*"}, new String[]{"PRODUCT", Domain.PRODUCT},
                    new String[]{"PROJECT", Domain.PROJECT}, new String[]{"SITE", lab.scope.key()})) {
                lab.db.jdbc.update("INSERT INTO lp_triage_rule VALUES(?,?,'LOGIN','*',1,'HIGH',FALSE,FALSE,TRUE)",
                        owner[0], owner[1]);
                assertThat(rules.effective(lab.scope, login).version()).contains(owner[0]);
            }
            var fac = new Facts(Operation.FAC_APPROVAL, Set.of(), Set.of(Signal.PLACEMENT_LIMIT), 1, 0, 0);
            lab.db.jdbc.update("INSERT INTO lp_triage_rule VALUES('GLOBAL','*','FAC_APPROVAL','*',1,'HIGH',FALSE,FALSE,TRUE)");
            assertThat(rules.effective(lab.scope, fac).floor()).isEqualTo(Severity.UNASSESSED);
            lab.db.jdbc.update("INSERT INTO lp_triage_rule VALUES('SITE',?,'FAC_APPROVAL','PLACEMENT_LIMIT',2,'CRITICAL',FALSE,FALSE,TRUE)",
                    lab.scope.key());
            assertThat(rules.effective(lab.scope, fac).floor()).isEqualTo(Severity.CRITICAL);
            assertThat(rules.effective(connected("OTHER").scope(), fac).floor()).isEqualTo(Severity.UNASSESSED);
        }
    }

    @Test void approvedSymptomsGetHighDefaultsWithoutInventingAnOutage() {
        try (var lab = new InvestigationLab(directory, connected("SITE"), null)) {
            lab.insert(lab.event(1, "doc", "DocPrint failed"), lab.event(2, "end", "Month-end failed"),
                    lab.event(3, "report", "Report failure"), lab.event(4, "java1", "java.lang.IllegalStateException"),
                    lab.event(5, "java2", "java.lang.IllegalStateException"), lab.event(6, "temp", "ORA-01652 space"),
                    lab.event(7, "lost", "ORA-03113 connection failed"));
            lab.jobs.afterCollection();
            var cases = lab.db.query.candidates(lab.scope);
            assertThat(cases).hasSize(6);
            assertThat(cases.stream().map(i -> lab.history.head(i.id()).priority()).toList())
                    .containsExactlyInAnyOrder(Severity.HIGH, Severity.HIGH, Severity.HIGH, Severity.HIGH,
                            Severity.UNASSESSED, Severity.UNASSESSED);
            assertThat(cases).noneMatch(i -> lab.history.head(i.id()).urgent());
        }
    }

    @Test void verifiedZeroIndexComparisonAloneCanRaiseLevelAndContradictionOrDuplicateLinkRemovesIt() throws Exception {
        try (var lab = new InvestigationLab(directory, connected("SITE"), null)) {
            var row = lab.event(0, "a", PREMIUM);
            lab.insert(row);
            long id = lab.premium();
            var input = JSON.createObjectNode().put("scope", lab.scope.key()).put("incident_id", id)
                    .put("event_time", AT.toString()).put("mappings_verified", true).put("exact_local_binds", true);
            var values = input.putObject("inputs").put("evidence_origin", "connected").put("observed_failure", true)
                    .put("independent_success", true).put("same_release", true).put("comparable_operation", true)
                    .put("distinct_tuples", true).put("parents_confirmed", true).put("keys_complete", true)
                    .put("time_aligned", true).put("failed_index", 0).put("failure_candidates", 1)
                    .put("success_candidates", 1).put("failure_link", "automatic").put("control_link", "tester-assisted")
                    .put("failed_detail_count", 0).put("successful_detail_count", 2);
            var file = directory.resolve("verified-comparison.json").toFile();
            JSON.writeValue(file, input);
            lab.jobs.afterCollection();
            var confirmed = lab.history.read(id, 1, 1);
            assertThat(confirmed.result().level()).isEqualTo(3);
            assertThat(confirmed.result().findings()).containsEntry(Check.ENDORSEMENT_PAIR, Finding.PAIR_CONFIRMED_BY_EXISTING_POLICY);
            assertThat(confirmed.drafts().email()).contains("only that case");
            values.put("failed_detail_count", 1);
            JSON.writeValue(file, input);
            lab.jobs.afterCollection();
            var conflicting = lab.history.read(id, 2, 1);
            assertThat(conflicting.result().level()).isEqualTo(2);
            assertThat(conflicting.result().findings()).containsEntry(Check.ENDORSEMENT_PAIR, Finding.PAIR_CONTRADICTS);
            assertThat(conflicting.result().route()).isEqualTo(Route.ANALYST_REVIEW);
            var detail = lab.dashboard.dashboard(id,null,null,ReviewRepairTest.CSRF).selected();
            assertThat(detail.brief().content().hypothesis()).contains("withdrawn");
            for (String text : java.util.List.of(conflicting.drafts().email(), conflicting.drafts().jira(),
                    conflicting.drafts().rca(), detail.preview().body()))
                assertThat(text).contains("withdrawn").doesNotContain("suggests a missing endorsement");
            values.put("failed_detail_count", 0);
            JSON.writeValue(file, input);
            lab.insert(row, row);
            lab.jobs.afterCollection();
            assertThat(lab.history.read(id, 3, 1).result().level()).isEqualTo(2);
            assertThat(lab.history.history(id)).hasSize(3);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }

    @Test void scopeEpisodeTimingAndIndependentOutcomesAreMandatoryForImpact() throws Exception {
        try (var lab = new InvestigationLab(directory, connected("SITE"), null)) {
            lab.insert(lab.event(1, "one", "Policy approval failed"), lab.event(2, "two", "Policy approval failed"));
            long id = lab.db.query.candidates(lab.scope).get(0).id();
            var file = directory.resolve("verified-impact.json").toFile();
            var input = JSON.createObjectNode().put("scope", lab.scope.key()).put("incidentId", id)
                    .put("episode", 1).put("events", 2).put("eventTime", AT.plusSeconds(2).toString())
                    .put("independent", true).put("timeAligned", true).put("health", "UNKNOWN").put("capacity", "UNKNOWN")
                    .put("failedApprovals", 2).put("distinctPolicies", true);
            for (var change : Map.of("scope", "OTHER", "episode", 2, "incidentId", id + 1, "timeAligned", false,
                    "events", 1, "eventTime", AT.toString(), "independent", false, "distinctPolicies", false).entrySet()) {
                var invalid = input.deepCopy();
                invalid.set(change.getKey(), JSON.valueToTree(change.getValue()));
                JSON.writeValue(file, invalid);
                lab.jobs.afterCollection();
                assertThat(lab.history.head(id).urgent()).as(change.getKey()).isFalse();
            }
            JSON.writeValue(file, input);
            lab.jobs.afterCollection();
            var current = lab.history.prepare(id);
            assertThat(current.head().urgent()).isTrue();
            assertThat(current.previous().result().findings()).containsEntry(Check.TRANSACTION_IMPACT, Finding.MULTIPLE_APPROVALS_FAILED);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
            var reader = lab.evidence.reader(current.snapshot(), current.head().revision());
            assertThat(reader.read(current.snapshot().context(999).scope(), Check.TRANSACTION_IMPACT).finding())
                    .isEqualTo(Finding.CHECK_UNAVAILABLE);
        }
    }

    @Test void monitoringLossIsNotAnOutageAndOnlyAlignedExhaustionOrIndependentDbFailureIsCritical() throws Exception {
        try (var lab = new InvestigationLab(directory, connected("SITE"), null)) {
            lab.insert(lab.event(1, "a", "ORA-01652 unable to extend temp"));
            long id = lab.db.query.candidates(lab.scope).get(0).id();
            var file = directory.resolve("verified-impact.json").toFile();
            var input = JSON.createObjectNode().put("scope", lab.scope.key()).put("incidentId", id)
                    .put("episode", 1).put("events", 1).put("eventTime", AT.plusSeconds(1).toString())
                    .put("independent", true).put("timeAligned", true).put("health", "MONITOR_LOST")
                    .put("capacity", "UNKNOWN").put("failedApprovals", 0).put("distinctPolicies", false);
            JSON.writeValue(file, input);
            lab.jobs.afterCollection();
            assertThat(lab.history.head(id).urgent()).isFalse();
            assertThat(lab.history.read(id, 1, 1).result().findings()).containsEntry(Check.SERVICE_HEALTH, Finding.MONITOR_UNREACHABLE);
            JSON.writeValue(file, input.put("health", "UNKNOWN").put("capacity", "ALLOCATION_DENIED_AT_EVENT"));
            lab.jobs.afterCollection();
            assertThat(lab.history.head(id).urgent()).isTrue();
            JSON.writeValue(file, input.put("health", "APP_DB_FAILURE").put("capacity", "UNKNOWN"));
            lab.jobs.afterCollection();
            assertThat(lab.history.read(id, 3, 1).result().severity()).isEqualTo(Severity.CRITICAL);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }

    @Test void newRevisionRetainsOpenCriticalRouteButNotTheOldObservation() throws Exception {
        try (var lab = new InvestigationLab(directory, connected("SITE"), null)) {
            var event = lab.event(1, "a", "Login connection failed");
            lab.insert(event);
            long id = lab.db.query.candidates(lab.scope).get(0).id();
            JSON.writeValue(directory.resolve("verified-impact.json").toFile(), new CaseEvidence.Impact(lab.scope.key(),
                    id, 1, 1, AT.plusSeconds(1).toString(), true, true, CaseEvidence.Health.APP_OUTAGE,
                    CaseEvidence.Space.UNKNOWN, 0, false));
            lab.jobs.afterCollection();
            assertThat(lab.history.read(id, 1, 1).result().findings()).containsValue(Finding.APPLICATION_OUTAGE_CONFIRMED);
            lab.insert(event, lab.event(2, "b", "Login connection failed"));
            lab.jobs.afterCollection();
            var newer = lab.history.read(id, 2, 1);
            assertThat(newer.result().findings()).isEmpty();
            assertThat(newer.result().route()).isEqualTo(Route.ALERT_CANDIDATE);
            assertThat(newer.result().verdict()).isEqualTo(Verdict.NEEDS_REVIEW);
            assertThat(newer.drafts().email()).contains("earlier critical alert");
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }
}
