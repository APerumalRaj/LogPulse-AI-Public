package io.logpulse;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.*;
import java.util.function.Function;
import logpulse.triage.GeminiTriage;
import logpulse.triage.ResponsesTriage;
import logpulse.triage.Triage;

/**
 * Selectable single-provider model configuration (OFF, GEMINI, OPENAI, GROK).
 * No silent failover, no arbitrary base URLs, no redirects, no tools, no cross-provider credentials.
 */
final class ModelProvider {
    @FunctionalInterface interface Transport {
        String post(String request) throws IOException, InterruptedException;
    }

    private static final URI OPENAI_RESPONSES = URI.create("https://api.openai.com/v1/responses");
    private static final URI GROK_RESPONSES = URI.create("https://api.x.ai/v1/responses");
    private static final int MAX_BYTES = 65_536;
    private static final ObjectMapper STRICT = new ObjectMapper()
            .enable(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY, DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

    private final Triage.Origin origin;
    private final String modelId;
    private final Triage.Model model;

    private ModelProvider(Triage.Origin origin, String modelId, Triage.Model model) {
        this.origin = origin;
        this.modelId = modelId == null ? "NONE" : modelId;
        this.model = model;
    }

    Triage.Origin origin() { return origin; }
    String modelId() { return modelId; }
    Triage.Model model() { return model; }
    boolean enabled() { return origin != Triage.Origin.RULE_FALLBACK && model != null; }
    String cacheTag() { return origin.name() + ":" + modelId; }

    static ModelProvider disabled() {
        return new ModelProvider(Triage.Origin.RULE_FALLBACK, "NONE", null);
    }

    static ModelProvider fromGemini(GeminiClient client, String modelId) {
        if (client == null || !client.enabled()) return disabled();
        return new ModelProvider(client.origin(), modelId == null || modelId.isBlank() ? "gemini" : modelId,
                new GeminiTriage(client::decision));
    }

    static ModelProvider forResponses(Triage.Origin origin, String modelId, Transport transport) {
        if (transport == null || origin == null || origin == Triage.Origin.RULE_FALLBACK) return disabled();
        return new ModelProvider(origin, modelId, new ResponsesTriage(modelId, body -> decodeResponses(transport, body)));
    }

    static ModelProvider configured(Domain.Mode mode, GeminiClient gemini, Function<String, String> settings) {
        if (mode == Domain.Mode.HISTORICAL) return disabled();
        String raw = settings.apply("LP_AI_PROVIDER");
        if (raw == null || raw.isBlank()) {
            // Backward compatibility when LP_AI_PROVIDER is absent.
            return fromGemini(gemini, settings.apply("LP_GEMINI_MODEL"));
        }
        String choice = raw.trim().toUpperCase(Locale.ROOT);
        return switch (choice) {
            case "OFF" -> disabled();
            case "GEMINI" -> {
                // Only use Gemini when explicitly configured; never silently fall over.
                if (gemini != null && gemini.enabled()) yield fromGemini(gemini, settings.apply("LP_GEMINI_MODEL"));
                GeminiClient configured = GeminiClient.configured(mode, settings);
                yield fromGemini(configured, settings.apply("LP_GEMINI_MODEL"));
            }
            case "OPENAI" -> {
                String model = settings.apply("LP_OPENAI_MODEL");
                String key = settings.apply("LP_OPENAI_KEY");
                if (model == null || !model.matches("(?:gpt-[a-zA-Z0-9._-]{1,80}|o[1-9][a-zA-Z0-9._-]{0,80})")
                        || key == null || key.isBlank()) {
                    yield disabled();
                }
                yield forResponses(Triage.Origin.OPENAI, model, bearerTransport(OPENAI_RESPONSES, key));
            }
            case "GROK" -> {
                String model = settings.apply("LP_GROK_MODEL");
                String key = settings.apply("LP_GROK_KEY");
                if (model == null || !model.matches("grok-[a-zA-Z0-9._-]{1,80}")
                        || key == null || key.isBlank()) {
                    yield disabled();
                }
                yield forResponses(Triage.Origin.GROK, model, bearerTransport(GROK_RESPONSES, key));
            }
            default -> disabled(); // Fail closed. No silent provider failover.
        };
    }

    static Map<String, Object> decodeResponses(Transport transport, Map<String, Object> requestBody)
            throws IOException, InterruptedException {
        String response = transport.post(STRICT.writeValueAsString(requestBody));
        if (response == null || response.length() > MAX_BYTES
                || response.getBytes(StandardCharsets.UTF_8).length > MAX_BYTES) {
            throw new IllegalArgumentException("Rejected oversized response");
        }
        // Parse outer envelope with duplicate-key detection.
        JsonNode outerTree = STRICT.readTree(response);
        if (outerTree == null || !outerTree.isObject()) throw new IllegalArgumentException("Rejected response envelope");
        Map<String, Object> outer = STRICT.convertValue(outerTree, new TypeReference<>() {});
        String assistantText = ResponsesTriage.extractOutputText(outer);
        // Parse inner assistant decision JSON with duplicate-key detection.
        JsonNode innerTree = STRICT.readTree(assistantText);
        if (innerTree == null || !innerTree.isObject()) throw new IllegalArgumentException("Rejected assistant JSON");
        return STRICT.convertValue(innerTree, new TypeReference<>() {});
    }

    private static Transport bearerTransport(URI endpoint, String apiKey) {
        HttpClient client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
                .connectTimeout(Duration.ofSeconds(4)).build();
        return body -> {
            HttpRequest request = HttpRequest.newBuilder(endpoint).timeout(Duration.ofSeconds(12))
                    .header("Content-Type", "application/json")
                    .header("Authorization", "Bearer " + apiKey)
                    .POST(HttpRequest.BodyPublishers.ofString(body)).build();
            var call = client.sendAsync(request, info -> new BoundedBody());
            try {
                HttpResponse<byte[]> response = call.get(12, TimeUnit.SECONDS);
                if (response.statusCode() != 200) throw new IOException("Generation unavailable");
                return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(response.body())).toString();
            } catch (TimeoutException e) {
                throw new HttpTimeoutException("Generation timed out");
            } catch (ExecutionException e) {
                if (e.getCause() instanceof HttpTimeoutException) throw new HttpTimeoutException("Generation timed out");
                throw new IOException("Generation unavailable");
            } finally {
                if (!call.isDone()) call.cancel(true);
            }
        };
    }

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
}
