package io.logpulse;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Path;
import java.time.Duration;
import java.util.stream.StreamSupport;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {"logpulse.mode=SYNTHETIC", "LP_REVIEWER_ALIAS=TEST_ANALYST"})
@DirtiesContext
class InvestigationHttpTest {
    @TestConfiguration
    static class Offline {
        @Bean @Primary LogSource demo() { return new SyntheticSource("TRIAGE"); }
        @Bean @Primary GeminiClient offlineClient() { return new GeminiClient(null); }
    }

    @TempDir static Path directory;
    @LocalServerPort int port;
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();
    private String base, cookie, csrf;
    private JsonNode start;

    @DynamicPropertySource static void state(DynamicPropertyRegistry config) {
        config.add("logpulse.state-dir", () -> directory.toString());
    }

    @BeforeEach void open() throws Exception {
        base = "http://127.0.0.1:" + port;
        start = dashboard("");
    }

    private HttpRequest.Builder request(String path) {
        var builder = HttpRequest.newBuilder(URI.create(base + path)).timeout(Duration.ofSeconds(10));
        if (cookie != null) builder.header("Cookie", cookie);
        return builder;
    }

    private JsonNode dashboard(String params) throws Exception {
        var reply = client.send(request("/api/dashboard" + params).build(), HttpResponse.BodyHandlers.ofString());
        assertThat(reply.statusCode()).isEqualTo(200);
        reply.headers().firstValue("Set-Cookie").ifPresent(v -> cookie = v.split(";")[0]);
        assertThat(reply.body()).doesNotContain("stamp", "sha256", "FICT_", "source_key", "localIncident", "demo:");
        JsonNode data = json.readTree(reply.body());
        csrf = data.required("csrf").asText();
        return data;
    }

    private JsonNode select(long id) throws Exception {
        return dashboard("?incidentId=" + id).required("selected");
    }

    private long id(String operation) {
        return StreamSupport.stream(start.required("markers").spliterator(), false)
                .filter(m -> operation.equals(m.path("operation").asText())).findFirst().orElseThrow().required("id").asLong();
    }

    private int post(String path, String origin, boolean token, String body) throws Exception {
        var builder = request("/api/" + path).header("Origin", origin);
        if (token) builder.header("X-CSRF-TOKEN", csrf);
        builder.POST(body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
        return client.send(builder.build(), HttpResponse.BodyHandlers.discarding()).statusCode();
    }

    private int post(String path) throws Exception { return post(path, base, true, null); }

    private int resolve(long id, JsonNode detail) throws Exception {
        var builder = request("/api/incidents/" + id + "/review/RESOLVED").header("Origin", base)
                .header("X-CSRF-TOKEN", csrf).header("X-Review-Version", detail.required("reviewToken").asText())
                .POST(HttpRequest.BodyPublishers.noBody());
        return client.send(builder.build(), HttpResponse.BodyHandlers.discarding()).statusCode();
    }

    @Test void simulatedCriticalIsVisibleWithNoAdvisersAndNoFalseLiveLabel() throws Exception {
        assertThat(start.at("/scope/mode").asText()).isEqualTo("SYNTHETIC");
        assertThat(start.required("deferred").asBoolean()).isFalse();
        assertThat(start.required("candidates")).hasSize(4);
        assertThat(start.required("incidents")).hasSize(1);
        var selected = start.required("selected");
        assertThat(selected.at("/incident/id").asLong()).isEqualTo(id("LOGIN"));
        assertThat(selected.at("/triage/urgent").asBoolean()).isTrue();
        assertThat(selected.required("notifications")).hasSize(1);
        var result = selected.at("/triage/assessment/result");
        assertThat(result.path("origin").asText()).isEqualTo("RULE_FALLBACK");
        assertThat(result.path("severity").asText()).isEqualTo("CRITICAL");
        assertThat(result.path("inaia").asText()).isEqualTo("NOT_CONSULTED");
        assertThat(result.path("route").asText()).isEqualTo("ALERT_CANDIDATE");
        assertThat(result.at("/drafts/email").asText()).contains("Simulated case", "UNSENT", "Critical");
        assertThat(result.at("/drafts/jira").asText()).contains("UNSUBMITTED", "Acceptance:");
        assertThat(result.at("/drafts/rca").asText()).contains("Underlying cause unconfirmed");
        assertThat(post("check")).isEqualTo(204);
        assertThat(select(id("LOGIN")).required("notifications")).hasSize(1);
    }

    @Test void supportedValidationStaysOutOfOutboxAndCandidateCannotUsePremiumExplanation() throws Exception {
        long id = id("POLICY_APPROVAL");
        JsonNode detail = select(id);
        assertThat(detail.required("brief").isNull()).isTrue();
        assertThat(detail.at("/triage/assessment/result/verdict").asText()).isEqualTo("EXPECTED_VALIDATION");
        assertThat(detail.at("/triage/assessment/result/route").asText()).isEqualTo("KEEP_IN_LOG");
        assertThat(detail.required("notifications")).isEmpty();
        assertThat(detail.at("/preview/suppression").asText()).contains("Log-only");
        assertThat(post("incidents/" + id + "/explain")).isEqualTo(409);
        assertThat(post("triage/" + id + "/1/1/inaia/NOT_CONSULTED/NONE")).isEqualTo(204);
        assertThat(select(id).required("notifications")).isEmpty();
        assertThat(post("triage/" + id + "/1/2/inaia/NOT_CONSULTED/NONE")).isEqualTo(409);
    }

    @Test void manualOpinionUnavailableCheckAndEditAreImmutableAndShareOnePreview() throws Exception {
        long id = id("PREMIUM_ALLOCATION");
        String path = "triage/" + id + "/1/";
        var first = select(id);
        assertThat(first.at("/triage/assessment/question").asText()).contains("3", "41", "20039015")
                .doesNotContain("LAB_", "Gemini", "premium details not found", "PRIVATE");
        assertThat(post(path + "1/inaia/AGREES/NONE")).isEqualTo(204);
        assertThat(resolve(id, first)).isEqualTo(409);
        assertThat(post(path + "1/inaia/DISAGREES/NONE")).isEqualTo(409);
        var reviewed = select(id).at("/triage/assessment");
        assertThat(reviewed.path("reviewer").asText()).isEqualTo("TEST_ANALYST");
        assertThat(reviewed.path("reviewedAt").asText()).isNotBlank();
        assertThat(reviewed.at("/result/level").asInt()).isEqualTo(2);
        assertThat(post(path + "2/inaia/NEEDS_DATA/PACKAGE_RULE")).isEqualTo(204);
        assertThat(select(id).at("/triage/assessment/result/findings/PACKAGE_RULE").asText()).isEqualTo("CHECK_UNAVAILABLE");
        assertThat(post(path + "3/inaia/NEEDS_DATA/MANUAL")).isEqualTo(204);
        assertThat(post(path + "4/draft/EMAIL/CHECK_TIMING")).isEqualTo(204);
        var edited = select(id);
        assertThat(edited.at("/triage/assessment/result/drafts/email").asText()).contains("Analyst note:", "manual investigation item");
        assertThat(edited.at("/preview/body").asText()).contains("Analyst note:");
        assertThat(edited.at("/triage/history")).hasSize(5);
        assertThat(edited.required("notifications")).hasSize(1);
        assertThat(edited.at("/notifications/0/state").asText()).isEqualTo("DRAFTED");
        JsonNode earlier = dashboard("?incidentId=" + id + "&revision=1&version=2").required("selected");
        assertThat(earlier.at("/triage/archived").asBoolean()).isTrue();
        assertThat(earlier.at("/triage/writable").asBoolean()).isFalse();
        assertThat(earlier.at("/triage/assessment/result/inaia").asText()).isEqualTo("AGREES");
        assertThat(earlier.at("/triage/assessment/result/drafts/email").asText()).doesNotContain("Analyst note:");
        assertThat(earlier.at("/preview/body").asText()).contains("Analyst note:");
        assertThat(post(path + "5/draft/JIRA/REPRODUCE")).isEqualTo(204);
        assertThat(post(path + "6/draft/RCA/IMPACT_REVIEW")).isEqualTo(204);
        assertThat(select(id).at("/triage/assessment/result/drafts/rca").asText()).contains("Analyst note:");
    }

    @Test void strictSameOriginEnumOnlyMutationsNoTicketOrMailRoutes() throws Exception {
        long id = id("OTHER");
        String path = "triage/" + id + "/1/1/";
        String action = path + "inaia/AGREES/NONE";
        assertThat(post(action, base, false, null)).isEqualTo(403);
        assertThat(post(action, "https://example.invalid", true, null)).isEqualTo(403);
        assertThat(post(action, base, true, "{\"finding\":\"APPLICATION_OUTAGE_CONFIRMED\"}")).isEqualTo(400);
        assertThat(post(action + "?note=forbidden")).isEqualTo(400);
        assertThat(post(path + "inaia/NEEDS_DATA/UNREVIEWED_SQL")).isEqualTo(400);
        assertThat(post(path + "inaia/AGREES/SERVICE_HEALTH")).isEqualTo(400);
        assertThat(post(path + "inaia/NEEDS_DATA/NONE")).isEqualTo(400);
        assertThat(post(path + "draft/EMAIL/INJECTED")).isEqualTo(400);
        assertThat(post(path + "investigate")).isEqualTo(409);
        assertThat(post("triage/999999/1/1/inaia/AGREES/NONE")).isEqualTo(404);
        assertThat(post(path + "send")).isIn(403, 404);
        assertThat(post(path + "jira/submit")).isIn(403, 404);
        assertThat(select(id).at("/triage/history")).hasSize(1);
        assertThat(select(id).required("notifications")).isEmpty();
    }

    @Test void separateEvidenceActionRequiresCsrfSameOriginCurrentVersionAndApprovedCheck() throws Exception {
        long id = id("OTHER");
        String path = "triage/" + id + "/1/1/evidence";
        assertThat(select(id).at("/triage/canCheckEvidence").asBoolean()).isFalse();
        assertThat(post(path, base, false, null)).isEqualTo(403);
        assertThat(post(path, "https://example.invalid", true, null)).isEqualTo(403);
        assertThat(post(path, base, true, "not a check")).isEqualTo(400);
        assertThat(post("triage/" + id + "/1/0/evidence")).isEqualTo(409);
        assertThat(post(path)).isEqualTo(409);
        assertThat(select(id).at("/triage/history")).hasSize(1);
    }

    @Test void noFinancialDispatchOrScriptRouteEvenWithAuthenticatedLocalRequest() throws Exception {
        for (var action : new String[]{"case/GL01/once", "runner/GL01", "monitor/execute", "monitor/sql", "monitor/post"})
            assertThat(post(action)).isIn(403, 404);
        assertThat(post("monitor/connect", base, true, "not a profile")).isEqualTo(400);
        assertThat(post("monitor/connect")).isEqualTo(409);
        assertThat(post("check")).isEqualTo(204);
        assertThat(dashboard("").at("/poll/added").asInt()).isZero();
    }

    @Test void resolvedCandidateKeepsItsReviewAndRejectsFurtherMutation() throws Exception {
        long id = id("DOCUMENT_PRINT");
        var displayed = select(id);
        assertThat(displayed.at("/triage/assessment/result/severity").asText()).isEqualTo("HIGH");
        assertThat(resolve(id, displayed)).isEqualTo(204);
        assertThat(post("triage/" + id + "/1/1/inaia/AGREES/NONE")).isEqualTo(409);
        assertThat(post("check")).isEqualTo(204);
        var closed = select(id);
        assertThat(closed.at("/incident/status").asText()).isEqualTo("RESOLVED");
        assertThat(closed.at("/triage/writable").asBoolean()).isFalse();
        assertThat(closed.at("/triage/history")).hasSize(1);
    }
}
