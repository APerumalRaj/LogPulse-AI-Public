package io.logpulse;

import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Set;
import logpulse.triage.Triage.Operation;
import logpulse.triage.Triage.Signal;

final class Domain {
    private Domain() {}

    static final String FAMILY = "Cover premium apportionment";
    static final String GL_FAMILY = "Financial posting · header rejected";
    static final String PROJECT = "INSTALLMENT_COVER";
    static final String PRODUCT = "PREMIA";

    enum Mode { HISTORICAL, SYNTHETIC, CONNECTED }
    enum Trigger { STARTUP, MANUAL, SCHEDULED }
    enum Quality { NOT_CHECKED, COMPLETE, EMPTY, PARTIAL, UNAVAILABLE }
    enum Status { OPEN, ACKNOWLEDGED, RESOLVED }
    enum Classification { MATCH, GL_MATCH, CANDIDATE, UNRELATED, UNASSIGNED }
    enum Category { PREMIUM_DETAILS, USER_LIMIT, SAVEPOINT, DIVISION, GL_REJECTION, GL_PARTIAL, GL_WRAPPER, OTHER }
    enum MailState { DRAFTED, QUEUED, SUBMITTED, RECEIVED, FAILED, UNKNOWN }
    enum Check {
        KEYS("Confirm the policy system ID, endorsement index and serial, including index zero."),
        COUNTS("Compare premium detail counts with an independently linked successful case.");

        final String text;
        Check(String text) { this.text = text; }
    }

    record Scope(Mode mode, String environment, String site) {
        Scope {
            if (mode == null || !site.matches("[A-Z][A-Z0-9_-]{0,31}")
                    || !switch (mode) {
                        case CONNECTED -> Set.of("DEV", "UAT").contains(environment)
                                || ("UNVERIFIED".equals(environment) && "NONE".equals(site));
                        case HISTORICAL -> "REPLAY".equals(environment);
                        case SYNTHETIC -> "TEST".equals(environment);
                    }) {
                throw new IllegalArgumentException("Invalid source scope");
            }
        }
        String key() { return mode + ":" + environment + ":" + site; }
        String source() {
            return switch (mode) {
                case HISTORICAL -> "Masked January control";
                case SYNTHETIC -> "Local synthetic workflow";
                case CONNECTED -> "Premia error log";
            };
        }
    }

    // Source wall time stays distinct from the service's Instant clock. No raw stack crosses this boundary.
    record Event(Scope scope, LocalDateTime at, String identity, String fingerprint,
                 String leading, List<String> codes, Category category, String label,
                 Operation operation, Set<Signal> signals, String stackFrames) {
        Event(Scope scope, LocalDateTime at, String identity, String fingerprint,
              String leading, List<String> codes, Category category, String label,
              Operation operation, Set<Signal> signals) {
            this(scope, at, identity, fingerprint, leading, codes, category, label, operation, signals, null);
        }
        Event {
            if ((identity == null) == (fingerprint == null)) {
                throw new IllegalArgumentException("Supply either a source identity or a keyed fingerprint");
            }
            codes = List.copyOf(codes);
            signals = Set.copyOf(signals);
            stackFrames = (stackFrames == null || stackFrames.isBlank()) ? null : stackFrames;
        }

        Classification classification() {
            if (category == Category.GL_REJECTION) return Classification.GL_MATCH;
            if (category == Category.GL_PARTIAL || category == Category.GL_WRAPPER) return Classification.CANDIDATE;
            boolean phrase = category == Category.PREMIUM_DETAILS;
            if (phrase && codes.contains("20039015") && codes.contains("20048214")) return Classification.MATCH;
            return phrase || !codes.isEmpty() ? Classification.CANDIDATE : Classification.UNRELATED;
        }
    }

    record Batch(LocalDateTime start, LocalDateTime end, List<Event> events, Quality quality,
                 int rowsRead, String note, String keyTag) {
        Batch {
            events = List.copyOf(events);
            if (quality == Quality.COMPLETE || quality == Quality.EMPTY) {
                if (!start.isBefore(end) || events.stream().anyMatch(e -> e.at().isBefore(start) || !e.at().isBefore(end))) {
                    throw new IllegalArgumentException("Outside the source window");
                }
            }
        }
        static Batch complete(LocalDateTime start, LocalDateTime end, List<Event> rows) {
            return new Batch(start, end, rows, rows.isEmpty() ? Quality.EMPTY : Quality.COMPLETE, rows.size(), "", null);
        }
        static Batch unavailable(String reason) {
            return new Batch(null, null, List.of(), Quality.UNAVAILABLE, 0, reason, null);
        }
        boolean complete() { return quality == Quality.COMPLETE || quality == Quality.EMPTY; }
    }

    record Poll(Quality quality, Trigger trigger, Instant checkedAt, Instant completedAt,
                LocalDateTime start, LocalDateTime end, LocalDateTime checkpoint,
                int rowsRead, int added, int late, boolean ambiguous, String note) {
        static Instant freshSince(Instant now) { return now.minus(Duration.ofMinutes(10)); }
        boolean recent(Instant now) { return completedAt != null && completedAt.isAfter(freshSince(now)); }
    }
    record Rule(String layer, Check nextCheck) {}
    record Incident(long id, int episode, String family, Status status, LocalDateTime firstSeen,
                    LocalDateTime lastSeen, int occurrences, int labels, String ruleOrigin, Check nextCheck) {
        Incident withRule(Rule rule) {
            return new Incident(id, episode, family, status, firstSeen, lastSeen, occurrences, labels,
                    rule.layer(), rule.nextCheck());
        }
    }
    record History(Status status, Instant at) {}
    record Notification(long id, int slot, MailState state, Instant updatedAt) {}
    record Totals(int total, int leading06502, int matches, int labels, int separate) {}
    record EventView(LocalDateTime at, String leading, List<String> codes, Category category,
                     Classification classification, String label, boolean late, Instant observed, String path) {}
    record EventPage(int total, int offset, List<EventView> rows) {}
}
