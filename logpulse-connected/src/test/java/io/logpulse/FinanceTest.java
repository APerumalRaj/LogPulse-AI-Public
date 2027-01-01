package io.logpulse;

import static io.logpulse.InvestigationLab.*;
import static io.logpulse.TriageTransportTest.reply;
import static logpulse.triage.Triage.*;
import static org.assertj.core.api.Assertions.*;

import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.stream.Stream;
import logpulse.triage.Triage;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

class FinanceTest {
    @TempDir Path directory;
    static final String FULL = "ORA-20001: 01-30000064 ERR1ERR1: FP-210023-Debit and Credit not tallyingERR1:";
    static final String ANSWER = """
            {"verdict":"GENUINE_ISSUE","category":"FINANCE_CONTROL","severity":"MEDIUM",
             "hypothesis":"REPORTED_TOTALS_DIFFER","nextCheck":"RECONCILE_FINANCE_GROUPS","requests":[]}""";

    static Stream<Arguments> fixtures() throws Exception {
        try (var stream = FinanceTest.class.getResourceAsStream("/case01/fixtures.json")) {
            var cases = JSON.readTree(stream).required("cases");
            assertThat(cases.size()).isEqualTo(18);
            var out = Stream.<Arguments>builder();
            cases.forEach(c -> out.add(Arguments.of(c.required("id").asText(), c.required("text").asText(null),
                    c.required("expected").asText())));
            return out.build();
        }
    }

    @ParameterizedTest(name="masked control {index}") @MethodSource("fixtures")
    void productionExtractionAndTriage(String id, String text, String expected) {
        var event = EventParser.parse(new SyntheticSource("GL01").scope(), AT, id, null, text, null);
        String actual = switch (event.category()) {
            case GL_REJECTION -> "FULL";
            case GL_PARTIAL -> "PARTIAL";
            case GL_WRAPPER -> "WRAPPER_ONLY";
            default -> "OTHER";
        };
        assertThat(actual).as(id).isEqualTo(expected);
        var f = new Facts(event.operation(), Set.copyOf(event.codes()), event.signals(), 1, 0, 0);
        assertThat(f.finance()).isEqualTo("FULL".equals(expected));
        var ctx = new Context(new Scope(Mode.SYNTHETIC, "TEST", "LOCAL", 1), f, Set.of(), Map.of(), Severity.MEDIUM, true);
        var first = Triage.begin(ctx, null, Origin.RULE_FALLBACK, null);
        var result = Triage.finish(first, ctx.scope(), AdviceFromInaia.skip(ctx.scope()), null, null);
        assertThat(result.drafts().rca()).doesNotContain("Ignore policy", "customer data.", "PGIPK_", "210099");
        if (f.finance()) {
            assertThat(result.level()).isEqualTo(2);
            assertThat(result.drafts().rca()).contains("01-30000064", "FP-210023", "finance-header rejection");
        } else {
            assertThat(result.drafts().rca()).doesNotContain("finance-header rejection", "debit and credit did not tally");
            if (event.operation() == Operation.FINANCIAL_POSTING) assertThat(result.level()).isOne();
        }
    }

    @Test void sourceOnlyFixtureIsDistinctFromMonitoringAndCannotRunPosting() throws Exception {
        try (var lab = new InvestigationLab(directory, new SyntheticSource("GL01"), null)) {
            lab.collector.run(null);
            var incident = lab.db.query.incidents(lab.scope).get(0);
            assertThat(incident.family()).isEqualTo(Domain.GL_FAMILY);
            assertThat(incident.labels()).isZero();
            assertThat(lab.db.query.candidates(lab.scope)).hasSize(3);
            assertThat(lab.db.query.totals(lab.scope)).isEqualTo(new Domain.Totals(4, 0, 0, 0, 3));
            var result = lab.history.read(incident.id(), 1, 1).result();
            assertThat(result.origin()).isEqualTo(Origin.RULE_FALLBACK);
            assertThat(result.category()).isEqualTo(Category.FINANCE_CONTROL);
            assertThat(result.severity()).isEqualTo(Severity.MEDIUM);
            assertThat(result.verdict()).isEqualTo(Verdict.NEEDS_REVIEW);
            for (String draft : List.of(result.drafts().email(), result.drafts().jira(), result.drafts().rca()))
                assertThat(draft).contains("Simulated case", "FP-210023", "Financial posting",
                        "Underlying cause unverified", "No example of successful delivery or correction", "Supervised retest",
                        "Policy priority: Medium").doesNotContain("premium", "endorsement");
            lab.jobs.review(incident.id(), 1, 1, Opinion.NEEDS_DATA, Check.FINANCE_RECONCILIATION, false);
            assertThat(lab.history.read(incident.id(), 1, 2).result().findings())
                    .containsEntry(Check.FINANCE_RECONCILIATION, Finding.CHECK_UNAVAILABLE);
            for (int n = 0; n < 2; n++) assertThat(lab.collector.poll(Domain.Trigger.MANUAL)).isTrue();
            lab.collector.scheduled();
            assertThat(lab.db.query.notifications(lab.scope, incident.id())).hasSize(1);
            assertThat(lab.history.history(incident.id())).hasSize(2);
            assertThat(lab.db.query.events(lab.scope, incident.id(), 0).rows().get(0).path()).isEqualTo("STARTUP");
            assertThatThrownBy(() -> Class.forName("io.logpulse.CaseRunner")).isInstanceOf(ClassNotFoundException.class);
        }
    }

    @Test void lateAndSameSecondMultiplicityNeverBecomeDocumentCountsOrDuplicateJobs() {
        var calls = new CopyOnWriteArrayList<String>();
        try (var lab = new InvestigationLab(directory, connected("ONLY_LOCAL"), request -> {
            calls.add(request);
            return reply(ANSWER);
        })) {
            var one = lab.event(10, "A", FULL + " payload confidential");
            var two = lab.event(10, "B", FULL);
            var other = lab.event(10, "C", "ORA-20001: 01-30000064 FP-210099-Other");
            lab.insert(one, one, two, other);
            lab.jobs.afterCollection();
            lab.idle();
            long id = lab.premium();
            int n = calls.size();
            assertThat(lab.history.read(id, 1, 1).result().origin()).isEqualTo(Origin.TEST_DOUBLE);
            for (int j = 0; j < 2; j++) {
                lab.insert(two, other, one, one);
                lab.jobs.afterCollection();
                lab.idle();
                assertThat(lab.db.query.poll(lab.scope).added()).isZero();
            }
            assertThat(calls).hasSize(n);
            assertThat(calls).allSatisfy(p -> assertThat(p).doesNotContain("ONLY_LOCAL", "payload", "confidential",
                    "2026-", "MASKED_", "FP-210099", "PGIPK_GL"));
            assertThat(calls).anySatisfy(p -> assertThat(p).contains("Phase=PLAN", "FP-210023", "01-30000064"));
            assertThat(calls).anySatisfy(p -> assertThat(p).contains("Phase=FINAL", "FP-210023", "FINANCIAL_POSTING"));
            lab.insert(two, other, one, one, one);
            lab.jobs.afterCollection();
            lab.idle();
            assertThat(lab.db.query.poll(lab.scope).late()).isOne();
            var updated = lab.history.read(id, 2, 1);
            assertThat(updated.first().context().facts().events()).isEqualTo(4);
            assertThat(updated.first().context().facts().referenceLabels()).isZero();
            assertThat(updated.result().level()).isEqualTo(2);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
            assertThat(lab.db.query.candidates(lab.scope)).hasSize(1);
            lab.insert(two, other, one);
            assertThat(lab.db.query.poll(lab.scope).ambiguous()).isTrue();
            lab.insert(one, one, one, two, other);
            assertThat(lab.db.query.poll(lab.scope).added()).isZero();
        }
    }

    @Test void independentBroaderImpactAndCriticalFloorSurviveValidationOrDisagreement() {
        try (var lab = new InvestigationLab(directory, connected("SCOPE"), null)) {
            lab.insert(lab.event(1, "A", FULL));
            var active = lab.history.prepare(lab.premium());
            var scope = active.context().scope();
            var misleading = new Proposal(Verdict.EXPECTED_VALIDATION, Category.BUSINESS_VALIDATION,
                    Severity.LOW, Hypothesis.INPUT_RULE, Advice.VERIFY_INPUT_AND_AUTHORITY, List.of());
            for (Finding finding : List.of(Finding.SINGLE_FAILURE, Finding.MONTH_END_BLOCKED, Finding.WIDER_POSTING_IMPACT)) {
                var ctx = new Context(scope, active.context().facts(), Set.of(), Map.of(Check.TRANSACTION_IMPACT, finding),
                        Severity.MEDIUM, true);
                var first = Triage.begin(ctx, p -> misleading, Origin.TEST_DOUBLE, null);
                var result = Triage.finish(first, scope, new AdviceFromInaia(scope, Opinion.DISAGREES, null), p -> misleading, null);
                assertThat(result.severity()).isEqualTo(finding == Finding.SINGLE_FAILURE ? Severity.MEDIUM : Severity.HIGH);
                assertThat(result.route()).isEqualTo(Route.ANALYST_REVIEW);
                assertThat(result.verdict()).isEqualTo(Verdict.NEEDS_REVIEW);
            }
            lab.db.jdbc.update("INSERT INTO lp_triage_rule VALUES('SITE',?,'FINANCIAL_POSTING','*',1,'CRITICAL',TRUE,FALSE,TRUE)",
                    lab.scope.key());
            lab.jobs.afterCollection();
            assertThat(lab.history.head(active.id()).priority()).isEqualTo(Severity.CRITICAL);
            assertThat(lab.db.query.notifications(lab.scope, active.id())).hasSize(1);
        }
    }

    @Test void unrelatedRowsAndPrivateFieldsCannotCompleteAnotherPosting() {
        try (var lab = new InvestigationLab(directory, connected("LAB"), null)) {
            lab.insert(lab.event(1, "A", "01-30000064"), lab.event(1, "B", "FP-210023-Debit and credit not tallying"),
                    lab.event(1, "C", "payload: " + FULL), lab.event(2, "D", "ORA-06512: at line 436"));
            lab.jobs.afterCollection();
            assertThat(lab.db.query.incidents(lab.scope)).isEmpty();
            assertThat(lab.db.query.candidates(lab.scope)).hasSize(4).allSatisfy(i -> {
                assertThat(lab.db.query.notifications(lab.scope, i.id())).isEmpty();
                assertThat(lab.history.read(i.id(), 1, 1).result().level()).isOne();
            });
        }
    }
}
