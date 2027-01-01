package io.logpulse;

import static io.logpulse.Domain.*;

import java.time.LocalDateTime;
import java.util.List;

final class SyntheticSource implements LogSource {
    private static final LocalDateTime START = LocalDateTime.of(2026, 12, 18, 9, 30);
    private static final String MATCH = "ORA-06502 01-20048214 01-20039015 Premium details not found";
    private final Scope scope;

    SyntheticSource(String site) {
        scope = new Scope(Mode.SYNTHETIC, "TEST", "LAB_" + site);
    }

    @Override public Scope scope() { return scope; }

    @Override public Batch read(LocalDateTime checkpoint) {
        if ("LAB_GL01".equals(scope.site())) return Batch.complete(START, START.plusMinutes(5), List.of(
                event(12, null, "ORA-20001: 01-30000064 header ERR1ERR1: ORA-20001: FP-210023-Debit and Credit not tallyingERR1:"),
                event(27, null, "ORA-20001: 01-30000064 FP-210099-Other posting issue"),
                event(30, null, "FP-210023-Debit and Credit not tallying"),
                event(34, null, "ORA-20001: generic")));
        if ("LAB_TRIAGE".equals(scope.site())) return Batch.complete(START, START.plusMinutes(5), List.of(
                event(7, "FICT_A", MATCH),
                event(28, "FICT_A", MATCH),
                event(48, "FICT_B", MATCH),
                event(62, null, "Policy approval: mandatory field"),
                event(70, null, "Login connection failed"),
                event(88, null, "ORA-06502 Unmapped"),
                event(93, null, "DocPrint failed")));
        return Batch.complete(START, START.plusMinutes(5), List.of(
                event(7, "FICT_A", MATCH),
                event(18, null, "ORA-06502 01-20039015 Premium details not found"),
                event(28, "FICT_A", MATCH),
                event(63, "FICT_B", MATCH),
                event(75, null, "ORA-01086 Savepoint invalid or missing")));
    }

    private Event event(int seconds, String label, String text) {
        return EventParser.parse(scope, START.plusSeconds(seconds), "demo:" + seconds, null, text, label);
    }

    // Fictitious independent health observation, not derived from the exception or the collector.
    boolean simulatedOutage(Incident incident) {
        return "LAB_TRIAGE".equals(scope.site()) && incident.firstSeen().equals(START.plusSeconds(70))
                && incident.occurrences() == 1 && incident.episode() == 1;
    }
}
