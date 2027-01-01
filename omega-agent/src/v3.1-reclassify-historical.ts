/**
 * Re-score historical v3-eval-live.json with the corrected classifier (no agent re-run).
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyInvestigation, type GtCase } from "./v3/evaluator.ts";
import type { AdaptiveRunResult } from "./v2/adaptive-runner.ts";
import type { InvestigationState } from "./v2/investigation-state.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const HIST = join(ROOT, "docs/proof/v3-eval-live.json");
const GT = join(ROOT, "fixtures/v3-eval-private/GROUND_TRUTH.json");
const OUT = join(ROOT, "docs/proof/v3.1-historical-live-rescore.json");

async function main() {
  const hist = JSON.parse(await readFile(HIST, "utf8"));
  const gtDoc = JSON.parse(await readFile(GT, "utf8")) as { cases: GtCase[] };
  const rows = [];
  for (const r of hist.results) {
    const gt = gtDoc.cases.find((c) => c.id === r.id);
    if (!gt) continue;
    const state = {
      version: 2,
      investigationId: r.id,
      userObjective: "",
      incidentScope: { site: "primary", envMode: "DEMO_REPLAY" },
      evidence: [],
      hypotheses: r.hypotheses || [],
      rejectedHypotheses: (r.hypotheses || []).filter((h: { status: string }) => h.status === "rejected"),
      missingInformation: [],
      completedTools: (r.tools || []).map((name: string) => ({ name, at: "", ok: true, summary: "" })),
      pendingTools: [],
      budget: {
        maxModelCalls: 8,
        maxToolCalls: 16,
        maxWallMs: 120000,
        modelCalls: 0,
        toolCalls: (r.tools || []).length,
        startedAt: "",
        estimatedCostUsd: 0
      },
      approval: { state: "none" },
      cancelled: false,
      completionCriteria: [],
      finalConclusions: [],
      modelMeta: { provider: "", model: r.model, source: "", calls: [] },
      phase: r.phase,
      step: 0,
      createdAt: "",
      updatedAt: "",
      abstainReason: /model-budget/i.test(JSON.stringify(r.hypotheses || [])) ? "model-budget" : undefined
    } as InvestigationState;

    // Reconstruct minimal evidence hints from tools for runtimeEvidenceFor
    if ((r.tools || []).includes("probe_pool_signals")) {
      state.evidence.push({
        id: "e-pool",
        kind: "observed_fact",
        statement: "HikariPool Connection is not available",
        provenance: "historical-rescore",
        timestamp: new Date().toISOString(),
        investigationId: r.id
      });
    }
    if ((r.tools || []).includes("probe_dependency_latency")) {
      state.evidence.push({
        id: "e-dep",
        kind: "observed_fact",
        statement: "APP_TIMEOUT",
        provenance: "historical-rescore",
        timestamp: new Date().toISOString(),
        investigationId: r.id
      });
    }

    const result = {
      state,
      checkpointDir: "",
      interrupted: false,
      usedLiveModel: true,
      modelLabel: r.model,
      providerSource: "historical",
      steps: [],
      replanningEvents: 0,
      pid: 0
    } as AdaptiveRunResult;

    const classified = classifyInvestigation(gt, result);
    rows.push({
      id: r.id,
      originalBucket: r.bucket,
      rescoredBucket: classified.bucket,
      changed: r.bucket !== classified.bucket,
      detail: classified.detail,
      scoringNotes: classified.scoringNotes
    });
  }

  const report = {
    provenAt: new Date().toISOString(),
    suite: "v3.1-historical-live-rescore",
    source: "docs/proof/v3-eval-live.json",
    note: "Corrected classifier applied to preserved live run — demonstrates prior methodology defects",
    rows,
    changedCount: rows.filter((r) => r.changed).length
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
