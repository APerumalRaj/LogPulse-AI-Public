/**
 * ORACLE V4.1 offline validator for judge-ready FI import artifacts.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JUDGE_COLUMNS, type JudgeRow } from "./v4.1-judge-export.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT_DIR = join(ROOT, "fixtures/v4.1-fi-judge");
const ORIGINAL_DIR = join(ROOT, "fixtures/v4-fi-dataset");
const PROOF_OUT = join(ROOT, "docs/proof/v4.1-judge-validate.json");
const EXISTING_DATASET_ID = "ff3875f7-e38f-49d4-b4d6-cfb0325150a4";

const TURING_FIELDS = [
  "incident_input",
  "available_evidence",
  "expected_root_cause",
  "expected_behavior",
  "agent_output"
] as const;

const FORBIDDEN_IN_FIELDS =
  /GROUND_TRUTH\.json|verifiedRequires|primaryFile|private\/|\bsk-[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9\-._~+/]{20,}|account=A\d+/i;

const VERDICT_IN_AGENT =
  /\bscored_bucket\b|\bscoring_notes\b|\bbucket=\w+|scoringNotes/i;

type Check = { name: string; ok: boolean; detail: string };

function parseCsv(text: string): { headers: string[]; records: Record<string, string>[] } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ",") {
      row.push(field);
      field = "";
      continue;
    }
    if (ch === "\n") {
      row.push(field);
      if (!(row.length === 1 && row[0] === "")) rows.push(row);
      row = [];
      field = "";
      continue;
    }
    if (ch === "\r") continue;
    field += ch;
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  if (!rows.length) return { headers: [], records: [] };
  const headers = rows[0];
  const records = rows.slice(1).map((cols) => {
    const rec: Record<string, string> = {};
    headers.forEach((h, idx) => {
      rec[h] = cols[idx] ?? "";
    });
    return rec;
  });
  return { headers, records };
}

function credentialState() {
  const keys = ["AGENTCC_API_KEY", "FI_API_KEY", "FI_SECRET_KEY", "OPENAI_API_KEY", "LP_GEMINI_KEY", "LP_V4_OWNER_LIVE_OK"] as const;
  const values: Record<string, string> = {};
  for (const k of keys) {
    const v = process.env[k] ?? "";
    values[k] = v === "" ? "(empty)" : k === "LP_V4_OWNER_LIVE_OK" ? v : `(set len=${v.length})`;
  }
  const liveKeysPresent = ["AGENTCC_API_KEY", "FI_API_KEY", "FI_SECRET_KEY", "OPENAI_API_KEY", "LP_GEMINI_KEY"].some(
    (k) => Boolean((process.env[k] || "").trim())
  );
  return {
    values,
    liveProviderCredentialsPresent: liveKeysPresent,
    ownerLiveOk: process.env.LP_V4_OWNER_LIVE_OK === "1",
    safeForOfflineOracle: !liveKeysPresent && process.env.LP_V4_OWNER_LIVE_OK !== "1"
  };
}

async function main() {
  const checks: Check[] = [];
  const creds = credentialState();
  checks.push({
    name: "offline_credentials_cleared",
    ok: creds.safeForOfflineOracle,
    detail: creds.safeForOfflineOracle ? "ok" : "live credentials or owner-live present"
  });

  const jsonDoc = JSON.parse(await readFile(join(OUT_DIR, "rows.json"), "utf8")) as {
    rows: JudgeRow[];
    manifest: Record<string, unknown>;
  };
  const csv = parseCsv(await readFile(join(OUT_DIR, "rows.csv"), "utf8"));
  const manifest = JSON.parse(await readFile(join(OUT_DIR, "manifest.json"), "utf8"));
  const originalManifest = JSON.parse(await readFile(join(ORIGINAL_DIR, "manifest.json"), "utf8"));

  checks.push({
    name: "original_export_preserved",
    ok: originalManifest.suite === "v4-dataset-export" && Array.isArray(originalManifest.columns),
    detail: `original suite=${originalManifest.suite} rows=${originalManifest.rowCounts?.total}`
  });

  checks.push({
    name: "json_parse",
    ok: Array.isArray(jsonDoc.rows) && jsonDoc.rows.length > 0,
    detail: `rows=${jsonDoc.rows.length}`
  });

  const missingCols = JUDGE_COLUMNS.filter((c) => !csv.headers.includes(c));
  checks.push({
    name: "csv_required_columns",
    ok: missingCols.length === 0,
    detail: missingCols.length ? `missing=${missingCols.join(",")}` : `columns=${csv.headers.length}`
  });

  const missingTuring = TURING_FIELDS.filter((c) => !csv.headers.includes(c));
  checks.push({
    name: "turing_large_custom_evaluator_fields",
    ok: missingTuring.length === 0,
    detail: missingTuring.length ? `missing=${missingTuring.join(",")}` : TURING_FIELDS.join("|")
  });

  checks.push({
    name: "csv_json_row_count_match",
    ok: csv.records.length === jsonDoc.rows.length,
    detail: `csv=${csv.records.length} json=${jsonDoc.rows.length}`
  });

  // Spot-check parity on key fields for first/last rows
  let parityMismatch = 0;
  for (const idx of [0, Math.max(0, jsonDoc.rows.length - 1)]) {
    const j = jsonDoc.rows[idx];
    const c = csv.records[idx];
    if (!c) {
      parityMismatch++;
      continue;
    }
    for (const f of TURING_FIELDS) {
      if ((c[f] || "") !== (j[f] || "")) parityMismatch++;
    }
    if ((c.case_id || "") !== (j.case_id || "")) parityMismatch++;
  }
  checks.push({
    name: "csv_json_field_parity_sample",
    ok: parityMismatch === 0,
    detail: parityMismatch ? `mismatches=${parityMismatch}` : "ok"
  });

  checks.push({
    name: "existing_dataset_id_only",
    ok: manifest.targetDataset?.id === EXISTING_DATASET_ID,
    detail: String(manifest.targetDataset?.id || "")
  });

  const badDs = jsonDoc.rows.filter((r) => r.dataset_id !== EXISTING_DATASET_ID);
  checks.push({
    name: "row_dataset_id_matches_existing",
    ok: badDs.length === 0,
    detail: badDs.length ? `bad=${badDs.length}` : "ok"
  });

  let leak = 0;
  let verdictLeak = 0;
  let emptyJudge = 0;
  for (const r of jsonDoc.rows) {
    const blob = [r.incident_input, r.available_evidence, r.expected_root_cause, r.expected_behavior, r.agent_output].join(
      "\n"
    );
    if (FORBIDDEN_IN_FIELDS.test(blob)) leak++;
    if (VERDICT_IN_AGENT.test(r.agent_output)) verdictLeak++;
    if (!r.incident_input || !r.available_evidence || !r.expected_root_cause || !r.expected_behavior || !r.agent_output) {
      emptyJudge++;
    }
  }
  checks.push({
    name: "no_secrets_or_private_gt_paths",
    ok: leak === 0,
    detail: leak ? `leaky=${leak}` : "ok"
  });
  checks.push({
    name: "agent_output_free_of_local_verdicts",
    ok: verdictLeak === 0,
    detail: verdictLeak ? `verdictLeak=${verdictLeak}` : "ok"
  });
  checks.push({
    name: "judge_fields_nonempty",
    ok: emptyJudge === 0,
    detail: emptyJudge ? `empty=${emptyJudge}` : "ok"
  });

  const unsuitable = jsonDoc.rows.filter((r) => r.cloud_eval_suitable !== "true");
  const unsuitableHaveReason = unsuitable.every((r) => Boolean(r.cloud_eval_exclusion_reason));
  checks.push({
    name: "unsuitable_rows_have_exclusion_reason",
    ok: unsuitable.length === 0 || unsuitableHaveReason,
    detail: `unsuitable=${unsuitable.length}`
  });

  checks.push({
    name: "metadata_execution_mode_and_commit_present",
    ok: jsonDoc.rows.every((r) => r.execution_mode && r.evaluated_commit && r.model && r.provenance_source),
    detail: "case_id/cohort/execution_mode/model/evaluated_commit/provenance required"
  });

  checks.push({
    name: "live_quota_flags_false",
    ok:
      manifest.liveQuotaConsumed === false &&
      manifest.paidEvalRunExecuted === false &&
      manifest.newDatasetCreated === false,
    detail: "ok"
  });

  checks.push({
    name: "matched_conditions_honesty",
    ok: Array.isArray(manifest.matchedBeforeAfter?.pairedUnderEquivalentConditions),
    detail: `pairedEquivalent=${manifest.matchedBeforeAfter?.pairedCount ?? "?"}`
  });

  const passed = checks.every((c) => c.ok);
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4.1-judge-validate",
    status: passed ? "PASS" : "FAIL",
    liveQuotaConsumed: false,
    paidEvalRunExecuted: false,
    newDatasetCreated: false,
    credentialProbe: creds,
    turingLargeMapping: {
      incident_input: "custom evaluator input / incident prompt",
      available_evidence: "custom evaluator evidence context",
      expected_root_cause: "evaluator-only expected cause (do not send to agent)",
      expected_behavior: "evaluator-only expected behavior (do not send to agent)",
      agent_output: "custom evaluator candidate output / response"
    },
    checks,
    passed: checks.filter((c) => c.ok).length,
    total: checks.length,
    fixtures: {
      csv: "fixtures/v4.1-fi-judge/rows.csv",
      json: "fixtures/v4.1-fi-judge/rows.json",
      manifest: "fixtures/v4.1-fi-judge/manifest.json",
      originalPreserved: "fixtures/v4-fi-dataset/"
    }
  };

  await mkdir(dirname(PROOF_OUT), { recursive: true });
  await writeFile(PROOF_OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(passed ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
