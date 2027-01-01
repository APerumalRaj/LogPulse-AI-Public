package io.logpulse;

import static io.logpulse.InvestigationLab.*;
import static logpulse.triage.Triage.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import java.nio.file.Path;
import java.sql.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import logpulse.triage.GeminiTriage;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

class DynamicAiInvestigationTest {
    private static final String RICH_FINANCE_JSON = """
            {"verdict":"GENUINE_ISSUE","category":"FINANCE_CONTROL","severity":"MEDIUM",
             "hypothesis":"REPORTED_TOTALS_DIFFER","nextCheck":"RECONCILE_FINANCE_GROUPS","requests":[],
             "rationale":"Outer finance header wrapper propagated inner debit-credit tolerance validation from posting package.",
             "evidenceGap":"Event-time debit and credit breakdown by posting group and currency is not yet linked.",
             "recommendedAction":"Reconcile event-time ledger groups with finance owner before any approved correction."}""";

    private static final String RICH_REASSESSED_JSON = """
            {"verdict":"NEEDS_REVIEW","category":"FINANCE_CONTROL","severity":"HIGH",
             "hypothesis":"REPORTED_TOTALS_DIFFER","nextCheck":"RECONCILE_FINANCE_GROUPS","requests":[],
             "rationale":"Reassessed after INAIA disagreement: keep open pending independent ledger reconciliation.",
             "evidenceGap":"Still missing event-time group totals and rounding comparison.",
             "recommendedAction":"Escalate to finance support for manual event-time group reconciliation."}""";

    @AfterEach void restoreSink() { AiDiagnostic.resetSink(); }

    @Test void geminiThinkingPartsAndThoughtSignatureAreAcceptedWhileFunctionCallRemainsRejected() throws Exception {
        String thinkingResponse = JSON.writeValueAsString(Map.of(
                "candidates", List.of(Map.of(
                        "finishReason", "STOP",
                        "content", Map.of("role", "model", "parts", List.of(
                                Map.of("thought", true, "text", "Internal reasoning step before JSON"),
                                Map.of("text", RICH_FINANCE_JSON, "thoughtSignature", "sig_abc123")
                        ))))));

        var financeFacts = new Facts(Operation.FINANCIAL_POSTING,
                Set.of("01-30000064", "FP-210023", "ORA-20001"),
                Set.of(Signal.FINANCE_HEADER_FAILED, Signal.DEBIT_CREDIT_MESSAGE), 2, 0, 10);
        var input = new ModelInput(financeFacts, Set.of(Check.DYNAMIC_PACKAGE_SOURCE),
                Map.of(Check.DYNAMIC_PACKAGE_SOURCE, Finding.SOURCE_CALCULATION_FAILURE),
                Opinion.NOT_CONSULTED, null, false);

        var model = new GeminiTriage(new GeminiClient(req -> thinkingResponse)::decision);
        Proposal p = model.propose(input).checkedFor(financeFacts);
        assertThat(p.verdict()).isEqualTo(Verdict.GENUINE_ISSUE);
        assertThat(p.category()).isEqualTo(Category.FINANCE_CONTROL);
        assertThat(p.rationale()).contains("debit-credit tolerance");
        assertThat(p.evidenceGap()).contains("posting group");
        assertThat(p.recommendedAction()).contains("finance owner");

        // Unsafe SQL injection inside rationale MUST still be rejected
        String unsafe = RICH_FINANCE_JSON.replace("Reconcile event-time", "UPDATE gl_header SET status=1");
        String unsafeResp = JSON.writeValueAsString(Map.of("candidates", List.of(Map.of(
                "finishReason", "STOP", "content", Map.of("parts", List.of(Map.of("text", unsafe)))))));
        assertThatThrownBy(() -> new GeminiTriage(new GeminiClient(req -> unsafeResp)::decision).propose(input))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessage("UNSAFE_MODEL_TEXT");
    }

    @Test void sanitizedAiDiagnosticsEmitPreflightPlanFinalAndNeverCacheFailedPreflight() throws Exception {
        var lines = new ArrayList<String>();
        AiDiagnostic.setSink(lines::add);

        var calls = new AtomicInteger();
        var client = new GeminiClient(req -> {
            if (calls.incrementAndGet() == 1) {
                throw GeminiClient.classifyHttpStatus(429);
            }
            return JSON.writeValueAsString(Map.of("candidates", List.of(Map.of(
                    "finishReason", "STOP",
                    "content", Map.of("parts", List.of(
                            Map.of("thought", true, "text", "thinking"),
                            Map.of("text", TriageTransportTest.ANSWER, "thoughtSignature", "ts1")))))));
        });

        var model = new InvestigationModel(client, new SyntheticSource("ALPHA"), true);

        // First session fails preflight with HTTP 429 -> must emit sanitized single-line LP_AI & NOT cache failure
        var s1 = model.new Session();
        assertThatThrownBy(() -> s1.propose(TriageTransportTest.PLAN))
                .isInstanceOf(GeminiClient.ProviderFailure.class);
        assertThat(lines).hasSize(1);
        assertThat(lines.get(0))
                .contains("LP_AI | STAGE=PREFLIGHT | ATTEMPT=1/1")
                .contains("CACHE=MISS")
                .contains("HTTP_STATUS=429")
                .contains("SCHEMA=v2")
                .contains("RESULT=QUOTA_EXCEEDED")
                .contains("CAUSE=HTTP_429_QUOTA_EXCEEDED");

        // Second session retries preflight cleanly, succeeds, and emits PLAN & FINAL statuses
        lines.clear();
        var s2 = model.new Session();
        s2.propose(TriageTransportTest.PLAN);
        s2.propose(new ModelInput(TriageTransportTest.FACTS, Set.of(), Map.of(), Opinion.AGREES, null, true));
        assertThat(lines).anyMatch(l -> l.contains("STAGE=PREFLIGHT") && l.contains("CACHE=MISS") && l.contains("RESULT=ACCEPTED"));
        assertThat(lines).anyMatch(l -> l.contains("STAGE=PLAN") && l.contains("ATTEMPT=1/1") && l.contains("RESULT=ACCEPTED"));
        assertThat(lines).anyMatch(l -> l.contains("STAGE=FINAL") && l.contains("ATTEMPT=1/3") && l.contains("RESULT=ACCEPTED"));
        assertThat(lines).noneMatch(l -> l.contains("ts1") || l.contains("thinking") || l.contains("20039015"));
    }

    @Test void stackFrameParserExtractsArbitraryUnseenPackagesSafely() {
        String stack = """
                ORA-20001: 01-30000064 finance header failed
                ORA-06512: at "PREMIA_DEV.PKG_ERR_WRAP", line 44
                ORA-06512: at "PREMIA_DEV.PGIPK_UNSEEN_NEW_MOD", line 436
                ORA-06512: at line 12
                """;
        var frames = StackFrameParser.extract(stack);
        assertThat(frames).hasSize(2);
        assertThat(frames.get(0).token()).isEqualTo("PREMIA_DEV.PKG_ERR_WRAP:44");
        assertThat(frames.get(1).token()).isEqualTo("PREMIA_DEV.PGIPK_UNSEEN_NEW_MOD:436");
        assertThat(StackFrameParser.decode(StackFrameParser.encode(frames))).isEqualTo(frames);
    }

    @Test void dynamicPackageInspectorDistinguishesAllSixCategoriesAndSkipsWrapperAndUnauthorizedSchemas() throws Exception {
        // 1. Wrapper + Calculation failure in unseen package -> skips wrapper, detects SOURCE_CALCULATION_FAILURE
        Connection c = mockAllSource(Map.of(
                "APP:PKG_WRAP", Map.of(
                        40, "EXCEPTION",
                        42, "  WHEN OTHERS THEN",
                        44, "    raise_application_error(-20001, SQLERRM);"),
                "APP:PGIPK_UNSEEN_FIN", Map.of(
                        430, "IF ABS(l_dr_tot - l_cr_tot) > l_tolerance THEN",
                        432, "  raise_application_error(-20001, 'FP-210023 debit and credit not tallying');",
                        434, "END IF;",
                        435, "EXCEPTION WHEN OTHERS THEN",
                        436, "  pkg_wrap.wrap('01-30000064', SQLERRM);")
        ));
        var frames = List.of(
                new StackFrameParser.Frame("SYS", "DBMS_STANDARD", 10), // Unauthorized schema -> skipped!
                new StackFrameParser.Frame("APP", "PKG_WRAP", 44),
                new StackFrameParser.Frame("APP", "PGIPK_UNSEEN_FIN", 436));
        var insp = DynamicPackageInspector.inspect(c, Set.of("APP"), "APP", frames);
        assertThat(insp.finding()).isEqualTo(Finding.SOURCE_CALCULATION_FAILURE);
        assertThat(insp.frames()).hasSize(2);
        assertThat(insp.frames().get(0).kind()).isEqualTo(DynamicPackageInspector.FrameKind.EXCEPTION_PROPAGATION);
        assertThat(insp.frames().get(1).kind()).isEqualTo(DynamicPackageInspector.FrameKind.CALCULATION_FAILURE);

        // 2. Missing configuration
        assertThat(DynamicPackageInspector.classifySnippet("PKG_CFG", 20, Map.of(
                18, "SELECT COUNT(*) INTO l_cnt FROM gl_setup_param WHERE code = p_code;",
                19, "IF l_cnt = 0 THEN",
                20, "  raise_application_error(-20001, 'Missing setup');")).kind())
                .isEqualTo(DynamicPackageInspector.FrameKind.MISSING_CONFIGURATION);

        // 3. Incorrect data
        assertThat(DynamicPackageInspector.classifySnippet("PKG_DATA", 15, Map.of(
                14, "IF p_division IS NULL OR LENGTH(TRIM(p_division)) = 0 THEN",
                15, "  raise_application_error(-20001, 'Invalid input');")).kind())
                .isEqualTo(DynamicPackageInspector.FrameKind.INCORRECT_DATA);

        // 4. Validation condition
        assertThat(DynamicPackageInspector.classifySnippet("PKG_VAL", 30, Map.of(
                28, "IF l_status <> 'APPROVED' THEN",
                30, "  raise_application_error(-20001, 'Not permitted');")).kind())
                .isEqualTo(DynamicPackageInspector.FrameKind.VALIDATION_CONDITION);

        // 5. Application defect
        assertThat(DynamicPackageInspector.classifySnippet("PKG_BUG", 55, Map.of(
                54, "WHEN TOO_MANY_ROWS THEN",
                55, "  RAISE;")).kind())
                .isEqualTo(DynamicPackageInspector.FrameKind.APPLICATION_DEFECT);

        // 6. Unauthorized schema only -> CHECK_UNAVAILABLE
        var blocked = DynamicPackageInspector.inspect(c, Set.of("APP"), "APP",
                List.of(new StackFrameParser.Frame("OTHER_SCHEMA", "PGIPK_UNSEEN_FIN", 436)));
        assertThat(blocked.finding()).isEqualTo(Finding.CHECK_UNAVAILABLE);
    }

    @Test void existingIncidentRetryAiAndInaiaReassessmentPreserveRuleHistoryAndRegenerateDrafts(@TempDir Path state) throws Exception {
        try (var db = new TestStore(state)) {
            var scope = new Domain.Scope(Domain.Mode.SYNTHETIC, "TEST", "LAB_GL01");
            var source = new SyntheticSource("GL01");
            var collector = db.collector(source);
            collector.run(null);
            var incident = db.query.incidents(scope).get(0);
            int initialIncidents = db.query.incidents(scope).size();
            int initialNotifs = db.query.notifications(scope, incident.id()).size();

            // Simulate first pass failing preflight -> saved as RULE_FALLBACK (R1)
            var calls = new AtomicInteger();
            var client = new GeminiClient(req -> {
                int n = calls.incrementAndGet();
                if (n == 1) throw GeminiClient.classifyHttpStatus(429); // initial preflight fails
                String body = req.contains("Reviewed INAIA opinion=DISAGREES") ? RICH_REASSESSED_JSON : RICH_FINANCE_JSON;
                return JSON.writeValueAsString(Map.of("candidates", List.of(Map.of(
                        "finishReason", "STOP",
                        "content", Map.of("parts", List.of(
                                Map.of("thought", true, "text", "internal thought"),
                                Map.of("text", body, "thoughtSignature", "sig")))))));
            });

            var model = new InvestigationModel(client, source, true);
            var rules = new TriageRules(db.jdbc);
            var packages = new PackageReview(source, db.clock, state, false, "", "", "", "");
            var policy = new EvidencePolicy(db.jdbc, state, false);
            var caseEvidence = new CaseEvidence(source, db.jdbc, db.store, policy, rules, packages, state, false);
            caseEvidence.model(model);
            var invStore = new InvestigationStore(source, db.jdbc, db.query, db.store, caseEvidence, db.clock,
                    new DataSourceTransactionManager(db.data), JSON);
            var jobs = new InvestigationJobs(source, invStore, db.query, caseEvidence, model, db.clock, "ANALYST");
            var view = new InvestigationView(invStore, jobs, caseEvidence, db.jdbc, source);

            // Step 1: Initial automatic assessment fails preflight -> saved as R1 Local rule
            jobs.afterCollection();
            waitUntil(() -> view.panel(incident, null, null).assessment() != null
                    && !view.panel(incident, null, null).pending());
            var p1 = view.panel(incident, null, null);
            assertThat(p1.version()).isEqualTo(1);
            assertThat(p1.assessment().result().origin()).isEqualTo(Origin.RULE_FALLBACK);
            assertThat(p1.canRetry()).isTrue();

            // Step 2: Retry AI on existing LP-001 -> succeeds with Gemini PLAN + FINAL -> R2, preserving R1 in history!
            jobs.investigate(incident.id(), p1.revision(), p1.version());
            waitUntil(() -> view.panel(incident, null, null).version() == 2
                    && !view.panel(incident, null, null).pending());
            var p2 = view.panel(incident, null, null);
            assertThat(p2.assessment().plan().status()).isEqualTo("ACCEPTED");
            assertThat(p2.assessment().decision().status()).isEqualTo("ACCEPTED");
            assertThat(p2.assessment().result().origin()).isEqualTo(Origin.TEST_DOUBLE);
            assertThat(p2.assessment().result().after().rationale()).contains("debit-credit tolerance");
            assertThat(p2.assessment().result().drafts().rca()).contains("AI probable cause rationale:");
            assertThat(p2.history()).hasSize(2);
            assertThat(p2.assessment().question()).contains("Financial posting");

            // Step 3: Record INAIA review (DISAGREES) -> Gemini reassessment -> R3 with revised recommendation & regenerated drafts!
            jobs.review(incident.id(), p2.revision(), p2.version(), Opinion.DISAGREES, null, false);
            waitUntil(() -> view.panel(incident, null, null).version() == 3
                    && !view.panel(incident, null, null).pending());
            var p3 = view.panel(incident, null, null);
            assertThat(p3.assessment().result().inaia()).isEqualTo(Opinion.DISAGREES);
            assertThat(p3.assessment().result().before().severity()).isEqualTo(Severity.MEDIUM);
            assertThat(p3.assessment().result().after().severity()).isEqualTo(Severity.HIGH);
            assertThat(p3.assessment().result().after().rationale()).contains("Reassessed after INAIA disagreement");
            assertThat(p3.assessment().result().drafts().jira()).contains("Reassessed after INAIA disagreement");
            assertThat(p3.assessment().result().drafts().email()).contains("Notification recommendation:");
            assertThat(p3.history()).hasSize(3);

            // Step 4: Verify ZERO duplicate incidents or notifications were created!
            assertThat(db.query.incidents(scope)).hasSize(initialIncidents);
            assertThat(db.query.notifications(scope, incident.id())).hasSize(initialNotifs);

            // Step 5: Verify backward compatibility with pre-upgrade 6-field Proposal JSON in H2!
            String legacyJson = JSON.writeValueAsString(p1.assessment().result().before())
                    .replaceAll(",\"rationale\":\"[^\"]*\",\"evidenceGap\":\"[^\"]*\",\"recommendedAction\":\"[^\"]*\"", "");
            Proposal decodedLegacy = JSON.readValue(legacyJson, Proposal.class);
            assertThat(decodedLegacy.rationale()).isEmpty();
            assertThat(decodedLegacy.evidenceGap()).isEmpty();
            assertThat(decodedLegacy.recommendedAction()).isEmpty();
        }
    }

    private static void waitUntil(java.util.function.BooleanSupplier cond) throws InterruptedException {
        long end = System.currentTimeMillis() + 8_000;
        while (System.currentTimeMillis() < end) {
            if (cond.getAsBoolean()) return;
            Thread.sleep(50);
        }
        fail("Timed out waiting for investigation job");
    }

    static Connection mockAllSource(Map<String, Map<Integer, String>> sources) throws SQLException {
        Connection c = mock(Connection.class);
        when(c.prepareStatement(contains("SYS.ALL_SOURCE"))).thenAnswer(inv -> {
            PreparedStatement ps = mock(PreparedStatement.class);
            String[] bound = new String[3];
            int[] range = new int[2];
            doAnswer(a -> { bound[(Integer) a.getArgument(0) - 1] = a.getArgument(1); return null; })
                    .when(ps).setString(anyInt(), anyString());
            doAnswer(a -> { range[(Integer) a.getArgument(0) - 4] = a.getArgument(1); return null; })
                    .when(ps).setInt(anyInt(), anyInt());
            when(ps.executeQuery()).thenAnswer(q -> {
                String typedKey = bound[0] + ":" + bound[1] + ":" + bound[2];
                Map<Integer, String> lines = sources.containsKey(typedKey)
                        ? sources.get(typedKey)
                        : ("PACKAGE BODY".equals(bound[2]) ? sources.getOrDefault(bound[0] + ":" + bound[1], Map.of()) : Map.of());
                var filtered = lines.entrySet().stream()
                        .filter(e -> e.getKey() == 1 || (e.getKey() >= range[0] && e.getKey() <= range[1]))
                        .sorted(Map.Entry.comparingByKey()).toList();
                ResultSet rs = mock(ResultSet.class);
                int[] idx = {-1};
                when(rs.next()).thenAnswer(n -> ++idx[0] < filtered.size());
                when(rs.getInt(1)).thenAnswer(n -> filtered.get(idx[0]).getKey());
                when(rs.getString(2)).thenAnswer(n -> filtered.get(idx[0]).getValue());
                return rs;
            });
            return ps;
        });
        return c;
    }
}
