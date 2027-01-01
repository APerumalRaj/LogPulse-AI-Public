package io.logpulse;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

interface IniaAdvisor {
    record Status(String mode, boolean liveConfigured, String endpointHint, List<String> inheritedCapabilities) {}
    record Decision(String mode, String site, String signature, String inheritedRule,
                    String recommendedSeverity, String recommendedRoute, double confidence, String rationale) {}

    Status status();
    Decision check(String site, String signature, String currentSeverity);
}

@Component
class ModularIniaAdvisor implements IniaAdvisor {
    private static final ObjectMapper JSON = new ObjectMapper();

    private static final Map<String, String[]> LOCAL_POLICY_KB = Map.ofEntries(
            Map.entry("FP-210023", new String[]{"INIA-FIN-001", "HIGH", "ANALYST_REVIEW",
                    "Inherited Finance Period lock policy: verify PREMIA open posting period before retry."}),
            Map.entry("FINANCE_BRIDGE_503", new String[]{"INIA-PAY-009", "CRITICAL", "ESCALATE_SUPPORT",
                    "Inherited payload-drop policy: approved policies blocked from reaching Finance API — page Finance & Middleware immediately."}),
            Map.entry("WFLY_DEPLOY_FAILURE", new String[]{"INIA-DEP-014", "CRITICAL", "ESCALATE_SUPPORT",
                    "Inherited service startup policy: WAR deployment failure halts customer uploads — rollback or fix missing bean immediately."}),
            Map.entry("RATING_ENGINE_NPE", new String[]{"INIA-APP-021", "HIGH", "ANALYST_REVIEW",
                    "Inherited Rating Engine policy: inspect RateExecutionDao null rating input and validate tariff inputs."}),
            Map.entry("UT005023_JSON_PAYLOAD", new String[]{"INIA-API-007", "MEDIUM", "ANALYST_REVIEW",
                    "Inherited API validation policy: bulk upload request missing mandatory JSON field ('searchText')."}),
            Map.entry("LMRECIRSS_MONTH_END", new String[]{"INIA-REC-004", "CRITICAL", "ESCALATE_SUPPORT",
                    "Inherited month-end LIC recon policy: non-zero rows in lmrecirss require immediate reconciliation before ledger close."}),
            Map.entry("POLICY_FINANCE_BRIDGE", new String[]{"INIA-REC-008", "CRITICAL", "ESCALATE_SUPPORT",
                    "Inherited bridge recon policy: approved policies with finance_posted='N' require bridge replay."}),
            Map.entry("POOL_EXHAUSTION", new String[]{"INIA-SRV-012", "HIGH", "ANALYST_REVIEW",
                    "Inherited DB pool policy: inspect Hikari/WebLogic active sessions and long-running PL/SQL locks."}),
            Map.entry("VALIDATION_REQUIRED_FIELD", new String[]{"INIA-VAL-002", "LOW", "KEEP_IN_LOG",
                    "Inherited validation policy: regular user input validation — suppress alert, retain in log."})
    );

    private final String liveUrl;
    private final HttpClient http;

    ModularIniaAdvisor(@Value("${LP_INIA_URL:}") String liveUrl) {
        this.liveUrl = liveUrl == null ? "" : liveUrl.trim();
        HttpClient.Builder cb = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3));
        SSLContext winSsl = windowsRootSslContext();
        if (winSsl != null) cb.sslContext(winSsl);
        this.http = cb.build();
    }

    @Override
    public Status status() {
        boolean configured = !liveUrl.isEmpty();
        return new Status(
                configured ? "LIVE_INIA_HTTP_CONFIGURED" : "LOCAL_POLICY_FALLBACK",
                configured,
                configured ? liveUrl : "Local policy fallback active (set LP_INIA_URL to enable live HTTP calls)",
                List.of("Real HTTP POST integration when LP_INIA_URL is set",
                        "Bounded 5s timeout with safe local fallback",
                        "Cross-site rule inheritance (PREMIA + Mada)",
                        "Month-end recon policy verification"));
    }

    @Override
    public Decision check(String site, String signature, String currentSeverity) {
        String normSig = signature == null ? "" : signature.trim().toUpperCase();
        String normSite = (site == null || site.isBlank()) ? "PRIMARY" : site.trim().toUpperCase();
        String fallbackSev = (currentSeverity == null || currentSeverity.isBlank()) ? "MEDIUM" : currentSeverity.toUpperCase();

        if (!liveUrl.isEmpty()) {
            try {
                String body = JSON.writeValueAsString(Map.of(
                        "site", normSite,
                        "signature", normSig,
                        "currentSeverity", fallbackSev));
                HttpRequest req = HttpRequest.newBuilder(URI.create(liveUrl))
                        .timeout(Duration.ofSeconds(5))
                        .header("Content-Type", "application/json; charset=UTF-8")
                        .header("Accept", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
                        .build();
                HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
                if (resp.statusCode() >= 200 && resp.statusCode() < 300) {
                    JsonNode node = JSON.readTree(resp.body());
                    String rule = node.path("inheritedRule").asText("INIA-LIVE-RULE");
                    String sev = node.path("recommendedSeverity").asText(fallbackSev).toUpperCase();
                    String route = node.path("recommendedRoute").asText(defaultRoute(sev)).toUpperCase();
                    double conf = node.path("confidence").asDouble(0.90);
                    String rationale = node.path("rationale").asText("Decision returned by live INIA endpoint.");
                    return new Decision("LIVE_INIA_HTTP", normSite, normSig, rule, sev, route, conf, rationale);
                }
                return localFallback("LIVE_UNREACHABLE_FALLBACK", normSite, normSig, fallbackSev,
                        "Live INIA HTTP " + resp.statusCode() + " — fell back to local policy: ");
            } catch (Exception ex) {
                return localFallback("LIVE_UNREACHABLE_FALLBACK", normSite, normSig, fallbackSev,
                        "Live INIA unreachable (" + ex.getClass().getSimpleName() + ") — fell back to local policy: ");
            }
        }
        return localFallback("LOCAL_POLICY_FALLBACK", normSite, normSig, fallbackSev, "");
    }

    private Decision localFallback(String mode, String normSite, String normSig, String fallbackSev, String prefix) {
        String[] rule = LOCAL_POLICY_KB.get(normSig);
        if (rule != null) {
            return new Decision(mode, normSite, normSig, rule[0], rule[1], rule[2], 0.94, prefix + rule[3]);
        }
        return new Decision(mode, normSite, normSig, "INIA-DEFAULT-000", fallbackSev, defaultRoute(fallbackSev), 0.72,
                prefix + "No site-specific INIA override found; retaining LogPulse local triage policy safely.");
    }

    private static String defaultRoute(String sev) {
        return "CRITICAL".equals(sev) ? "ESCALATE_SUPPORT"
                : "LOW".equals(sev) ? "KEEP_IN_LOG" : "ANALYST_REVIEW";
    }

    private static SSLContext windowsRootSslContext() {
        try {
            KeyStore ks = KeyStore.getInstance("Windows-ROOT");
            ks.load(null, null);
            TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            tmf.init(ks);
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, tmf.getTrustManagers(), null);
            return ctx;
        } catch (Exception ignored) {
            return null;
        }
    }
}
