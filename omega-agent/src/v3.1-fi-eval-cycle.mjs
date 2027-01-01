/**
 * Future AGI evaluation cycle tooling (ORACLE).
 * Default: populate/document the EXISTING dataset id — never create a duplicate.
 * Paid Evaluate → Run remains owner-dashboard only.
 * With FI keys absent (offline lock), writes a dry-run populate proof and exits 0.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(ROOT, "..");
for (const p of [join(ROOT, ".env"), join(ROOT, "../.env")]) {
  try {
    for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([^#=]+)=(.*)$/);
      if (!m) continue;
      const k = m[1].trim();
      const v = m[2].trim().replace(/^["']|["']$/g, "");
      if (!process.env[k]) process.env[k] = v;
    }
  } catch {
    /* missing */
  }
}

const EXISTING_DATASET_ID =
  process.env.LP_FI_DATASET_ID || "ff3875f7-e38f-49d4-b4d6-cfb0325150a4";
const EXISTING_DATASET_NAME = "LogPulse-V3.1-cycle-my9oua6c";
const ALLOW_CREATE = process.env.LP_FI_ALLOW_CREATE_DATASET === "1";

const apiKey = process.env.FI_API_KEY || "";
const secret = process.env.FI_SECRET_KEY || "";
const base = (process.env.FI_BASE_URL || "https://api.futureagi.com").replace(/\/$/, "");
const outPath = join(REPO, "docs/proof/v3.1-fi-eval-cycle.json");
const populateProofPath = join(REPO, "docs/proof/v4-dataset-populate-plan.json");

const report = {
  provenAt: new Date().toISOString(),
  suite: "v3.1-fi-eval-cycle",
  steps: [],
  status: "IN_PROGRESS",
  liveQuotaConsumed: false,
  paidEvalRunExecuted: false,
  newDatasetCreated: false,
  datasetId: EXISTING_DATASET_ID,
  targetDatasetName: EXISTING_DATASET_NAME,
  ownerDashboardCheck: {
    project: process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega",
    instructions: [
      "Open Future AGI → Evaluate → Datasets → open existing id ff3875f7-e38f-49d4-b4d6-cfb0325150a4",
      "Add columns per docs/proof/v4-eval-mapping.json",
      "Upload fixtures/v4-fi-dataset/rows.csv (or JSON)",
      "Attach eval templates in dashboard (API list historically 404)",
      "Owner executes paid Run — agents must not"
    ]
  }
};

function headers() {
  return {
    "X-Api-Key": apiKey,
    "X-Secret-Key": secret,
    "Content-Type": "application/json"
  };
}

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const result = await fn();
    report.steps.push({ name, ok: true, ms: Date.now() - t0, result });
    return result;
  } catch (e) {
    const err = String(e?.message || e).slice(0, 500);
    report.steps.push({ name, ok: false, ms: Date.now() - t0, error: err });
    throw e;
  }
}

function loadImportManifest() {
  const manifestPath = join(REPO, "fixtures/v4-fi-dataset/manifest.json");
  if (!existsSync(manifestPath)) {
    return {
      present: false,
      note: "Run npm run v4-oracle-export first to materialize import fixtures"
    };
  }
  return { present: true, ...JSON.parse(readFileSync(manifestPath, "utf8")) };
}

const historical = JSON.parse(
  readFileSync(join(REPO, "docs/proof/v3.1-historical-live-rescore.json"), "utf8")
);

await step("bind_existing_dataset", async () => ({
  datasetId: EXISTING_DATASET_ID,
  datasetName: EXISTING_DATASET_NAME,
  createNewAllowed: ALLOW_CREATE,
  note: "ORACLE populates existing V3.1 cycle dataset only — duplicates forbidden"
}));

await step("record_baseline_failures", async () => ({
  source: "v3.1-historical-live-rescore.json",
  changedBuckets: historical,
  note: "Original live eval over-credited dep-latency/db-down/npe; evaluator corrected before agent re-eval"
}));

const importManifest = await step("load_import_artifacts", async () => loadImportManifest());

if (!apiKey || !secret) {
  report.status = "OFFLINE_POPULATE_READY";
  report.detail =
    "FI_API_KEY / FI_SECRET_KEY unavailable (expected under offline lock). Import fixtures prepared for owner upload to existing dataset; no create; no paid Run.";
  report.improvementCycle = {
    "1_original_failed_evaluation": "docs/proof/v3-eval-live.json + v3.1-historical-live-rescore.json",
    "2_trace_supported_failure_analysis": "evaluator defects + zero-tool abstain + temporal health (V3.1 code)",
    "3_implementation_correction": "omega-agent/src/v3/evaluator.ts + adaptive-runner/planner gates",
    "4_reevaluation": "docs/proof/v3.1-eval-offline.json (+ live compare artifacts)",
    "5_measured_improvement": "offline 11/12 correct; historical 3 buckets reclassified; live interrupt 3/3 PASS",
    "6_dataset_populate": "fixtures/v4-fi-dataset/* → existing dataset ff3875f7-e38f-49d4-b4d6-cfb0325150a4 (owner upload)"
  };

  const populatePlan = {
    provenAt: new Date().toISOString(),
    suite: "v4-dataset-populate-plan",
    liveQuotaConsumed: false,
    paidEvalRunExecuted: false,
    newDatasetCreated: false,
    datasetId: EXISTING_DATASET_ID,
    importArtifactsPresent: Boolean(importManifest.present),
    rowCounts: importManifest.rowCounts || null,
    ownerSteps: report.ownerDashboardCheck.instructions,
    templateApiNote: "list_eval_templates historically returned 404 — owner maps in dashboard"
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  writeFileSync(populateProofPath, JSON.stringify(populatePlan, null, 2));
  console.log(JSON.stringify({ report, populatePlan }, null, 2));
  process.exit(0);
}

try {
  if (ALLOW_CREATE) {
    await step("create_empty_dataset_FORBIDDEN_UNLESS_FLAG", async () => {
      throw new Error(
        "LP_FI_ALLOW_CREATE_DATASET=1 is set but ORACLE default forbids new datasets — unset the flag and use existing id"
      );
    });
  } else {
    await step("skip_create_use_existing", async () => ({
      datasetId: EXISTING_DATASET_ID,
      skippedCreate: true
    }));
  }

  try {
    await step("list_eval_templates", async () => {
      const candidates = [
        `${base}/model-hub/eval-templates/?page_size=50`,
        `${base}/tracer/v1/evals/templates`,
        `${base}/api/v1/eval-templates`
      ];
      const attempts = [];
      for (const url of candidates) {
        const res = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(30_000) });
        const text = await res.text();
        attempts.push({ url, status: res.status, preview: text.slice(0, 120) });
        if (res.ok) {
          const body = JSON.parse(text);
          const items = body.result || body.results || body.data || body;
          return {
            count: Array.isArray(items) ? items.length : null,
            sample: Array.isArray(items)
              ? items.slice(0, 20).map((t) => ({ id: t.id || t.eval_id, name: t.name || t.eval_name }))
              : Object.keys(items || {}).slice(0, 20),
            attempts
          };
        }
      }
      return {
        count: null,
        sample: [],
        attempts,
        note: "template list endpoints unavailable — owner maps in dashboard (see docs/proof/v4-eval-mapping.json)"
      };
    });
  } catch (e) {
    report.steps.push({ name: "list_eval_templates", ok: false, error: String(e).slice(0, 300) });
  }

  report.status = "PARTIAL";
  report.detail =
    "Bound to existing dataset; HTTP template attach/run not claimed complete — owner dashboard required. ORACLE does not execute paid Run.";
  report.improvementCycle = {
    "1_original_failed_evaluation": "docs/proof/v3-eval-live.json + v3.1-historical-live-rescore.json",
    "2_trace_supported_failure_analysis": "evaluator defects + zero-tool abstain + temporal health (V3.1 code)",
    "3_implementation_correction": "omega-agent/src/v3/evaluator.ts + adaptive-runner/planner gates",
    "4_reevaluation": "docs/proof/v3.1-eval-offline.json (+ live compare artifacts)",
    "5_measured_improvement": "offline 11/12 correct; historical 3 buckets reclassified; live interrupt 3/3 PASS",
    "6_dataset_populate": "fixtures/v4-fi-dataset/* → existing dataset (owner upload + Run)"
  };
} catch (e) {
  report.status = "BLOCKED";
  report.detail = String(e?.message || e).slice(0, 400);
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(report, null, 2));
writeFileSync(
  populateProofPath,
  JSON.stringify(
    {
      provenAt: new Date().toISOString(),
      suite: "v4-dataset-populate-plan",
      liveQuotaConsumed: false,
      paidEvalRunExecuted: false,
      newDatasetCreated: report.newDatasetCreated,
      datasetId: EXISTING_DATASET_ID,
      status: report.status,
      detail: report.detail
    },
    null,
    2
  )
);
console.log(JSON.stringify(report, null, 2));
process.exit(report.status === "BLOCKED" ? 2 : 0);
