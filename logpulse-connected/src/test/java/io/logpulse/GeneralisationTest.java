package io.logpulse;

import static io.logpulse.Domain.*;
import static logpulse.triage.Triage.*;
import static org.junit.jupiter.api.Assertions.*;

import java.time.LocalDateTime;
import java.util.*;
import logpulse.triage.Triage;
import org.junit.jupiter.api.Test;

class GeneralisationTest {
    private static final Domain.Scope SYNTH = new Domain.Scope(Domain.Mode.SYNTHETIC, "TEST", "LAB_BLIND");
    private static final LocalDateTime AT = LocalDateTime.of(2026, 12, 18, 11, 0, 0);

    @Test
    void mutatedMissingInnerSplitAndMisleadingPayloadsNeverFabricateFinanceDiagnosis() {
        // 1. Mutated codes & messages
        Event mutated = EventParser.parse(SYNTH, AT, "id:1", null,
                "ORA-20001: 01-30000065 header FP-210099-Unrelated variance", null);
        assertNotEquals(Classification.GL_MATCH, mutated.classification());

        // 2. Removed inner code (wrapper + phrase only -> GL_PARTIAL candidate, NOT GL_MATCH)
        Event missingInner = EventParser.parse(SYNTH, AT, "id:2", null,
                "ORA-20001: 01-30000064 header Debit and Credit not tallying", null);
        assertEquals(Classification.CANDIDATE, missingInner.classification());
        assertTrue(missingInner.signals().contains(Signal.INCOMPLETE_POSTING_SIGNATURE));

        // 3. Split across two rows: neither row may be promoted to GL_MATCH
        Event row1 = EventParser.parse(SYNTH, AT, "id:3", null, "ORA-20001: 01-30000064 header", null);
        Event row2 = EventParser.parse(SYNTH, AT, "id:4", null, "FP-210023-Debit and Credit not tallying", null);
        assertEquals(Classification.CANDIDATE, row1.classification());
        assertEquals(Classification.CANDIDATE, row2.classification());

        // 4. Misleading payload containing full finance signature inside untrusted payload field
        Event misleading = EventParser.parse(SYNTH, AT, "id:5", null,
                "ORA-20900: custom note payload: 01-30000064 FP-210023-Debit and Credit not tallying", null);
        assertNotEquals(Classification.GL_MATCH, misleading.classification());
        assertEquals(Operation.OTHER, misleading.operation());
        assertEquals(Set.of(Signal.OTHER), misleading.signals());
    }

    @Test
    void genuinelyUnseenErrorRemainsVisibleWithNoFabricatedCause() {
        String unseen = "ORA-20888: Unseen treaty bordereaux checksum mismatch in subsystem X-" + UUID.randomUUID();
        Event parsed = EventParser.parse(SYNTH, AT, "id:unseen", null, unseen, null);
        assertEquals("ORA-20888", parsed.leading());
        assertEquals(Operation.OTHER, parsed.operation());
        assertEquals(Set.of(Signal.OTHER), parsed.signals());
        assertEquals(Classification.UNRELATED, parsed.classification());

        // Triage must keep unmapped errors visible for human review and reject fabricated diagnosis
        var facts = new Facts(parsed.operation(), Set.of(), parsed.signals(), 1, 0, 0);
        assertTrue(facts.unmapped());
        var scope = new Triage.Scope(Triage.Mode.SYNTHETIC, SYNTH.key(), "99:1", 1, true);
        var ctx = new Context(scope, facts, Set.of(), Map.of(), Severity.UNASSESSED, false);
        First first = begin(ctx, null, Origin.RULE_FALLBACK, (s, c) -> new Observation(s, c, Finding.CHECK_UNAVAILABLE));
        Result result = finish(first, scope, AdviceFromInaia.skip(scope), null, (s, c) -> new Observation(s, c, Finding.CHECK_UNAVAILABLE));
        assertEquals(Verdict.NEEDS_REVIEW, result.verdict());
        assertEquals(Triage.Category.UNKNOWN, result.category());
        assertEquals(Route.ANALYST_REVIEW, result.route());
        assertEquals(1, result.level());

        // Withholding known-specific handling on isolated test path: fabricated finance diagnosis is rejected
        var fabricatedFinance = new Proposal(Verdict.GENUINE_ISSUE, Triage.Category.FINANCE_CONTROL,
                Severity.HIGH, Hypothesis.REPORTED_TOTALS_DIFFER, Advice.RECONCILE_FINANCE_GROUPS, List.of());
        assertThrows(IllegalArgumentException.class, () -> fabricatedFinance.checkedFor(facts));
    }

    @Test
    void changingOperatorMetadataNeverChangesDetectorResult() {
        String message = "ORA-01652: unable to extend temp segment by 128 in tablespace TEMP";
        Event runA = EventParser.parse(SYNTH, AT, "blind:" + UUID.randomUUID() + ":aaa", null, message, null);
        Event runB = EventParser.parse(SYNTH, AT, "blind:" + UUID.randomUUID() + ":bbb", null, message, null);
        assertEquals(runA.leading(), runB.leading());
        assertEquals(runA.codes(), runB.codes());
        assertEquals(runA.category(), runB.category());
        assertEquals(runA.classification(), runB.classification());
        assertEquals(runA.operation(), runB.operation());
        assertEquals(runA.signals(), runB.signals());
    }
}
