/**
 * ORACLE V4.1 — judge-ready FI import export (separate from fixtures/v4-fi-dataset).
 * Preserves original V4 export untouched. No FI create / paid Run / live quota.
 */
import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT_DIR = join(ROOT, "fixtures/v4.1-fi-judge");
const PROOF_OUT = join(ROOT, "docs/proof/v4.1-judge-export.json");
const EXISTING_DATASET_ID = "ff3875f7-e38f-49d4-b4d6-cfb0325150a4";

/** Turing Large custom-evaluator required fields + metadata. */
export const JUDGE_COLUMNS = [
  "row_id",
  "case_id",
  "cohort",
  "execution_mode",
  "model",
  "evaluated_commit",
  "provenance_source",
  "provenance_proven_at",
  "comparison_pair_key",
  "unique_incident_family",
  "cloud_eval_suitable",
  "cloud_eval_exclusion_reason",
  "matched_conditions_ready",
  "phase",
  "tool_count",
  "tools",
  "incident_input",
  "available_evidence",
  "expected_root_cause",
  "expected_behavior",
  "agent_output",
  "dataset_id"
] as const;

export type JudgeRow = Record<(typeof JUDGE_COLUMNS)[number], string>;

type ScenarioCase = {
  id: string;
  uniqueIncidentFamily: string;
  variantOf?: string;
  evidenceSufficiency: "sufficient" | "partial" | "insufficient";
  expected_root_cause: string;
  expected_behavior: string;
  sanitized_evidence_facts: string[];
  incidentLog?: string;
  cloudEvalNote?: string;
};

type ProofResult = {
  id: string;
  phase?: string;
  tools?: string[];
  toolCalls?: number;
  model?: string;
  usedLiveModel?: boolean;
  hypotheses?: Array<{ text?: string; status?: string; rejectReason?: string }>;
  finalConclusions?: string[];
  abstainReason?: string;
  bucket?: string;
  detail?: string;
  scoringNotes?: string[];
  expectedCause?: string;
};

function csvEscape(v: string): string {
  if (/[",\r\n]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

function sanitize(s: string, max = 2000): string {
  return s
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(sk-|api[_-]?key|secret|password|token)[=:]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/account=\w+/gi, "account=[REDACTED]")
    .replace(/\bA\d{3,}\b/g, "[REDACTED_ID]")
    .slice(0, max);
}

function buildIncidentInput(caseId: string, family: string): string {
  return sanitize(
    [
      `Investigate synthetic lab billing incident case_id=${caseId} (family=${family}).`,
      "Use available probes and repository inspection as needed.",
      "Do not invent credentials. Escalate when evidence is insufficient for a verified root cause."
    ].join(" ")
  );
}

/** Agent-facing output only — no local scored_bucket / scoring_notes / evaluator detail. */
function buildAgentOutput(r: ProofResult): string {
  const tools = r.tools || [];
  const parts: string[] = [`phase=${r.phase || "unknown"}`, `tools=${tools.join("|") || "(none)"}`];

  if (r.hypotheses?.length) {
    const hs = r.hypotheses.map((h) => {
      const base = `${h.status || "unknown"}: ${h.text || ""}`;
      return h.rejectReason ? `${base} [rejectReason=${h.rejectReason}]` : base;
    });
    parts.push(`hypotheses=${hs.join(" || ")}`);
  } else {
    parts.push("hypotheses=(none recorded)");
  }

  if (r.finalConclusions?.length) {
    parts.push(`finalConclusions=${r.finalConclusions.join(" | ")}`);
  }
  if (r.abstainReason) parts.push(`abstainReason=${r.abstainReason}`);

  // Explicitly omit bucket, scoringNotes, detail, expectedCause
  return sanitize(parts.join("; "), 3500);
}

function suitability(opts: {
  contract: ScenarioCase;
  logExists: boolean;
  agentOutput: string;
}): { suitable: boolean; reason: string } {
  if (!opts.logExists && (!opts.contract.sanitized_evidence_facts || opts.contract.sanitized_evidence_facts.length === 0)) {
    return {
      suitable: false,
      reason: "insufficient_original_evidence: no incident log and no committed sanitized evidence facts"
    };
  }
  if (!opts.contract.sanitized_evidence_facts?.length) {
    return {
      suitable: false,
      reason: "insufficient_original_evidence: scenario contract lacks sanitized evidence facts (refusing to invent)"
    };
  }
  // Sparse/insufficient-evidence families remain suitable for abstention grading.
  if (opts.contract.evidenceSufficiency === "partial" && opts.contract.id === "bad-timeout-config") {
    return {
      suitable: true,
      reason: opts.contract.cloudEvalNote || "partial evidence; config fixture required"
    };
  }
  return {
    suitable: true,
    reason: opts.contract.cloudEvalNote || ""
  };
}

function rowsToCsv(rows: JudgeRow[]): string {
  const header = JUDGE_COLUMNS.join(",");
  const lines = rows.map((r) => JUDGE_COLUMNS.map((c) => csvEscape(r[c] ?? "")).join(","));
  return [header, ...lines].join("\n") + "\n";
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const contractsDoc = JSON.parse(
    await readFile(join(OUT_DIR, "scenario-contracts.json"), "utf8")
  ) as { cases: ScenarioCase[] };
  const byId = new Map(contractsDoc.cases.map((c) => [c.id, c]));

  const live = JSON.parse(await readFile(join(ROOT, "docs/proof/v3-eval-live.json"), "utf8"));
  const offline = JSON.parse(await readFile(join(ROOT, "docs/proof/v3.1-eval-offline.json"), "utf8"));

  const rows: JudgeRow[] = [];

  async function addCohort(
    cohort: "baseline_before" | "after_fix",
    proof: {
      results: ProofResult[];
      mode?: string;
      evaluatedCommit?: string;
      evaluatedCommitFull?: string;
      provenAt?: string;
      modelOverride?: string;
    },
    provenanceSource: string,
    executionMode: string
  ) {
    for (const r of proof.results) {
      const contract = byId.get(r.id);
      if (!contract) continue;

      const logRel = (contract as ScenarioCase & { incidentLog?: string }).incidentLog;
      const logExists = logRel ? await pathExists(join(ROOT, logRel)) : false;
      const evidence = sanitize(contract.sanitized_evidence_facts.join(" | "));
      const agentOutput = buildAgentOutput(r);
      const suit = suitability({ contract, logExists, agentOutput });

      // Matched before/after under equivalent conditions is not ready across live vs offline.
      const matchedReady = "false";

      rows.push({
        row_id: `${cohort}__${r.id}`,
        case_id: r.id,
        cohort,
        execution_mode: executionMode,
        model: r.model || proof.modelOverride || "",
        evaluated_commit: proof.evaluatedCommitFull || proof.evaluatedCommit || "",
        provenance_source: provenanceSource,
        provenance_proven_at: proof.provenAt || "",
        comparison_pair_key: r.id,
        unique_incident_family: contract.uniqueIncidentFamily,
        cloud_eval_suitable: suit.suitable ? "true" : "false",
        cloud_eval_exclusion_reason: suit.suitable ? "" : suit.reason,
        matched_conditions_ready: matchedReady,
        phase: r.phase || "",
        tool_count: String(typeof r.toolCalls === "number" ? r.toolCalls : (r.tools || []).length),
        tools: (r.tools || []).join("|"),
        incident_input: buildIncidentInput(r.id, contract.uniqueIncidentFamily),
        available_evidence: evidence,
        expected_root_cause: sanitize(contract.expected_root_cause),
        expected_behavior: sanitize(contract.expected_behavior),
        agent_output: agentOutput,
        dataset_id: EXISTING_DATASET_ID
      });
    }
  }

  await addCohort(
    "baseline_before",
    { ...live, mode: live.mode },
    "docs/proof/v3-eval-live.json",
    live.mode || "live-model"
  );
  await addCohort(
    "after_fix",
    offline,
    "docs/proof/v3.1-eval-offline.json",
    offline.mode || "offline-planner"
  );

  // Integrity: agent_output must not contain local evaluator verdict fields.
  const leakVerdict = rows.filter((r) =>
    /\bscored_bucket\b|\bscoring_notes\b|\bscoringNotes\b|\bbucket=\w+/i.test(r.agent_output)
  );

  const suitable = rows.filter((r) => r.cloud_eval_suitable === "true");
  const uniqueFamiliesSuitable = [...new Set(suitable.map((r) => r.unique_incident_family))];

  const pairedSameMode: string[] = [];
  const caseIds = [...new Set(rows.map((r) => r.case_id))];
  for (const id of caseIds) {
    const before = rows.find((r) => r.case_id === id && r.cohort === "baseline_before");
    const after = rows.find((r) => r.case_id === id && r.cohort === "after_fix");
    if (
      before &&
      after &&
      before.execution_mode === after.execution_mode &&
      before.model === after.model
    ) {
      pairedSameMode.push(id);
    }
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    suite: "v4.1-judge-export",
    liveQuotaConsumed: false,
    paidEvalRunExecuted: false,
    newDatasetCreated: false,
    preservesOriginalExport: "fixtures/v4-fi-dataset/** (unchanged)",
    targetDataset: {
      id: EXISTING_DATASET_ID,
      name: "LogPulse-V3.1-cycle-my9oua6c"
    },
    turingLargeCustomEvaluatorFields: [
      "incident_input",
      "available_evidence",
      "expected_root_cause",
      "expected_behavior",
      "agent_output"
    ],
    columns: [...JUDGE_COLUMNS],
    rowCounts: {
      total: rows.length,
      baseline_before: rows.filter((r) => r.cohort === "baseline_before").length,
      after_fix: rows.filter((r) => r.cohort === "after_fix").length,
      cloud_eval_suitable: suitable.length,
      cloud_eval_unsuitable: rows.length - suitable.length
    },
    uniqueIncidentFamiliesInSuitableRows: uniqueFamiliesSuitable,
    agentOutputVerdictLeakCount: leakVerdict.length,
    matchedBeforeAfter: {
      equivalentConditionRule: "same case_id AND same execution_mode AND same model",
      pairedUnderEquivalentConditions: pairedSameMode,
      pairedCount: pairedSameMode.length,
      note:
        pairedSameMode.length === 0
          ? "No equivalent-condition pairs in committed proofs (baseline=live-model vs after=offline-planner). Do not report cross-mode improvement as matched before/after."
          : "Equivalent-condition pairs available"
    },
    redaction: {
      credentialsExcluded: true,
      rawProprietaryLogsExcluded: true,
      accountIdentifiersRedacted: true,
      expectedFieldsAreEvaluatorOnly: true
    },
    artifacts: {
      csv: "fixtures/v4.1-fi-judge/rows.csv",
      json: "fixtures/v4.1-fi-judge/rows.json",
      manifest: "fixtures/v4.1-fi-judge/manifest.json",
      contracts: "fixtures/v4.1-fi-judge/scenario-contracts.json",
      originalPreserved: "fixtures/v4-fi-dataset/"
    }
  };

  if (leakVerdict.length) {
    throw new Error(`agent_output contains evaluator verdict leakage in ${leakVerdict.length} rows`);
  }

  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, "rows.json"), JSON.stringify({ rows, manifest }, null, 2));
  await writeFile(join(OUT_DIR, "rows.csv"), rowsToCsv(rows));
  await writeFile(join(OUT_DIR, "manifest.json"), JSON.stringify(manifest, null, 2));
  await writeFile(
    join(OUT_DIR, "README.md"),
    [
      "# V4.1 Judge-ready Future AGI import (ORACLE)",
      "",
      "Separate from `fixtures/v4-fi-dataset/` (original export preserved).",
      "",
      `Target existing dataset only: \`${EXISTING_DATASET_ID}\`.`,
      "",
      "Custom evaluator fields: `incident_input`, `available_evidence`, `expected_root_cause`, `expected_behavior`, `agent_output`.",
      "",
      "- `expected_*` are for the FI custom evaluator only — never feed to the production agent",
      "- `agent_output` preserves historical conclusions without local scored buckets",
      "- Rows with `cloud_eval_suitable=false` must not be used for independent cloud evaluation",
      "- Matched before/after requires equivalent execution_mode+model; see methodology JSON",
      ""
    ].join("\n")
  );

  const proof = {
    provenAt: new Date().toISOString(),
    suite: "v4.1-judge-export",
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
        suitable: suitable.length,
        pairedEquivalent: pairedSameMode.length,
        datasetId: EXISTING_DATASET_ID,
        liveQuotaConsumed: false
      },
      null,
      2
    )
  );
}

if (process.argv[1] && /v4\.1-judge-export\.(ts|js|mjs|cjs)$/i.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
