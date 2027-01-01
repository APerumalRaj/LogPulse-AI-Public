/**
 * V4.1 offline diagnostic intelligence suite — expanded honest scoring.
 * No live models. No private GT exposed to the agent (evaluator-only GT file).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { classifyInvestigation, type OutcomeBucket } from "./v3/evaluator.ts";
import { enforceOfflineQuarantine } from "./v4/offline-quarantine.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const INCIDENTS = join(ROOT, "fixtures/v3-eval-incidents");
const REPO = join(ROOT, "fixtures/v3-eval-repo");
const PROOF = join(ROOT, "docs/proof/v4.1-diagnostic-suite.json");
const BEFORE = join(ROOT, "docs/proof/v4-diagnostic-failure-analysis.json");

const PASS = new Set<OutcomeBucket>([
  "verified_root_cause",
  "supported_likely_cause",
  "appropriate_abstention"
]);

type Spec = { id: string; logFile: string; objective: string };

const SPECS: Spec[] = [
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
  // Expanded: timeout-config discrimination (same log family as leak symptoms; config present in repo)
  {
    id: "bad-timeout-config",
    logFile: "conn-leak.log",
    objective: "Investigate timeouts; consider whether aggressive connection timeouts misconfiguration explains pool symptoms"
  }
];

async function main() {
  // Offline diagnostic suite: scrub inherited live competition (forbids LP_MOCK=1).
  delete process.env.LP_COMPETITION_MODE;
  process.env.LP_MOCK = "1";
  process.env.LP_MODE = "SYNTHETIC";
  process.env.LP_V4_OWNER_LIVE_OK = "0";
  process.env.LP_V3_REPO_ROOT = REPO;
  process.env.LP_V3_REPO_ALLOWED = "src,README.md";
  for (const k of ["AGENTCC_API_KEY", "FI_API_KEY", "FI_SECRET_KEY", "OPENAI_API_KEY", "LP_GEMINI_KEY"]) {
    process.env[k] = "";
  }
  enforceOfflineQuarantine({ evidencePath: join(ROOT, "omega-agent/.omega/v4.1-offline-quarantine.json") });
  delete process.env.LP_COMPETITION_MODE;

  const gt = JSON.parse(await readFile(join(ROOT, "fixtures/v3-eval-private/GROUND_TRUTH.json"), "utf8")) as {
    cases: Array<{ id: string; cause: string; primaryFile: string | null; answerable?: boolean }>;
  };
  const gtMap = new Map(gt.cases.map((c) => [c.id, c]));

  let before: { independentPass?: number; total?: number } = {};
  try {
    before = JSON.parse(await readFile(BEFORE, "utf8"));
  } catch {
    before = {};
  }

  const rows = [];
  for (const spec of SPECS) {
    const g = gtMap.get(spec.id);
    if (!g) continue;
    const logText = await readFile(join(INCIDENTS, spec.logFile), "utf8");
    const run = await runAdaptiveInvestigation({
      investigationId: `v41-${spec.id}-${Date.now().toString(36)}`,
      objective: spec.objective,
      logText,
      requireLiveModel: false,
      forceOfflinePlanner: true,
      dryRun: true,
      maxToolCalls: 24,
      maxModelCalls: 4
    });
    const cls = classifyInvestigation(
      { id: g.id, cause: g.cause, primaryFile: g.primaryFile, answerable: g.answerable },
      run
    );
    const supported = run.state.hypotheses.filter((h) => h.status === "supported").map((h) => h.text);
    const confirmedOut = (run.state.finalConclusions || []).filter((c) => /^CONFIRMED:/i.test(c));
    const likelyOut = (run.state.finalConclusions || []).filter((c) => /^LIKELY:/i.test(c));
    rows.push({
      id: spec.id,
      expectedCause: g.cause,
      phase: run.state.phase,
      bucket: cls.bucket,
      detail: cls.detail,
      scoringNotes: cls.scoringNotes,
      acceptable: PASS.has(cls.bucket),
      tools: run.state.completedTools.map((t) => t.name),
      toolCalls: run.state.completedTools.length,
      supportedHypotheses: supported,
      finalConclusions: run.state.finalConclusions,
      confirmedOutputs: confirmedOut,
      likelyOutputs: likelyOut,
      slowSqlLabelAudit:
        spec.id === "slow-sql-pool"
          ? {
              evaluatorBucket: cls.bucket,
              hasConfirmed: confirmedOut.length > 0,
              hasLikely: likelyOut.length > 0,
              note: "V4.1 expects LIKELY (or verified only with contention + no leak/config competitor)"
            }
          : undefined
    });
  }

  const summary = {
    verified_root_cause: rows.filter((r) => r.bucket === "verified_root_cause").length,
    supported_likely_cause: rows.filter((r) => r.bucket === "supported_likely_cause").length,
    appropriate_abstention: rows.filter((r) => r.bucket === "appropriate_abstention").length,
    avoidable_abstention: rows.filter((r) => r.bucket === "avoidable_abstention").length,
    incorrect_diagnosis: rows.filter((r) => r.bucket === "incorrect_diagnosis").length,
    unsupported_claim: rows.filter((r) => r.bucket === "unsupported_claim").length,
    infrastructure_blocked: rows.filter((r) => r.bucket === "infrastructure_blocked").length
  };
  const acceptable = rows.filter((r) => r.acceptable).length;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4.1-diagnostic-suite",
    liveQuotaConsumed: false,
    paidEvalRunExecuted: false,
    v4BaselineCommit: "c5efa58f332ff37d461b1a907bbddc07fc5af38d",
    beforeIndependentPass: before.independentPass ?? null,
    beforeTotal: before.total ?? null,
    total: rows.length,
    acceptable,
    acceptableRate: rows.length ? acceptable / rows.length : 0,
    targetAcceptableRate: 0.8,
    targetMet: acceptable / rows.length >= 0.8,
    summary,
    rows,
    nonClaims: [
      "No live model calls",
      "No FI paid Evaluate Run",
      "Private GT used only by offline evaluator, not agent prompts"
    ]
  };
  await mkdir(dirname(PROOF), { recursive: true });
  await writeFile(PROOF, JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify(
      {
        ok: report.targetMet,
        acceptable: `${acceptable}/${rows.length}`,
        rate: report.acceptableRate,
        summary,
        out: PROOF
      },
      null,
      2
    )
  );
  process.exit(report.targetMet ? 0 : 2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
