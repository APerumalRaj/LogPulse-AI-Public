package io.logpulse;

import static io.logpulse.Domain.*;

import java.time.Clock;
import java.time.Duration;
import java.util.Set;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronizationManager;

@Component
class NotificationService {
    record Preview(String subject, String body, String suppression) {}
    enum Submission { SUBMITTED, DEFINITELY_REJECTED }

    // A future reviewed PL/SQL implementation must use fixed binds on its own sender connection.
    @FunctionalInterface interface ApprovedSender {
        Submission submit(String teamInbox, String subject, String maskedBody) throws Exception;
    }

    private final JdbcTemplate jdbc;
    private final IncidentQuery query;
    private final Clock clock;
    private final ApprovedSender sender;
    private final String teamInbox;
    private final boolean testEnabled;

    @Autowired
    NotificationService(JdbcTemplate jdbc, IncidentQuery query, Clock clock) {
        this(jdbc, query, clock, null, null, false);
    }

    NotificationService(JdbcTemplate jdbc, IncidentQuery query, Clock clock,
                        ApprovedSender sender, String teamInbox, boolean testEnabled) {
        this.jdbc = jdbc;
        this.query = query;
        this.clock = clock;
        this.sender = sender;
        this.teamInbox = teamInbox;
        this.testEnabled = testEnabled;
    }

    Preview preview(Scope scope, Incident incident) {
        String reason = switch (scope.mode()) {
            case HISTORICAL -> "Historical replay never sends mail. Repeated checks use the same draft.";
            case SYNTHETIC -> "Synthetic mode is preview only. No mail will be sent.";
            case CONNECTED -> "Preview only. A reviewed PL/SQL sender and one approved test inbox are required.";
        };
        if (!FAMILY.equals(incident.family()))
            return new Preview("Candidate for review", "Awaiting a local assessment.", reason);
        return new Preview("[" + scope.environment() + "] Review: " + FAMILY,
                "Matched attempts: " + incident.occurrences() + ". Distinct masked labels: " + incident.labels()
                + ". These are not customer counts. Premium details may not match the endorsement keys. "
                + incident.nextCheck().text, reason);
    }

    Preview preview(Scope scope, Incident incident, InvestigationView.Panel current) {
        Preview fallback = preview(scope, incident);
        if (current.archived() || current.stale() || current.assessment() == null)
            return new Preview(fallback.subject(), "No current diagnosis. Review the evidence before drafting.", fallback.suppression());
        var result = current.assessment().result();
        String email = result.drafts().email();
        String subject = email.lines().skip(1).findFirst().orElse(fallback.subject()).replaceFirst("^Subject: ", "");
        String reason = result.route() == logpulse.triage.Triage.Route.KEEP_IN_LOG
                ? "Log-only preview. No active notification. " + fallback.suppression() : fallback.suppression();
        return new Preview(subject, email.substring(email.indexOf("\n\n") + 2), reason);
    }

    // No HTTP send/retry route. Only a separately approved, single-occurrence integration test may call this.
    synchronized boolean submitControlledTest(Scope scope, long incidentId) {
        if (!testEnabled || sender == null || teamInbox == null
                || !teamInbox.matches("[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}")
                || scope.mode() != Mode.CONNECTED || !Set.of("DEV", "UAT").contains(scope.environment())
                || TransactionSynchronizationManager.isActualTransactionActive()) return false;
        Incident incident = query.incident(scope, incidentId).orElse(null);
        Poll poll = query.poll(scope);
        if (incident == null || !FAMILY.equals(incident.family()) || incident.occurrences() != 1 || incident.status() == Status.RESOLVED
                || poll.quality() != Quality.COMPLETE || poll.ambiguous() || poll.added() != 1 || poll.late() > 0
                || !poll.note().isEmpty() || poll.completedAt().plus(Duration.ofMinutes(5)).isBefore(clock.instant())) {
            return false;
        }
        Preview preview = preview(scope, incident);
        int claimed = jdbc.update("""
                UPDATE lp_outbox SET delivery_state='QUEUED',updated_at=?
                WHERE incident_id=? AND reminder_slot=0 AND delivery_state='DRAFTED'
                AND NOT EXISTS(SELECT 1 FROM lp_outbox WHERE delivery_state<>'DRAFTED')
                """, clock.instant(), incidentId);
        if (claimed != 1) return false;
        // Commit uncertainty BEFORE crossing the sender boundary. A crash or timeout cannot invite retry.
        if (!transition(incidentId, MailState.QUEUED, MailState.UNKNOWN)) return false;
        Submission result;
        try {
            result = sender.submit(teamInbox, preview.subject(), preview.body());
        } catch (Exception uncertain) {
            if (uncertain instanceof InterruptedException) Thread.currentThread().interrupt();
            return true;
        }
        if (result != null) {
            transition(incidentId, MailState.UNKNOWN,
                    result == Submission.SUBMITTED ? MailState.SUBMITTED : MailState.FAILED);
        }
        return true;
    }

    boolean recordIndependentReceipt(long incidentId) {
        return transition(incidentId, MailState.SUBMITTED, MailState.RECEIVED)
                || transition(incidentId, MailState.UNKNOWN, MailState.RECEIVED);
    }

    private boolean transition(long id, MailState from, MailState to) {
        return jdbc.update("""
                UPDATE lp_outbox SET delivery_state=?, updated_at=?
                WHERE incident_id=? AND reminder_slot=0 AND delivery_state=?
                """, to.name(), clock.instant(), id, from.name()) == 1;
    }
}
