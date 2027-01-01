package io.logpulse;

import static io.logpulse.SupportBrief.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.ConnectException;
import java.net.URI;
import java.net.UnknownHostException;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.*;
import java.util.function.Function;
import javax.net.ssl.SSLException;
import logpulse.triage.Triage;

final class GeminiClient {
    @FunctionalInterface interface Transport {
        String post(String request) throws IOException, InterruptedException;
    }

    record CallTelemetry(Integer httpStatus, int requestBytes, Integer retryAfterSeconds) {}

    static final class Rejected extends Exception {
        private final String reason;
        Rejected() { this("UNKNOWN_REJECTION"); }
        Rejected(String reason) {
            super(reason);
            this.reason = reason == null ? "UNKNOWN_REJECTION" : reason;
        }
        String reason() { return reason; }
    }

    static final class ProviderFailure extends IOException {
        private final String status;
        private final int httpStatus;
        private final Integer retryAfterSeconds;

        ProviderFailure(String status) { this(status, 0, null); }
        ProviderFailure(String status, int httpStatus) { this(status, httpStatus, null); }
        ProviderFailure(String status, int httpStatus, Integer retryAfterSeconds) {
            super(status);
            this.status = status;
            this.httpStatus = httpStatus;
            this.retryAfterSeconds = retryAfterSeconds;
        }
        String status() { return status; }
        int httpStatus() { return httpStatus; }
        Integer retryAfterSeconds() { return retryAfterSeconds; }
        boolean isTransientFinal5xx() {
            return httpStatus == 500 || httpStatus == 502 || httpStatus == 503 || httpStatus == 504;
        }
    }

    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY, DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    private static final Set<String> ALLOWED_PART_KEYS = Set.of("text", "thought", "thoughtSignature");
    private static final int MAX_BYTES = 262_144;
    private static final int TIMEOUT_SECONDS = 45;
    private static final ThreadLocal<CallTelemetry> LAST_TELEMETRY = new ThreadLocal<>();

    private final Transport transport;
    private final Triage.Origin origin;

    GeminiClient(Transport transport) { this(transport, Triage.Origin.TEST_DOUBLE); }

    private GeminiClient(Transport transport, Triage.Origin origin) {
        this.transport = transport;
        this.origin = transport == null ? Triage.Origin.RULE_FALLBACK : origin;
    }

    Triage.Origin origin() { return origin; }

    static void clearLastTelemetry() { LAST_TELEMETRY.remove(); }
    static CallTelemetry lastTelemetry() { return LAST_TELEMETRY.get(); }
    static Integer lastHttpStatus() {
        CallTelemetry t = LAST_TELEMETRY.get();
        return t == null ? null : t.httpStatus();
    }

    static Integer parseRetryAfter(String header) {
        if (header == null) return null;
        String trimmed = header.trim();
        if (!trimmed.matches("[0-9]{1,3}")) return null;
        int sec = Integer.parseInt(trimmed);
        return Math.min(sec, 30);
    }

    static GeminiClient configured(Domain.Mode mode, Function<String, String> settings) {
        return configured(mode, settings, null);
    }

    static GeminiClient configured(Domain.Mode mode, Function<String, String> settings, LiveConsentGuard consentGuard) {
        if (mode == Domain.Mode.HISTORICAL || !Boolean.parseBoolean(settings.apply("LP_GEMINI_ENABLED"))) {
            return new GeminiClient(null);
        }
        String model = settings.apply("LP_GEMINI_MODEL");
        String key = settings.apply("LP_GEMINI_KEY");
        if (model == null || !model.matches("gemini-[a-zA-Z0-9._-]{1,80}") || key == null || key.isBlank()) {
            return new GeminiClient(null);
        }
        URI endpoint = URI.create("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent");
        HttpClient client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
                .connectTimeout(Duration.ofSeconds(10)).build();
        return new GeminiClient(body -> {
            int reqBytes = body == null ? 0 : body.getBytes(StandardCharsets.UTF_8).length;
            LAST_TELEMETRY.set(new CallTelemetry(null, reqBytes, null));
            if (consentGuard != null) consentGuard.consumeProviderCall();
            HttpRequest request = HttpRequest.newBuilder(endpoint).timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                    .header("Content-Type", "application/json").header("x-goog-api-key", key)
                    .POST(HttpRequest.BodyPublishers.ofString(body)).build();
            var call = client.sendAsync(request, info -> new BoundedBody());
            try {
                HttpResponse<byte[]> response = call.get(TIMEOUT_SECONDS, TimeUnit.SECONDS);
                int code = response.statusCode();
                Integer retryAfter = parseRetryAfter(response.headers().firstValue("Retry-After").orElse(null));
                LAST_TELEMETRY.set(new CallTelemetry(code, reqBytes, retryAfter));
                if (code != 200) throw classifyHttpStatus(code, retryAfter);
                return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(response.body())).toString();
            } catch (TimeoutException e) {
                throw new HttpTimeoutException("Generation timed out");
            } catch (ExecutionException e) {
                Throwable cause = e.getCause();
                if (cause instanceof HttpTimeoutException) throw new HttpTimeoutException("Generation timed out");
                if (isNetworkError(cause)) throw new ProviderFailure("NETWORK_ERROR");
                throw new IOException("Generation unavailable");
            } finally {
                if (!call.isDone()) call.cancel(true);
            }
        }, Triage.Origin.GEMINI);
    }

    static ProviderFailure classifyHttpStatus(int statusCode) {
        return classifyHttpStatus(statusCode, null);
    }

    static ProviderFailure classifyHttpStatus(int statusCode, Integer retryAfterSeconds) {
        return switch (statusCode) {
            case 429 -> new ProviderFailure("QUOTA_EXCEEDED", statusCode, retryAfterSeconds);
            case 401, 403 -> new ProviderFailure("API_PERMISSION", statusCode, null);
            case 404 -> new ProviderFailure("UNSUPPORTED_MODEL", statusCode, null);
            case 400 -> new ProviderFailure("SCHEMA_REJECTED", statusCode, null);
            default -> new ProviderFailure("UNAVAILABLE", statusCode, retryAfterSeconds);
        };
    }

    private static boolean isNetworkError(Throwable t) {
        for (int i = 0; t != null && i < 8; i++, t = t.getCause()) {
            if (t instanceof ConnectException || t instanceof UnknownHostException || t instanceof SSLException) return true;
        }
        return false;
    }

    // Bound the network subscription itself, including chunked responses without Content-Length.
    private static final class BoundedBody implements HttpResponse.BodySubscriber<byte[]> {
        private final HttpResponse.BodySubscriber<byte[]> delegate = HttpResponse.BodySubscribers.ofByteArray();
        private Flow.Subscription subscription;
        private int remaining = MAX_BYTES;

        public CompletionStage<byte[]> getBody() { return delegate.getBody(); }
        public void onSubscribe(Flow.Subscription incoming) {
            subscription = incoming;
            delegate.onSubscribe(incoming);
        }
        public void onNext(List<ByteBuffer> buffers) {
            for (ByteBuffer buffer : buffers) {
                if (buffer.remaining() > remaining) {
                    subscription.cancel();
                    delegate.onError(new IOException("Response limit exceeded"));
                    return;
                }
                remaining -= buffer.remaining();
            }
            delegate.onNext(buffers);
        }
        public void onError(Throwable error) { delegate.onError(error); }
        public void onComplete() { delegate.onComplete(); }
    }

    boolean enabled() { return transport != null; }

    Content generate(Facts facts) throws IOException, InterruptedException, Rejected {
        if (!enabled()) throw new IOException("Provider disabled");
        Map<String, List<String>> allowed = choices(facts.level());
        var fields = new LinkedHashMap<String, Object>();
        allowed.forEach((name, values) -> fields.put(name, Map.of("type", "STRING", "enum", values)));
        String request = JSON.writeValueAsString(Map.of(
                "systemInstruction", Map.of("parts", List.of(Map.of("text",
                        "Draft a support explanation from the supplied facts. Choose one permitted phrase per field. "
                        + "Separate observations from the likely condition and pick one next check. "
                        + "Level 3 concerns one linked case only. Do not infer an underlying cause."))),
                "contents", List.of(Map.of("role", "user", "parts", List.of(
                        Map.of("text", JSON.writeValueAsString(facts.allowedInput()))))),
                "generationConfig", Map.of("responseMimeType", "application/json", "maxOutputTokens", 4096,
                        "responseSchema", Map.of("type", "OBJECT", "properties", fields, "required", fields.keySet()))));
        JsonNode answer = candidate(request);
        if (answer.size() != allowed.size()) throw new Rejected("INVALID_PROPOSAL_SHAPE");
        for (var entry : allowed.entrySet()) {
            JsonNode field = answer.path(entry.getKey());
            if (!field.isTextual() || !entry.getValue().contains(field.textValue())) throw new Rejected("INVALID_ENUM_VALUE");
        }
        return new Content(answer.get("summary").textValue(), answer.get("hypothesis").textValue(),
                answer.get("missing_evidence").textValue(), answer.get("suggested_check").textValue());
    }

    java.util.Optional<Map<String, Object>> triageServerLogSnippet(String site, String signature, String maskedSample, int count) {
        if (!enabled()) return java.util.Optional.empty();
        try {
            Map<String, Object> body = Map.of(
                    "contents", List.of(Map.of("parts", List.of(Map.of("text",
                            "Classify this sanitized insurance server log error as strict JSON with keys "
                            + "classification, severity (LOW|MEDIUM|HIGH|CRITICAL), route (KEEP_IN_LOG|ANALYST_REVIEW|ESCALATE_SUPPORT), "
                            + "rcaSummary (<=180 chars), recommendedAction (<=180 chars).\n"
                            + "Site: " + site + " | Signature: " + signature + " | Count: " + count + "\nSample: " + maskedSample)))),
                    "generationConfig", Map.of("responseMimeType", "application/json", "temperature", 0.0));
            return java.util.Optional.of(decision(body));
        } catch (Exception ignored) {
            return java.util.Optional.empty();
        }
    }

    Map<String, Object> decision(Map<String, Object> body) throws IOException, InterruptedException, Rejected {
        return JSON.convertValue(candidate(JSON.writeValueAsString(body)), new TypeReference<>() {});
    }

    private JsonNode candidate(String request) throws IOException, InterruptedException, Rejected {
        if (!enabled()) throw new IOException("Provider disabled");
        int reqBytes = request == null ? 0 : request.getBytes(StandardCharsets.UTF_8).length;
        LAST_TELEMETRY.set(new CallTelemetry(null, reqBytes, null));
        String response = transport.post(request);
        if (LAST_TELEMETRY.get() == null) {
            LAST_TELEMETRY.set(new CallTelemetry(null, reqBytes, null));
        }
        if (response == null || response.length() > MAX_BYTES || response.getBytes(StandardCharsets.UTF_8).length > MAX_BYTES)
            throw new Rejected("RESPONSE_TOO_LARGE");
        try {
            JsonNode root = JSON.readTree(response);
            JsonNode candidates = root.path("candidates");
            if (!candidates.isArray() || candidates.size() != 1) throw new Rejected("CANDIDATE_COUNT");
            JsonNode candidate = candidates.path(0);
            String finish = candidate.path("finishReason").asText("");
            if (!"STOP".equals(finish)) {
                String reason = "MAX_TOKENS".equals(finish) ? "FINISH_REASON_MAX_TOKENS"
                        : "SAFETY".equals(finish) ? "FINISH_REASON_SAFETY" : "FINISH_REASON_OTHER";
                throw new Rejected(reason);
            }
            JsonNode parts = candidate.path("content").path("parts");
            if (!parts.isArray() || parts.isEmpty()) throw new Rejected("MISSING_PARTS");
            List<JsonNode> outputParts = new ArrayList<>();
            for (JsonNode part : parts) {
                if (!part.isObject()) throw new Rejected("MALFORMED_ENVELOPE");
                if (part.path("thought").isBoolean() && part.path("thought").asBoolean()) {
                    continue;
                }
                outputParts.add(part);
            }
            if (outputParts.isEmpty()) throw new Rejected("NO_OUTPUT_PART");
            if (outputParts.size() != 1) throw new Rejected("MULTIPLE_OUTPUT_PARTS");
            JsonNode outputPart = outputParts.get(0);
            var keys = outputPart.fieldNames();
            while (keys.hasNext()) {
                if (!ALLOWED_PART_KEYS.contains(keys.next())) throw new Rejected("NON_TEXT_PART_KEY");
            }
            if (!outputPart.path("text").isTextual()) throw new Rejected("MISSING_TEXT_FIELD");
            JsonNode answer = JSON.readTree(outputPart.path("text").textValue());
            if (answer == null || !answer.isObject()) throw new Rejected("NON_OBJECT_JSON");
            return answer;
        } catch (Rejected rejected) {
            throw rejected;
        } catch (IOException malformed) {
            throw new Rejected("MALFORMED_ENVELOPE");
        }
    }
}
