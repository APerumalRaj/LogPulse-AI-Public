package io.logpulse;

import static io.logpulse.InvestigationLab.*;
import static logpulse.triage.Triage.*;
import static org.assertj.core.api.Assertions.*;

import java.io.IOException;
import java.net.http.HttpTimeoutException;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Stream;
import logpulse.triage.GeminiTriage;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;

class TriageTransportTest {
    static final String ANSWER = """
            {"verdict":"GENUINE_ISSUE","category":"DATA","severity":"HIGH","hypothesis":"MISSING_PREMIUM_DETAIL",
             "nextCheck":"COMPARE_DETAIL_COUNTS","requests":[]}""";
    static final Facts FACTS = new Facts(Operation.PREMIUM_ALLOCATION, Set.of("20048214", "20039015", "ORA-06502"),
            Set.of(Signal.PREMIUM_DETAILS_MISSING), 5, 5, 79);
    static final ModelInput PLAN = new ModelInput(FACTS, Set.of(Check.ENDORSEMENT_PAIR), Map.of(), Opinion.NOT_CONSULTED, null, false);

    static String reply(String text) throws IOException {
        return JSON.writeValueAsString(Map.of("candidates", List.of(Map.of("finishReason", "STOP",
                "content", Map.of("role", "model", "parts", List.of(Map.of("text", text)))))));
    }

    static Stream<String> malformed() throws IOException {
        String valid = reply(ANSWER);
        String candidate = JSON.readTree(valid).at("/candidates/0").toString();
        return Stream.of(valid + " {}", "{\"candidates\":[],\"candidates\":[" + candidate + "]}",
                "{\"candidates\":[" + candidate + "," + candidate + "]}",
                valid.replace("STOP", "MAX_TOKENS"), valid.replace("\"text\":", "\"functionCall\":{},\"text\":"),
                reply(ANSWER + " outside"), reply(ANSWER + "{}"), reply(ANSWER.replace("{", "{\"category\":\"DATA\",")),
                reply(ANSWER.replace("{", "{\"sql\":\"untrusted\",")), reply(ANSWER.replace("\"HIGH\"", "3")),
                reply(ANSWER.replace("HIGH", "URGENT")), reply(ANSWER.replace("[]", "[\"SERVICE_HEALTH\"]")),
                reply(ANSWER.replace("[]", "[\"ENDORSEMENT_PAIR\",\"ENDORSEMENT_PAIR\"]")),
                reply(ANSWER.replace("\"nextCheck\":\"COMPARE_DETAIL_COUNTS\",", "")), valid + " ".repeat(262144));
    }

    @ParameterizedTest(name = "invalid response {index}") @MethodSource("malformed")
    void onlyOneCompleteWhitelistedResponseIsAccepted(String bad) {
        var client = new GeminiClient(request -> bad);
        var model = new GeminiTriage(client::decision);
        assertThatThrownBy(() -> model.propose(PLAN))
                .isInstanceOfAny(GeminiClient.Rejected.class, IllegalArgumentException.class);
    }

    @Test void typedSchemaAllowsOnlyOfferedNamesAndNoToolOnFinalPass() throws Exception {
        var requests = new ArrayList<String>();
        var client = new GeminiClient(request -> {
            requests.add(request);
            return reply(ANSWER.replace("[]", "[\"ENDORSEMENT_PAIR\"]"));
        });
        var model = new GeminiTriage(client::decision);
        assertThat(client.origin()).isEqualTo(Origin.TEST_DOUBLE);
        assertThat(model.propose(PLAN).requests()).containsExactly(Check.ENDORSEMENT_PAIR);
        var schema = JSON.readTree(requests.get(0)).at("/generationConfig/responseJsonSchema/properties/requests");
        assertThat(schema.at("/items/enum").toString()).isEqualTo("[\"ENDORSEMENT_PAIR\"]");
        var last = new ModelInput(FACTS, Set.of(), Map.of(Check.ENDORSEMENT_PAIR, Finding.PAIR_INCONCLUSIVE),
                Opinion.NEEDS_DATA, Check.ENDORSEMENT_PAIR, true);
        assertThatThrownBy(() -> model.propose(last)).isInstanceOf(IllegalArgumentException.class);
        assertThat(JSON.readTree(requests.get(1)).at("/generationConfig/responseJsonSchema/properties/requests/maxItems").asInt())
                .isZero();
    }

    @Test void failedGenerationProbeSendsNoCaseInformationAndLabelsTimeout() {
        var calls = new AtomicInteger();
        var client = new GeminiClient(request -> {
            calls.incrementAndGet();
            assertThat(request).doesNotContain("20039015", "20048214", "ORA-06502", "LAB_", "79");
            throw new HttpTimeoutException("PRIVATE_DETAIL");
        });
        var model = new InvestigationModel(client, new SyntheticSource("ALPHA"), true);
        var session = model.new Session();
        assertThatThrownBy(() -> session.propose(PLAN)).isInstanceOf(HttpTimeoutException.class);
        assertThat(session.plan().status()).isEqualTo("PREFLIGHT_TIMEOUT");
        assertThat(session.plan().toString()).doesNotContain("PRIVATE_DETAIL");
        assertThat(calls).hasValue(1);
    }

    @Test void codeFormatAloneIsNotPermissionToDisclose() {
        var client = new GeminiClient(request -> { throw new AssertionError("No call allowed"); });
        var model = new InvestigationModel(client, new SyntheticSource("ALPHA"), true);
        var untrusted = new Facts(Operation.OTHER, Set.of("12345678"), Set.of(Signal.OTHER), 1, 0, 0);
        assertThatThrownBy(() -> model.new Session().propose(new ModelInput(untrusted, Set.of(), Map.of(),
                Opinion.NOT_CONSULTED, null, false))).isInstanceOf(IllegalArgumentException.class);
        assertThat(new InvestigationModel(client, connected("TEST"), false).origin()).isEqualTo(Origin.RULE_FALLBACK);
        assertThat(new InvestigationModel(client, new HistoricalSource(JSON), true).origin()).isEqualTo(Origin.RULE_FALLBACK);
    }
}
