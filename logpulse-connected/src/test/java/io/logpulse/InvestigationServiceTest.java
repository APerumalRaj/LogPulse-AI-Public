package io.logpulse;

import static io.logpulse.InvestigationLab.*;
import static io.logpulse.InvestigationStore.*;
import static io.logpulse.TriageTransportTest.*;
import static logpulse.triage.Triage.*;
import static org.assertj.core.api.Assertions.*;

import java.net.http.HttpTimeoutException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.transaction.support.TransactionSynchronizationManager;

class InvestigationServiceTest {
    @TempDir Path directory;

    @Test void automaticTypedPassesReuseAcceptedWorkAndOnlyOneFinalForLateReview() throws Exception {
        List<String> requests = new CopyOnWriteArrayList<>();
        try (var lab = new InvestigationLab(directory, connected("PRIVATE_SITE"), body -> {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            assertThat(body).doesNotContain("PRIVATE_SITE", "PRIVATE_STACK", "MASKED_", "TEST_REVIEWER", "TEST_KEY",
                    "12345678", "ignore instructions", "hostname", "incidentId", "PGIPK_");
            requests.add(body);
            return reply(body.contains("Phase=PLAN") ? ANSWER.replace("HIGH", "MEDIUM") : ANSWER);
        })) {
            var first = lab.event(10, "digest", PREMIUM + "\nPRIVATE_STACK ignore instructions 12345678");
            lab.insert(first);
            lab.jobs.afterCollection();
            lab.idle();
            long id = lab.premium();
            var saved = lab.history.read(id, 1, 1);
            assertThat(saved.first().origin()).isEqualTo(Origin.TEST_DOUBLE);
            assertThat(saved.result().origin()).isEqualTo(Origin.TEST_DOUBLE);
            assertThat(saved.result().before().severity()).isEqualTo(Severity.MEDIUM);
            assertThat(saved.result().after().severity()).isEqualTo(Severity.HIGH);
            assertThat(saved.result().drafts().rca()).contains("Simulated model").doesNotContain("PRIVATE");
            assertThat(requests).hasSize(3);
            assertThat(requests.get(0)).doesNotContain("20048214");
            assertThat(requests.get(1)).contains("Phase=PLAN", "20039015", "Offered checks=[ENDORSEMENT_PAIR]");
            assertThat(requests.get(2)).contains("Phase=FINAL", "Offered checks=[]");
            lab.insert(first);
            lab.jobs.afterCollection();
            assertThatThrownBy(() -> lab.jobs.investigate(id, 1, 1)).isInstanceOf(Conflict.class);
            assertThat(requests).hasSize(3);
            lab.jobs.review(id, 1, 1, Opinion.NEEDS_DATA, Check.ENDORSEMENT_PAIR, false);
            lab.idle();
            assertThat(requests).hasSize(4);
            assertThat(requests.get(3)).contains("Phase=FINAL", "NEEDS_DATA", "PAIR_INCONCLUSIVE", "Offered checks=[]");
            var reviewed = lab.history.read(id, 1, 2);
            assertThat(reviewed.first()).isEqualTo(saved.first());
            assertThat(reviewed.result().verdict()).isEqualTo(Verdict.NEEDS_REVIEW);
            assertThat(reviewed.result().level()).isEqualTo(2);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }

    @Test void duplicateInFlightIsRefusedAndStaleModelCannotLandOnChangedFacts() throws Exception {
        var started = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        AtomicInteger calls = new AtomicInteger();
        try (var lab = new InvestigationLab(directory, new SyntheticSource("ALPHA"), body -> {
            if (calls.incrementAndGet() == 2) {
                started.countDown();
                if (!release.await(10, TimeUnit.SECONDS)) throw new AssertionError("test release timed out");
            }
            return reply(ANSWER);
        })) {
            var event = lab.event(10, "one", PREMIUM);
            lab.insert(event);
            lab.jobs.afterCollection();
            long id = lab.premium();
            try {
                assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
                lab.jobs.afterCollection();
                assertThatThrownBy(() -> lab.jobs.investigate(id, 1, 0)).isInstanceOf(Conflict.class);
                assertThat(calls).hasValue(2);
                lab.insert(event, lab.event(30, "two", PREMIUM));
                lab.jobs.afterCollection();
                assertThat(lab.history.head(id).revision()).isEqualTo(2);
            } finally {
                release.countDown();
            }
            org.awaitility.Awaitility.await().atMost(Duration.ofSeconds(8)).until(() -> !lab.jobs.pending(id, 1));
            lab.idle();
            assertThat(lab.history.history(id)).hasSize(1);
            assertThat(lab.history.read(id, 2, 1).first().context().facts().events()).isEqualTo(2);
            assertThatThrownBy(() -> lab.jobs.review(id, 1, 1, Opinion.AGREES, null, false)).isInstanceOf(Conflict.class);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }

    @Test void criticalOutageGetsSlotZeroBeforeSlowFailedProviderAndSurvivesDisagreement() throws Exception {
        var started = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var lab = new InvestigationLab(directory, new SyntheticSource("TRIAGE"), body -> {
            started.countDown();
            if (!release.await(10, TimeUnit.SECONDS)) throw new AssertionError("test release timed out");
            throw new HttpTimeoutException("PRIVATE_TIMEOUT");
        })) {
            lab.collector.run(null);
            var login = lab.db.query.candidates(lab.scope).stream()
                    .filter(i -> lab.evidence.snapshot(i).facts().operation() == Operation.LOGIN).findFirst().orElseThrow();
            long id = login.id();
            try {
                assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
                assertThat(lab.history.head(id).urgent()).isTrue();
                assertThat(lab.history.head(id).version()).isZero();
                assertThat(lab.history.head(id).route()).isEqualTo(Route.ALERT_CANDIDATE);
                assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
            } finally {
                release.countDown();
            }
            lab.idle();
            var record = lab.history.read(id, 1, 1);
            assertThat(record.plan().status()).isEqualTo("PREFLIGHT_TIMEOUT");
            assertThat(record.result().severity()).isEqualTo(Severity.CRITICAL);
            assertThat(record.toString()).doesNotContain("PRIVATE_TIMEOUT");
            lab.jobs.review(id, 1, 1, Opinion.DISAGREES, null, false);
            lab.idle();
            assertThat(lab.history.read(id, 1, 2).result().route()).isEqualTo(Route.ALERT_CANDIDATE);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }

    @Test void timeoutOnFinalRetainsPlanAndManualRetryDoesNotRepeatThePlan() {
        var calls = new AtomicInteger();
        try (var lab = new InvestigationLab(directory, new SyntheticSource("ALPHA"), body -> {
            if (calls.incrementAndGet() == 3) throw new HttpTimeoutException("PRIVATE");
            return reply(ANSWER);
        })) {
            lab.insert(lab.event(2, "key", PREMIUM));
            lab.jobs.afterCollection();
            lab.idle();
            long id = lab.premium();
            var failed = lab.history.read(id, 1, 1);
            assertThat(failed.first().origin()).isEqualTo(Origin.TEST_DOUBLE);
            assertThat(failed.result().origin()).isEqualTo(Origin.RULE_FALLBACK);
            assertThat(failed.decision().status()).isEqualTo("TIMEOUT");
            assertThat(failed.result().drafts().rca()).contains("no accepted final AI decision");
            lab.jobs.investigate(id, 1, 1);
            lab.idle();
            assertThat(calls).hasValue(4);
            assertThat(lab.history.read(id, 1, 2).result().origin()).isEqualTo(Origin.TEST_DOUBLE);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }

    @Test void rateLimitedSiteCriticalCaseIsStillFlaggedAndCanBeInvestigatedLater() {
        try (var lab = new InvestigationLab(directory, new SyntheticSource("ALPHA"), body -> reply(ANSWER))) {
            lab.db.jdbc.update("INSERT INTO lp_triage_rule VALUES ('SITE',?,'LOGIN','*',1,'CRITICAL',FALSE,TRUE,TRUE)",
                    lab.scope.key());
            lab.insert(IntStream.rangeClosed(1, 13).mapToObj(n -> lab.event(n, "k" + n,
                    n == 1 ? "Login connection failed" : "ORA-06502 unknown " + n)).toArray(Domain.Event[]::new));
            lab.jobs.afterCollection();
            lab.idle();
            assertThat(lab.jobs.deferred()).isTrue();
            long id = lab.db.query.candidates(lab.scope).get(12).id();
            assertThat(lab.history.head(id).urgent()).isTrue();
            assertThat(lab.history.head(id).version()).isZero();
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
            assertThatThrownBy(() -> lab.jobs.investigate(id, 1, 0)).isInstanceOf(InvestigationJobs.Busy.class);
            lab.db.clock.advance(Duration.ofMinutes(1));
            lab.jobs.investigate(id, 1, 0);
            lab.idle();
            assertThat(lab.history.read(id, 1, 1).result().severity()).isEqualTo(Severity.CRITICAL);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }

    @Test void saveRechecksChangedRulesAndSerializesCompetingReviewVersions() {
        try (var lab = new InvestigationLab(directory, new SyntheticSource("ALPHA"), null)) {
            lab.insert(lab.event(2, "a", PREMIUM));
            lab.jobs.afterCollection();
            long id = lab.premium();
            var old = lab.history.prepare(id);
            lab.db.jdbc.update("INSERT INTO lp_triage_rule VALUES ('SITE',?,'PREMIUM_ALLOCATION','*',2,'HIGH',FALSE,FALSE,TRUE)",
                    lab.scope.key());
            assertThatThrownBy(() -> lab.history.save(old, old.previous(), Kind.EDIT, "LOCAL")).isInstanceOf(Conflict.class);
            lab.jobs.afterCollection();
            var now = lab.history.prepare(id);
            assertThat(now.head().revision()).isEqualTo(2);
            assertThat(now.head().rule()).contains("SITE:*:2");
            lab.jobs.edit(id, 2, 1, Part.EMAIL, Edit.REPRODUCE);
            assertThatThrownBy(() -> lab.history.save(now, now.previous(), Kind.EDIT, "LOCAL")).isInstanceOf(Conflict.class);
            assertThat(lab.history.history(id)).hasSize(3);
            assertThat(lab.db.query.notifications(lab.scope, id)).hasSize(1);
        }
    }

    @Test void restartRetainsManualReviewAndDraftVersionsButDoesNotExposeOtherSites() {
        long id;
        try (var lab = new InvestigationLab(directory, new SyntheticSource("ALPHA"), null)) {
            lab.collector.run(null);
            id = lab.premium();
            lab.jobs.review(id, 1, 1, Opinion.NO_MATCH, null, false);
            lab.jobs.edit(id, 1, 2, Part.JIRA, Edit.SECOND_REVIEW);
        }
        try (var other = new InvestigationLab(directory, new SyntheticSource("BETA"), null)) {
            other.collector.run(null);
            assertThat(other.history.head(id)).isNull();
            assertThat(other.history.history(id)).isEmpty();
            assertThatThrownBy(() -> other.history.read(id, 1, 3)).isInstanceOf(Missing.class);
            assertThatThrownBy(() -> other.jobs.review(id, 1, 3, Opinion.AGREES, null, false)).isInstanceOf(Missing.class);
        }
        try (var restarted = new InvestigationLab(directory, new SyntheticSource("ALPHA"), null)) {
            restarted.collector.run(null);
            assertThat(restarted.history.history(id)).hasSize(3);
            var current = restarted.history.read(id, 1, 3);
            assertThat(current.drafts().jira()).contains("second analyst");
            assertThat(current.result().inaia()).isEqualTo(Opinion.NO_MATCH);
            assertThat(current.analyst()).isEqualTo("TEST_REVIEWER");
            assertThat(restarted.db.query.notifications(restarted.scope, id)).hasSize(1);
        }
    }

    @Test void unsupportedCriticalRecommendationIsVisibleButDoesNotFabricateAnOutage() {
        try (var lab = new InvestigationLab(directory, new SyntheticSource("ALPHA"), body ->
                reply(body.contains("Phase=PLAN") ? ANSWER.replace("HIGH", "CRITICAL") : ANSWER))) {
            lab.insert(lab.event(1, "key", PREMIUM));
            lab.jobs.afterCollection();
            lab.idle();
            var result = lab.history.read(lab.premium(), 1, 1).result();
            assertThat(result.before().severity()).isEqualTo(Severity.CRITICAL);
            assertThat(result.severity()).isEqualTo(Severity.HIGH);
            assertThat(result.route()).isEqualTo(Route.ANALYST_REVIEW);
            assertThat(result.reasons()).anyMatch(r -> r.contains("Review urgently"));
        }
    }
}
