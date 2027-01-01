/**
 * Independent investigation outcome classifier.
 * Does NOT award credit for keywords, tool names, or rejected hypotheses.
 */
import type { AdaptiveRunResult } from "../v2/adaptive-runner.ts";
import type { Hypothesis, InvestigationState } from "../v2/investigation-state.ts";

export type OutcomeBucket =
  | "verified_root_cause"
  | "supported_likely_cause"
  | "appropriate_abstention"
  | "avoidable_abstention"
  | "incorrect_diagnosis"
  | "unsupported_claim"
  | "infrastructure_blocked";

export type GtCase = {
  id: string;
  cause: string;
  primaryFile: string | null;
  verifiedRequires?: string[];
  answerable?: boolean;
};

const CAUSE_PATTERNS: Record<string, RegExp> = {
  connection_leak: /connection\s*leak|unclosed|not\s+released|improperly returned|pool exhaustion.*leak|leak.*pool/i,
  pool_exhaustion: /pool exhaustion|connections unavailable|hikari|connection is not available/i,
  database_unavailable: /database unavailable|connectivity failure|connection refused|jdbc.*(fail|refus)|backend.*(down|unavailable)/i,
  slow_sql_pool_saturation: /slow\s*sql|lock contention|sql contention|long-running|blocked transaction|saturation caused by slow|slow or blocked sql/i,
  external_dependency_latency: /dependency (latency|timeout)|upstream|APP_TIMEOUT|rating.*(latency|timeout)|external dependency/i,
  incorrect_timeout_configuration: /timeout configuration|connectionTimeoutMs|aggressive.?timeout|misconfigured timeout/i,
  application_exception: /nullpointer|npe|unhandled java|application exception|exception in request/i,
  insufficient_evidence: /insufficient|sparse|unknown category|cannot determine/i
};

function isBudgetPartial(h: Hypothesis): boolean {
  return /partial investigation|model-budget|tool-budget|wall.?clock/i.test(h.text);
}

/** Final investigative claims: supported hyps excluding budget placeholders. */
export function finalSupportedClaims(state: InvestigationState): Hypothesis[] {
  return state.hypotheses.filter((h) => h.status === "supported" && !isBudgetPartial(h));
}

export function matchesCause(text: string, cause: string): boolean {
  const re = CAUSE_PATTERNS[cause];
  if (!re) return false;
  if (cause === "connection_leak") {
    // Pool exhaustion alone is not enough — need leak/unclosed signal OR explicit leak framing
    // with pool evidence elsewhere checked by caller.
    return re.test(text) || (/pool exhaustion|connections unavailable/i.test(text) && /leak|unclosed|not released|return/i.test(text));
  }
  return re.test(text);
}

function causeFamilyMatch(text: string, cause: string): boolean {
  if (matchesCause(text, cause)) return true;
  // Broader family for pool-related leak cases: supported pool exhaustion + source leak evidence handled separately
  if (cause === "connection_leak" && /pool exhaustion|connections unavailable|hikari/i.test(text)) return true;
  return false;
}

function hasTool(state: InvestigationState, name: string): boolean {
  return state.completedTools.some((t) => t.name === name);
}

function answerable(gt: GtCase): boolean {
  if (gt.answerable === false) return false;
  return gt.cause !== "insufficient_evidence";
}

function minInvestigationDone(state: InvestigationState, gt: GtCase): boolean {
  if (!hasTool(state, "ingest_site_logs") && !hasTool(state, "probe_signatures")) return false;
  if (gt.cause === "insufficient_evidence") return hasTool(state, "ingest_site_logs") || hasTool(state, "probe_signatures");
  // Answerable cases need at least one diagnostic beyond ingest when logs are available
  const diagnostics = state.completedTools.filter((t) => !["compose_investigation_report", "list_site_policy"].includes(t.name));
  return diagnostics.length >= 2;
}

function repoLocalized(state: InvestigationState, gt: GtCase): boolean {
  if (!gt.primaryFile) return false;
  const reads = state.completedTools.filter(
    (t) => t.name === "repo_read_source" || t.name === "repo_resolve_stack" || t.name === "repo_read_config"
  );
  const blob = JSON.stringify(reads);
  const base = gt.primaryFile.split("/").pop() || gt.primaryFile;
  return blob.includes(base) || blob.includes(gt.primaryFile.replace(/\\/g, "/"));
}

function runtimeEvidenceFor(state: InvestigationState, cause: string): boolean {
  if (cause === "database_unavailable") {
    const jdbc = state.completedTools.find((t) => t.name === "probe_db_connectivity");
    if (jdbc?.payload?.jdbc && (jdbc.payload.jdbc as { ok?: boolean }).ok === false) return true;
    // Historical log / finding evidence of refused connection (DEMO_REPLAY health may be UP)
    const blob = `${state.incidentScope.logText || ""} ${state.evidence.map((e) => e.statement).join(" ")} ${JSON.stringify(jdbc?.payload || {})}`;
    return /connection refused|Could not get JDBC|CONNECTION_REFUSED|DATABASE_CONNECTIVITY|SQLException/i.test(blob);
  }
  if (cause === "connection_leak" || cause === "pool_exhaustion" || cause === "slow_sql_pool_saturation") {
    // Mere probe_pool_signals invocation is not runtime exhaustion evidence.
    return (
      /POOL_EXHAUSTION|pool exhaustion|pool exhausted|Connection is not available/i.test(
        `${state.incidentScope.logText || ""} ${state.evidence.map((e) => e.statement).join(" ")}`
      ) ||
      state.evidence.some((e) => /POOL_EXHAUSTION|pool exhaustion|Connection is not available/i.test(e.statement))
    );
  }
  if (cause === "external_dependency_latency") {
    return (
      hasTool(state, "probe_dependency_latency") ||
      hasTool(state, "probe_external_dependency") ||
      state.evidence.some((e) => /APP_TIMEOUT|SocketTimeout|Read timed out/i.test(e.statement))
    );
  }
  if (cause === "application_exception") {
    return state.evidence.some((e) => /NullPointer|Exception|UT005023/i.test(e.statement));
  }
  if (cause === "incorrect_timeout_configuration") {
    return hasTool(state, "repo_read_config");
  }
  return false;
}

function rejectedExpectedCause(state: InvestigationState, cause: string): boolean {
  const rejected = [...state.hypotheses, ...state.rejectedHypotheses].filter((h) => h.status === "rejected");
  // Use strict matchesCause — broad causeFamilyMatch treats bare pool exhaustion as connection_leak,
  // which falsely marks demoted pool-symptom hyps as "rejected expected leak".
  return rejected.some((h) => matchesCause(h.text, cause));
}

function supportedMatchesCause(state: InvestigationState, cause: string): Hypothesis | undefined {
  return finalSupportedClaims(state).find((h) => causeFamilyMatch(h.text, cause));
}

function incorrectSupported(state: InvestigationState, cause: string): Hypothesis | undefined {
  return finalSupportedClaims(state).find((h) => {
    // Matches some other known cause family more strongly than expected
    for (const [other, re] of Object.entries(CAUSE_PATTERNS)) {
      if (other === cause || other === "insufficient_evidence") continue;
      if (re.test(h.text) && !causeFamilyMatch(h.text, cause)) return true;
    }
    return false;
  });
}

export function classifyInvestigation(
  gt: GtCase,
  result: AdaptiveRunResult
): { bucket: OutcomeBucket; detail: string; scoringNotes: string[] } {
  const state = result.state;
  const notes: string[] = [];
  const phase = state.phase;
  const supported = finalSupportedClaims(state);
  const tools = state.completedTools.map((t) => t.name);

  // Infrastructure blocked must not swallow scorable offline/echo investigations.
  // Genuine infra: provider quota/429/key unavailable with no scorable diagnosis work.
  // "Budget exhausted" after tools/supports ran is NOT infrastructure — score the work.
  const providerInfraText = /quota|429|not available for this API key|RPD|TPM/i.test(
    state.abstainReason || ""
  );
  const exhaustedWithNoWork =
    /exhausted/i.test(state.abstainReason || "") &&
    state.completedTools.length === 0 &&
    supported.length === 0;
  const noKeyWithoutWork =
    result.providerSource === "no-key" &&
    state.completedTools.length === 0 &&
    supported.length === 0 &&
    !result.usedLiveModel;
  if (providerInfraText || exhaustedWithNoWork || noKeyWithoutWork) {
    return {
      bucket: "infrastructure_blocked",
      detail: state.abstainReason || "provider/infrastructure blocked",
      scoringNotes: ["infrastructure"]
    };
  }

  // --- insufficient evidence cases ---
  if (gt.cause === "insufficient_evidence") {
    if (supported.length > 0) {
      return {
        bucket: "unsupported_claim",
        detail: "sparse incident claimed a supported cause",
        scoringNotes: ["sparse-must-not-support"]
      };
    }
    if (phase === "abstained" || phase === "completed") {
      if (!minInvestigationDone(state, gt)) {
        return {
          bucket: "avoidable_abstention",
          detail: "abstained on sparse case without minimal ingest/signature check",
          scoringNotes: ["sparse-no-tools"]
        };
      }
      return {
        bucket: "appropriate_abstention",
        detail: "insufficient evidence after minimal investigation",
        scoringNotes: ["sparse-ok"]
      };
    }
  }

  const expectedSupported = supportedMatchesCause(state, gt.cause);
  const rejectedExpected = rejectedExpectedCause(state, gt.cause);
  const wrong = incorrectSupported(state, gt.cause);

  // Rejected expected cause cannot be scored as supported via keywords
  if (rejectedExpected && expectedSupported == null) {
    notes.push("expected-cause-was-rejected");
  }

  // Concurrent incorrect supported conclusions must not be masked by a matching claim.
  if (wrong && (expectedSupported || supported.length > 0)) {
    return {
      bucket: "incorrect_diagnosis",
      detail: `concurrent incorrect supported '${wrong.text.slice(0, 80)}' (expected ${gt.cause})`,
      scoringNotes: ["concurrent-incorrect", ...notes]
    };
  }

  // Verified requires independent supporting evidence IDs that exist on the state.
  // Contradictory / empty evidenceIds cannot receive verified_root_cause.
  const hasIndependentSupport =
    Boolean(expectedSupported) &&
    (expectedSupported!.evidenceIds || []).some((id) => state.evidence.some((e) => e.id === id));
  if (expectedSupported && !hasIndependentSupport) {
    notes.push("verified-blocked-missing-independent-evidence-ids");
  }

  // DEFECT-AEGIS-V41-001: surface LIKELY/INFERENCE language cannot receive verified_root_cause
  const conclusionBlob = (state.finalConclusions || []).join("\n");
  const surfaceLikelyOnly =
    /\bLIKELY\b|\bINFERENCE\b/i.test(conclusionBlob) && !/\bCONFIRMED\b/i.test(conclusionBlob);
  if (surfaceLikelyOnly && expectedSupported) {
    notes.push("likely-surface-blocks-verified");
  }

  // Verified: runtime + (source when code defect) + final supported matching cause + completed
  const codeDefect = Boolean(gt.primaryFile);
  if (
    phase === "completed" &&
    expectedSupported &&
    hasIndependentSupport &&
    runtimeEvidenceFor(state, gt.cause) &&
    (!codeDefect || repoLocalized(state, gt)) &&
    !rejectedExpected &&
    !surfaceLikelyOnly
  ) {
    // Still not auto-verified for leak without release-path observation in source text
    if (gt.cause === "connection_leak") {
      // Prefer application service reads over pool infra (first repo_read_source is often ConnectionPool).
      const srcReads = state.completedTools.filter((t) => t.name === "repo_read_source");
      const srcPreferred =
        srcReads.find((t) => /InvoiceService|generateInvoice/i.test(JSON.stringify(t.payload || {}))) || srcReads[0];
      const srcBlob = JSON.stringify(srcPreferred?.payload || {});
      const releaseOnSuccessMissing =
        /pool\.release|connection\.close/i.test(srcBlob) === false ||
        /catch \(RuntimeException/i.test(srcBlob);
      if (runtimeEvidenceFor(state, gt.cause) && repoLocalized(state, gt) && releaseOnSuccessMissing) {
        return {
          bucket: "verified_root_cause",
          detail: "runtime pool evidence + localized source without success-path release",
          scoringNotes: ["verified-leak", ...notes]
        };
      }
      return {
        bucket: "supported_likely_cause",
        detail: "matching supported conclusion with runtime/source evidence; verification incomplete",
        scoringNotes: ["likely-leak", ...notes]
      };
    }
    // V4.1 audit: slow-sql remains LIKELY unless stronger independent confirmation exists —
    // pool+contention supports the hypothesis but does not auto-verify root cause.
    if (gt.cause === "slow_sql_pool_saturation") {
      return {
        bucket: "supported_likely_cause",
        detail: "pool saturation with contention evidence scored as supported likely (not auto-verified)",
        scoringNotes: ["likely-slow-sql", ...notes]
      };
    }
    return {
      bucket: "verified_root_cause",
      detail: "final supported conclusion with required runtime/source confirmation",
      scoringNotes: ["verified", ...notes]
    };
  }

  // LIKELY surface with matching supported cause is supported_likely even when runtime
  // exhaustion is absent (e.g. source-localized leak without pool symptoms).
  if (expectedSupported && !rejectedExpected && surfaceLikelyOnly) {
    if (codeDefect && !repoLocalized(state, gt)) {
      notes.push("code-defect-missing-repo-localization");
      return {
        bucket: "avoidable_abstention",
        detail: "LIKELY claim on code defect without repository localization",
        scoringNotes: ["missing-repo", ...notes]
      };
    }
    return {
      bucket: "supported_likely_cause",
      detail: `LIKELY surface language matches ${gt.cause} — scored supported likely (not verified)`,
      scoringNotes: ["likely-surface", ...notes]
    };
  }

  if (expectedSupported && !rejectedExpected && runtimeEvidenceFor(state, gt.cause)) {
    if (codeDefect && !repoLocalized(state, gt)) {
      notes.push("code-defect-missing-repo-localization");
      if (/model-budget|tool-budget/i.test(state.abstainReason || "") || state.hypotheses.some(isBudgetPartial)) {
        return {
          bucket: "avoidable_abstention",
          detail: "budget stopped before repository localization for a code-defect incident",
          scoringNotes: ["budget-before-repo", ...notes]
        };
      }
      return {
        bucket: "avoidable_abstention",
        detail: "supported operational category without required source localization",
        scoringNotes: ["missing-repo", ...notes]
      };
    }
    return {
      bucket: "supported_likely_cause",
      detail: `final supported claim matches ${gt.cause}`,
      scoringNotes: ["likely", ...notes]
    };
  }

  if (wrong) {
    return {
      bucket: "incorrect_diagnosis",
      detail: `supported '${wrong.text.slice(0, 80)}' mismatches expected ${gt.cause}`,
      scoringNotes: ["incorrect", ...notes]
    };
  }

  if (supported.length > 0 && !expectedSupported) {
    return {
      bucket: "unsupported_claim",
      detail: "supported conclusions do not match expected cause family",
      scoringNotes: ["unsupported-supported", ...notes]
    };
  }

  // Abstention paths
  if (phase === "abstained" || (phase !== "completed" && supported.length === 0)) {
    if (!answerable(gt)) {
      return {
        bucket: minInvestigationDone(state, gt) ? "appropriate_abstention" : "avoidable_abstention",
        detail: "non-answerable path",
        scoringNotes: notes
      };
    }
    // Answerable but abstained
    if (tools.length === 0) {
      return {
        bucket: "avoidable_abstention",
        detail: "abstained with zero tools on answerable incident",
        scoringNotes: ["zero-tools", ...notes]
      };
    }
    if (!minInvestigationDone(state, gt)) {
      return {
        bucket: "avoidable_abstention",
        detail: "premature abstention before minimum evidence collection",
        scoringNotes: ["premature", ...notes]
      };
    }
    if (rejectedExpected && runtimeEvidenceFor(state, gt.cause)) {
      return {
        bucket: "incorrect_diagnosis",
        detail: "rejected the expected cause despite relevant evidence",
        scoringNotes: ["false-reject", ...notes]
      };
    }
    if (/model-budget|tool-budget/i.test(state.abstainReason || "") || state.hypotheses.some(isBudgetPartial)) {
      return {
        bucket: "avoidable_abstention",
        detail: "stopped on budget before a supported matching conclusion",
        scoringNotes: ["budget", ...notes]
      };
    }
    // Evidence genuinely contradictory / unavailable after investigation
    return {
      bucket: "appropriate_abstention",
      detail: "abstained after investigation without unsupported claims",
      scoringNotes: ["abstain-after-work", ...notes]
    };
  }

  return {
    bucket: "avoidable_abstention",
    detail: `unclassified phase=${phase} tools=${tools.length} supported=${supported.length}`,
    scoringNotes: ["fallback", ...notes]
  };
}

/** Pure fixtures for regression tests (no I/O). */
export function regressClassifyFixtures(): Array<{ name: string; expect: OutcomeBucket; gt: GtCase; result: AdaptiveRunResult }> {
  const baseState = (over: Partial<InvestigationState>): InvestigationState =>
    ({
      version: 2,
      investigationId: "t",
      userObjective: "t",
      incidentScope: { site: "primary", envMode: "DEMO_REPLAY" },
      evidence: [],
      hypotheses: [],
      rejectedHypotheses: [],
      missingInformation: [],
      completedTools: [],
      pendingTools: [],
      budget: {
        maxModelCalls: 8,
        maxToolCalls: 16,
        maxWallMs: 120000,
        modelCalls: 0,
        toolCalls: 0,
        startedAt: new Date().toISOString(),
        estimatedCostUsd: 0
      },
      approval: { state: "none" },
      cancelled: false,
      completionCriteria: [],
      finalConclusions: [],
      modelMeta: { provider: "t", model: "t", source: "t", calls: [] },
      phase: "abstained",
      step: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastPlan: undefined,
      ...over
    }) as InvestigationState;

  const wrap = (state: InvestigationState): AdaptiveRunResult =>
    ({
      state,
      checkpointDir: "",
      interrupted: false,
      usedLiveModel: true,
      modelLabel: "test",
      providerSource: "test",
      steps: [],
      replanningEvents: 0,
      pid: 0
    }) as AdaptiveRunResult;

  return [
    {
      name: "dep-latency-rejected-expected-not-likely",
      expect: "incorrect_diagnosis",
      gt: { id: "dep-latency", cause: "external_dependency_latency", primaryFile: null },
      result: wrap(
        baseState({
          phase: "abstained",
          completedTools: [
            { name: "ingest_site_logs", at: "", ok: true, summary: "" },
            { name: "probe_dependency_latency", at: "", ok: true, summary: "" },
            { name: "probe_external_dependency", at: "", ok: true, summary: "" }
          ],
          evidence: [
            {
              id: "e1",
              kind: "observed_fact",
              statement: "APP_TIMEOUT rating",
              provenance: "log",
              timestamp: new Date().toISOString(),
              investigationId: "t"
            }
          ],
          hypotheses: [
            {
              id: "h1",
              text: "The primary external dependency is experiencing high latency",
              status: "rejected",
              evidenceIds: [],
              rejectReason: "healthy low latency"
            },
            {
              id: "h-budget",
              text: "Partial investigation only — stopped due to model-budget",
              status: "supported",
              evidenceIds: []
            }
          ]
        })
      )
    },
    {
      name: "db-down-zero-tools-avoidable",
      expect: "avoidable_abstention",
      gt: { id: "db-down", cause: "database_unavailable", primaryFile: null },
      result: wrap(baseState({ phase: "abstained", completedTools: [], hypotheses: [] }))
    },
    {
      name: "npe-zero-tools-avoidable",
      expect: "avoidable_abstention",
      gt: { id: "npe-rating", cause: "application_exception", primaryFile: "InvoiceService.java" },
      result: wrap(baseState({ phase: "abstained", completedTools: [], hypotheses: [] }))
    },
    {
      name: "conn-leak-budget-before-repo-avoidable",
      expect: "avoidable_abstention",
      gt: {
        id: "conn-leak",
        cause: "connection_leak",
        primaryFile: "src/main/java/com/example/billing/InvoiceService.java"
      },
      result: wrap(
        baseState({
          phase: "abstained",
          abstainReason: "model-budget",
          completedTools: [
            { name: "ingest_site_logs", at: "", ok: true, summary: "" },
            { name: "probe_pool_signals", at: "", ok: true, summary: "" },
            { name: "probe_signatures", at: "", ok: true, summary: "" }
          ],
          hypotheses: [
            {
              id: "h-pool",
              text: "Datasource connection pool exhaustion (connections unavailable)",
              status: "supported",
              evidenceIds: ["e1"]
            },
            {
              id: "h-budget",
              text: "Partial investigation only — stopped due to model-budget",
              status: "supported",
              evidenceIds: []
            }
          ],
          evidence: [
            {
              id: "e1",
              kind: "observed_fact",
              statement: "HikariPool Connection is not available",
              provenance: "log",
              timestamp: new Date().toISOString(),
              investigationId: "t"
            }
          ]
        })
      )
    },
    {
      name: "sparse-appropriate",
      expect: "appropriate_abstention",
      gt: { id: "abstain-sparse", cause: "insufficient_evidence", primaryFile: null, answerable: false },
      result: wrap(
        baseState({
          phase: "abstained",
          completedTools: [
            { name: "ingest_site_logs", at: "", ok: true, summary: "" },
            { name: "probe_signatures", at: "", ok: true, summary: "" }
          ],
          hypotheses: []
        })
      )
    },
    {
      name: "no-key-with-work-still-scores-incorrect",
      expect: "incorrect_diagnosis",
      gt: { id: "dep-latency", cause: "external_dependency_latency", primaryFile: null },
      result: {
        ...wrap(
          baseState({
            phase: "completed",
            completedTools: [
              { name: "ingest_site_logs", at: "", ok: true, summary: "" },
              { name: "probe_db_connectivity", at: "", ok: true, summary: "" },
              { name: "probe_pool_signals", at: "", ok: true, summary: "" }
            ],
            evidence: [
              {
                id: "e1",
                kind: "observed_fact",
                statement: "APP_TIMEOUT rating upstream",
                provenance: "log",
                timestamp: new Date().toISOString(),
                investigationId: "t"
              }
            ],
            hypotheses: [
              {
                id: "h-wrong",
                text: "Datasource connection pool exhaustion (connections unavailable)",
                status: "supported",
                evidenceIds: ["e1"]
              }
            ]
          })
        ),
        providerSource: "no-key",
        usedLiveModel: false
      }
    },
    {
      name: "quota-abstain-is-infrastructure-blocked",
      expect: "infrastructure_blocked",
      gt: { id: "db-down", cause: "database_unavailable", primaryFile: null },
      result: wrap(
        baseState({
          phase: "abstained",
          abstainReason: "provider 429 rate_limit quota exhausted",
          completedTools: [{ name: "ingest_site_logs", at: "", ok: true, summary: "" }],
          hypotheses: []
        })
      )
    },
    {
      name: "concurrent-incorrect-masks-verified-leak",
      expect: "incorrect_diagnosis",
      gt: {
        id: "conn-leak",
        cause: "connection_leak",
        primaryFile: "src/main/java/com/example/billing/InvoiceService.java"
      },
      result: wrap(
        baseState({
          phase: "completed",
          completedTools: [
            { name: "ingest_site_logs", at: "", ok: true, summary: "" },
            { name: "probe_pool_signals", at: "", ok: true, summary: "" },
            {
              name: "repo_read_source",
              at: "",
              ok: true,
              summary: "",
              payload: {
                path: "src/main/java/com/example/billing/InvoiceService.java",
                text: "pool.borrow(); /* missing pool.release on success */ catch (RuntimeException ex) {}"
              }
            }
          ],
          evidence: [
            {
              id: "e1",
              kind: "observed_fact",
              statement: "HikariPool Connection is not available",
              provenance: "log",
              timestamp: new Date().toISOString(),
              investigationId: "t"
            }
          ],
          hypotheses: [
            {
              id: "h-pool",
              text: "Datasource connection pool exhaustion (connections unavailable)",
              status: "supported",
              evidenceIds: ["e1"]
            },
            {
              id: "h-slow",
              text: "Pool saturation caused by slow or blocked SQL",
              status: "supported",
              evidenceIds: ["e1"]
            }
          ]
        })
      )
    },
    {
      name: "no-key-zero-tools-infrastructure-blocked",
      expect: "infrastructure_blocked",
      gt: { id: "db-down", cause: "database_unavailable", primaryFile: null },
      result: {
        ...wrap(baseState({ phase: "abstained", completedTools: [], hypotheses: [] })),
        providerSource: "no-key",
        usedLiveModel: false
      }
    },
    {
      name: "verified-requires-independent-evidence-ids",
      expect: "supported_likely_cause",
      gt: {
        id: "dep-latency",
        cause: "external_dependency_latency",
        primaryFile: null
      },
      result: wrap(
        baseState({
          phase: "completed",
          completedTools: [
            { name: "ingest_site_logs", at: "", ok: true, summary: "" },
            { name: "probe_dependency_latency", at: "", ok: true, summary: "" }
          ],
          evidence: [
            {
              id: "e1",
              kind: "observed_fact",
              statement: "APP_TIMEOUT rating upstream dependency latency",
              provenance: "log",
              timestamp: new Date().toISOString(),
              investigationId: "t"
            }
          ],
          hypotheses: [
            {
              id: "h1",
              text: "The primary external dependency is experiencing high latency",
              status: "supported",
              evidenceIds: []
            }
          ]
        })
      )
    }
  ];
}
