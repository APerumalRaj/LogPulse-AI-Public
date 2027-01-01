/**
 * ORACLE offline validator for fixtures/v4-fi-dataset import artifacts.
 * No FI API calls. No paid Evaluate → Run. Asserts credentials stay cleared for this process.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { REQUIRED_COLUMNS, type FiRow } from "./v4-dataset-export.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE_DIR = join(ROOT, "fixtures/v4-fi-dataset");
const PROOF_OUT = join(ROOT, "docs/proof/v4-dataset-validate.json");
const EXISTING_DATASET_ID = "ff3875f7-e38f-49d4-b4d6-cfb0325150a4";

const FORBIDDEN_IN_IO =
  /GROUND_TRUTH\.json|verifiedRequires|primaryFile|private\/|\bsk-[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9\-._~+/]{20,}|[A-Za-z]:\\\\Users\\\\|\/Users\/[^/\s]+|AGENTCC_API_KEY|FI_SECRET_KEY/i;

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
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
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
  const keys = [
    "AGENTCC_API_KEY",
    "FI_API_KEY",
    "FI_SECRET_KEY",
    "OPENAI_API_KEY",
    "LP_GEMINI_KEY",
    "LP_V4_OWNER_LIVE_OK"
  ] as const;
  const values: Record<string, string> = {};
  for (const k of keys) {
    const v = process.env[k] ?? "";
    values[k] = v === "" ? "(empty)" : k === "LP_V4_OWNER_LIVE_OK" ? v : `(set len=${v.length})`;
  }
  const liveKeysPresent = ["AGENTCC_API_KEY", "FI_API_KEY", "FI_SECRET_KEY", "OPENAI_API_KEY", "LP_GEMINI_KEY"].some(
    (k) => Boolean((process.env[k] || "").trim())
  );
  const ownerLive = process.env.LP_V4_OWNER_LIVE_OK === "1";
  return {
    values,
    liveProviderCredentialsPresent: liveKeysPresent,
    ownerLiveOk: ownerLive,
    safeForOfflineOracle: !liveKeysPresent && !ownerLive
  };
}

async function main() {
  const checks: Check[] = [];
  const creds = credentialState();
  checks.push({
    name: "offline_credentials_cleared",
    ok: creds.safeForOfflineOracle,
    detail: creds.safeForOfflineOracle
      ? "live provider credentials unavailable; LP_V4_OWNER_LIVE_OK!=1"
      : "live credentials or owner-live flag present — refuse claiming offline purity"
  });

  const jsonRaw = await readFile(join(FIXTURE_DIR, "rows.json"), "utf8");
  const jsonDoc = JSON.parse(jsonRaw) as { rows: FiRow[]; manifest?: Record<string, unknown> };
  const csvRaw = await readFile(join(FIXTURE_DIR, "rows.csv"), "utf8");
  const csv = parseCsv(csvRaw);
  const manifest = JSON.parse(await readFile(join(FIXTURE_DIR, "manifest.json"), "utf8"));

  checks.push({
    name: "json_parse",
    ok: Array.isArray(jsonDoc.rows) && jsonDoc.rows.length > 0,
    detail: `rows=${jsonDoc.rows?.length ?? 0}`
  });

  const missingCols = REQUIRED_COLUMNS.filter((c) => !csv.headers.includes(c));
  checks.push({
    name: "csv_required_columns",
    ok: missingCols.length === 0,
    detail: missingCols.length ? `missing=${missingCols.join(",")}` : `columns=${csv.headers.length}`
  });

  checks.push({
    name: "csv_json_row_count_match",
    ok: csv.records.length === jsonDoc.rows.length,
    detail: `csv=${csv.records.length} json=${jsonDoc.rows.length}`
  });

  const targetId = String(manifest.targetDataset?.id || "");
  checks.push({
    name: "existing_dataset_id_only",
    ok: targetId === EXISTING_DATASET_ID,
    detail: `manifest.targetDataset.id=${targetId}`
  });

  const badDataset = jsonDoc.rows.filter((r) => r.dataset_id !== EXISTING_DATASET_ID);
  checks.push({
    name: "row_dataset_id_matches_existing",
    ok: badDataset.length === 0,
    detail: badDataset.length ? `mismatched=${badDataset.length}` : "all rows target existing dataset"
  });

  const cohorts = new Set(jsonDoc.rows.map((r) => r.cohort));
  checks.push({
    name: "cohorts_present",
    ok: cohorts.has("baseline_before") && cohorts.has("after_fix"),
    detail: [...cohorts].join(",")
  });

  let ioLeak = 0;
  for (const r of jsonDoc.rows) {
    if (FORBIDDEN_IN_IO.test(r.input) || FORBIDDEN_IN_IO.test(r.output)) ioLeak++;
  }
  checks.push({
    name: "no_private_gt_or_secrets_in_input_output",
    ok: ioLeak === 0,
    detail: ioLeak ? `leakyRows=${ioLeak}` : "input/output clean of private GT paths and credential patterns"
  });

  const emptyRequired = jsonDoc.rows.filter(
    (r) => !r.case_id || !r.input || !r.output || !r.scored_bucket || !r.provenance_source
  );
  checks.push({
    name: "required_fields_nonempty",
    ok: emptyRequired.length === 0,
    detail: emptyRequired.length ? `empty=${emptyRequired.length}` : "ok"
  });

  checks.push({
    name: "live_quota_flags_false",
    ok: manifest.liveQuotaConsumed === false && manifest.paidEvalRunExecuted === false && manifest.newDatasetCreated === false,
    detail: `liveQuotaConsumed=${manifest.liveQuotaConsumed} paid=${manifest.paidEvalRunExecuted} newDataset=${manifest.newDatasetCreated}`
  });

  const paired = (manifest.beforeAfterPaired?.pairedCaseIds as string[]) || [];
  checks.push({
    name: "paired_before_after_cases",
    ok: paired.length >= 5,
    detail: `paired=${paired.length} ids=${paired.join("|")}`
  });

  const beforeModes = new Set(
    jsonDoc.rows.filter((r) => r.cohort === "baseline_before").map((r) => r.execution_mode)
  );
  const afterModes = new Set(
    jsonDoc.rows.filter((r) => r.cohort === "after_fix").map((r) => r.execution_mode)
  );
  checks.push({
    name: "execution_modes_separated",
    ok:
      beforeModes.size === 1 &&
      beforeModes.has("live_historical_rescored") &&
      afterModes.size === 1 &&
      afterModes.has("offline_deterministic"),
    detail: `before=${[...beforeModes].join("|")} after=${[...afterModes].join("|")}`
  });

  checks.push({
    name: "paired_not_claimed_equivalent_live",
    ok: manifest.beforeAfterPaired?.equivalence === "NOT_EQUIVALENT_EXECUTION",
    detail: String(manifest.beforeAfterPaired?.equivalence || "missing")
  });

  const passed = checks.every((c) => c.ok);
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-dataset-validate",
    status: passed ? "PASS" : "FAIL",
    liveQuotaConsumed: false,
    paidEvalRunExecuted: false,
    newDatasetCreated: false,
    credentialProbe: creds,
    checks,
    passed: checks.filter((c) => c.ok).length,
    total: checks.length,
    fixtures: {
      csv: "fixtures/v4-fi-dataset/rows.csv",
      json: "fixtures/v4-fi-dataset/rows.json",
      manifest: "fixtures/v4-fi-dataset/manifest.json"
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
