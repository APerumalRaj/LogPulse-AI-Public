package io.logpulse;

import static io.logpulse.Domain.*;
import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.http.HttpTimeoutException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class GeminiTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String BINDING = "1:1:TEST";
    private TestStore db;
    private Incident incident;

    @BeforeEach void setUp(@TempDir Path state) {
        db = new TestStore(state);
        var source = new SyntheticSource("ALPHA");
        db.collector(source).run(null);
        incident = db.query.incidents(source.scope()).get(0);
    }
    @AfterEach void close() { db.close(); }

    private ExplanationService with(GeminiClient.Transport doubleTransport) {
        return new ExplanationService(new GeminiClient(doubleTransport), db.jdbc, db.clock);
    }

    static String response(String substitutedSummary) throws IOException {
        var content = JSON.createObjectNode();
        SupportBrief.choices(2).forEach((key, values) -> content.put(key, values.get(1)));
        if (substitutedSummary != null) content.put("summary", substitutedSummary);
        return JSON.writeValueAsString(Map.of("candidates", List.of(Map.of(
                "finishReason", "STOP", "content", Map.of("parts", List.of(Map.of("text", content.toString())))))));
    }

    @Test
    void syntheticGenerationPrecedesTheFirstAllowlistedBriefOnly() throws Exception {
        List<JsonNode> requests = new ArrayList<>();
        var service = with(request -> {
            assertThat(request).doesNotContain("LAB_", "FICT_", "PREMIA_ERROR_LOG", "ORA-", "SQL", "20039015",
                    "20048214", "http", "Ignore previous instructions", "premium details not found");
            var payload = JSON.readTree(request);
            assertThat(payload.path("generationConfig").path("responseMimeType").asText()).isEqualTo("application/json");
            requests.add(JSON.readTree(payload.at("/contents/0/parts/0/text").asText()));
            return response(null);
        });
        assertThat(service.current(incident, 2, BINDING).origin()).isEqualTo("Rule");
        assertThat(requests).isEmpty();
        SupportBrief brief = service.explain(incident, 2, BINDING, Runnable::run);
        assertThat(brief.origin()).isEqualTo("Simulated model");
        assertThat(brief.content().suggestedCheck()).isEqualTo(Check.COUNTS.text);
        assertThat(brief.latencyMs()).isNotNegative();
        assertThat(requests).hasSize(2);
        assertThat(requests.get(0).at("/observations/events").asInt()).isEqualTo(2);
        assertThat(requests.get(1).at("/observations/events").asInt()).isEqualTo(3);
        assertThat(requests.get(1).at("/observations/reference_labels").asInt()).isEqualTo(2);
        assertThat(requests.get(1).size()).isEqualTo(6);
        assertThat(service.current(incident, 2, BINDING)).isEqualTo(brief);
        assertThat(service.current(incident, 3, BINDING).origin()).isEqualTo("Rule");
        service.explain(incident, 2, BINDING, Runnable::run);
        assertThat(requests).hasSize(3);
        assertThat(db.jdbc.queryForObject("SELECT COUNT(*) FROM lp_generation WHERE preflight AND summary IS NULL",
                Integer.class)).isEqualTo(1);
    }

    @Test void cachedExplanationUsesRecordedProvenanceAndNeverClaimsLegacyResultsWereLive() {
        var service = with(request -> response(null));
        service.explain(incident, 2, BINDING, Runnable::run);
        assertThat(service.current(incident, 2, BINDING).origin()).isEqualTo("Simulated model");
        db.jdbc.update("UPDATE lp_generation SET provider_origin=NULL");
        assertThat(service.current(incident, 2, BINDING).origin()).isEqualTo("Origin unverified");
    }

    @Test void changedRuleRevisionOrLegacyBindingCannotReuseAnOtherwiseIdenticalExplanation() {
        var service = with(request -> response(null));
        service.explain(incident, 2, BINDING, Runnable::run);
        for (String changed : List.of("2:1:TEST", "1:2:TEST", "1:1:NEW"))
            assertThat(service.current(incident, 2, changed).origin()).isEqualTo("Rule");
        db.jdbc.update("UPDATE lp_generation SET evidence_binding=NULL");
        assertThat(service.current(incident, 2, BINDING).origin()).isEqualTo("Rule");
    }

    @ParameterizedTest
    @ValueSource(strings = {"Fix: UPDATE details SET status='OK'", "35 customers impacted", "Severity critical",
            "Root cause verified", "<script>alert(0)</script>", "The site is offline"})
    void fabricatedOrUnsafeContentIsRejectedAfterPreflight(String claim) {
        AtomicInteger calls = new AtomicInteger();
        var service = with(request -> response(calls.getAndIncrement() == 0 ? null : claim));
        var brief = service.explain(incident, 2, BINDING, Runnable::run);
        assertThat(brief.origin()).isEqualTo("Rule");
        assertThat(brief.outcome()).isEqualTo("REJECTED");
        assertThat(brief.content().suggestedCheck()).isEqualTo(incident.nextCheck().text);
        assertThat(brief.toString()).doesNotContain(claim);
        assertThat(db.jdbc.queryForObject("SELECT COUNT(summary) FROM lp_generation", Integer.class)).isZero();
    }

    @Test
    void badPreflightSendsNoIncidentFactsAndTimeoutNeverRetainsExceptionText() {
        AtomicInteger requests = new AtomicInteger();
        var malformed = with(request -> {
            requests.incrementAndGet();
            return "{\"models\":[]}";
        });
        assertThat(malformed.explain(incident, 2, BINDING, Runnable::run).outcome()).isEqualTo("PREFLIGHT_REJECTED");
        assertThat(requests).hasValue(1);
        var timeout = with(request -> {
            if (requests.incrementAndGet() == 2) return response(null);
            throw new HttpTimeoutException("private marker");
        });
        var result = timeout.explain(incident, 2, BINDING, Runnable::run);
        assertThat(result.outcome()).isEqualTo("TIMEOUT");
        assertThat(result.origin()).isEqualTo("Rule");
        assertThat(result.toString()).doesNotContain("private marker");
        var error = with(request -> { throw new IOException("private marker"); });
        assertThat(error.explain(incident, 2, BINDING, Runnable::run).outcome()).isEqualTo("PREFLIGHT_UNAVAILABLE");
    }

    @Test
    void disabledOrHistoricalModeNeverCallsOut() {
        assertThat(GeminiClient.configured(Mode.HISTORICAL, k -> { throw new AssertionError(); }).enabled()).isFalse();
        assertThat(GeminiClient.configured(Mode.CONNECTED, k -> null).enabled()).isFalse();
        assertThat(with(null).explain(incident, 2, BINDING, Runnable::run).outcome()).isEqualTo("DISABLED");
        assertThat(db.jdbc.queryForObject("SELECT COUNT(*) FROM lp_generation", Integer.class)).isZero();
    }
}
