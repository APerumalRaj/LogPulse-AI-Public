package io.logpulse;

import static io.logpulse.Domain.*;
import static org.assertj.core.api.Assertions.*;

import java.nio.file.Path;
import java.time.Duration;
import java.time.LocalDateTime;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.dao.EmptyResultDataAccessException;

class EpisodeTest {
    private static final Scope A = new Scope(Mode.SYNTHETIC, "TEST", "ALPHA");
    private static final Scope B = new Scope(Mode.SYNTHETIC, "TEST", "BETA");
    private static final LocalDateTime START = LocalDateTime.parse("2026-01-01T00:00");
    private TestStore db;

    @BeforeEach void setUp(@TempDir Path state) { db = new TestStore(state); }
    @AfterEach void close() { db.close(); }

    private Batch attempt(Scope scope, int minute, String key) {
        LocalDateTime time = START.plusMinutes(minute);
        Event event = EventParser.parse(scope, time, key, null,
                "20039015 20048214 premium details not found", "FAKE_A");
        return Batch.complete(time, time.plusMinutes(5), List.of(event));
    }

    @Test
    void newAttemptsWithSameLabelCountButDoNotMultiplyDrafts() {
        db.store.accept(A, Trigger.MANUAL, attempt(A, 0, "1"));
        Incident first = db.query.incidents(A).get(0);
        assertThat(db.store.review(A, first.id(), Status.ACKNOWLEDGED)).isTrue();
        db.store.accept(A, Trigger.SCHEDULED, attempt(A, 5, "2"));
        db.store.accept(B, Trigger.MANUAL, attempt(B, 0, "1"));
        assertThat(db.query.totals(A)).isEqualTo(new Totals(2, 0, 2, 1, 0));
        assertThat(db.query.totals(B)).isEqualTo(new Totals(1, 0, 1, 1, 0));
        assertThat(db.query.incidents(A).get(0).status()).isEqualTo(Status.ACKNOWLEDGED);
        assertThat(db.query.notifications(A, first.id())).hasSize(1);
        assertThat(db.store.review(B, first.id(), Status.RESOLVED)).isFalse();
        assertThat(db.query.events(B, first.id(), 0).rows()).isEmpty();
        assertThat(db.store.review(A, first.id(), Status.RESOLVED)).isTrue();
        db.store.accept(A, Trigger.MANUAL, attempt(A, 5, "2"));
        assertThat(db.query.incidents(A)).hasSize(1);
        db.store.accept(A, Trigger.MANUAL, attempt(A, 6, "3"));
        var episodes = db.query.incidents(A);
        assertThat(episodes).extracting(Incident::status).containsExactly(Status.OPEN, Status.RESOLVED);
        assertThat(episodes.get(0).episode()).isEqualTo(2);
        assertThat(db.query.notifications(A, episodes.get(0).id())).hasSize(1);
    }

    @Test
    void twoHourRemindersRequireContinuingFreshEvidence() {
        for (int i = 0; i <= 48; i++) {
            var batch = attempt(A, 5 * i, "try-" + i);
            db.store.accept(A, Trigger.SCHEDULED, batch);
            db.store.accept(A, Trigger.MANUAL, batch);
            long id = db.query.incidents(A).get(0).id();
            assertThat(db.query.notifications(A, id)).hasSize(1 + i / 24);
            db.clock.advance(Duration.ofMinutes(5));
        }
        long id = db.query.incidents(A).get(0).id();
        db.clock.advance(Duration.ofHours(3));
        db.store.accept(A, Trigger.SCHEDULED, Batch.unavailable("Timeout"));
        db.store.accept(A, Trigger.MANUAL, attempt(A, 240, "try-48"));
        db.store.accept(A, Trigger.SCHEDULED, attempt(A, 420, "new-after-gap"));
        assertThat(db.query.notifications(A, id)).hasSize(3);
    }

    @Test
    void failedDurableProcessingRollsBackEventsAndCheckpoint() {
        db.jdbc.update("DELETE FROM lp_rule");
        assertThatThrownBy(() -> db.store.accept(A, Trigger.MANUAL, attempt(A, 0, "1")))
                .isInstanceOf(EmptyResultDataAccessException.class);
        assertThat(db.query.poll(A).checkpoint()).isNull();
        assertThat(db.query.totals(A).total()).isZero();
    }

    @Test
    void rulesUseReviewedSiteProjectProductGlobalOrder() {
        assertThat(db.store.rule(A).layer()).isEqualTo("GLOBAL");
        for (String[] layer : List.of(new String[]{"PRODUCT", PRODUCT}, new String[]{"PROJECT", PROJECT},
                                       new String[]{"SITE", A.key()})) {
            db.jdbc.update("INSERT INTO lp_rule VALUES(?,?,?,'COUNTS',TRUE)", layer[0], layer[1], FAMILY);
            assertThat(db.store.rule(A)).isEqualTo(new Rule(layer[0], Check.COUNTS));
        }
        db.jdbc.update("INSERT INTO lp_rule VALUES('SITE',?,?,'KEYS',FALSE)", B.key(), FAMILY);
        assertThat(db.store.rule(B).layer()).isEqualTo("PROJECT");
    }

    @Test
    void manualAndTimerShareOneGuardAndReportTheWinningPath() throws Exception {
        CountDownLatch started = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        var collector = db.collector(new LogSource() {
            @Override public Scope scope() { return A; }
            @Override public Batch read(LocalDateTime ignored) {
                started.countDown();
                try {
                    if (!release.await(5, TimeUnit.SECONDS)) throw new AssertionError("Poll not released");
                } catch (InterruptedException ex) {
                    throw new AssertionError(ex);
                }
                return attempt(A, 0, "1");
            }
        });
        FutureTask<Void> timer = new FutureTask<>(collector::scheduled, null);
        new Thread(timer).start();
        try {
            assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(collector.poll(Trigger.MANUAL)).isFalse();
        } finally {
            release.countDown();
        }
        timer.get(5, TimeUnit.SECONDS);
        assertThat(db.query.poll(A).trigger()).isEqualTo(Trigger.SCHEDULED);
        assertThat(collector.poll(Trigger.MANUAL)).isTrue();
        assertThat(db.query.poll(A).trigger()).isEqualTo(Trigger.MANUAL);
        assertThat(db.query.poll(A).added()).isZero();
    }
}
