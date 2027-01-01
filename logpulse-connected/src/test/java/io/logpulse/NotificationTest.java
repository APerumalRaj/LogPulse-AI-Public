package io.logpulse;

import static io.logpulse.Domain.*;
import static io.logpulse.NotificationService.*;
import static org.assertj.core.api.Assertions.assertThat;

import java.nio.file.Path;
import java.sql.SQLTimeoutException;
import java.time.LocalDateTime;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;

class NotificationTest {
    private static final Scope SCOPE = new Scope(Mode.CONNECTED, "UAT", "TEST_ONLY");
    private static final String INBOX = "test@example.invalid";
    @TempDir Path state;

    private static long oneOccurrence(TestStore db) {
        LocalDateTime time = LocalDateTime.of(2026, 1, 1, 0, 0);
        Event row = EventParser.parse(SCOPE, time, null, "masked", "20039015 20048214 premium details not found",
                "FICTITIOUS_LABEL");
        db.store.accept(SCOPE, Trigger.MANUAL,
                new Batch(time, time.plusMinutes(5), List.of(row), Quality.COMPLETE, 1, "", "test-key-tag"));
        return db.query.incidents(SCOPE).get(0).id();
    }

    @Test
    void timeoutAfterSubmissionStaysUnknownAcrossRestartUntilIndependentReceipt() {
        AtomicInteger sends = new AtomicInteger();
        long id;
        ApprovedSender timeout = (to, subject, body) -> {
            assertThat(to).isEqualTo(INBOX);
            assertThat(subject).startsWith("[UAT]");
            assertThat(body).doesNotContain("FICTITIOUS_LABEL", "TEST_ONLY", "SQL");
            sends.incrementAndGet();
            throw new SQLTimeoutException("uncertain after submission");
        };
        try (var db = new TestStore(state)) {
            id = oneOccurrence(db);
            var service = new NotificationService(db.jdbc, db.query, db.clock, timeout, INBOX, true);
            assertThat(service.submitControlledTest(SCOPE, id)).isTrue();
            assertThat(service.submitControlledTest(SCOPE, id)).isFalse();
            assertThat(db.query.notifications(SCOPE, id).get(0).state()).isEqualTo(MailState.UNKNOWN);
        }
        try (var db = new TestStore(state)) {
            var service = new NotificationService(db.jdbc, db.query, db.clock, timeout, INBOX, true);
            assertThat(service.submitControlledTest(SCOPE, id)).isFalse();
            assertThat(oneOccurrence(db)).isEqualTo(id);
            assertThat(service.submitControlledTest(SCOPE, id)).isFalse();
            assertThat(sends).hasValue(1);
            assertThat(service.recordIndependentReceipt(id)).isTrue();
            assertThat(db.query.notifications(SCOPE, id).get(0).state()).isEqualTo(MailState.RECEIVED);
        }
    }

    @ParameterizedTest
    @EnumSource(Submission.class)
    void submissionIsNotReceiptAndAnExplicitRejectionIsNotRetried(Submission outcome) {
        try (var db = new TestStore(state)) {
            long id = oneOccurrence(db);
            var service = new NotificationService(db.jdbc, db.query, db.clock, (to, subject, body) -> outcome, INBOX, true);
            assertThat(service.submitControlledTest(SCOPE, id)).isTrue();
            assertThat(service.submitControlledTest(SCOPE, id)).isFalse();
            assertThat(db.query.notifications(SCOPE, id).get(0).state())
                    .isEqualTo(outcome == Submission.SUBMITTED ? MailState.SUBMITTED : MailState.FAILED);
            assertThat(service.recordIndependentReceipt(id)).isEqualTo(outcome == Submission.SUBMITTED);
        }
    }

    @Test
    void previewsCannotDeliverAndMailboxCannotBeOverridden() {
        try (var db = new TestStore(state)) {
            long id = oneOccurrence(db);
            ApprovedSender forbidden = (to, subject, body) -> { throw new AssertionError("Unexpected call"); };
            assertThat(new NotificationService(db.jdbc, db.query, db.clock).submitControlledTest(SCOPE, id)).isFalse();
            assertThat(new NotificationService(db.jdbc, db.query, db.clock, forbidden, INBOX, false)
                    .submitControlledTest(SCOPE, id)).isFalse();
            assertThat(new NotificationService(db.jdbc, db.query, db.clock, forbidden, INBOX + "," + INBOX, true)
                    .submitControlledTest(SCOPE, id)).isFalse();
            var service = new NotificationService(db.jdbc, db.query, db.clock, forbidden, INBOX, true);
            assertThat(service.submitControlledTest(new Scope(Mode.HISTORICAL, "REPLAY", "MASKED"), id)).isFalse();
            assertThat(service.submitControlledTest(new Scope(Mode.SYNTHETIC, "TEST", "FAKE"), id)).isFalse();
            assertThat(db.query.notifications(SCOPE, id).get(0).state()).isEqualTo(MailState.DRAFTED);
        }
    }
}
