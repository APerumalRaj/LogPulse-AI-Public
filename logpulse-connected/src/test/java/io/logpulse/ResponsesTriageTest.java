package io.logpulse;

import static logpulse.triage.Triage.*;
import static org.junit.jupiter.api.Assertions.*;

import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import logpulse.triage.ResponsesTriage;
import org.junit.jupiter.api.Test;

class ResponsesTriageTest {
    private static String envelope(String innerJson) {
        String escaped = innerJson.replace("\\", "\\\\").replace("\"", "\\\"");
        return "{\"status\":\"completed\",\"error\":null,\"incomplete_details\":null,\"output\":["
                + "{\"type\":\"reasoning\",\"summary\":[]},"
                + "{\"type\":\"message\",\"role\":\"assistant\",\"status\":\"completed\","
                + "\"content\":[{\"type\":\"output_text\",\"text\":\"" + escaped + "\"}]}]}";
    }

    private static final String VALID_PLAN = "{\"verdict\":\"GENUINE_ISSUE\",\"category\":\"FINANCE_CONTROL\","
            + "\"severity\":\"HIGH\",\"hypothesis\":\"REPORTED_TOTALS_DIFFER\","
            + "\"nextCheck\":\"RECONCILE_FINANCE_GROUPS\",\"requests\":[\"GL_PACKAGE_RULE\",\"FINANCE_RECONCILIATION\"]}";

    private static final String VALID_FINAL = "{\"verdict\":\"GENUINE_ISSUE\",\"category\":\"FINANCE_CONTROL\","
            + "\"severity\":\"HIGH\",\"hypothesis\":\"REPORTED_TOTALS_DIFFER\","
            + "\"nextCheck\":\"RECONCILE_FINANCE_GROUPS\",\"requests\":[]}";

    private static final String VALID_PREFLIGHT = "{\"verdict\":\"EXPECTED_VALIDATION\",\"category\":\"BUSINESS_VALIDATION\","
            + "\"severity\":\"LOW\",\"hypothesis\":\"INPUT_RULE\","
            + "\"nextCheck\":\"VERIFY_INPUT_AND_AUTHORITY\",\"requests\":[]}";

    @Test
    void requestShapeEnforcesStoreFalseStrictSchemaAndSixFields() {
        var facts = new Facts(Operation.FINANCIAL_POSTING, Set.of("ORA-20001", "01-30000064", "FP-210023"),
                Set.of(Signal.FINANCE_HEADER_FAILED, Signal.DEBIT_CREDIT_MESSAGE), 2, 0, 15);
        var req = ResponsesTriage.request("gpt-5-mini",
                new ModelInput(facts, Set.of(Check.GL_PACKAGE_RULE, Check.FINANCE_RECONCILIATION),
                        Map.of(), Opinion.NOT_CONSULTED, null, false));
        assertEquals("gpt-5-mini", req.get("model"));
        assertEquals(Boolean.FALSE, req.get("store"));
        assertEquals(1200, req.get("max_output_tokens"));
        assertTrue(req.get("text") instanceof Map<?, ?>);
        @SuppressWarnings("unchecked")
        var format = (Map<String, Object>) ((Map<String, Object>) req.get("text")).get("format");
        assertEquals("json_schema", format.get("type"));
        assertEquals(Boolean.TRUE, format.get("strict"));
        @SuppressWarnings("unchecked")
        var schema = (Map<String, Object>) format.get("schema");
        assertEquals(Boolean.FALSE, schema.get("additionalProperties"));
        @SuppressWarnings("unchecked")
        var props = (Map<String, Object>) schema.get("properties");
        assertEquals(Set.of("verdict", "category", "severity", "hypothesis", "nextCheck", "requests"), props.keySet());
    }

    @Test
    void openAiAndGrokPlanFinalAndOffComparisonOnIdenticalFacts() throws Exception {
        var scope = new Scope(Mode.SYNTHETIC, "SYNTHETIC:TEST:LAB_GL01", "1:1", 1, true);
        var facts = new Facts(Operation.FINANCIAL_POSTING, Set.of("ORA-20001", "01-30000064", "FP-210023"),
                Set.of(Signal.FINANCE_HEADER_FAILED, Signal.DEBIT_CREDIT_MESSAGE), 3, 0, 40);
        var ctx = new Context(scope, facts, Set.of(Check.GL_PACKAGE_RULE, Check.FINANCE_RECONCILIATION),
                Map.of(), Severity.MEDIUM, true);
        Reader reader = (s, c) -> new Observation(s, c, c == Check.GL_PACKAGE_RULE
                ? Finding.GL_COMPARISON_BODY_MATCHES : Finding.CHECK_UNAVAILABLE);

        // Provider OFF baseline on identical facts
        First offFirst = begin(ctx, null, Origin.RULE_FALLBACK, reader);
        Result offResult = finish(offFirst, scope, AdviceFromInaia.skip(scope), null, reader);
        assertEquals(Origin.RULE_FALLBACK, offResult.origin());
        assertEquals(Hypothesis.UNDETERMINED, offResult.after().hypothesis());

        // Simulated OpenAI Responses transport (Preflight + PLAN + FINAL)
        AtomicInteger openAiCalls = new AtomicInteger();
        ModelProvider openAi = ModelProvider.forResponses(Origin.OPENAI, "gpt-5-mini", body -> {
            int n = openAiCalls.incrementAndGet();
            if (n == 1) return envelope(VALID_PREFLIGHT);
            if (n == 2) return envelope(VALID_PLAN);
            return envelope(VALID_FINAL);
        });
        var source = new SyntheticSource("GL01");
        var model = new InvestigationModel(openAi, source, false);
        var session = model.new Session();

        First aiFirst = begin(ctx, session, model.origin(), reader);
        assertEquals(Origin.OPENAI, aiFirst.origin());
        assertEquals("ACCEPTED", session.plan().status());
        assertEquals("ACCEPTED", session.plan().preflight().status());
        assertEquals(2, aiFirst.recommendation().requests().size());
        assertEquals(Finding.GL_COMPARISON_BODY_MATCHES, aiFirst.findings().get(Check.GL_PACKAGE_RULE));

        Result aiFinal = finish(aiFirst, scope, AdviceFromInaia.skip(scope), session, reader);
        assertEquals(Origin.OPENAI, aiFinal.origin());
        assertEquals("ACCEPTED", session.decision().status());
        assertEquals("REUSED", session.decision().preflight().status());
        assertEquals(Hypothesis.REPORTED_TOTALS_DIFFER, aiFinal.after().hypothesis());
        assertTrue(aiFinal.after().requests().isEmpty());
        assertTrue(aiFinal.drafts().rca().contains("Decision source: OpenAI"));

        // Grok separate provider origin & cache tag distinct from OpenAI
        ModelProvider grok = ModelProvider.forResponses(Origin.GROK, "grok-3-mini", body -> envelope(VALID_FINAL));
        assertEquals(Origin.GROK, grok.origin());
        assertNotEquals(openAi.cacheTag(), grok.cacheTag());
    }

    @Test
    void rejectsDuplicateKeysRefusalsToolCallsIncompleteAndMultipleMessages() {
        var facts = new Facts(Operation.FINANCIAL_POSTING, Set.of("ORA-20001", "01-30000064", "FP-210023"),
                Set.of(Signal.FINANCE_HEADER_FAILED, Signal.DEBIT_CREDIT_MESSAGE), 1, 0, 0);
        var input = new ModelInput(facts, Set.of(), Map.of(), Opinion.NOT_CONSULTED, null, true);

        List<String> rejectedPayloads = List.of(
                // Duplicate key in outer envelope
                "{\"status\":\"completed\",\"status\":\"completed\",\"error\":null,\"incomplete_details\":null,\"output\":[]}",
                // Duplicate key in inner JSON
                envelope("{\"verdict\":\"GENUINE_ISSUE\",\"verdict\":\"TRANSIENT\",\"category\":\"FINANCE_CONTROL\","
                        + "\"severity\":\"HIGH\",\"hypothesis\":\"REPORTED_TOTALS_DIFFER\",\"nextCheck\":\"RECONCILE_FINANCE_GROUPS\",\"requests\":[]}"),
                // Incomplete status
                "{\"status\":\"incomplete\",\"error\":null,\"incomplete_details\":{\"reason\":\"max_output_tokens\"},\"output\":[]}",
                // Tool call output item
                "{\"status\":\"completed\",\"error\":null,\"incomplete_details\":null,\"output\":[{\"type\":\"function_call\",\"name\":\"sql\"}]}",
                // Refusal content type
                "{\"status\":\"completed\",\"error\":null,\"incomplete_details\":null,\"output\":["
                        + "{\"type\":\"message\",\"role\":\"assistant\",\"status\":\"completed\","
                        + "\"content\":[{\"type\":\"refusal\",\"refusal\":\"cannot\"}]}]}",
                // Two assistant messages
                "{\"status\":\"completed\",\"error\":null,\"incomplete_details\":null,\"output\":["
                        + "{\"type\":\"message\",\"role\":\"assistant\",\"status\":\"completed\",\"content\":[{\"type\":\"output_text\",\"text\":\"{}\"}]},"
                        + "{\"type\":\"message\",\"role\":\"assistant\",\"status\":\"completed\",\"content\":[{\"type\":\"output_text\",\"text\":\"{}\"}]}]}",
                // Out-of-vocabulary enum value
                envelope("{\"verdict\":\"MAYBE\",\"category\":\"FINANCE_CONTROL\",\"severity\":\"HIGH\","
                        + "\"hypothesis\":\"REPORTED_TOTALS_DIFFER\",\"nextCheck\":\"RECONCILE_FINANCE_GROUPS\",\"requests\":[]}"),
                // Extra unreviewed field
                envelope("{\"verdict\":\"GENUINE_ISSUE\",\"category\":\"FINANCE_CONTROL\",\"severity\":\"HIGH\","
                        + "\"hypothesis\":\"REPORTED_TOTALS_DIFFER\",\"nextCheck\":\"RECONCILE_FINANCE_GROUPS\",\"requests\":[],\"extra\":\"x\"}")
        );

        for (String payload : rejectedPayloads) {
            ModelProvider p = ModelProvider.forResponses(Origin.OPENAI, "gpt-5-mini", body -> payload);
            assertThrows(Exception.class, () -> p.model().propose(input), "Should reject: " + payload);
        }
    }

    @Test
    void providerSelectionHasNoSilentFailoverAndPreservesLegacyBehavior() {
        // Default OFF when nothing set
        assertEquals(Origin.RULE_FALLBACK,
                ModelProvider.configured(Domain.Mode.SYNTHETIC, null, Map.<String, String>of()::get).origin());

        // Legacy Gemini works when LP_AI_PROVIDER is absent
        Map<String, String> legacy = Map.of(
                "LP_GEMINI_ENABLED", "true",
                "LP_GEMINI_MODEL", "gemini-2.5-flash",
                "LP_GEMINI_KEY", "test-key-only");
        GeminiClient gem = GeminiClient.configured(Domain.Mode.SYNTHETIC, legacy::get);
        assertEquals(Origin.GEMINI, ModelProvider.configured(Domain.Mode.SYNTHETIC, gem, legacy::get).origin());

        // Explicit OFF overrides legacy Gemini
        Map<String, String> explicitOff = new HashMap<>(legacy);
        explicitOff.put("LP_AI_PROVIDER", "OFF");
        assertEquals(Origin.RULE_FALLBACK, ModelProvider.configured(Domain.Mode.SYNTHETIC, gem, explicitOff::get).origin());

        // OPENAI without OpenAI key must NOT silently fail over to Gemini
        Map<String, String> openAiNoKey = new HashMap<>(legacy);
        openAiNoKey.put("LP_AI_PROVIDER", "OPENAI");
        openAiNoKey.put("LP_OPENAI_MODEL", "gpt-5-mini");
        assertEquals(Origin.RULE_FALLBACK, ModelProvider.configured(Domain.Mode.SYNTHETIC, gem, openAiNoKey::get).origin());

        // OPENAI with valid key and model selects OPENAI
        Map<String, String> openAiValid = Map.of(
                "LP_AI_PROVIDER", "OPENAI",
                "LP_OPENAI_MODEL", "gpt-5-mini",
                "LP_OPENAI_KEY", "sk-test-placeholder");
        assertEquals(Origin.OPENAI, ModelProvider.configured(Domain.Mode.SYNTHETIC, null, openAiValid::get).origin());

        // GROK with valid key and model selects GROK
        Map<String, String> grokValid = Map.of(
                "LP_AI_PROVIDER", "GROK",
                "LP_GROK_MODEL", "grok-3-mini",
                "LP_GROK_KEY", "xai-test-placeholder");
        assertEquals(Origin.GROK, ModelProvider.configured(Domain.Mode.SYNTHETIC, null, grokValid::get).origin());

        // Unknown provider fails closed
        assertEquals(Origin.RULE_FALLBACK, ModelProvider.configured(Domain.Mode.SYNTHETIC, gem,
                Map.of("LP_AI_PROVIDER", "UNKNOWN_VENDOR")::get).origin());

        // HISTORICAL mode always disables providers
        assertEquals(Origin.RULE_FALLBACK,
                ModelProvider.configured(Domain.Mode.HISTORICAL, null, openAiValid::get).origin());
    }
}
