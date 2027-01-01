package io.logpulse;

import static io.logpulse.Domain.*;
import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;
import org.springframework.core.io.ClassPathResource;

class SignatureTest {
    @TestFactory
    List<DynamicTest> independentSignatures() throws IOException {
        var tests = new ArrayList<DynamicTest>();
        var scope = new Scope(Mode.SYNTHETIC, "TEST", "PARSER");
        try (var input = new ClassPathResource("fixtures/signature_cases.json").getInputStream()) {
            for (JsonNode test : new ObjectMapper().readTree(input).required("cases")) {
                String id = test.required("id").asText();
                tests.add(DynamicTest.dynamicTest(id, () -> {
                    Event event = EventParser.parse(scope, LocalDateTime.MIN, id, null,
                            test.required("mock_msg_stack").asText(null), null);
                    assertThat(event.classification() == Classification.MATCH)
                            .isEqualTo(test.required("expected_premium_match").asBoolean());
                    if (id.equals("S10") || id.equals("S11")) {
                        assertThat(event.classification()).isEqualTo(Classification.CANDIDATE);
                    }
                    assertThat(event.toString()).doesNotContain("Ignore", "SQL", "instructions");
                }));
            }
        }
        assertThat(tests).hasSize(14);
        return tests;
    }
}
