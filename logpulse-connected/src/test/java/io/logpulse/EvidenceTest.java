package io.logpulse;

import static io.logpulse.Domain.*;
import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.nio.file.Path;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ClassPathResource;

class EvidenceTest {
    private final ObjectMapper json = new ObjectMapper();

    @TestFactory
    List<DynamicTest> independentDecisions() throws IOException {
        var tests = new ArrayList<DynamicTest>();
        int qualifying = 0;
        try (var input = new ClassPathResource("fixtures/evidence_cases.json").getInputStream()) {
            for (JsonNode test : json.readTree(input).required("cases")) {
                JsonNode facts = test.required("inputs");
                int actual = EvidencePolicy.level(Mode.SYNTHETIC, facts, true, true);
                if (actual == 3) qualifying++;
                tests.add(DynamicTest.dynamicTest(test.required("id").asText(), () -> {
                    assertThat(actual).isEqualTo(test.required("expected_max_level").asInt());
                    assertThat(EvidencePolicy.level(Mode.HISTORICAL, facts, true, true)).isEqualTo(2);
                    assertThat(EvidencePolicy.level(Mode.CONNECTED, facts, true, true)).isEqualTo(2);
                    assertThat(EvidencePolicy.level(Mode.SYNTHETIC, facts, false, true)).isEqualTo(2);
                    assertThat(EvidencePolicy.level(Mode.SYNTHETIC, facts, true, false)).isEqualTo(2);
                }));
            }
        }
        assertThat(tests).hasSize(16);
        assertThat(qualifying).isEqualTo(2);
        return tests;
    }

    @Test
    void reviewedWorksheetDoubleBindsOnlyOneUniqueEventAndNeverTransfers(@TempDir Path state) throws Exception {
        try (var db = new TestStore(state)) {
            Scope scope = new Scope(Mode.CONNECTED, "DEV", "DOUBLE");
            var at = LocalDateTime.parse("2026-02-01T10:00");
            var row = EventParser.parse(scope, at, null, "masked", "20048214 20039015 premium details not found", null);
            db.store.accept(scope, Trigger.MANUAL,
                    new Batch(at, at.plusMinutes(5), List.of(row), Quality.COMPLETE, 1, "", "fixture-tag"));
            Incident incident = db.query.incidents(scope).get(0);
            var policy = new EvidencePolicy(db.jdbc, state, true);
            assertThat(policy.assess(scope, incident).level()).isEqualTo(2);
            var report = json.createObjectNode().put("scope", scope.key()).put("incident_id", incident.id())
                    .put("event_time", at.toString()).put("mappings_verified", true).put("exact_local_binds", true);
            var facts = report.putObject("inputs").put("evidence_origin", "connected").put("observed_failure", true)
                    .put("independent_success", true).put("same_release", true).put("comparable_operation", true)
                    .put("distinct_tuples", true).put("parents_confirmed", true).put("keys_complete", true)
                    .put("time_aligned", true).put("failed_index", 0).put("failure_candidates", 1)
                    .put("success_candidates", 1).put("failure_link", "tester-assisted").put("control_link", "automatic")
                    .put("failed_detail_count", 0).put("successful_detail_count", 1);
            var file = state.resolve("verified-comparison.json").toFile();
            json.writeValue(file, report);
            assertThat(new EvidencePolicy(db.jdbc, state, false).assess(scope, incident).level()).isEqualTo(2);
            assertThat(policy.assess(scope, incident).level()).isEqualTo(3);
            assertThat(policy.assess(scope, incident).testerAssisted()).isTrue();
            assertThat(policy.assess(new Scope(Mode.HISTORICAL, "REPLAY", "MASKED"), incident).level()).isEqualTo(2);
            report.put("event_time", at.plusSeconds(1).toString());
            json.writeValue(file, report);
            assertThat(policy.assess(scope, incident).level()).isEqualTo(2);
            report.put("event_time", at.toString());
            facts.put("successful_detail_count", 1.1);
            json.writeValue(file, report);
            assertThat(policy.assess(scope, incident).level()).isEqualTo(2);
            facts.put("successful_detail_count", 1);
            json.writeValue(file, report);
            db.store.accept(scope, Trigger.MANUAL,
                    new Batch(at, at.plusMinutes(5), List.of(row, row), Quality.COMPLETE, 2, "", "fixture-tag"));
            assertThat(policy.assess(scope, incident).level()).isEqualTo(2);
        }
    }
}
