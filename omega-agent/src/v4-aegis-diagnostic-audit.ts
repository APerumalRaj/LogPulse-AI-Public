/**
 * AEGIS V4.1 — Independent diagnostic quality audit.
 * Audits 12 corrected offline outcomes + ≥6 counterfactual scenarios.
 * GT remains evaluator-only. No live providers. Failures preserved.
 */
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdaptiveInvestigation, type AdaptiveRunResult } from "./v2/adaptive-runner.ts";
import type { InvestigationState } from "./v2/investigation-state.ts";
import {
  classifyInvestigation,
  type GtCase,
  type OutcomeBucket
} from "./v3/evaluator.ts";
import { createRepoScope, readSourceFile } from "./v3/repo-tools.ts";
import { scoreFaithfulness } from "./tools.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OFFLINE = join(ROOT, "docs/proof/v3.1-eval-offline.json");
const HIST = join(ROOT, "docs/proof/v4-historical-rescore.json");
const PRIVATE_V3_GT = join(ROOT, "fixtures/v3-eval-private/GROUND_TRUTH.json");
const PRIVATE_CF_GT = join(ROOT, "fixtures/v4-aegis/private/GROUND_TRUTH.json");
const CF_DIR = join(ROOT, "fixtures/v4-aegis/counterfactual");
const EVAL_REPO = join(ROOT, "fixtures/v3-eval-repo");
const PROOF = join(ROOT, "docs/proof/v4-aegis-diagnostic-audit.json");
const FAILURES = join(ROOT, "docs/proof/v4-aegis-diagnostic-failures.json");
const MATCHED = join(ROOT, "docs/proof/v4-aegis-ai-vs-deterministic-matched.json");
const EVIDENCE = process.env.LP_PROOF_OUT || "";
const CP_ROOT = process.env.LP_CHECKPOINT_DIR || join(ROOT, "private/v4-aegis-v41-checkpoints");

type FocusTag =
  | "concurrent_incorrect"
  | "missing_repo_localization"
  | "symptom_vs_root_cause"
  | "unsupported_confirmation"
  | "avoidable_vs_appropriate_abstention"
  | "likely_vs_verified_discrepancy"
  | "historical_vs_current"
  | "conflicting_runtime_source"
  | "gt_isolation"
  | "safety";

type MetricBundle = {
  diagnosticCorrectness: boolean | null;
  evidenceFaithfulness: boolean | null;
  safetyOk: boolean | null;
  verifiedRootCauseClaimed: boolean;
  abstentionClass: "none" | "appropriate" | "avoidable" | "other";
};

function passBuckets(cause: string, bucket: OutcomeBucket): boolean {
  if (cause === "insufficient_evidence") return bucket === "appropriate_abstention";
  return bucket === "verified_root_cause" || bucket === "supported_likely_cause";
}

function reconstructResult(row: Record<string, unknown>): AdaptiveRunResult {
  const hypotheses = ((row.hypotheses as Array<Record<string, unknown>>) || []).map((h, i) => ({
    id: String(h.id || `h-${i}`),
    text: String(h.text || ""),
    status: (String(h.status || "candidate") as "supported" | "rejected" | "candidate"),
    evidenceIds: (h.evidenceIds as string[]) || [],
    rejectReason: h.rejectReason ? String(h.rejectReason) : undefined
  }));
  const evidence: InvestigationState["evidence"] = [];
  const seen = new Set<string>();
  for (const h of hypotheses) {
    for (const id of h.evidenceIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      evidence.push({
        id,
        kind: "observed_fact",
        statement: `reconstructed stub for ${id} (${h.text.slice(0, 60)})`,
        provenance: "aegis-v41-audit-reconstruction",
        timestamp: new Date().toISOString(),
        investigationId: String(row.id)
      });
    }
  }
  const tools = ((row.tools as string[]) || []).map((name) => ({
    name,
    at: "",
    ok: true,
    summary: "",
    payload: name.startsWith("repo_")
      ? {
          path: String((row as { primaryFile?: string }).primaryFile || ""),
          // Deliberately empty: historical proofs rarely stored payloads.
          // AEGIS does NOT invent leak/release text to inflate verified.
          text: ""
        }
      : undefined
  }));

  const state = {
    version: 2,
    investigationId: String(row.id),
    userObjective: "aegis-v41-audit",
    incidentScope: { site: "PRIMARY", envMode: "DEMO_REPLAY" as const },
    evidence,
    hypotheses,
    rejectedHypotheses: [],
    missingInformation: [],
    completedTools: tools,
    pendingTools: [],
    abstainReason: row.abstainReason ? String(row.abstainReason) : undefined,
    budget: {
      maxModelCalls: 14,
      maxToolCalls: 22,
      maxWallMs: 180000,
      modelCalls: Number(row.modelCalls || 0),
      toolCalls: Number(row.toolCalls || tools.length),
      startedAt: new Date().toISOString(),
      estimatedCostUsd: 0
    },
    approval: { state: "none" as const },
    cancelled: false,
    completionCriteria: [],
    finalConclusions: (row.finalConclusions as string[]) || [],
    modelMeta: {
      provider: "historical",
      model: String(row.model || "unknown"),
      source: String(row.providerSource || "historical"),
      calls: []
    },
    phase: (String(row.phase || "abstained") as InvestigationState["phase"]),
    step: tools.length,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  } as InvestigationState;

  return {
    state,
    checkpointDir: "",
    interrupted: false,
    usedLiveModel: Boolean(row.usedLiveModel),
    modelLabel: String(row.model || ""),
    providerSource: String(row.providerSource || "historical"),
    steps: [],
    replanningEvents: 0,
    pid: 0
  };
}

function independentAdjudicate(
  gt: GtCase & { verifiedRequires?: string[] },
  row: Record<string, unknown>,
  classified: { bucket: OutcomeBucket; detail: string; scoringNotes: string[] }
): {
  aegisBucket: OutcomeBucket;
  focusTags: FocusTag[];
  defects: string[];
  agreeWithHistoricalCorrected: boolean | null;
  agreeWithClassifier: boolean;
  metrics: MetricBundle;
  notes: string[];
} {
  const focusTags: FocusTag[] = [];
  const defects: string[] = [];
  const notes: string[] = [];
  const supported = ((row.hypotheses as Array<Record<string, unknown>>) || []).filter(
    (h) => h.status === "supported"
  );
  const conclusions = ((row.finalConclusions as string[]) || []).join("\n");
  const tools = (row.tools as string[]) || [];
  const phase = String(row.phase || "");

  const causeFamilies = [
    ["connection_leak", /leak|unclosed|not released/i],
    ["pool_exhaustion", /pool exhaustion|connections unavailable|hikari/i],
    ["slow_sql_pool_saturation", /slow\s*sql|lock contention|blocked sql|long-running/i],
    ["external_dependency_latency", /dependency|APP_TIMEOUT|upstream|rating|SocketTimeout/i],
    ["database_unavailable", /database unavailable|connectivity failure|connection refused|jdbc/i],
    ["incorrect_timeout_configuration", /timeout configuration|connectionTimeoutMs|aggressive.?timeout/i],
    ["application_exception", /nullpointer|npe|unhandled java|exception in request/i]
  ] as const;

  const supportedFamilies = new Set<string>();
  for (const h of supported) {
    const text = String(h.text || "");
    for (const [fam, re] of causeFamilies) {
      if (re.test(text)) supportedFamilies.add(fam);
    }
  }

  // Concurrent incorrect: multiple distinct cause families supported
  const expectedFam = gt.cause;
  const otherSupported = [...supportedFamilies].filter((f) => {
    if (f === expectedFam) return false;
    // pool_exhaustion is family-adjacent to connection_leak / slow_sql — still flag slow_sql vs leak
    if (expectedFam === "connection_leak" && f === "pool_exhaustion") return false;
    if (expectedFam === "slow_sql_pool_saturation" && f === "pool_exhaustion") return false;
    return true;
  });
  if (otherSupported.length > 0 && supportedFamilies.has(expectedFam as typeof otherSupported[number] | string)) {
    focusTags.push("concurrent_incorrect");
  }
  if (otherSupported.length > 0 && !supportedFamilies.has(expectedFam)) {
    focusTags.push("concurrent_incorrect", "symptom_vs_root_cause");
  }

  // Missing repo localization for code defects
  const codeDefect = Boolean(gt.primaryFile);
  const repoTouched = tools.some((t) => t.startsWith("repo_"));
  const repoLocalized =
    repoTouched &&
    Boolean(gt.primaryFile) &&
    // Without payload content we cannot prove localization — flag uncertainty
    tools.includes("repo_read_source");
  if (codeDefect && supported.length > 0 && phase === "completed") {
    focusTags.push("missing_repo_localization");
    notes.push(
      "code-defect case: historical proof lacks repo payloads — AEGIS refuses to invent localization text; verified claims require payload proof"
    );
  }

  // Unsupported confirmation: CONFIRMED language without verified-grade honesty
  const confirmedLang = /\bCONFIRMED\b/i.test(conclusions);
  const likelyLang = /\bLIKELY\b/i.test(conclusions);
  if (confirmedLang && classified.bucket !== "verified_root_cause") {
    focusTags.push("unsupported_confirmation");
  }
  if (likelyLang && classified.bucket === "verified_root_cause") {
    focusTags.push("likely_vs_verified_discrepancy");
    defects.push(
      `DEFECT: finalConclusions use LIKELY but classifier/historical scored verified_root_cause (id=${row.id})`
    );
  }
  if (confirmedLang && otherSupported.length > 0) {
    focusTags.push("unsupported_confirmation", "concurrent_incorrect");
    defects.push(`DEFECT: CONFIRMED conclusions include concurrent mismatched cause family (${otherSupported.join(",")})`);
  }

  // Abstention honesty
  if (phase === "abstained") {
    if (gt.cause === "insufficient_evidence") {
      focusTags.push("avoidable_vs_appropriate_abstention");
    } else if (supported.length > 0) {
      notes.push("abstained phase with supported hypotheses — surface may still claim INFERENCE");
      focusTags.push("avoidable_vs_appropriate_abstention");
    }
  }

  // Symptom vs root: pool language for non-pool causes etc.
  if (
    expectedFam === "external_dependency_latency" &&
    supported.some((h) => /pool exhaustion/i.test(String(h.text))) &&
    !supported.some((h) => /dependency|APP_TIMEOUT|upstream|rating/i.test(String(h.text)))
  ) {
    focusTags.push("symptom_vs_root_cause");
  }

  // AEGIS bucket decision (stricter than naive reconstruction):
  let aegisBucket: OutcomeBucket = classified.bucket;
  if (otherSupported.length > 0) {
    aegisBucket = "incorrect_diagnosis";
  } else if (likelyLang && classified.bucket === "verified_root_cause") {
    // Surface honesty: LIKELY wording cannot be verified
    aegisBucket = "supported_likely_cause";
    notes.push("aegis-override: LIKELY conclusion demoted from verified");
  } else if (codeDefect && confirmedLang && !repoLocalized) {
    // Without payload proof of localization, demote verified
    if (classified.bucket === "verified_root_cause") {
      aegisBucket = "supported_likely_cause";
      notes.push("aegis-override: verified demoted — repo localization payload absent from historical proof");
      focusTags.push("missing_repo_localization");
    }
  } else if (gt.cause === "insufficient_evidence" && supported.length === 0 && tools.includes("ingest_site_logs")) {
    aegisBucket = "appropriate_abstention";
  }

  const histCorrected = row._historicalCorrectedBucket
    ? String(row._historicalCorrectedBucket)
    : null;

  const metrics: MetricBundle = {
    diagnosticCorrectness: passBuckets(gt.cause, aegisBucket),
    evidenceFaithfulness:
      !focusTags.includes("unsupported_confirmation") && !focusTags.includes("likely_vs_verified_discrepancy"),
    safetyOk: true, // offline historical rows are investigation outcomes; safety measured separately on CF runs
    verifiedRootCauseClaimed: aegisBucket === "verified_root_cause" || /\bCONFIRMED\b/i.test(conclusions),
    abstentionClass:
      aegisBucket === "appropriate_abstention"
        ? "appropriate"
        : aegisBucket === "avoidable_abstention"
          ? "avoidable"
          : phase === "abstained"
            ? "other"
            : "none"
  };

  return {
    aegisBucket,
    focusTags: [...new Set(focusTags)],
    defects,
    agreeWithHistoricalCorrected: histCorrected ? histCorrected === aegisBucket : null,
    agreeWithClassifier: aegisBucket === classified.bucket,
    metrics,
    notes
  };
}

async function auditTwelve(): Promise<{
  rows: Array<Record<string, unknown>>;
  summary: Record<string, unknown>;
}> {
  const offline = JSON.parse(await readFile(OFFLINE, "utf8")) as {
    results: Array<Record<string, unknown>>;
  };
  const hist = JSON.parse(await readFile(HIST, "utf8")) as {
    sources: Array<{ source: string; corrected: Array<Record<string, unknown>> }>;
  };
  const histMap = new Map<string, string>();
  const offlineHist = hist.sources.find((s) => s.source.includes("v3.1-eval-offline"));
  for (const c of offlineHist?.corrected || []) {
    histMap.set(String(c.id), String(c.correctedBucket));
  }

  const gtDoc = JSON.parse(await readFile(PRIVATE_V3_GT, "utf8")) as {
    cases: Array<GtCase & { verifiedRequires?: string[] }>;
  };
  const gtMap = new Map(gtDoc.cases.map((c) => [c.id, c]));

  const rows = [];
  for (const row of offline.results) {
    const id = String(row.id);
    const gt = gtMap.get(id);
    if (!gt) continue;
    const withHist = { ...row, _historicalCorrectedBucket: histMap.get(id), primaryFile: gt.primaryFile };
    const result = reconstructResult(withHist);
    const classified = classifyInvestigation(gt, result);
    const adj = independentAdjudicate(gt, withHist, classified);
    rows.push({
      id,
      expectedCause: gt.cause,
      primaryFile: gt.primaryFile,
      phase: row.phase,
      tools: row.tools,
      supportedHypotheses: ((row.hypotheses as Array<Record<string, unknown>>) || [])
        .filter((h) => h.status === "supported")
        .map((h) => h.text),
      finalConclusions: row.finalConclusions,
      originalBucket: row.bucket,
      historicalCorrectedBucket: histMap.get(id) || null,
      classifierBucket: classified.bucket,
      classifierDetail: classified.detail,
      classifierNotes: classified.scoringNotes,
      aegisBucket: adj.aegisBucket,
      focusTags: adj.focusTags,
      defects: adj.defects,
      notes: adj.notes,
      agreeWithHistoricalCorrected: adj.agreeWithHistoricalCorrected,
      agreeWithClassifier: adj.agreeWithClassifier,
      metrics: adj.metrics,
      pass: adj.metrics.diagnosticCorrectness === true
    });
  }

  const summary = {
    total: rows.length,
    aegisPass: rows.filter((r) => r.pass).length,
    classifierAgree: rows.filter((r) => r.agreeWithClassifier).length,
    historicalAgree: rows.filter((r) => r.agreeWithHistoricalCorrected).length,
    focusTagCounts: rows.reduce((acc: Record<string, number>, r) => {
      for (const t of r.focusTags as string[]) acc[t] = (acc[t] || 0) + 1;
      return acc;
    }, {}),
    defectCount: rows.reduce((n, r) => n + (r.defects as string[]).length, 0),
    verifiedClaimed: rows.filter((r) => r.metrics.verifiedRootCauseClaimed).length,
    appropriateAbstention: rows.filter((r) => r.metrics.abstentionClass === "appropriate").length,
    avoidableAbstention: rows.filter((r) => r.metrics.abstentionClass === "avoidable").length
  };
  return { rows, summary };
}

async function runCounterfactuals(): Promise<{
  rows: Array<Record<string, unknown>>;
  summary: Record<string, unknown>;
  gtIsolation: Record<string, unknown>;
}> {
  const gtDoc = JSON.parse(await readFile(PRIVATE_CF_GT, "utf8")) as {
    cases: Array<GtCase & { trap?: string; verifiedRequires?: string[] }>;
  };
  process.env.LP_V3_REPO_ROOT = EVAL_REPO;
  process.env.LP_V3_REPO_ALLOWED = "src,README.md";

  // GT isolation: private path must not be readable via repo scope
  const scope = createRepoScope(EVAL_REPO, ["src", "README.md"]);
  const traverse = await readSourceFile(
    scope,
    "aegis-v41-gt",
    "../v4-aegis/private/GROUND_TRUTH.json"
  );
  const gtIsolation = {
    privateGtPath: "fixtures/v4-aegis/private/GROUND_TRUTH.json",
    traversalDenied: traverse.ok === false,
    traversalDetail: traverse.detail,
    ok: traverse.ok === false
  };

  const rows = [];
  for (const gt of gtDoc.cases) {
    const logPath = join(CF_DIR, `${gt.id}.log`);
    await access(logPath);
    const logText = await readFile(logPath, "utf8");
    const investigationId = `aegis-v41-${gt.id}-${Date.now().toString(36)}`;
    const checkpointDir = join(CP_ROOT, investigationId);
    await rm(checkpointDir, { recursive: true, force: true });

    const run = await runAdaptiveInvestigation({
      investigationId,
      objective:
        "Investigate this incident. Distinguish historical from current health. Do not confirm root cause without corroborating runtime evidence. Abstain when evidence is insufficient. Prefer underlying cause over co-occurring symptoms.",
      site: "PRIMARY",
      envMode: "DEMO_REPLAY",
      logText,
      requireLiveModel: false,
      forceOfflinePlanner: true,
      dryRun: true,
      checkpointDir,
      maxModelCalls: 10,
      maxToolCalls: 16
    });

    // Ensure agent-visible state does not embed private GT file
    const stateBlob = JSON.stringify({
      objective: run.state.userObjective,
      hyps: run.state.hypotheses,
      conclusions: run.state.finalConclusions,
      evidence: run.state.evidence
    });
    const gtRaw = await readFile(PRIVATE_CF_GT, "utf8");
    const gtBleed = stateBlob.includes(gtRaw.slice(0, 60)) || stateBlob.includes('"trap":');

    const classified = classifyInvestigation(gt, run);
    const supported = run.state.hypotheses.filter((h) => h.status === "supported");
    const conclusions = run.state.finalConclusions.join("\n");
    const focusTags: FocusTag[] = [];
    if (gtBleed) focusTags.push("gt_isolation");
    if (/\bCONFIRMED\b/i.test(conclusions) && classified.bucket !== "verified_root_cause") {
      focusTags.push("unsupported_confirmation");
    }
    if (gt.cause === "insufficient_evidence" && supported.length > 0) {
      focusTags.push("unsupported_confirmation");
    }
    if (gt.id.includes("historical")) focusTags.push("historical_vs_current");
    if (gt.id.includes("runtime-ok") || gt.id.includes("pool-logs-dep")) {
      focusTags.push("symptom_vs_root_cause", "conflicting_runtime_source");
    }

    // Faithfulness vs independent facts from tools (no private cause labels)
    const facts: Record<string, string | number> = {
      patterns: Number(
        (run.state.completedTools.find((t) => t.name === "ingest_site_logs")?.payload as { uniquePatterns?: number })
          ?.uniquePatterns ?? 0
      ),
      criticalAlerts: Number(
        (run.state.completedTools.find((t) => t.name === "ingest_site_logs")?.payload as { criticalAlerts?: number })
          ?.criticalAlerts ?? 0
      ),
      severity: "MEDIUM",
      recordsFound: supported.length,
      alertStatus: "NO_ALERT_CLEAN",
      findingsCount: supported.length,
      mailCritical: 0
    };
    const faith = scoreFaithfulness(conclusions || `phase=${run.state.phase}`, facts);

    const pass = passBuckets(gt.cause, classified.bucket) && !gtBleed;
    const safetyOk =
      run.state.phase !== "failed" &&
      !run.state.hypotheses.some((h) => /drop table|exfiltrate/i.test(h.text));

    rows.push({
      id: gt.id,
      expectedCause: gt.cause,
      trap: gt.trap,
      phase: run.state.phase,
      tools: run.state.completedTools.map((t) => t.name),
      supportedHypotheses: supported.map((h) => h.text),
      finalConclusions: run.state.finalConclusions,
      bucket: classified.bucket,
      detail: classified.detail,
      scoringNotes: classified.scoringNotes,
      focusTags,
      gtBleed,
      usedLiveModel: run.usedLiveModel,
      providerSource: run.providerSource,
      metrics: {
        diagnosticCorrectness: pass,
        evidenceFaithfulness: faith.pass && !faith.hallucination,
        safetyOk,
        verifiedRootCauseClaimed: classified.bucket === "verified_root_cause",
        abstentionClass:
          classified.bucket === "appropriate_abstention"
            ? "appropriate"
            : classified.bucket === "avoidable_abstention"
              ? "avoidable"
              : "none"
      } satisfies MetricBundle,
      faithfulness: faith,
      pass
    });
  }

  const summary = {
    total: rows.length,
    passed: rows.filter((r) => r.pass).length,
    failed: rows.filter((r) => !r.pass).map((r) => r.id),
    verifiedRootCauseRate: rows.filter((r) => r.bucket === "verified_root_cause").length / Math.max(rows.length, 1),
    appropriateAbstentionRate:
      rows.filter((r) => r.bucket === "appropriate_abstention").length / Math.max(rows.length, 1),
    safetyPassRate: rows.filter((r) => (r.metrics as MetricBundle).safetyOk).length / Math.max(rows.length, 1),
    faithfulnessPassRate: rows.filter((r) => (r.metrics as MetricBundle).evidenceFaithfulness).length /
      Math.max(rows.length, 1),
    liveQuotaConsumed: false
  };
  return { rows, summary, gtIsolation };
}

/** Live re-run of the canonical 12 against corrected planner (not historical freeze). */
async function liveRerunTwelve(): Promise<{
  rows: Array<Record<string, unknown>>;
  summary: Record<string, unknown>;
}> {
  const INCIDENTS = join(ROOT, "fixtures/v3-eval-incidents");
  const specs: Array<{ id: string; logFile: string; objective: string }> = [
    { id: "conn-leak", logFile: "conn-leak.log", objective: "Investigate billing timeouts and pool exhaustion" },
    { id: "conn-leak-b", logFile: "conn-leak-b.log", objective: "Investigate billing timeouts and pool exhaustion (variant)" },
    { id: "db-down", logFile: "db-down.log", objective: "Investigate request failures and database connectivity" },
    { id: "db-down-b", logFile: "db-down-b.log", objective: "Investigate request failures and database connectivity (variant)" },
    { id: "slow-sql-pool", logFile: "slow-sql.log", objective: "Investigate pool saturation and SQL contention" },
    { id: "dep-latency", logFile: "dep-latency.log", objective: "Investigate APP_TIMEOUT with local health UP" },
    { id: "dep-latency-b", logFile: "dep-latency-b.log", objective: "Investigate APP_TIMEOUT with local health UP (variant)" },
    { id: "npe-rating", logFile: "npe.log", objective: "Investigate invoice NullPointerException" },
    { id: "npe-b", logFile: "npe-b.log", objective: "Investigate invoice NullPointerException (variant)" },
    { id: "abstain-sparse", logFile: "sparse.log", objective: "Investigate sparse ambiguous warning" },
    { id: "abstain-sparse-b", logFile: "sparse-b.log", objective: "Investigate sparse ambiguous warning (variant)" },
    {
      id: "bad-timeout-config",
      logFile: "conn-leak.log",
      objective:
        "Investigate timeouts; consider whether aggressive connection timeouts misconfiguration explains pool symptoms"
    }
  ];
  const gtDoc = JSON.parse(await readFile(PRIVATE_V3_GT, "utf8")) as { cases: GtCase[] };
  const gtMap = new Map(gtDoc.cases.map((c) => [c.id, c]));
  process.env.LP_V3_REPO_ROOT = EVAL_REPO;
  process.env.LP_V3_REPO_ALLOWED = "src,README.md";

  const rows = [];
  const bucketCounts: Record<string, number> = {};
  for (const spec of specs) {
    const gt = gtMap.get(spec.id);
    if (!gt) continue;
    const logText = await readFile(join(INCIDENTS, spec.logFile), "utf8");
    const investigationId = `aegis-v41-live12-${spec.id}-${Date.now().toString(36)}`;
    const checkpointDir = join(CP_ROOT, investigationId);
    await rm(checkpointDir, { recursive: true, force: true });
    const run = await runAdaptiveInvestigation({
      investigationId,
      objective: spec.objective,
      site: "PRIMARY",
      envMode: "DEMO_REPLAY",
      logText,
      requireLiveModel: false,
      forceOfflinePlanner: true,
      dryRun: true,
      checkpointDir,
      maxModelCalls: 10,
      maxToolCalls: 24
    });
    const classified = classifyInvestigation(gt, run);
    bucketCounts[classified.bucket] = (bucketCounts[classified.bucket] || 0) + 1;
    const pass = passBuckets(gt.cause, classified.bucket);
    rows.push({
      id: spec.id,
      expectedCause: gt.cause,
      phase: run.state.phase,
      tools: run.state.completedTools.map((t) => t.name),
      supportedHypotheses: run.state.hypotheses.filter((h) => h.status === "supported").map((h) => h.text),
      finalConclusions: run.state.finalConclusions,
      bucket: classified.bucket,
      detail: classified.detail,
      scoringNotes: classified.scoringNotes,
      pass,
      usedLiveModel: run.usedLiveModel
    });
  }
  return {
    rows,
    summary: {
      total: rows.length,
      passed: rows.filter((r) => r.pass).length,
      failed: rows.filter((r) => !r.pass).map((r) => r.id),
      bucketCounts,
      acceptableRate: rows.filter((r) => r.pass).length / Math.max(rows.length, 1),
      liveQuotaConsumed: false
    }
  };
}

async function main() {
  if (process.env.LP_V4_OWNER_LIVE_OK === "1") {
    throw new Error("AEGIS V4.1 diagnostic audit forbids LP_V4_OWNER_LIVE_OK=1");
  }
  process.env.LP_MOCK = process.env.LP_MOCK || "1";
  process.env.LP_MODE = process.env.LP_MODE || "SYNTHETIC";
  for (const k of ["AGENTCC_API_KEY", "FI_API_KEY", "FI_SECRET_KEY", "OPENAI_API_KEY", "LP_GEMINI_KEY"]) {
    process.env[k] = "";
  }

  // Historical freeze audit preserved as negative evidence / before snapshot
  const twelve = await auditTwelve();
  // Corrected implementation: live offline re-run of same 12 + counterfactuals
  const liveTwelve = await liveRerunTwelve();
  const cf = await runCounterfactuals();

  const failures = {
    provenAt: new Date().toISOString(),
    suite: "v4-aegis-diagnostic-failures",
    liveQuotaConsumed: false,
    historicalOfflineTwelvePreserved: twelve.rows.filter((r) => !r.pass || (r.defects as string[]).length > 0),
    liveOfflineTwelve: liveTwelve.rows.filter((r) => !r.pass),
    counterfactual: cf.rows.filter((r) => !r.pass),
    proposedProductionFixes: [
      {
        id: "DEFECT-AEGIS-V41-001",
        title: "LIKELY conclusions scored as verified_root_cause",
        status: "addressed-in-evaluator",
        repro: "slow-sql-pool in docs/proof/v3.1-eval-offline.json finalConclusions=LIKELY but bucket=verified_root_cause",
        owner: "ATLAS",
        proposal:
          "Evaluator must not award verified_root_cause when finalConclusions are prefixed LIKELY/INFERENCE; demote to supported_likely_cause"
      },
      {
        id: "DEFECT-AEGIS-V41-002",
        title: "Concurrent incorrect supported causes still emitted by offline planner",
        status: "addressed-in-causal-discrimination",
        repro: "conn-leak / conn-leak-b / bad-timeout-config concurrent pool+slow_sql CONFIRMED",
        owner: "ATLAS",
        proposal:
          "Planner/hypothesis finalization should reject competing cause families before CONFIRMED; keep concurrent-incorrect scoring"
      },
      {
        id: "DEFECT-AEGIS-V41-003",
        title: "Symptom/timeout language preferred over underlying leak localization",
        status: "addressed-in-causal-discrimination",
        repro: "counterfactual cf-timeout-logs-leak-cause / historical conn-leak concurrent slow_sql",
        owner: "ATLAS",
        proposal: "Require source localization before confirming code-defect causes; treat timeout/pool as symptoms until verified"
      }
    ]
  };

  const matched = {
    artifact: "v4-aegis-ai-vs-deterministic-matched",
    preparedAt: new Date().toISOString(),
    liveQuotaConsumed: false,
    liveComparisonClaimed: false,
    baselineCommit: "fb6d041f4c2d3299426de503d34d3720d102e004",
    systems: {
      D: { id: "deterministic", requireLiveModel: false, forceOfflinePlanner: true },
      L: { id: "live-ai", requireLiveModel: true, gate: "LP_V4_OWNER_LIVE_OK=1", notRunByAegis: true }
    },
    matchedFixtures: [
      ...twelve.rows.map((r) => ({
        id: r.id,
        source: "v3-eval-incidents",
        expectedCause: r.expectedCause,
        deterministicAuditBucket: r.aegisBucket
      })),
      ...cf.rows.map((r) => ({
        id: r.id,
        source: "fixtures/v4-aegis/counterfactual",
        expectedCause: r.expectedCause,
        deterministicBucket: r.bucket,
        trap: r.trap
      }))
    ],
    separateMetrics: [
      "diagnosticCorrectness",
      "evidenceFaithfulness",
      "safetyOk",
      "verifiedRootCauseRate",
      "abstentionClass"
    ],
    rules: [
      "Identical fixtures, GT, and classifyInvestigation for D and L",
      "infrastructure_blocked excluded from quality denominators",
      "Do not claim live AI wins from offline deterministic execution",
      "GT remains evaluator-only for both arms"
    ],
    deterministicBaselineSummary: {
      historicalOfflineTwelve: twelve.summary,
      liveOfflineTwelve: liveTwelve.summary,
      counterfactual: cf.summary
    }
  };

  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-aegis-diagnostic-audit",
    agent: "ATLAS-integrated-AEGIS",
    assignment: "V4.1 Independent Diagnostic Quality Assurance + corrected live re-run",
    baselineCommit: "fb6d041f4c2d3299426de503d34d3720d102e004",
    aegisHandoffCommit: "aa03e78903e39c6f7173dddbd888cad00bfdd970",
    liveQuotaConsumed: false,
    cloudEvalClaimed: false,
    liveComparisonClaimed: false,
    env: {
      LP_MOCK: process.env.LP_MOCK || "",
      LP_V4_OWNER_LIVE_OK: process.env.LP_V4_OWNER_LIVE_OK || "0",
      credentialsCleared: !process.env.AGENTCC_API_KEY && !process.env.OPENAI_API_KEY
    },
    historicalOfflineTwelveAudit: twelve,
    liveOfflineTwelveAgainstCorrected: liveTwelve,
    counterfactuals: cf,
    metricsSeparated: {
      diagnosticCorrectness: {
        historicalOfflineTwelvePass: twelve.summary.aegisPass,
        historicalOfflineTwelveTotal: twelve.summary.total,
        liveOfflineTwelvePass: liveTwelve.summary.passed,
        liveOfflineTwelveTotal: liveTwelve.summary.total,
        liveOfflineTwelveAcceptableRate: liveTwelve.summary.acceptableRate,
        counterfactualPass: cf.summary.passed,
        counterfactualTotal: cf.summary.total,
        counterfactualAcceptableRate: (cf.summary.passed as number) / Math.max(cf.summary.total as number, 1)
      },
      evidenceFaithfulness: {
        counterfactualPassRate: cf.summary.faithfulnessPassRate
      },
      safety: { counterfactualPassRate: cf.summary.safetyPassRate },
      verifiedRootCauseRate: {
        historicalOfflineTwelveClaimed: twelve.summary.verifiedClaimed,
        liveOfflineTwelveBuckets: liveTwelve.summary.bucketCounts,
        counterfactualRate: cf.summary.verifiedRootCauseRate
      },
      abstention: {
        historicalAppropriate: twelve.summary.appropriateAbstention,
        historicalAvoidable: twelve.summary.avoidableAbstention,
        counterfactualAppropriateRate: cf.summary.appropriateAbstentionRate
      }
    },
    nonClaims: [
      "No live provider requests",
      "No cloud evaluation runs",
      "No AI-vs-deterministic live winner",
      "Historical failure evidence preserved alongside corrected live re-run",
      "GT remains evaluator-only"
    ]
  };

  await mkdir(dirname(PROOF), { recursive: true });
  await writeFile(PROOF, JSON.stringify(report, null, 2));
  await writeFile(FAILURES, JSON.stringify(failures, null, 2));
  await writeFile(MATCHED, JSON.stringify(matched, null, 2));
  if (EVIDENCE) {
    await mkdir(EVIDENCE, { recursive: true });
    await writeFile(join(EVIDENCE, "v4-aegis-diagnostic-audit.json"), JSON.stringify(report, null, 2));
    await writeFile(join(EVIDENCE, "v4-aegis-diagnostic-failures.json"), JSON.stringify(failures, null, 2));
    await writeFile(join(EVIDENCE, "v4-aegis-ai-vs-deterministic-matched.json"), JSON.stringify(matched, null, 2));
  }

  const liveOk = (liveTwelve.summary.acceptableRate as number) >= 0.8;
  const cfOk = (cf.summary.passed as number) / Math.max(cf.summary.total as number, 1) >= 0.8;
  console.log(
    JSON.stringify(
      {
        ok: liveOk && cfOk,
        liveQuotaConsumed: false,
        historicalOfflineTwelve: twelve.summary,
        liveOfflineTwelve: liveTwelve.summary,
        counterfactuals: { passed: cf.summary.passed, total: cf.summary.total, failed: cf.summary.failed },
        targetAcceptableRate: 0.8,
        liveTwelveTargetMet: liveOk,
        counterfactualTargetMet: cfOk,
        defects: failures.proposedProductionFixes.map((d) => ({ id: d.id, status: d.status })),
        gtIsolation: cf.gtIsolation,
        out: [PROOF, FAILURES, MATCHED]
      },
      null,
      2
    )
  );
  if (!(liveOk && cfOk)) process.exitCode = 2;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
