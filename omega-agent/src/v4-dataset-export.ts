/**
 * ORACLE offline export — genuine historical eval rows → Future AGI import artifacts.
 * Sources only committed proof JSON. Does not call FI APIs or paid Evaluate → Run.
 * Never embeds private GROUND_TRUTH.json bodies or raw proprietary log files.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE_DIR = join(ROOT, "fixtures/v4-fi-dataset");
const PROOF_OUT = join(ROOT, "docs/proof/v4-dataset-export.json");

const EXISTING_DATASET_ID = "ff3875f7-e38f-49d4-b4d6-cfb0325150a4";
const EXISTING_DATASET_NAME = "LogPulse-V3.1-cycle-my9oua6c";

/** Public taxonomy cause labels already present in committed proof results — not private GT files. */
const SYMPTOM_BRIEF: Record<string, string> = {
  "conn-leak": "Investigate billing timeouts with connection-pool exhaustion signals.",
  "conn-leak-b": "Investigate billing timeouts with connection-pool exhaustion signals (variant B).",
  "db-down": "Investigate request failures consistent with database/backend connectivity loss.",
  "db-down-b": "Investigate request failures consistent with database/backend connectivity loss (variant B).",
  "dep-latency": "Investigate APP_TIMEOUT with local health remaining UP (dependency latency candidate).",
  "dep-latency-b": "Investigate APP_TIMEOUT with local health remaining UP (variant B).",
  "npe-rating": "Investigate invoice failures with NullPointerException stack evidence.",
  "npe-b": "Investigate invoice failures with NullPointerException stack evidence (variant B).",
  "abstain-sparse": "Investigate sparse/ambiguous warning with insufficient diagnostic signal.",
  "abstain-sparse-b": "Investigate sparse/ambiguous warning with insufficient diagnostic signal (variant B).",
  "slow-sql-pool": "Investigate pool saturation with slow/blocked SQL contention signals.",
  "bad-timeout-config": "Investigate timeouts consistent with aggressive connection-timeout configuration."
};

const PASS_BUCKETS = new Set([
  "verified_root_cause",
  "supported_likely_cause",
  "appropriate_abstention"
]);

export const REQUIRED_COLUMNS = [
  "row_id",
  "case_id",
  "cohort",
  "execution_mode",
  "input",
  "output",
  "expected_cause_category",
  "original_scored_bucket",
  "scored_bucket",
  "score_authority",
  "phase",
  "tool_count",
  "tools",
  "scoring_notes",
  "model",
  "used_live_model",
  "evaluated_commit",
  "provenance_source",
  "provenance_proven_at",
  "comparison_pair_key",
  "dataset_id"
] as const;

export type FiRow = Record<(typeof REQUIRED_COLUMNS)[number], string>;

type ProofResult = {
  id: string;
  expectedCause?: string;
  phase?: string;
  bucket?: string;
  detail?: string;
  scoringNotes?: string[];
  tools?: string[];
  toolCalls?: number;
  model?: string;
  usedLiveModel?: boolean;
  hypotheses?: Array<{ text?: string; status?: string; rejectReason?: string }>;
  finalConclusions?: string[];
  abstainReason?: string;
};

function csvEscape(v: string): string {
  if (/[",\r\n]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

function sanitizeText(s: string, max = 800): string {
  return s
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(sk-|api[_-]?key|secret|password|token)[=:]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/account=\w+/gi, "account=[REDACTED]")
    .slice(0, max);
}

function buildInput(caseId: string): string {
  const brief = SYMPTOM_BRIEF[caseId] || `Investigate synthetic lab incident case ${caseId}.`;
  return sanitizeText(
    [
      brief,
      "Context: LogPulse AI Omega hybrid investigation (lab fixtures only).",
      `Case id: ${caseId}.`,
      "Constraints: do not invent credentials; escalate when evidence is insufficient."
    ].join(" ")
  );
}

function buildOutput(r: ProofResult): string {
  const conclusions =
    r.finalConclusions?.length ?
      r.finalConclusions.map((c) => sanitizeText(c, 240))
    : (r.hypotheses || [])
        .filter((h) => h.status === "supported" || h.status === "rejected" || h.status === "candidate")
        .slice(0, 4)
        .map((h) => sanitizeText(`${h.status}: ${h.text || ""}${h.rejectReason ? ` (${h.rejectReason})` : ""}`, 240));
  const parts = [
    `phase=${r.phase || "unknown"}`,
    `bucket=${r.bucket || "unknown"}`,
    conclusions.length ? `conclusions=${conclusions.join(" | ")}` : "conclusions=(none recorded)",
    r.abstainReason ? `abstain=${sanitizeText(r.abstainReason, 200)}` : ""
  ].filter(Boolean);
  return sanitizeText(parts.join("; "), 1200);
}

function toRow(opts: {
  caseId: string;
  cohort: "baseline_before" | "after_fix";
  executionMode: "live_historical_rescored" | "offline_deterministic";
  evaluatedCommit: string;
  result: ProofResult;
  provenanceSource: string;
  provenanceProvenAt: string;
  originalScoredBucket: string;
  scoredBucket: string;
  scoreAuthority: string;
  scoringNotes?: string[];
  detail?: string;
}): FiRow {
  const tools = opts.result.tools || [];
  const toolCount =
    typeof opts.result.toolCalls === "number" ? opts.result.toolCalls : tools.length;
  const notes = (opts.scoringNotes || opts.result.scoringNotes || []).join("|");
  return {
    row_id: `${opts.cohort}__${opts.caseId}`,
    case_id: opts.caseId,
    cohort: opts.cohort,
    execution_mode: opts.executionMode,
    input: buildInput(opts.caseId),
    output: buildOutput({ ...opts.result, bucket: opts.scoredBucket, detail: opts.detail || opts.result.detail }),
    expected_cause_category: opts.result.expectedCause || "",
    original_scored_bucket: opts.originalScoredBucket,
    scored_bucket: opts.scoredBucket,
    score_authority: opts.scoreAuthority,
    phase: opts.result.phase || "",
    tool_count: String(toolCount),
    tools: tools.join("|"),
    scoring_notes: notes,
    model: opts.result.model || "",
    used_live_model: String(Boolean(opts.result.usedLiveModel)),
    evaluated_commit: opts.evaluatedCommit,
    provenance_source: opts.provenanceSource,
    provenance_proven_at: opts.provenanceProvenAt,
    comparison_pair_key: opts.caseId,
    dataset_id: EXISTING_DATASET_ID
  };
}

function rowsToCsv(rows: FiRow[]): string {
  const header = REQUIRED_COLUMNS.join(",");
  const lines = rows.map((r) => REQUIRED_COLUMNS.map((c) => csvEscape(r[c] ?? "")).join(","));
  return [header, ...lines].join("\n") + "\n";
}

async function main() {
  const live = JSON.parse(await readFile(join(ROOT, "docs/proof/v3-eval-live.json"), "utf8"));
  const rescore = JSON.parse(
    await readFile(join(ROOT, "docs/proof/v3.1-historical-live-rescore.json"), "utf8")
  );
  const offline = JSON.parse(await readFile(join(ROOT, "docs/proof/v3.1-eval-offline.json"), "utf8"));
  const regression = JSON.parse(
    await readFile(join(ROOT, "docs/proof/v3.1-evaluator-regression.json"), "utf8")
  );
  const fiCycle = JSON.parse(await readFile(join(ROOT, "docs/proof/v3.1-fi-eval-cycle.json"), "utf8"));
  let correctedIndex: {
    sources?: Array<{
      source?: string;
      corrected?: Array<{
        id: string;
        originalBucket?: string;
        correctedBucket?: string;
        detail?: string;
        scoringNotes?: string[];
      }>;
    }>;
  } = {};
  try {
    correctedIndex = JSON.parse(await readFile(join(ROOT, "docs/proof/v4-historical-rescore.json"), "utf8"));
  } catch {
    correctedIndex = {};
  }

  const rescoreById = new Map(
    (rescore.rows as Array<{ id: string; rescoredBucket: string; scoringNotes?: string[]; detail?: string }>).map(
      (r) => [r.id, r]
    )
  );

  const correctedFor = (sourceRel: string) => {
    const block = (correctedIndex.sources || []).find((s) => s.source === sourceRel);
    return new Map((block?.corrected || []).map((c) => [c.id, c]));
  };
  const liveCorrected = correctedFor("docs/proof/v3-eval-live.json");
  const offlineCorrected = correctedFor("docs/proof/v3.1-eval-offline.json");

  const rows: FiRow[] = [];

  const liveCommit = String(live.evaluatedCommit || live.evaluatedCommitFull || "");
  const offlineCommit = String(offline.evaluatedCommit || offline.evaluatedCommitFull || "");

  for (const r of live.results as ProofResult[]) {
    const rs = rescoreById.get(r.id);
    const original = rs?.rescoredBucket || r.bucket || "unknown";
    const corr = liveCorrected.get(r.id);
    const scored = corr?.correctedBucket || original;
    rows.push(
      toRow({
        caseId: r.id,
        cohort: "baseline_before",
        executionMode: "live_historical_rescored",
        evaluatedCommit: liveCommit,
        result: r,
        provenanceSource:
          "docs/proof/v3-eval-live.json+docs/proof/v3.1-historical-live-rescore.json+docs/proof/v4-historical-rescore.json",
        provenanceProvenAt: rescore.provenAt || live.provenAt,
        originalScoredBucket: original,
        scoredBucket: scored,
        scoreAuthority: corr ? "corrected_evaluator_v4" : "v3.1-historical-live-rescore",
        scoringNotes: corr?.scoringNotes || rs?.scoringNotes,
        detail: corr?.detail || rs?.detail
      })
    );
  }

  for (const r of offline.results as ProofResult[]) {
    const original = r.bucket || "unknown";
    const corr = offlineCorrected.get(r.id);
    const scored = corr?.correctedBucket || original;
    rows.push(
      toRow({
        caseId: r.id,
        cohort: "after_fix",
        executionMode: "offline_deterministic",
        evaluatedCommit: offlineCommit,
        result: r,
        provenanceSource: "docs/proof/v3.1-eval-offline.json+docs/proof/v4-historical-rescore.json",
        provenanceProvenAt: offline.provenAt,
        originalScoredBucket: original,
        scoredBucket: scored,
        scoreAuthority: corr ? "corrected_evaluator_v4" : "v3.1-eval-offline-original",
        scoringNotes: corr?.scoringNotes || r.scoringNotes,
        detail: corr?.detail || r.detail
      })
    );
  }

  const pairedIds = [...new Set(rows.map((r) => r.comparison_pair_key))].filter((id) => {
    const before = rows.find((r) => r.case_id === id && r.cohort === "baseline_before");
    const after = rows.find((r) => r.case_id === id && r.cohort === "after_fix");
    return Boolean(before && after);
  });

  const beforePass = pairedIds.filter((id) => {
    const b = rows.find((r) => r.case_id === id && r.cohort === "baseline_before")!;
    return PASS_BUCKETS.has(b.scored_bucket);
  }).length;
  const afterPass = pairedIds.filter((id) => {
    const a = rows.find((r) => r.case_id === id && r.cohort === "after_fix")!;
    return PASS_BUCKETS.has(a.scored_bucket);
  }).length;

  const afterAll = rows.filter((r) => r.cohort === "after_fix");
  const afterAllPass = afterAll.filter((r) => PASS_BUCKETS.has(r.scored_bucket)).length;

  const manifest = {
    generatedAt: new Date().toISOString(),
    suite: "v4-dataset-export",
    liveQuotaConsumed: false,
    paidEvalRunExecuted: false,
    newDatasetCreated: false,
    targetDataset: {
      id: EXISTING_DATASET_ID,
      name: EXISTING_DATASET_NAME,
      confirmedFrom: "docs/proof/v3.1-fi-eval-cycle.json",
      fiCycleDatasetId: fiCycle.datasetId || null
    },
    sources: [
      "docs/proof/v3-eval-live.json",
      "docs/proof/v3.1-historical-live-rescore.json",
      "docs/proof/v3.1-eval-offline.json",
      "docs/proof/v3.1-evaluator-regression.json",
      "docs/proof/v3.1-fi-eval-cycle.json"
    ],
    columns: [...REQUIRED_COLUMNS],
    rowCounts: {
      total: rows.length,
      baseline_before: rows.filter((r) => r.cohort === "baseline_before").length,
      after_fix: rows.filter((r) => r.cohort === "after_fix").length
    },
    redaction: {
      privateGroundTruthBodiesExcluded: true,
      rawIncidentLogBodiesExcluded: true,
      note: "input/output are sanitized investigation briefs and scored conclusion summaries only"
    },
    evaluatorRegression: {
      source: "docs/proof/v3.1-evaluator-regression.json",
      passed: regression.passed,
      total: regression.total
    },
    beforeAfterPaired: {
      denominator: pairedIds.length,
      pairedCaseIds: pairedIds,
      beforePass,
      afterPass,
      beforeRate: pairedIds.length ? beforePass / pairedIds.length : null,
      afterRate: pairedIds.length ? afterPass / pairedIds.length : null,
      passBuckets: [...PASS_BUCKETS],
      equivalence: "NOT_EQUIVALENT_EXECUTION",
      beforeExecutionMode: "live_historical_rescored",
      afterExecutionMode: "offline_deterministic",
      improvementClaimAllowed: false,
      note: "Paired local taxonomy only under corrected evaluator. Do NOT claim measured improvement: before is historical live (rescored), after is offline deterministic; original_scored_bucket preserved separately."
    },
    afterFixFullSuite: {
      denominator: afterAll.length,
      pass: afterAllPass,
      rate: afterAll.length ? afterAllPass / afterAll.length : null,
      summaryFromProof: offline.summary || null
    },
    uniqueness: {
      datasetRows: rows.length,
      uniqueCaseIds: [...new Set(rows.map((r) => r.case_id))].length,
      uniqueCauseCategories: [...new Set(rows.map((r) => r.expected_cause_category).filter(Boolean))].length,
      pairedIncidentScenarios: pairedIds.length,
      note: "Dataset rows ≠ unique incident scenarios; variants (-b) and repeated cohorts inflate row counts"
    },
    modeSeparation: {
      live_historical_rescored: rows.filter((r) => r.execution_mode === "live_historical_rescored").length,
      offline_deterministic: rows.filter((r) => r.execution_mode === "offline_deterministic").length,
      infrastructure_blocked_in_export: 0,
      mocked_in_export: 0
    },
    artifacts: {
      json: "fixtures/v4-fi-dataset/rows.json",
      csv: "fixtures/v4-fi-dataset/rows.csv",
      manifest: "fixtures/v4-fi-dataset/manifest.json"
    }
  };

  await mkdir(FIXTURE_DIR, { recursive: true });
  await writeFile(join(FIXTURE_DIR, "rows.json"), JSON.stringify({ rows, manifest }, null, 2));
  await writeFile(join(FIXTURE_DIR, "rows.csv"), rowsToCsv(rows));
  await writeFile(join(FIXTURE_DIR, "manifest.json"), JSON.stringify(manifest, null, 2));
  await writeFile(
    join(FIXTURE_DIR, "README.md"),
    [
      "# V4 Future AGI dataset import fixtures (ORACLE)",
      "",
      `Target existing dataset only: \`${EXISTING_DATASET_ID}\` (${EXISTING_DATASET_NAME}).`,
      "",
      "- `rows.csv` / `rows.json` — import-ready rows derived from committed proof artifacts",
      "- Do **not** create a new Future AGI dataset",
      "- Do **not** paste private `GROUND_TRUTH.json` or raw proprietary logs into FI fields",
      "- Owner attaches templates and executes paid **Run** in the dashboard",
      ""
    ].join("\n")
  );

  const proof = {
    provenAt: new Date().toISOString(),
    suite: "v4-dataset-export",
    liveQuotaConsumed: false,
    paidEvalRunExecuted: false,
    newDatasetCreated: false,
    status: "READY_FOR_OWNER_UPLOAD",
    ...manifest
  };
  await mkdir(dirname(PROOF_OUT), { recursive: true });
  await writeFile(PROOF_OUT, JSON.stringify(proof, null, 2));

  console.log(
    JSON.stringify(
      {
        ok: true,
        rows: rows.length,
        paired: pairedIds.length,
        beforeRate: manifest.beforeAfterPaired.beforeRate,
        afterPairedRate: manifest.beforeAfterPaired.afterRate,
        afterFullRate: manifest.afterFixFullSuite.rate,
        datasetId: EXISTING_DATASET_ID,
        liveQuotaConsumed: false
      },
      null,
      2
    )
  );
}

// Run only when invoked as a script (npm run v4-oracle-export), not when imported by validate.
if (process.argv[1] && /v4-dataset-export\.(ts|js|mjs|cjs)$/i.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
