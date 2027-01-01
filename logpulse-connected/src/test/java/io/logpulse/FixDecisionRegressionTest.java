package io.logpulse;

import static io.logpulse.InvestigationLab.*;
import static logpulse.triage.Triage.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import java.net.http.HttpTimeoutException;
import java.nio.file.Path;
import java.sql.*;
import java.time.LocalDateTime;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import logpulse.triage.GeminiTriage;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

/**
 * Targeted regression suite covering every root cause and verification scenario in LogPulse-Fix-Decision.md:
 * - Section A: FINAL-only transient 5xx retry, exact HTTP status logging, budget cap, non-retryable 400/200-malformed/timeout, concurrency guard
 * - Section B: PLAN & FINAL serialized payload inspection, known-finance signature cue, unseen non-finance event parsing
 * - Section C: Pre-strip stack extraction, 7-digit & separately-quoted frames, standalone helper procedures, wrapped/missing/inconclusive/SQL error outcomes,
 *              same outer code producing different FINAL findings, and Retry AI refreshing stale CHECK_UNAVAILABLE
 */
class FixDecisionRegressionTest {
    private static final String FINANCE_PLAN = """
            {"verdict":"GENUINE_ISSUE","category":"FINANCE_CONTROL","severity":"MEDIUM",
             "hypothesis":"REPORTED_TOTALS_DIFFER","nextCheck":"RECONCILE_FINANCE_GROUPS",
             "requests":["DYNAMIC_PACKAGE_SOURCE"],
             "rationale":"Known financial posting rejection with debit-credit mismatch signal.",
             "evidenceGap":"Dynamic package source and event-time ledger breakdown pending.",
             "recommendedAction":"Inspect package source and reconcile posting group totals."}""";

    private static final String FINANCE_PLAN_NO_REQ = """
            {"verdict":"GENUINE_ISSUE","category":"FINANCE_CONTROL","severity":"MEDIUM",
             "hypothesis":"REPORTED_TOTALS_DIFFER","nextCheck":"RECONCILE_FINANCE_GROUPS","requests":[],
             "rationale":"Known financial posting rejection with debit-credit mismatch signal.",
             "evidenceGap":"Event-time ledger breakdown pending.",
             "recommendedAction":"Reconcile posting group totals."}""";

    private static final String FINANCE_FINAL = """
            {"verdict":"GENUINE_ISSUE","category":"FINANCE_CONTROL","severity":"HIGH",
             "hypothesis":"REPORTED_TOTALS_DIFFER","nextCheck":"RECONCILE_FINANCE_GROUPS","requests":[],
             "rationale":"Package source confirmed balance comparison guard before outer header failure.",
             "evidenceGap":"Event-time group totals by currency still require finance verification.",
             "recommendedAction":"Review debit-credit comparison tolerance and posting group totals."}""";

    private static final Facts FINANCE_FACTS = new Facts(
            Operation.FINANCIAL_POSTING,
            Set.of("01-30000064", "FP-210023", "ORA-20001"),
            Set.of(Signal.FINANCE_HEADER_FAILED, Signal.DEBIT_CREDIT_MESSAGE),
            1, 0, 0);

    private static String wrap(String innerJson) {
        try {
            return JSON.writeValueAsString(Map.of("candidates", List.of(Map.of(
                    "finishReason", "STOP",
                    "content", Map.of("parts", List.of(Map.of("text", innerJson)))))));
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    @AfterEach void tearDown() { AiDiagnostic.resetSink(); }

    @Test void finalRetrySucceedsOn503Then200WithoutRepeatingPlanOrLocalChecks() throws Exception {
        var lines = new ArrayList<String>();
        AiDiagnostic.setSink(lines::add);
        var sleeps = new ArrayList<Long>();
        var calls = new AtomicInteger();
        var readerCalls = new AtomicInteger();

        var client = new GeminiClient(req -> {
            int n = calls.incrementAndGet();
            if (n == 1) return wrap(TriageTransportTest.ANSWER); // PREFLIGHT
            if (n == 2) return wrap(FINANCE_PLAN);               // PLAN
            if (n == 3) throw GeminiClient.classifyHttpStatus(503, 1); // FINAL attempt 1 -> 503 + Retry-After: 1
            return wrap(FINANCE_FINAL);                          // FINAL attempt 2 -> 200
        });
        var model = new InvestigationModel(client, new SyntheticSource("GL01"), true,
                2, 45_000L, System::nanoTime, sleeps::add);
        var session = model.new Session();

        var scope = new Scope(Mode.SYNTHETIC, "SYNTHETIC:TEST:GL01", "1:1", 1, true);
        var ctx = new Context(scope, FINANCE_FACTS, Set.of(Check.DYNAMIC_PACKAGE_SOURCE), Map.of(), Severity.MEDIUM, true);
        Reader reader = (s, c) -> {
            readerCalls.incrementAndGet();
            return new Observation(s, c, Finding.SOURCE_CALCULATION_FAILURE);
        };

        First first = begin(ctx, session, model.origin(), reader);
        assertThat(first.origin()).isEqualTo(Origin.TEST_DOUBLE);
        assertThat(session.plan().status()).isEqualTo("ACCEPTED");
        assertThat(session.plan().attempts()).isEqualTo(1);
        assertThat(readerCalls.get()).isEqualTo(1);

        Result result = finish(first, scope, AdviceFromInaia.skip(scope), session, reader);
        assertThat(result.origin()).isEqualTo(Origin.TEST_DOUBLE);
        assertThat(session.decision().status()).isEqualTo("ACCEPTED");
        assertThat(session.decision().attempts()).isEqualTo(2);
        assertThat(calls.get()).isEqualTo(4); // PREFLIGHT + PLAN + FINAL(503) + FINAL(200), PLAN NOT repeated
        assertThat(readerCalls.get()).isEqualTo(1); // Local/Oracle check NOT re-executed during FINAL retry
        assertThat(sleeps).hasSize(1);
        assertThat(lines).anyMatch(l -> l.contains("STAGE=FINAL | ATTEMPT=1/3") && l.contains("HTTP_STATUS=503") && l.contains("RETRY_AFTER_S=1"));
        assertThat(lines).anyMatch(l -> l.contains("STAGE=FINAL | ATTEMPT=2/3") && l.contains("RESULT=ACCEPTED"));
    }

    @Test void repeated500FinalExhaustsMaxTwoRetriesAndFallsBackHonestly(@TempDir Path state) throws Exception {
        var lines = new ArrayList<String>();
        AiDiagnostic.setSink(lines::add);
        var sleeps = new ArrayList<Long>();
        var calls = new AtomicInteger();

        try (var db = new TestStore(state)) {
            var scope = new Domain.Scope(Domain.Mode.SYNTHETIC, "TEST", "LAB_GL01");
            var source = new SyntheticSource("GL01");
            db.collector(source).run(null);
            var incident = db.query.incidents(scope).get(0);
            int initialIncidents = db.query.incidents(scope).size();
            int initialNotifs = db.query.notifications(scope, incident.id()).size();

            var client = new GeminiClient(req -> {
                int n = calls.incrementAndGet();
                if (n == 1) return wrap(TriageTransportTest.ANSWER); // PREFLIGHT
                if (n == 2) return wrap(FINANCE_PLAN_NO_REQ);        // PLAN (synthetic GL01 has no extra enabled checks)
                throw GeminiClient.classifyHttpStatus(500);          // FINAL attempts 1, 2, 3 -> HTTP 500
            });
            var model = new InvestigationModel(client, source, true, 2, 45_000L, System::nanoTime, sleeps::add);
            var rules = new TriageRules(db.jdbc);
            var packages = new PackageReview(source, db.clock, state, false, "", "", "", "");
            var policy = new EvidencePolicy(db.jdbc, state, false);
            var caseEvidence = new CaseEvidence(source, db.jdbc, db.store, policy, rules, packages, state, false);
            caseEvidence.model(model);
            var invStore = new InvestigationStore(source, db.jdbc, db.query, db.store, caseEvidence, db.clock,
                    new DataSourceTransactionManager(db.data), JSON);
            var jobs = new InvestigationJobs(source, invStore, db.query, caseEvidence, model, db.clock, "ANALYST");
            var view = new InvestigationView(invStore, jobs, caseEvidence, db.jdbc, source);

            var prepared = invStore.prepare(incident.id());
            jobs.investigate(incident.id(), prepared.head().revision(), prepared.head().version());
            waitUntil(() -> view.panel(incident, null, null).assessment() != null
                    && !view.panel(incident, null, null).pending());

            var panel = view.panel(incident, null, null);
            assertThat(panel.pending()).isFalse();
            assertThat(panel.canRetry()).isTrue();
            assertThat(panel.assessment().plan().status()).isEqualTo("ACCEPTED");
            assertThat(panel.assessment().decision().status()).isEqualTo("UNAVAILABLE");
            assertThat(panel.assessment().decision().cause()).isEqualTo("HTTP_500_INTERNAL");
            assertThat(panel.assessment().decision().attempts()).isEqualTo(3);
            assertThat(panel.assessment().decision().httpStatus()).isEqualTo(500);
            assertThat(panel.assessment().result().origin()).isEqualTo(Origin.RULE_FALLBACK);
            assertThat(sleeps).hasSize(2);
            assertThat(calls.get()).isEqualTo(5); // 1 PREFLIGHT + 1 PLAN + 3 FINAL on this single incident
            assertThat(db.query.incidents(scope)).hasSize(initialIncidents);
            assertThat(db.query.notifications(scope, incident.id())).hasSize(initialNotifs);

            // Stale version review/retry MUST be rejected cleanly with Conflict
            assertThatThrownBy(() -> jobs.investigate(incident.id(), panel.revision(), panel.version() + 99))
                    .isInstanceOf(InvestigationStore.Conflict.class);
        }
    }

    @Test void final504WithInsufficientBudgetSkipsRetryAnd400MalformedTimeoutNeverRetry() throws Exception {
        var lines = new ArrayList<String>();
        AiDiagnostic.setSink(lines::add);

        // 1. 504 with insufficient remaining budget -> skips retry cleanly
        var fakeClock = new AtomicLong(0);
        var budgetCalls = new AtomicInteger();
        var budgetClient = new GeminiClient(req -> {
            int n = budgetCalls.incrementAndGet();
            if (n == 1) return wrap(TriageTransportTest.ANSWER);
            if (n == 2) return wrap(FINANCE_PLAN_NO_REQ);
            fakeClock.addAndGet(44_500_000_000L); // 44.5s elapsed out of 45s budget
            throw GeminiClient.classifyHttpStatus(504);
        });
        var budgetModel = new InvestigationModel(budgetClient, new SyntheticSource("GL01"), true,
                2, 45_000L, fakeClock::get, ms -> fail("Should not sleep when budget is exhausted"));
        var sBudget = budgetModel.new Session();
        sBudget.propose(new ModelInput(FINANCE_FACTS, Set.of(), Map.of(), Opinion.NOT_CONSULTED, null, false));
        assertThatThrownBy(() -> sBudget.propose(new ModelInput(FINANCE_FACTS, Set.of(), Map.of(), Opinion.NOT_CONSULTED, null, true)))
                .isInstanceOf(GeminiClient.ProviderFailure.class);
        assertThat(sBudget.decision().attempts()).isEqualTo(1);
        assertThat(sBudget.decision().httpStatus()).isEqualTo(504);
        assertThat(sBudget.decision().status()).isEqualTo("UNAVAILABLE");
        assertThat(sBudget.decision().cause()).isEqualTo("BUDGET_EXHAUSTED");
        assertThat(lines).anyMatch(l -> l.contains("STAGE=FINAL") && l.contains("HTTP_STATUS=504")
                && l.contains("RESULT=UNAVAILABLE") && l.contains("CAUSE=BUDGET_EXHAUSTED"));

        // 2. HTTP 400 on FINAL -> NEVER retries
        lines.clear();
        var c400 = new AtomicInteger();
        var m400 = new InvestigationModel(new GeminiClient(req -> {
            int n = c400.incrementAndGet();
            if (n == 1) return wrap(TriageTransportTest.ANSWER);
            if (n == 2) return wrap(FINANCE_PLAN_NO_REQ);
            throw GeminiClient.classifyHttpStatus(400);
        }), new SyntheticSource("GL01"), true, 2, 45_000L, System::nanoTime, ms -> fail("400 must not retry"));
        var s400 = m400.new Session();
        s400.propose(new ModelInput(FINANCE_FACTS, Set.of(), Map.of(), Opinion.NOT_CONSULTED, null, false));
        assertThatThrownBy(() -> s400.propose(new ModelInput(FINANCE_FACTS, Set.of(), Map.of(), Opinion.NOT_CONSULTED, null, true)))
                .isInstanceOf(GeminiClient.ProviderFailure.class);
        assertThat(s400.decision().attempts()).isEqualTo(1);
        assertThat(s400.decision().httpStatus()).isEqualTo(400);
        assertThat(s400.decision().status()).isEqualTo("SCHEMA_REJECTED");

        // 3. HTTP 200 invalid JSON on FINAL -> NEVER retries
        var cBad = new AtomicInteger();
        var mBad = new InvestigationModel(new GeminiClient(req -> {
            int n = cBad.incrementAndGet();
            if (n == 1) return wrap(TriageTransportTest.ANSWER);
            if (n == 2) return wrap(FINANCE_PLAN_NO_REQ);
            return "{\"candidates\":[{\"finishReason\":\"STOP\",\"content\":{\"parts\":[{\"text\":\"not-json\"}]}}]}";
        }), new SyntheticSource("GL01"), true, 2, 45_000L, System::nanoTime, ms -> fail("Malformed JSON must not retry"));
        var sBad = mBad.new Session();
        sBad.propose(new ModelInput(FINANCE_FACTS, Set.of(), Map.of(), Opinion.NOT_CONSULTED, null, false));
        assertThatThrownBy(() -> sBad.propose(new ModelInput(FINANCE_FACTS, Set.of(), Map.of(), Opinion.NOT_CONSULTED, null, true)))
                .isInstanceOf(GeminiClient.Rejected.class);
        assertThat(sBad.decision().attempts()).isEqualTo(1);
        assertThat(sBad.decision().status()).isEqualTo("REJECTED");

        // 4. Timeout with no HTTP response -> HTTP_STATUS=NONE, NEVER invents 5xx, NEVER retries
        lines.clear();
        var cTo = new AtomicInteger();
        var mTo = new InvestigationModel(new GeminiClient(req -> {
            int n = cTo.incrementAndGet();
            if (n == 1) return wrap(TriageTransportTest.ANSWER);
            if (n == 2) return wrap(FINANCE_PLAN_NO_REQ);
            throw new HttpTimeoutException("timed out");
        }), new SyntheticSource("GL01"), true, 2, 45_000L, System::nanoTime, ms -> fail("Timeout must not retry"));
        var sTo = mTo.new Session();
        sTo.propose(new ModelInput(FINANCE_FACTS, Set.of(), Map.of(), Opinion.NOT_CONSULTED, null, false));
        assertThatThrownBy(() -> sTo.propose(new ModelInput(FINANCE_FACTS, Set.of(), Map.of(), Opinion.NOT_CONSULTED, null, true)))
                .isInstanceOf(HttpTimeoutException.class);
        assertThat(sTo.decision().attempts()).isEqualTo(1);
        assertThat(sTo.decision().httpStatus()).isNull();
        assertThat(sTo.decision().status()).isEqualTo("TIMEOUT");
        assertThat(lines).anyMatch(l -> l.contains("STAGE=FINAL") && l.contains("HTTP_STATUS=NONE") && l.contains("RESULT=TIMEOUT"));
    }

    @Test void serializedPlanAndFinalPayloadsPreserveKnownFinanceFactsAndValidSchema() throws Exception {
        var planInput = new ModelInput(FINANCE_FACTS, Set.of(Check.DYNAMIC_PACKAGE_SOURCE),
                Map.of(), Opinion.NOT_CONSULTED, null, false);
        var finalInput = new ModelInput(FINANCE_FACTS, Set.of(Check.DYNAMIC_PACKAGE_SOURCE),
                Map.of(Check.DYNAMIC_PACKAGE_SOURCE, Finding.SOURCE_CALCULATION_FAILURE),
                Opinion.NOT_CONSULTED, null, true);

        String planJson = JSON.writeValueAsString(GeminiTriage.request(planInput));
        String finalJson = JSON.writeValueAsString(GeminiTriage.request(finalInput));

        // Both PLAN and FINAL carry exact known-finance cues and never leave Available findings blank
        assertThat(planJson)
                .contains("Operation=FINANCIAL_POSTING")
                .contains("Signature=KNOWN_FINANCE_SIGNATURE")
                .contains("01-30000064")
                .contains("FP-210023")
                .contains("ORA-20001")
                .contains("DEBIT_CREDIT_MESSAGE")
                .contains("FINANCE_HEADER_FAILED")
                .contains("Available findings=NONE")
                .contains("UNMAPPED_OTHER_ONLY");

        assertThat(finalJson)
                .contains("Operation=FINANCIAL_POSTING")
                .contains("Signature=KNOWN_FINANCE_SIGNATURE")
                .contains("DYNAMIC_PACKAGE_SOURCE=SOURCE_CALCULATION_FAILURE")
                .contains("\"maxItems\":0")
                .doesNotContain("\"enum\":[]");

        // Unseen non-finance event parses cleanly without hardcoding or falling into finance
        var unseenScope = new Domain.Scope(Domain.Mode.CONNECTED, "DEV", "DEV_DEMO_02");
        String unseenMsg = "ORA-20001: 99-55551234 underwriting endorsement check failed\nORA-06512: at \"APP\".\"PKG_UW_UNSEEN\", line 1234567";
        var parsed = EventParser.parse(unseenScope, LocalDateTime.of(2026, 12, 19, 4, 0, 0), null, "fp1", unseenMsg, null);
        assertThat(parsed.operation()).isEqualTo(Operation.OTHER);
        assertThat(parsed.leading()).isEqualTo("ORA-20001");
        assertThat(parsed.stackFrames()).isEqualTo("APP.PKG_UW_UNSEEN:1234567");
    }

    @Test void eventParserExtractsStackFramesBeforePrivateFieldStripping() {
        // Defect C-1: ORA-06512 appearing on the SAME line after "Reference Number" must still be extracted,
        // while the sensitive reference value itself is completely removed from the sanitized message!
        var devScope = new Domain.Scope(Domain.Mode.CONNECTED, "DEV", "DEV_DEMO_02");
        String raw = "ORA-20001: 01-30000064 finance header failed FP-210023 debit and credit not tallying "
                + "Reference Number : POL/2026/SECRET999 ORA-06512: at \"PREMIA_DEV.PGIPK_GL\", line 436";
        var parsed = EventParser.parse(devScope, LocalDateTime.of(2026, 12, 19, 3, 52, 3), null, "fp1", raw, null);
        assertThat(parsed.stackFrames()).isEqualTo("PREMIA_DEV.PGIPK_GL:436");
        assertThat(parsed.operation()).isEqualTo(Operation.FINANCIAL_POSTING);
        assertThat(parsed.codes()).contains("01-30000064", "FP-210023");
        assertThat(parsed.signals()).contains(Signal.DEBIT_CREDIT_MESSAGE, Signal.FINANCE_HEADER_FAILED);
        assertThat(new GlSignature.Evidence(raw).text).doesNotContain("SECRET999", "POL/2026");

        // Anonymous block backtrace is distinguished from no-stack
        String anon = "ORA-20001: error\nORA-06512: at line 12";
        assertThat(StackFrameParser.hasAnyBacktrace(anon)).isTrue();
        assertThat(StackFrameParser.extract(anon)).isEmpty();
    }

    @Test void dynamicInspectorCoversStandaloneHelperWrappedMissingInconclusiveSqlErrorAndDivergentConditions() throws Exception {
        // 1. Standalone PROCEDURE raising helper followed by PACKAGE BODY frame -> skips helper, classifies PACKAGE BODY!
        Connection helperConn = DynamicAiInvestigationTest.mockAllSource(Map.of(
                "APP:PRC_ERR_HELPER:PROCEDURE", Map.of(
                        1, "PROCEDURE PRC_ERR_HELPER IS",
                        12, "  raise_application_error(-20001, p_msg);"),
                "APP:PGIPK_GL:PACKAGE BODY", Map.of(
                        1, "PACKAGE BODY PGIPK_GL AS",
                        430, "IF l_dr_amt <> l_cr_amt THEN",
                        436, "  prc_err_helper('FP-210023');")
        ));
        var helperInsp = DynamicPackageInspector.inspect(helperConn, Set.of("APP"), "APP", List.of(
                new StackFrameParser.Frame("APP", "PRC_ERR_HELPER", 12),
                new StackFrameParser.Frame("APP", "PGIPK_GL", 436)));
        assertThat(helperInsp.finding()).isEqualTo(Finding.SOURCE_CALCULATION_FAILURE);
        assertThat(helperInsp.rowsFetched()).isGreaterThan(0);

        // 2. Same outer code (01-30000064 / FP-210023) with DIFFERENT package condition -> produces DIFFERENT FINAL finding!
        Connection configConn = DynamicAiInvestigationTest.mockAllSource(Map.of(
                "APP:PGIPK_GL:PACKAGE BODY", Map.of(
                        1, "PACKAGE BODY PGIPK_GL AS",
                        430, "SELECT COUNT(*) INTO l_cnt FROM pgim_gl_setup WHERE code = p_code;",
                        432, "IF l_cnt = 0 THEN",
                        436, "  raise_application_error(-20001, 'FP-210023');")
        ));
        var configInsp = DynamicPackageInspector.inspect(configConn, Set.of("APP"), "APP", List.of(
                new StackFrameParser.Frame("APP", "PGIPK_GL", 436)));
        assertThat(configInsp.finding()).isEqualTo(Finding.SOURCE_MISSING_CONFIGURATION);
        assertThat(configInsp.finding()).isNotEqualTo(helperInsp.finding());

        // 3. Wrapped package body -> SOURCE_WRAPPED / WRAPPED
        Connection wrappedConn = DynamicAiInvestigationTest.mockAllSource(Map.of(
                "APP:PGIPK_WRAPPED:PACKAGE BODY", Map.of(
                        1, "PACKAGE BODY PGIPK_WRAPPED wrapped\na000000\n1",
                        436, "abcd1234")
        ));
        var wrappedInsp = DynamicPackageInspector.inspect(wrappedConn, Set.of("APP"), "APP", List.of(
                new StackFrameParser.Frame("APP", "PGIPK_WRAPPED", 436)));
        assertThat(wrappedInsp.finding()).isEqualTo(Finding.SOURCE_WRAPPED);
        assertThat(wrappedInsp.outcome()).isEqualTo("WRAPPED");

        // 4. Body head visible but target line missing -> LINE_MISSING
        Connection missingLineConn = DynamicAiInvestigationTest.mockAllSource(Map.of(
                "APP:PGIPK_SHORT:PACKAGE BODY", Map.of(1, "PACKAGE BODY PGIPK_SHORT AS")
        ));
        var missingLine = DynamicPackageInspector.inspect(missingLineConn, Set.of("APP"), "APP", List.of(
                new StackFrameParser.Frame("APP", "PGIPK_SHORT", 436)));
        assertThat(missingLine.finding()).isEqualTo(Finding.CHECK_UNAVAILABLE);
        assertThat(missingLine.outcome()).isEqualTo("LINE_MISSING");

        // 5. Visible source but inconclusive branch -> SOURCE_INCONCLUSIVE / INCONCLUSIVE (distinct from CHECK_UNAVAILABLE!)
        Connection inconclusiveConn = DynamicAiInvestigationTest.mockAllSource(Map.of(
                "APP:PGIPK_PLAIN:PACKAGE BODY", Map.of(
                        1, "PACKAGE BODY PGIPK_PLAIN AS",
                        435, "l_step := 'DONE';",
                        436, "COMMIT;")
        ));
        var inconclusive = DynamicPackageInspector.inspect(inconclusiveConn, Set.of("APP"), "APP", List.of(
                new StackFrameParser.Frame("APP", "PGIPK_PLAIN", 436)));
        assertThat(inconclusive.finding()).isEqualTo(Finding.SOURCE_INCONCLUSIVE);
        assertThat(inconclusive.outcome()).isEqualTo("INCONCLUSIVE");

        // 6. No visible rows -> NO_VISIBLE_SOURCE
        Connection emptyConn = DynamicAiInvestigationTest.mockAllSource(Map.of());
        var emptyInsp = DynamicPackageInspector.inspect(emptyConn, Set.of("APP"), "APP", List.of(
                new StackFrameParser.Frame("APP", "PGIPK_GL", 436)));
        assertThat(emptyInsp.outcome()).isEqualTo("NO_VISIBLE_SOURCE");

        // 7. Wrong owner -> OWNER_OUT_OF_SCOPE
        var wrongOwner = DynamicPackageInspector.inspect(helperConn, Set.of("APP"), "APP", List.of(
                new StackFrameParser.Frame("OTHER", "PGIPK_GL", 436)));
        assertThat(wrongOwner.outcome()).isEqualTo("OWNER_OUT_OF_SCOPE");

        // 8. SQL error -> SQL_ERROR with numeric jdbcCode
        Connection sqlErrConn = mock(Connection.class);
        when(sqlErrConn.prepareStatement(contains("SYS.ALL_SOURCE"))).thenThrow(new SQLException("ORA-00942", "42000", 942));
        var sqlErr = DynamicPackageInspector.inspect(sqlErrConn, Set.of("APP"), "APP", List.of(
                new StackFrameParser.Frame("APP", "PGIPK_GL", 436)));
        assertThat(sqlErr.outcome()).isEqualTo("SQL_ERROR");
        assertThat(sqlErr.jdbcCode()).isEqualTo(942);
    }

    @Test void lpEvidenceDiagnosticEmitsMaskedSummaryWithoutSecrets() {
        var lines = new ArrayList<String>();
        AiDiagnostic.setSink(lines::add);
        AiDiagnostic.evidence(true, true, true, 52, "SOURCE_CALCULATION_FAILURE", null, true, true);
        AiDiagnostic.evidence(true, false, true, 0, "SQL_ERROR", 942, false, true);
        assertThat(lines.get(0)).isEqualTo(
                "LP_EVIDENCE | CHECK=DYNAMIC_PACKAGE_SOURCE | OFFERED=YES | REQUESTED=YES | EXECUTED=YES | ROWS=52 | OUTCOME=SOURCE_CALCULATION_FAILURE | REFRESHED=YES | INCLUDED_IN_FINAL=YES");
        assertThat(lines.get(1)).isEqualTo(
                "LP_EVIDENCE | CHECK=DYNAMIC_PACKAGE_SOURCE | OFFERED=YES | REQUESTED=NO | EXECUTED=YES | ROWS=0 | OUTCOME=SQL_ERROR | JDBC_CODE=942 | REFRESHED=NO | INCLUDED_IN_FINAL=YES");
    }

    @Test void retryAiRefreshesStaleCheckUnavailableDynamicSourceAndPassesFindingIntoFinal(@TempDir Path state) throws Exception {
        var lines = new ArrayList<String>();
        AiDiagnostic.setSink(lines::add);
        try (var db = new TestStore(state)) {
            var scope = new Domain.Scope(Domain.Mode.CONNECTED, "DEV", "DEV_DEMO_02");
            var inspected = new AtomicInteger();
            OracleSource oracle = mock(OracleSource.class);
            when(oracle.scope()).thenReturn(scope);
            when(oracle.simulated()).thenReturn(false);
            when(oracle.permitted()).thenReturn(true);
            when(oracle.scheduled()).thenReturn(true);
            when(oracle.inspectDynamicPackage(any(), any(), any(), any())).thenAnswer(inv -> {
                if (inspected.incrementAndGet() == 1) {
                    return DynamicPackageInspector.Inspection.empty(Finding.CHECK_UNAVAILABLE, "NO_VISIBLE_SOURCE");
                }
                return new DynamicPackageInspector.Inspection(Finding.SOURCE_CALCULATION_FAILURE,
                        "SOURCE_CALCULATION_FAILURE", 52, null, List.of());
            });

            // Seed one connected finance event + incident + complete poll via collector
            var at = LocalDateTime.of(2026, 12, 19, 3, 52, 3);
            var parsed = EventParser.parse(scope, at, null, "fp_dev_demo_02",
                    "ORA-20001: 01-30000064 finance header failed FP-210023 debit and credit not tallying\nORA-06512: at \"PREMIA.PGIPK_GL\", line 436",
                    null);
            var batch = new Domain.Batch(at.minusMinutes(1), at.plusSeconds(1), List.of(parsed), Domain.Quality.COMPLETE, 1, "", "key-tag-dev-02");
            db.store.accept(scope, Domain.Trigger.MANUAL, batch);
            var incident = db.query.incidents(scope).get(0);

            var calls = new AtomicInteger();
            var finalBodies = new ArrayList<String>();
            var client = new GeminiClient(req -> {
                int n = calls.incrementAndGet();
                if (n == 1) return wrap(TriageTransportTest.ANSWER); // PREFLIGHT
                if (n == 2) return wrap(FINANCE_PLAN);               // PLAN
                if (n <= 5) throw GeminiClient.classifyHttpStatus(503); // Initial FINAL fails after 3 attempts
                finalBodies.add(req);
                return wrap(FINANCE_FINAL);                          // Retry FINAL succeeds!
            });
            var model = new InvestigationModel(client, oracle, true, 2, 45_000L, System::nanoTime, ms -> {});
            var rules = new TriageRules(db.jdbc);
            var packages = new PackageReview(oracle, db.clock, state, false, "", "", "", "");
            var policy = new EvidencePolicy(db.jdbc, state, false);
            var caseEvidence = new CaseEvidence(oracle, db.jdbc, db.store, policy, rules, packages, state, false);
            caseEvidence.model(model);
            var invStore = new InvestigationStore(oracle, db.jdbc, db.query, db.store, caseEvidence, db.clock,
                    new DataSourceTransactionManager(db.data), JSON);
            var jobs = new InvestigationJobs(oracle, invStore, db.query, caseEvidence, model, db.clock, "ANALYST");
            var view = new InvestigationView(invStore, jobs, caseEvidence, db.jdbc, oracle);

            // Pass 1: Initial run gets CHECK_UNAVAILABLE on ALL_SOURCE + 503 on FINAL -> R1
            jobs.afterCollection();
            waitUntil(() -> view.panel(incident, null, null).assessment() != null
                    && !view.panel(incident, null, null).pending());
            var p1 = view.panel(incident, null, null);
            assertThat(p1.assessment().result().findings().get(Check.DYNAMIC_PACKAGE_SOURCE))
                    .isEqualTo(Finding.CHECK_UNAVAILABLE);
            assertThat(p1.canRetry()).isTrue();
            assertThat(inspected.get()).isEqualTo(1);

            // Pass 2: Retry AI clears stale CHECK_UNAVAILABLE, re-runs ALL_SOURCE, and passes finding to FINAL!
            lines.clear();
            jobs.investigate(incident.id(), p1.revision(), p1.version());
            waitUntil(() -> view.panel(incident, null, null).version() == 2
                    && !view.panel(incident, null, null).pending());
            var p2 = view.panel(incident, null, null);
            assertThat(inspected.get()).isEqualTo(2);
            assertThat(p2.assessment().result().findings().get(Check.DYNAMIC_PACKAGE_SOURCE))
                    .isEqualTo(Finding.SOURCE_CALCULATION_FAILURE);
            assertThat(p2.assessment().decision().status()).isEqualTo("ACCEPTED");
            assertThat(finalBodies).hasSize(1);
            assertThat(finalBodies.get(0)).contains("DYNAMIC_PACKAGE_SOURCE=SOURCE_CALCULATION_FAILURE");
            assertThat(lines).anyMatch(l -> l.contains("LP_EVIDENCE | CHECK=DYNAMIC_PACKAGE_SOURCE")
                    && l.contains("ROWS=52")
                    && l.contains("OUTCOME=SOURCE_CALCULATION_FAILURE")
                    && l.contains("REFRESHED=YES")
                    && l.contains("INCLUDED_IN_FINAL=YES"));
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
}
