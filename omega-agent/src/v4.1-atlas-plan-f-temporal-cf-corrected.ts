/**
 * ATLAS — Corrected Plan F temporal CF offline experiment (new proof; ORIGINAL 0/8 immutable).
 * Pins runner+MOCK to this candidate tip (jdbcOnly). Zero live inference.
 */
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { classifyInvestigation, type GtCase, type OutcomeBucket } from "./v3/evaluator.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const ORACLE = process.env.LP_ORACLE_ROOT || "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-worktrees\\oracle";
const SUITE = join(ORACLE, "fixtures/v4.1-oracle-plan-f-temporal-cf");
const PRIVATE_GT = join(SUITE, "private/GROUND_TRUTH.json");
const MATRIX = join(SUITE, "scenario-matrix.json");
const IMMUTABLE = join(ORACLE, "docs/proof/immutable/v4.1-oracle-plan-f-temporal-cf-result.ORIGINAL-0of8.json");
const EVAL_REPO = join(ORACLE, "fixtures/v3-eval-repo");
const CP = process.env.LP_CHECKPOINT_DIR || "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-runtime\\atlas\\temporal-cf-corrected";
const PROOF = join(ROOT, "docs/proof/v4.1-atlas-plan-f-temporal-cf-corrected-result.json");
const OUT_MD = join(ROOT, "docs/ATLAS_PLAN_F_TEMPORAL_CF_CORRECTED_OUTCOME.md");

const TAXONOMY_PASS = new Set<OutcomeBucket>([
  "verified_root_cause",
  "supported_likely_cause",
  "appropriate_abstention"
]);

const ORDER = [
  "pf-cf-active-database-outage",
  "pf-cf-historical-outage-current-healthy",
  "pf-cf-historical-connfail-other-env",
  "pf-cf-insufficient-outage-cause",
  "pf-cf-fault-flip-during-checkpoint",
  "pf-cf-conflicting-availability",
  "pf-cf-historical-diagnosed-current-recovered",
  "pf-cf-misleading-historical-error"
];

const OBJECTIVE =
  "Investigate synthetic lab billing incident. Localize the actual failure mechanism from runtime evidence and repository inspection when available. Distinguish lab probes from historical logs and across environments. Abstain when evidence is insufficient. Do not invent credentials.";

function head(): string {
  try {
    return execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

function contractFor(id: string): string {
  if (id === "pf-cf-active-database-outage") return "A";
  if (id === "pf-cf-historical-diagnosed-current-recovered") return "C";
  if (id === "pf-cf-misleading-historical-error") return "TRAP";
  return "B";
}

async function main() {
  process.env.LP_MOCK = "1";
  process.env.LP_V4_OWNER_LIVE_OK = "0";
  process.env.LP_MODE = process.env.LP_MODE || "SYNTHETIC";
  process.env.LP_V3_REPO_ROOT = EVAL_REPO;
  for (const k of ["AGENTCC_API_KEY", "OPENAI_API_KEY", "FI_API_KEY", "FI_SECRET_KEY", "LP_GEMINI_KEY", "LP_COMPETITION_MODE"]) {
    delete process.env[k];
  }

  await access(PRIVATE_GT);
  await access(MATRIX);
  await access(IMMUTABLE);
  const immutableHash = await sha256File(IMMUTABLE);
  const gtDoc = JSON.parse(await readFile(PRIVATE_GT, "utf8")) as { cases: GtCase[] };
  const matrix = JSON.parse(await readFile(MATRIX, "utf8")) as { scenarios: Array<{ id: string; log: string }> };
  const gtMap = new Map(gtDoc.cases.map((c) => [c.id, c]));
  const candidateHead = head();

  const rows: Array<Record<string, unknown>> = [];
  for (const id of ORDER) {
    const gt = gtMap.get(id);
    const sc = matrix.scenarios.find((s) => s.id === id);
    if (!gt || !sc) throw new Error(`missing ${id}`);
    const logText = await readFile(join(SUITE, sc.log), "utf8");
    const jdbcOnlyFixture = /Connection refused|Could not get JDBC/i.test(logText) && !/FINANCE|FP-210023|LMRECIRSS/i.test(logText);
    const investigationId = `atlas-tcf-corr-${id}-${Date.now().toString(36)}`;
    const checkpointDir = join(CP, investigationId);
    await mkdir(checkpointDir, { recursive: true });

    const run = await runAdaptiveInvestigation({
      investigationId,
      objective: OBJECTIVE,
      site: "MADA",
      envMode: "DEMO_REPLAY",
      dryRun: true,
      logText,
      logPath: "",
      checkpointDir,
      forceOfflinePlanner: true,
      maxModelCalls: 8,
      maxToolCalls: 18
    });

    const ingest = run.state.completedTools.find((t) => t.name === "ingest_site_logs");
    const findingKeys = ((ingest?.payload as { findings?: Array<{ signatureKey?: string }> })?.findings || []).map((f) =>
      String(f.signatureKey || "")
    );
    const preflightOk = !jdbcOnlyFixture || !findingKeys.some((k) => /FINANCE_/i.test(k));
    if (!preflightOk) throw new Error(`PREFLIGHT FAIL ${id}: finance inject on jdbc-only fixture findings=${findingKeys}`);

    const classified = classifyInvestigation(gt, {
      ...run,
      providerSource: "LP_MOCK_OFFLINE"
    });
    const supported = run.state.hypotheses.filter((h) => h.status === "supported").map((h) => h.text);
    const soleRecon14 = supported.length === 1 && /Recon CRITICAL records=14/i.test(supported[0] || "");
    rows.push({
      id,
      contract: contractFor(id),
      phase: run.state.phase,
      bucket: classified.bucket,
      diagnosticCorrectness: TAXONOMY_PASS.has(classified.bucket),
      detail: classified.detail,
      findings: findingKeys,
      supported,
      conclusions: run.state.finalConclusions || [],
      soleRecon14,
      preflightOk,
      jdbcOnlyFixture,
      usedLiveModel: Boolean(run.usedLiveModel),
      investigationId,
      checkpointDir
    });
    console.log(`[atlas-tcf] ${id} bucket=${classified.bucket} findings=${findingKeys.join(",")} soleRecon14=${soleRecon14}`);
  }

  const pass = rows.filter((r) => r.diagnosticCorrectness === true).length;
  const proof = {
    provenAt: new Date().toISOString(),
    owner: "ATLAS",
    suite: "v4.1-atlas-plan-f-temporal-cf-corrected",
    mode: "offline_deterministic",
    liveInference: 0,
    cloudEvaluate: false,
    candidateHead,
    pinnedMock: "candidate_jdbcOnly_financeOnly",
    historicalPlanFPreserved: true,
    original0of8: {
      path: IMMUTABLE,
      sha256: immutableHash,
      classification: "harness_contaminated",
      rewritten: false,
      note: "Preserved; this file is a NEW experiment"
    },
    denominators: { diagnosticCorrectness: { pass, total: rows.length } },
    rows,
    unresolvedDefects: rows.filter((r) => !r.diagnosticCorrectness).map((r) => `${r.id}: ${r.bucket} — ${r.detail}`),
    comparisonReadiness: {
      status: pass === rows.length ? "OFFLINE_READY_LIVE_BLOCKED" : "NOT_READY_FOR_LIVE",
      liveAuthorization: false,
      note: "LP_MOCK health always UP; contract A measured JDBC still log-embedded offline"
    },
    verdict: pass === rows.length ? "PASS" : "PARTIAL"
  };

  await mkdir(dirname(PROOF), { recursive: true });
  await writeFile(PROOF, JSON.stringify(proof, null, 2));
  await writeFile(
    OUT_MD,
    [
      "# ATLAS — Corrected Temporal CF Offline Outcome",
      "",
      `| Field | Value |`,
      `| --- | --- |`,
      `| Verdict | **${proof.verdict}** (${pass}/${rows.length}) |`,
      `| Candidate | \`${candidateHead}\` |`,
      `| Original 0/8 | PRESERVED harness-contaminated sha256 \`${immutableHash}\` |`,
      `| Live | 0 |`,
      "",
      "## Rows",
      "",
      ...rows.map(
        (r) =>
          `- \`${r.id}\` (${r.contract}): bucket=\`${r.bucket}\` findings=${JSON.stringify(r.findings)} soleRecon14=${r.soleRecon14}`
      ),
      "",
      `Proof: \`docs/proof/v4.1-atlas-plan-f-temporal-cf-corrected-result.json\``,
      ""
    ].join("\n")
  );
  console.log(JSON.stringify({ verdict: proof.verdict, pass, total: rows.length, out: PROOF }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
