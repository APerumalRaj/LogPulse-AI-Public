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
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = "logpulse.mode=HISTORICAL")
@DirtiesContext
class DashboardTest {
    @TempDir static Path state;
    @LocalServerPort int port;
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();
    private String session;
    private String csrf;
    private String reviewToken;

    @DynamicPropertySource
    static void localState(DynamicPropertyRegistry registry) {
        registry.add("logpulse.state-dir", () -> state.toString());
    }

    private String origin() { return "http://127.0.0.1:" + port; }

    private HttpResponse<String> get(String path) throws Exception {
        var request = HttpRequest.newBuilder(URI.create(origin() + path)).timeout(Duration.ofSeconds(10));
        if (session != null) request.header("Cookie", session);
        return client.send(request.build(), HttpResponse.BodyHandlers.ofString());
    }

    private JsonNode dashboard() throws Exception {
        var response = get("/api/dashboard");
        assertThat(response.statusCode()).isEqualTo(200);
        response.headers().firstValue("Set-Cookie").ifPresent(value -> session = value.split(";")[0]);
        var data = json.readTree(response.body());
        csrf = data.required("csrf").asText();
        return data;
    }

    private int post(String path, String origin, boolean token) throws Exception {
        var request = HttpRequest.newBuilder(URI.create(origin() + "/api/" + path)).timeout(Duration.ofSeconds(10))
                .header("Cookie", session).header("Origin", origin).POST(HttpRequest.BodyPublishers.noBody());
        if (token) request.header("X-CSRF-TOKEN", csrf);
        if (reviewToken != null && path.contains("/review/")) request.header("X-Review-Version", reviewToken);
        return client.send(request.build(), HttpResponse.BodyHandlers.discarding()).statusCode();
    }

    @Test
    void entryPointAndSameOriginResourcesAreServed() throws Exception {
        var page = get("/");
        assertThat(page.statusCode()).isEqualTo(200);
        assertThat(page.headers().firstValue("Content-Security-Policy").orElseThrow()).contains("default-src 'self'");
        assertThat(page.body()).contains("Incident review", "Check now", "Support brief", "Masked email preview");
        var script = get("/app.js");
        assertThat(script.statusCode()).isEqualTo(200);
        assertThat(script.body()).doesNotContain("innerHTML", "LP_GEMINI_KEY", "generativelanguage");
        var references = Pattern.compile("\\$\\('([A-Za-z]+)'\\)").matcher(script.body());
        while (references.find()) assertThat(page.body()).contains("id=\"" + references.group(1) + "\"");
        assertThat(get("/app.css").statusCode()).isEqualTo(200);
        assertThat(get("/pulse.svg").statusCode()).isEqualTo(200);
        assertThat(get("/h2-console/").statusCode()).isNotEqualTo(200);
        assertThat(get("/fixtures/premia_window.json").statusCode()).isNotEqualTo(200);
    }

    @Test
    void reviewJourneyRequiresSessionCsrfAndSameOrigin() throws Exception {
        JsonNode data = dashboard();
        assertThat(data.at("/scope/mode").asText()).isEqualTo("HISTORICAL");
        assertThat(data.at("/poll/quality").asText()).isEqualTo("COMPLETE");
        assertThat(data.at("/selected/brief/origin").asText()).isEqualTo("Rule");
        assertThat(data.at("/selected/evidence/level").asInt()).isEqualTo(2);
        assertThat(data.at("/selected/notifications/0/state").asText()).isEqualTo("DRAFTED");
        assertThat(data.at("/selected/preview/suppression").asText()).contains("never sends");
        long id = data.at("/selected/incident/id").asLong();
        String route = "incidents/" + id + "/";
        var matches = get("/api/events?incidentId=" + id);
        assertThat(json.readTree(matches.body()).required("rows").size()).isEqualTo(5);
        assertThat(matches.body()).doesNotContain("sheet:", "fingerprint", "package_location", "source_key");
        assertThat(json.readTree(get("/api/events").body()).required("rows").size()).isEqualTo(3);
        assertThat(get("/api/events?offset=-1").statusCode()).isEqualTo(400);
        assertThat(post("check", origin(), false)).isEqualTo(403);
        assertThat(post("check", "https://example.invalid", true)).isEqualTo(403);
        assertThat(post("check?recipient=forbidden", origin(), true)).isEqualTo(400);
        assertThat(post(route + "explain", origin(), true)).isEqualTo(409);
        assertThat(post(route + "review/INVALID", origin(), true)).isEqualTo(400);
        assertThat(post(route + "review/ACKNOWLEDGED", origin(), true)).isEqualTo(409);
        reviewToken = data.at("/selected/reviewToken").asText();
        assertThat(post(route + "review/ACKNOWLEDGED", origin(), true)).isEqualTo(204);
        assertThat(post(route + "review/RESOLVED", origin(), true)).isEqualTo(409);
        reviewToken = dashboard().at("/selected/reviewToken").asText();
        assertThat(post(route + "review/RESOLVED", origin(), true)).isEqualTo(204);
        assertThat(post(route + "review/OPEN", origin(), true)).isEqualTo(409);
        assertThat(post("check", origin(), true)).isEqualTo(204);
        JsonNode after = dashboard();
        assertThat(after.at("/poll/trigger").asText()).isEqualTo("MANUAL");
        assertThat(after.at("/poll/added").asInt()).isZero();
        assertThat(after.at("/selected/incident/status").asText()).isEqualTo("RESOLVED");
        assertThat(after.at("/selected/history").size()).isEqualTo(3);
        assertThat(after.at("/selected/notifications").size()).isEqualTo(1);
    }
}
