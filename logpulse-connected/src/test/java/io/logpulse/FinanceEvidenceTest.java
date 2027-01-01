package io.logpulse;

import static io.logpulse.FinanceEvidence.*;
import static io.logpulse.InvestigationLab.*;
import static logpulse.triage.Triage.Finding.*;
import static org.assertj.core.api.Assertions.*;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class FinanceEvidenceTest {
    @TempDir Path directory;
    private static final Group DIFFERENCE = group("A", "USD", "101.123", "100", "0.01");

    static PackageReview.Baseline baseline(Domain.Scope scope, String hash) {
        return new PackageReview.Baseline(scope.key(), "FIXTURE", "R1", "EDITION", "BUILD1",
                hash, "FP-210023_REVIEWED_GROUP_COMPARISON", true);
    }

    static Report report(PackageReview.Baseline signed, long id, int events, String run) {
        return new Report(signed.scope(), id, 1, events, AT.plusSeconds(1).toString(), "a".repeat(64),
                signed.sha256(), "R1", "BUILD1", "EDITION", run, true, true, Impact.ISOLATED, data(DIFFERENCE));
    }

    static Group group(String key, String currency, String debit, String credit, String tolerance) {
        return new Group(key, currency, 1, 1, List.of(debit), List.of(credit), tolerance);
    }

    static Breakdown data(Group... groups) {
        return new Breakdown(true, true, true, true, Convention.POSITIVE_SIDES, groups.length, List.of(groups));
    }

    @Test void neverNetCurrenciesOrIndependentPartitionsAndCheckToleranceExactly() {
        assertThat(compare(data(DIFFERENCE, group("A", "GBP", "100", "101.123", "0.01")))).isEqualTo(GROUP_DIFFERENCE_REPRODUCED);
        assertThat(compare(data(DIFFERENCE, group("B", "USD", "100", "101.123", "0.01")))).isEqualTo(GROUP_DIFFERENCE_REPRODUCED);
        assertThat(compare(data(group("A", "GBP", "0.1", "0.11", "0.01")))).isEqualTo(NO_GROUP_DIFFERENCE);
        assertThat(compare(data(group("A", "GBP", "0.1", "0.11000000001", "0.01")))).isEqualTo(GROUP_DIFFERENCE_REPRODUCED);
        var signed = new Breakdown(true, true, true, true, Convention.NEGATIVE_CREDITS, 1,
                List.of(new Group("B", "GBP", 2, 1, List.of("0.1","0.2"), List.of("-0.3"), "0")));
        assertThat(compare(signed)).isEqualTo(NO_GROUP_DIFFERENCE);
    }

    @Test void missingDuplicateIncompleteRolledBackOrWrongSignsStayUnknown() {
        assertThat(compare(null)).isEqualTo(CHECK_UNAVAILABLE);
        assertThat(compare(data())).isEqualTo(CHECK_UNAVAILABLE);
        assertThat(compare(data(DIFFERENCE, DIFFERENCE))).isEqualTo(CHECK_UNAVAILABLE);
        assertThat(compare(data(DIFFERENCE, group("B","GBP","1","-1","0")))).isEqualTo(CHECK_UNAVAILABLE);
        assertThat(compare(data(group("B","GBP","1","0","-1")))).isEqualTo(CHECK_UNAVAILABLE);
        assertThat(compare(data(group("B","GBP","1","1e6","1")))).isEqualTo(CHECK_UNAVAILABLE);
        assertThat(compare(data(new Group("A","USD",1,2,List.of("2"),List.of("1"),"0")))).isEqualTo(CHECK_UNAVAILABLE);
        for (int n = 0; n < 5; n++)
            assertThat(compare(new Breakdown(n != 0, n != 1, n != 2, n != 3, Convention.POSITIVE_SIDES,
                    n == 4 ? 2 : 1, List.of(DIFFERENCE)))).isEqualTo(CHECK_UNAVAILABLE);
    }

    private Run runner(int count, UUID id) throws Exception {
        String body = "runId=" + id + "\nreleaseKey=SIM\nstart=" + AT + "\nend=" + AT.plusSeconds(2)
                + "\noutcome=EXPECTED_EXCEPTION\nrollback=SUCCEEDED\npostState=UNCHANGED\ncandidates=" + count + "\n";
        Files.writeString(directory.resolve("gl01-observation.properties"), body);
        return observation(directory, "SIM");
    }

    @Test void runnerExceptionWithoutCommittedLogIsNotDetectionOrEvenACandidate() throws Exception {
        try (var lab = new InvestigationLab(directory, connected("SIM"), null)) {
            var run = runner(0, UUID.randomUUID());
            assertThat(run.view().outcome()).isEqualTo(Outcome.EXPECTED_EXCEPTION);
            assertThat(run.view().candidates()).isZero();
            lab.insert();
            lab.jobs.afterCollection();
            assertThat(lab.db.query.incidents(lab.scope)).isEmpty();
            assertThat(lab.db.query.candidates(lab.scope)).isEmpty();
            assertThat(observation(directory, "OTHER")).isNull();
            Files.writeString(directory.resolve("gl01-observation.properties"), "outcome=INVALID\n");
            assertThat(observation(directory, "SIM")).isNull();
        }
    }

    @Test void timeOrAmbiguousMultiplicityNeverEstablishALinkAndOnlyReviewedRunIsProjected() throws Exception {
        try (var lab = new InvestigationLab(directory, connected("SIM"), null)) {
            var id = UUID.randomUUID();
            var run = runner(1, id);
            var event = lab.event(1, "a".repeat(64), FinanceTest.FULL);
            lab.insert(event);
            var incident = lab.db.query.incidents(lab.scope).get(0);
            var base = baseline(lab.scope, "b".repeat(64));
            var file = directory.resolve("verified-finance.json");
            assertThat(assess(file, lab.db.jdbc, lab.scope, incident, base, run)).isNull();
            var reviewed = report(base, incident.id(), 1, id.toString());
            JSON.writeValue(file.toFile(), reviewed);
            assertThat(assess(file, lab.db.jdbc, lab.scope, incident, base, null)).isNull();
            assertThat(assess(file, lab.db.jdbc, lab.scope, incident, base, runner(0, id))).isNull();
            assertThat(assess(file, lab.db.jdbc, lab.scope, incident, base, runner(1, UUID.randomUUID()))).isNull();
            var linked = assess(file, lab.db.jdbc, lab.scope, incident, base, run);
            assertThat(linked.link().runAlias()).isEqualTo(run.view().alias());
            assertThat(linked.comparison()).isEqualTo(GROUP_DIFFERENCE_REPRODUCED);
            assertThat(JSON.writeValueAsString(linked)).doesNotContain("101.123", "USD", id.toString(), reviewed.fingerprint());
            lab.insert(event, event);
            JSON.writeValue(file.toFile(), report(base, incident.id(), 2, id.toString()));
            var current = lab.db.query.incidents(lab.scope).get(0);
            assertThat(assess(file, lab.db.jdbc, lab.scope, current, base, run)).isNull();
        }
    }
}
