/**
 * Re-score historical V3 / V3.1 / V4 evaluation outputs with the corrected evaluator.
 * Preserves original scores; publishes corrected scores separately.
 * Offline only — no live/provider calls.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyInvestigation, type OutcomeBucket } from "./v3/evaluator.ts";
import type { AdaptiveRunResult } from "./v2/adaptive-runner.ts";
import type { InvestigationState } from "./v2/investigation-state.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-historical-rescore.json");

type HistRow = {
  id: string;
  expectedCause?: string;
  primaryFile?: string | null;
  bucket?: string;
  phase?: string;
  detail?: string;
  scoringNotes?: string[];
  tools?: string[];
  toolCalls?: number;
  model?: string;
  usedLiveModel?: boolean;
  hypotheses?: Array<{
    id?: string;
    text?: string;
    status?: string;
    evidenceIds?: string[];
    rejectReason?: string;
  }>;
  finalConclusions?: string[];
  abstainReason?: string;
  evidence?: Array<{ id?: string; statement?: string; kind?: string; provenance?: string }>;
  completedTools?: Array<{ name: string; ok?: boolean; summary?: string; payload?: Record<string, unknown> }>;
  providerSource?: string;
};

const SOURCES = [
  "docs/proof/v3-eval-live.json",
  "docs/proof/v3-eval-offline.json",
  "docs/proof/v3-eval.json",
  "docs/proof/v3.1-eval-offline.json",
  "docs/proof/v3.1-eval-live-gpt-oss-20b.json",
  "docs/proof/v3.1-eval-futureagi_openai_gpt-oss-20b.json",
  "docs/proof/v3.1-eval-futureagi_openai_gpt-oss-120b.json",
  "docs/proof/v3.1-eval-futureagi_qwen_qwen3.8-27b.json",
  "docs/proof/v3.1-historical-live-rescore.json"
];

async function loadGt(): Promise<Map<string, { id: string; cause: string; primaryFile: string | null; answerable?: boolean }>> {
  const raw = JSON.parse(await readFile(join(ROOT, "fixtures/v3-eval-private/GROUND_TRUTH.json"), "utf8"));
  return new Map((raw.cases as Array<{ id: string; cause: string; primaryFile: string | null; answerable?: boolean }>).map((c) => [c.id, c]));
}

function rowToResult(row: HistRow, providerSource?: string): AdaptiveRunResult {
  const hypotheses = (row.hypotheses || []).map((h, i) => ({
    id: h.id || `h-${i + 1}`,
    text: h.text || "",
    status: (h.status as "supported" | "rejected" | "candidate") || "candidate",
    evidenceIds: h.evidenceIds || [],
    rejectReason: h.rejectReason
  }));
  const evidence = (row.evidence || []).map((e, i) => ({
    id: e.id || `ev-${i + 1}`,
    kind: (e.kind as "observed_fact") || "observed_fact",
    statement: e.statement || "",
    provenance: e.provenance || "historical",
    timestamp: new Date().toISOString(),
    investigationId: row.id
  }));
  // Reconstruct missing evidence stubs from hypothesis evidenceIds so concurrent-incorrect
  // and independent-evidence checks remain comparable without inventing diagnostic text.
  const seen = new Set(evidence.map((e) => e.id));
  for (const h of hypotheses) {
    for (const id of h.evidenceIds || []) {
      if (seen.has(id)) continue;
      seen.add(id);
      evidence.push({
        id,
        kind: "observed_fact",
        statement: `${h.text} (reconstructed evidence stub from historical hypothesis ${h.id})`,
        provenance: "historical-rescore-reconstruction",
        timestamp: new Date().toISOString(),
        investigationId: row.id
      });
    }
  }
  const completedTools = (row.completedTools || (row.tools || []).map((name) => ({ name, ok: true, summary: "" }))).map(
    (t) => ({
      name: t.name,
      at: "",
      ok: t.ok !== false,
      summary: t.summary || "",
      payload: t.payload
    })
  );

  const state = {
    version: 2,
    investigationId: row.id,
    userObjective: "historical-rescore",
    incidentScope: { site: "mada", envMode: "DEMO_REPLAY" },
    evidence,
    hypotheses,
    rejectedHypotheses: [],
    missingInformation: [],
    completedTools,
    pendingTools: [],
    abstainReason: row.abstainReason,
    budget: {
      maxModelCalls: 12,
      maxToolCalls: 20,
      maxWallMs: 180_000,
      modelCalls: 0,
      toolCalls: completedTools.length,
      startedAt: new Date().toISOString(),
      estimatedCostUsd: 0
    },
    approval: { state: "none" as const },
    cancelled: false,
    completionCriteria: [],
    finalConclusions: row.finalConclusions || [],
    modelMeta: { provider: "", model: row.model || "", source: "", calls: [] },
    phase: (row.phase as InvestigationState["phase"]) || "completed",
    updatedAt: new Date().toISOString(),
    step: 1
  } as InvestigationState;

  return {
    state,
    checkpointDir: "",
    interrupted: false,
    usedLiveModel: Boolean(row.usedLiveModel),
    modelLabel: row.model || "",
    providerSource: providerSource || row.providerSource || (row.usedLiveModel ? "live" : "no-key"),
    steps: [],
    replanningEvents: 0,
    pid: 0
  };
}

async function main() {
  const gt = await loadGt();
  const sources: Array<Record<string, unknown>> = [];
  let changed = 0;
  let scored = 0;

  for (const rel of SOURCES) {
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(await readFile(join(ROOT, rel), "utf8"));
    } catch {
      sources.push({ source: rel, status: "missing" });
      continue;
    }

    const rows: HistRow[] =
      (doc.results as HistRow[]) ||
      (doc.rows as HistRow[]) ||
      [];
    if (!rows.length) {
      sources.push({ source: rel, status: "no-rows", keys: Object.keys(doc) });
      continue;
    }

    const corrected = [];
    for (const row of rows) {
      const id = row.id;
      const g = gt.get(id);
      if (!g) {
        corrected.push({
          id,
          originalBucket: row.bucket || row.rescoredBucket || null,
          correctedBucket: null,
          status: "no-gt",
          comparable: false
        });
        continue;
      }
      // historical-live-rescore rows use rescoredBucket
      const originalBucket = String(
        (row as { rescoredBucket?: string }).rescoredBucket || row.bucket || "unknown"
      ) as OutcomeBucket | string;

      const result = rowToResult(row, String(doc.providerSource || row.providerSource || ""));
      // Prefer richer nested state if present
      if ((row as { state?: InvestigationState }).state) {
        result.state = (row as { state: InvestigationState }).state;
      }
      const cls = classifyInvestigation(g, result);
      scored += 1;
      const same = cls.bucket === originalBucket;
      if (!same) changed += 1;
      const reconstruction =
        !(row.evidence && row.evidence.length) &&
        (row.hypotheses || []).some((h) => (h.evidenceIds || []).length > 0);
      corrected.push({
        id,
        expectedCause: g.cause,
        originalBucket,
        correctedBucket: cls.bucket,
        changed: !same,
        comparable: true,
        partialEvidenceReconstruction: reconstruction,
        detail: cls.detail,
        scoringNotes: cls.scoringNotes,
        usedLiveModel: Boolean(row.usedLiveModel),
        providerSource: result.providerSource,
        executionMode: row.usedLiveModel ? "live_or_historical_live" : "offline_or_echo"
      });
    }

    sources.push({
      source: rel,
      status: "rescored",
      rowCount: rows.length,
      changed: corrected.filter((c) => c.changed).length,
      corrected
    });
  }

  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-historical-rescore",
    liveQuotaConsumed: false,
    paidEvalRunExecuted: false,
    originalsPreserved: true,
    originalsNote: "Original proof JSON files were not overwritten; corrected scores live only in this report",
    scored,
    changed,
    sources,
    nonClaims: [
      "Do not claim improvement until before/after cohorts use equivalent execution conditions",
      "Corrected buckets are evaluator-integrity corrections, not new agent runs"
    ]
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: true, scored, changed, out: OUT }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
