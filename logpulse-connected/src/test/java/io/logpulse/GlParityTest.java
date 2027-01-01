package io.logpulse;

import static io.logpulse.FinanceTest.FULL;
import static org.assertj.core.api.Assertions.assertThat;

import java.time.LocalDateTime;
import java.util.List;
import java.util.Set;
import logpulse.triage.Triage.Facts;
import org.junit.jupiter.api.Test;

class GlParityTest {
    private static Domain.Event check(String text, boolean expected) {
        var scope = new Domain.Scope(Domain.Mode.SYNTHETIC, "TEST", "PARITY");
        var event = EventParser.parse(scope, LocalDateTime.of(2088, 1, 1, 0, 0), "unit", null, text, null);
        var facts = new Facts(event.operation(), Set.copyOf(event.codes()), event.signals(), 1, 0, 0);
        assertThat(GlSignature.parse(text).kind() == GlSignature.Kind.FULL).isEqualTo(expected);
        assertThat(event.classification() == Domain.Classification.GL_MATCH).isEqualTo(expected);
        assertThat(facts.finance()).isEqualTo(expected);
        return event;
    }

    @Test void privateEmbeddedConflictingAndSeparateSignalsCannotCompleteTheCase() {
        for (String label : List.of("payload:", "Reference Number ERR1 ERR1:", "user_input=", "Policy no:"))
            assertThat(check(label + FULL, false).codes()).isEmpty();
        check("01-30000064 payload: FP-210023 Debit and credit not tallying", false);
        check(FULL.replace("FP-", "X/FP-"), false);
        check(FULL + " FP-210099-Other", false);
        check("01-30000064", false);
        check("FP-210023 Debit and credit not tallying", false);
    }

    @Test void adjacentVisibleEvidenceAndUnrelatedPremiumStillMatch() {
        check("Reference Number: masked\r\n" + FULL + " payload: FP-210099", true);
        var premium = check("ORA-06502 01-20048214 01-20039015 Premium details not found\npayload: " + FULL, false);
        assertThat(premium.classification()).isEqualTo(Domain.Classification.MATCH);
        assertThat(premium.codes()).containsExactly("20039015", "20048214");
    }
}
