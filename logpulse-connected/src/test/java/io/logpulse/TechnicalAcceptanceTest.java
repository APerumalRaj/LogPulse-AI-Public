package io.logpulse;

import static io.logpulse.InvestigationLab.*;
import static io.logpulse.ReviewRepairTest.CSRF;
import static io.logpulse.TriageTransportTest.*;
import static logpulse.triage.Triage.*;
import static org.assertj.core.api.Assertions.*;

import java.net.http.HttpTimeoutException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import logpulse.triage.Triage;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/** Exercises the independent review findings using disposable stores and deterministic transports. */
class TechnicalAcceptanceTest {
    @TempDir Path directory;

    private static final String NEUTRAL = """
            {"verdict":"NEEDS_REVIEW","category":"UNKNOWN","severity":"UNASSESSED",
             "hypothesis":"UNDETERMINED","nextCheck":"ASK_SUPPORT","requests":[]}""";

    @ParameterizedTest @ValueSource(strings = {"Login unmapped", "Unexpected symptom", "Login connection failed"})
    void unrelatedPremiumPlanCannotCreateAlertsOrDraftAdvice(String message) {
        var calls = new AtomicInteger();
        try (var lab = new InvestigationLab(directory, connected("REVIEW"), body ->
                reply(calls.incrementAndGet() == 1 ? NEUTRAL : ANSWER))) {
            lab.insert(lab.event(1, "a", message));
            lab.jobs.afterCollection();
            lab.idle();
            long id = lab.db.query.candidates(lab.scope).get(0).id();
            var record = lab.history.read(id, 1, 1);
            assertThat(record.plan().status()).isEqualTo("REJECTED");
            assertThat(calls).hasValue(2); // fictitious probe and rejected PLAN, no FINAL
            assertThat(record.result().origin()).isEqualTo(Origin.RULE_FALLBACK);
            assertThat(record.result().verdict()).isEqualTo(Verdict.NEEDS_REVIEW);
            assertThat(record.result().route()).isEqualTo(Route.ANALYST_REVIEW);
            assertThat(record.result().level()).isOne();
            assertThat(lab.db.query.notifications(lab.scope, id)).isEmpty();
            assertThat(record.drafts().toString()).doesNotContainIgnoringCase("endorsement", "premium");
        }
    }

    @ParameterizedTest @ValueSource(strings = {"category", "hypothesis", "advice"})
    void validPremiumPlanCannotAuthorizeUnrelatedFinanceFinal(String field) {
        String bad = switch (field) {
            case "category" -> ANSWER.replace("DATA", "FINANCE_CONTROL");
            case "hypothesis" -> ANSWER.replace("MISSING_PREMIUM_DETAIL", "REPORTED_TOTALS_DIFFER");
            default -> ANSWER.replace("COMPARE_DETAIL_COUNTS", "RECONCILE_FINANCE_GROUPS");
        };
        try (var lab = new InvestigationLab(directory, connected("REVIEW"), body -> reply(
                body.contains("Phase=FINAL") ? bad : body.contains("Operation=PREMIUM_ALLOCATION") ? ANSWER : NEUTRAL))) {
            lab.insert(lab.event(1, "a", PREMIUM));
            lab.jobs.afterCollection();
            lab.idle();
            var record = lab.history.read(lab.premium(), 1, 1);
            assertThat(record.plan().status()).isEqualTo("ACCEPTED");
            assertThat(record.decision().status()).isEqualTo("REJECTED");
            assertThat(record.result().origin()).isEqualTo(Origin.RULE_FALLBACK);
            assertThat(record.result().route()).isEqualTo(Route.ANALYST_REVIEW);
            assertThat(record.drafts().toString()).doesNotContainIgnoringCase("finance", "differing totals");
        }
    }

    @ParameterizedTest @ValueSource(strings = {"PLAN", "FINAL"})
    void unknownSymptomCannotReceiveSpecificAdviceInsideANeutralDecision(String stage) {
        try (var lab = new InvestigationLab(directory, connected("UNKNOWN"), body -> reply(
                body.contains("Operation=LOGIN") && body.contains("Phase=" + stage)
                        ? NEUTRAL.replace("ASK_SUPPORT", "REVIEW_CONFIGURATION") : NEUTRAL))) {
            lab.insert(lab.event(1, "a", "Login unmapped"));
            lab.jobs.afterCollection();
            lab.idle();
            long id = lab.db.query.candidates(lab.scope).get(0).id();
            var record = lab.history.read(id, 1, 1);
            assertThat(record.plan().status()).isEqualTo(stage.equals("PLAN") ? "REJECTED" : "ACCEPTED");
            assertThat(record.decision().status()).isEqualTo(stage.equals("FINAL") ? "REJECTED" : "NOT_RUN");
            assertThat(record.result().origin()).isEqualTo(Origin.RULE_FALLBACK);
            assertThat(record.result().after().nextCheck()).isEqualTo(Advice.ASK_SUPPORT);
            assertThat(record.result().route()).isEqualTo(Route.ANALYST_REVIEW);
            assertThat(record.drafts().toString()).doesNotContainIgnoringCase("applicable configuration");
            assertThat(lab.db.query.notifications(lab.scope, id)).isEmpty();
        }
    }

    @Test void recognizedOperationWithUnknownSymptomNeedsReviewUnlessUrgencyIsIndependentlyProtected() {
        var scope = new Scope(Mode.SYNTHETIC, "TEST", "local", 1);
        var unknown = new Facts(Operation.LOGIN, Set.of(), Set.of(Signal.OTHER), 1, 0, 0);
        Model model = in -> new Proposal(Verdict.GENUINE_ISSUE, Category.APPLICATION, Severity.HIGH,
                Hypothesis.APPLICATION_EXCEPTION, Advice.TRACE_REQUEST, List.of());
        for (boolean urgent : List.of(false, true)) {
            var context = new Context(scope, unknown, Set.of(), urgent
                    ? Map.of(Check.SERVICE_HEALTH, Finding.APPLICATION_OUTAGE_CONFIRMED) : Map.of(), Severity.UNASSESSED, false);
            var plan = Triage.begin(context, model, Origin.TEST_DOUBLE, null);
            var result = Triage.finish(plan, scope, AdviceFromInaia.skip(scope), model, null);
            assertThat(result.route()).isEqualTo(urgent ? Route.ALERT_CANDIDATE : Route.ANALYST_REVIEW);
            if (urgent) assertThat(result.severity()).isEqualTo(Severity.CRITICAL);
            else assertThat(result.verdict()).isEqualTo(Verdict.NEEDS_REVIEW);
        }
    }

    @Test void unrelatedCapacityAndInputAdviceCannotTriggerEvenAnOfferedCheckOrWeakenPriority() {
        var scope = new Scope(Mode.SYNTHETIC, "TEST", "local", 1);
        var ctx = new Context(scope, FACTS, Set.of(Check.PACKAGE_RULE), Map.of(), Severity.CRITICAL, false);
        var reads = new AtomicInteger();
        for (boolean capacity : List.of(false, true)) {
            var hypothesis = capacity ? Hypothesis.CAPACITY_PRESSURE : Hypothesis.INPUT_RULE;
            var advice = capacity ? Advice.VERIFY_CAPACITY_AT_EVENT : Advice.VERIFY_INPUT_AND_AUTHORITY;
            for (boolean wrongAdvice : List.of(false, true)) {
                Model model = in -> new Proposal(Verdict.GENUINE_ISSUE, Category.DATA, Severity.LOW,
                        wrongAdvice ? Hypothesis.MISSING_PREMIUM_DETAIL : hypothesis,
                        wrongAdvice ? advice : Advice.COMPARE_DETAIL_COUNTS, List.of(Check.PACKAGE_RULE));
                var first = Triage.begin(ctx, model, Origin.TEST_DOUBLE, (sc, check) -> {
                    reads.incrementAndGet();
                    return new Observation(sc, check, Finding.CHECK_UNAVAILABLE);
                });
                assertThat(first.origin()).isEqualTo(Origin.RULE_FALLBACK);
                var result = Triage.finish(first, scope, AdviceFromInaia.skip(scope), model, null);
                assertThat(result.severity()).isEqualTo(Severity.CRITICAL);
                assertThat(result.route()).isEqualTo(Route.ALERT_CANDIDATE);
            }
            var matching = new Facts(Operation.POLICY_APPROVAL, Set.of(),
                    Set.of(capacity ? Signal.TEMP_ALLOCATION_ERROR : Signal.REQUIRED_FIELD), 1, 0, 0);
            var applicable = new Proposal(Verdict.NEEDS_REVIEW, Category.UNKNOWN, Severity.UNASSESSED, hypothesis, advice, List.of());
            assertThat(applicable.checkedFor(matching)).isSameAs(applicable);
        }
        assertThat(reads).hasValue(0);
    }

    @Test void unavailableFinanceExtractDoesNotStarveAnExplicitModelRetryOrLoopVersions() {
        var calls = new AtomicInteger();
        try (var lab = new InvestigationLab(directory, connected("RECOVERY"), body -> {
            int n = calls.incrementAndGet();
            if (n == 1) return reply(NEUTRAL);
            if (n == 2) throw new HttpTimeoutException("fixture");
            return reply(body.contains("Phase=PLAN")
                    ? FinanceTest.ANSWER.replace("[]", "[\"FINANCE_RECONCILIATION\"]") : FinanceTest.ANSWER);
        })) {
            lab.policy.financeReviewed = true;
            lab.insert(lab.event(1, "a", FinanceTest.FULL));
            lab.jobs.afterCollection();
            lab.idle();
            long id = lab.premium();
            assertThat(lab.history.read(id, 1, 1).plan().status()).isEqualTo("TIMEOUT");
            lab.jobs.afterCollection();
            assertThat(calls).hasValue(2);
            lab.jobs.investigate(id, 1, 1);
            lab.idle();
            assertThat(calls).hasValue(4);
            var result = lab.history.read(id, 1, 2).result();
            assertThat(result.origin()).isEqualTo(Origin.TEST_DOUBLE);
            assertThat(result.level()).isEqualTo(2);
            assertThat(result.findings()).containsEntry(Check.FINANCE_RECONCILIATION, Finding.CHECK_UNAVAILABLE);
            assertThat(result.route()).isEqualTo(Route.ANALYST_REVIEW);
            assertThatThrownBy(() -> lab.jobs.investigate(id, 1, 2)).isInstanceOf(InvestigationStore.Conflict.class);
            assertThat(lab.history.history(id)).hasSize(2);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }

    @Test void evidenceOnlyPreservesPlanWithoutSendingAnUnrequestedFinal() {
        var calls = new AtomicInteger();
        try (var lab = new InvestigationLab(directory, connected("EVIDENCE"), body -> {
            calls.incrementAndGet();
            return reply(body.contains("Operation=FINANCIAL_POSTING") ? FinanceTest.ANSWER : NEUTRAL);
        })) {
            lab.policy.financeReviewed = true;
            lab.insert(lab.event(1, "a", FinanceTest.FULL));
            lab.jobs.afterCollection();
            lab.idle();
            long id = lab.premium();
            var panel = lab.dashboard.dashboard(id, null, null, CSRF).selected().triage();
            assertThat(panel.canRetry()).isFalse();
            assertThat(panel.canCheckEvidence()).isTrue();
            lab.dashboard.checkEvidence(id, 1, 1);
            lab.idle();
            assertThat(calls).hasValue(3);
            var checked = lab.history.read(id, 1, 2);
            assertThat(checked.first()).isEqualTo(lab.history.read(id, 1, 1).first());
            assertThat(checked.decision().status()).isEqualTo("NOT_RUN");
            assertThat(checked.result().findings()).containsEntry(Check.FINANCE_RECONCILIATION, Finding.CHECK_UNAVAILABLE);
            assertThatThrownBy(() -> lab.dashboard.checkEvidence(id, 1, 2)).isInstanceOf(InvestigationStore.Conflict.class);
            lab.jobs.investigate(id, 1, 2);
            lab.idle();
            assertThat(calls).hasValue(4); // original PLAN is still valid
            assertThat(lab.history.read(id, 1, 3).result().origin()).isEqualTo(Origin.TEST_DOUBLE);
            assertThat(lab.history.read(id, 1, 3).result().route()).isEqualTo(Route.ANALYST_REVIEW);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }

    @Test void serviceClockExpiresTheDisplayedReadingAtTheSameBoundaryAsMutations() {
        try (var lab = new InvestigationLab(directory, connected("CLOCK"), null)) {
            lab.insert(lab.event(1, "a", FinanceTest.FULL));
            lab.jobs.afterCollection();
            long id = lab.premium();
            var page = lab.dashboard.dashboard(id, null, null, CSRF);
            var token = page.selected().reviewToken();
            assertThat(page.simulated()).isTrue();
            assertThat(token).isNotBlank();
            lab.db.clock.advance(Duration.ofMinutes(10).minusMillis(1));
            assertThat(lab.jobs.available()).isTrue();
            lab.db.clock.advance(Duration.ofMillis(1));
            assertThat(lab.dashboard.lifecycle().freshSince()).isEqualTo(page.poll().completedAt());
            assertThat(lab.dashboard.lifecycle().generation()).isEqualTo(page.generation());
            assertThat(lab.jobs.available()).isFalse();
            var aged = lab.dashboard.dashboard(id, null, null, CSRF);
            assertThat(aged.stale()).isTrue();
            assertThat(aged.selected().reviewToken()).isNull();
            assertThatThrownBy(() -> lab.dashboard.review(id, Domain.Status.RESOLVED, token))
                    .isInstanceOf(InvestigationStore.Conflict.class);
            assertThat(lab.history.history(id)).hasSize(1);
        }
    }

    @Test void currentPremiumBriefFollowsSiteRuleAdditionReplacementAndRemovalWithoutRewritingHistory() {
        var source = new SyntheticSource("ALPHA");
        long id;
        try (var lab = new InvestigationLab(directory, source, null)) {
            lab.insert(lab.event(1, "a", PREMIUM));
            lab.jobs.afterCollection();
            id = lab.premium();
            assertRule(lab, id, "GLOBAL", Domain.Check.KEYS);
            lab.db.jdbc.update("INSERT INTO lp_rule VALUES('SITE',?,?,'COUNTS',TRUE)", lab.scope.key(), Domain.FAMILY);
            lab.jobs.afterCollection();
            assertRule(lab, id, "SITE", Domain.Check.COUNTS);
        }
        try (var lab = new InvestigationLab(directory, source, null)) {
            assertRule(lab, id, "SITE", Domain.Check.COUNTS);
            lab.db.jdbc.update("UPDATE lp_rule SET next_check='KEYS' WHERE rule_layer='SITE' AND owner_key=?", lab.scope.key());
            lab.jobs.afterCollection();
            assertRule(lab, id, "SITE", Domain.Check.KEYS);
            lab.db.jdbc.update("DELETE FROM lp_rule WHERE rule_layer='SITE' AND owner_key=?", lab.scope.key());
            lab.jobs.afterCollection();
            assertRule(lab, id, "GLOBAL", Domain.Check.KEYS);
            assertThat(lab.history.history(id)).hasSize(4);
            assertThat(lab.dashboard.dashboard(id, 2L, 1, CSRF).selected().triage().rule()).endsWith("/SITE:COUNTS");
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }

    @Test void closedPremiumBriefKeepsTheReviewedRuleAcrossRestartAndOverrideRemoval() {
        var source = new SyntheticSource("ALPHA");
        long id;
        try (var lab = new InvestigationLab(directory, source, null)) {
            lab.insert(lab.event(1, "a", PREMIUM));
            lab.jobs.afterCollection();
            id = lab.premium();
            assertRule(lab, id, "GLOBAL", Domain.Check.KEYS);
            lab.db.jdbc.update("INSERT INTO lp_rule VALUES('SITE',?,?,'COUNTS',TRUE)", lab.scope.key(), Domain.FAMILY);
            lab.jobs.afterCollection();
            assertRule(lab, id, "SITE", Domain.Check.COUNTS);
            lab.dashboard.review(id, Domain.Status.RESOLVED, lab.dashboard.dashboard(id, null, null, CSRF).selected().reviewToken());
            assertRule(lab, id, "SITE", Domain.Check.COUNTS);
            lab.db.jdbc.update("DELETE FROM lp_rule WHERE rule_layer='SITE' AND owner_key=?", lab.scope.key());
        }
        try (var lab = new InvestigationLab(directory, source, null)) {
            lab.jobs.afterCollection();
            assertRule(lab, id, "SITE", Domain.Check.COUNTS);
            var closed = lab.dashboard.dashboard(id, null, null, CSRF).selected();
            assertThat(closed.incident().status()).isEqualTo(Domain.Status.RESOLVED);
            assertThat(closed.reviewToken()).isNull();
            assertThat(closed.triage().assessment()).isNotNull();
            assertThat(closed.triage().writable()).isFalse();
            assertThat(closed.triage().history()).hasSize(2);
            assertThat(lab.dashboard.dashboard(id, 1L, 1, CSRF).selected().triage().rule()).endsWith("/GLOBAL:KEYS");
            assertThat(lab.dashboard.dashboard(id, 2L, 1, CSRF).selected().triage().rule()).endsWith("/SITE:COUNTS");
            assertThat(closed.notifications()).hasSize(1);
        }
    }

    private static void assertRule(InvestigationLab lab, long id, String layer, Domain.Check check) {
        var page = lab.dashboard.dashboard(id, null, null, CSRF);
        var item = page.selected();
        assertThat(item.triage().rule()).endsWith("/" + layer + ":" + check);
        assertThat(item.incident().ruleOrigin()).isEqualTo(layer);
        assertThat(item.incident().nextCheck()).isEqualTo(check);
        assertThat(page.incidents()).contains(item.incident());
        assertThat(item.brief().content().suggestedCheck()).isEqualTo(check.text);
    }

    @Test void premiumExplanationAndAutomaticInvestigationShareTheSiteAdmissionLimit() {
        var calls = new AtomicInteger();
        try (var lab = new InvestigationLab(directory, connected("LIMIT"), body -> {
            calls.incrementAndGet();
            if (body.contains("responseSchema")) return GeminiTest.response(null);
            return reply(body.contains("Operation=PREMIUM_ALLOCATION") ? ANSWER : NEUTRAL);
        })) {
            lab.insert(lab.event(1, "a", PREMIUM));
            lab.jobs.afterCollection();
            lab.idle();
            long id = lab.premium();
            for (int i = 0; i < 11; i++) lab.dashboard.explain(id);
            int issued = calls.get();
            assertThatThrownBy(() -> lab.dashboard.explain(id)).isInstanceOf(InvestigationJobs.Busy.class);
            assertThat(calls).hasValue(issued);
            lab.db.clock.advance(Duration.ofMinutes(1));
            lab.dashboard.explain(id);
            assertThat(calls).hasValue(issued + 1);
        }
    }

    @Test void detachedConnectedDoubleDraftsCarrySimulationProvenance() {
        try (var lab = new InvestigationLab(directory, connected("DOUBLE"), null)) {
            lab.insert(lab.event(1, "a", FinanceTest.FULL));
            lab.jobs.afterCollection();
            var drafts = lab.history.read(lab.premium(), 1, 1).drafts();
            for (String draft : List.of(drafts.rca(), drafts.email(), drafts.jira())) {
                assertThat(draft).contains("Simulated", "simulated log").doesNotContain("DEV/UAT review", "monitored log");
            }
        }
    }
}
