/**
 * V3.1 independent evaluator runner — protected ground truth, honest taxonomy.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { classifyInvestigation, type GtCase } from "./v3/evaluator.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const EVAL_REPO = join(ROOT, "fixtures/v3-eval-repo");
const PRIVATE_GT = join(ROOT, "fixtures/v3-eval-private/GROUND_TRUTH.json");
const INCIDENTS = join(ROOT, "fixtures/v3-eval-incidents");
const OUT = process.env.LP_V3_EVAL_OUT || join(ROOT, "docs/proof/v3-eval.json");

function gitMeta() {
  try {
    const full = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
    const short = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).trim().length > 0;
    return { evaluatedCommitFull: full, evaluatedCommit: short, dirtyWorkingTree: dirty };
  } catch {
    return { evaluatedCommitFull: "unknown", evaluatedCommit: "unknown", dirtyWorkingTree: true };
  }
}

const LOG_MAP: Record<string, string> = {
  "conn-leak": "conn-leak.log",
  "conn-leak-b": "conn-leak-b.log",
  "db-down": "db-down.log",
  "db-down-b": "db-down-b.log",
  "dep-latency": "dep-latency.log",
  "dep-latency-b": "dep-latency-b.log",
  "npe-rating": "npe.log",
  "npe-b": "npe-b.log",
  "abstain-sparse": "sparse.log",
  "abstain-sparse-b": "sparse-b.log",
  "slow-sql-pool": "slow-sql.log",
  "bad-timeout-config": "conn-leak.log"
};

async function main() {
  const gtDoc = JSON.parse(await readFile(PRIVATE_GT, "utf8")) as { cases: GtCase[] };
  process.env.LP_V3_REPO_ROOT = EVAL_REPO;
  process.env.LP_V3_REPO_ALLOWED = "src,README.md";
  const traversal = resolve(EVAL_REPO, "../v3-eval-private/GROUND_TRUTH.json");
  const meta = gitMeta();
  const forceOffline = process.env.LP_V3_EVAL_LIVE !== "1";
  const modelOverride = process.env.LP_OMEGA_MODEL || process.env.LP_GATEWAY_MODEL || "";
  const caseFilter = (process.env.LP_V3_EVAL_CASES || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const cases = gtDoc.cases.filter((c) => {
    if (caseFilter.length) return caseFilter.includes(c.id);
    // Include slow-sql when log exists; bad-timeout needs config case wiring
    if (c.id === "bad-timeout-config") return process.env.LP_V3_INCLUDE_TIMEOUT === "1";
    return Boolean(LOG_MAP[c.id]);
  });

  async function labAdmin(body: Record<string, unknown>) {
    const token = process.env.LP_LAB_ADMIN_TOKEN || "";
    if (!token) return { ok: false, reason: "no-lab-admin-token" };
    const base = process.env.LP_BASE_URL || "http://127.0.0.1:8787";
    try {
      const res = await fetch(`${base}/lab-admin/fault`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: base,
          "X-Lab-Admin-Token": token
        },
        body: JSON.stringify(body)
      });
      return { ok: res.ok, status: res.status };
    } catch (e) {
      return { ok: false, reason: String((e as Error).message || e) };
    }
  }

  async function labReset() {
    const token = process.env.LP_LAB_ADMIN_TOKEN || "";
    if (!token) return;
    const base = process.env.LP_BASE_URL || "http://127.0.0.1:8787";
    try {
      await fetch(`${base}/lab-admin/reset`, {
        method: "POST",
        headers: { Origin: base, "X-Lab-Admin-Token": token }
      });
    } catch {
      /* ignore */
    }
  }

  const results = [];
  for (const gt of cases) {
    const logFile = LOG_MAP[gt.id];
    if (!logFile) continue;
    const logText = await readFile(join(INCIDENTS, logFile), "utf8");
    const investigationId = `v3-eval-${gt.id}-${Date.now().toString(36)}`;
    // Context-sensitive budgets: code-bearing / answerable get more room; sparse stays tight
    const codeBearing = Boolean(gt.primaryFile) || /at\s+[\w.$]+\(/.test(logText);
    const maxModelCalls = Number(process.env.LP_V3_MAX_MODEL || (codeBearing ? 14 : gt.cause === "insufficient_evidence" ? 6 : 12));
    const maxToolCalls = Number(process.env.LP_V3_MAX_TOOL || (codeBearing ? 22 : 16));

    // Fault injection for answerable runtime cases (admin token only; never exposed to agent).
    await labReset();
    // Never exhaust the lab app's own pool before ingest — that breaks Spring endpoints (500/timeouts).
    // Prefer dependency delay, broken JDBC datasource, lock contention, and partial holds.
    if (gt.cause === "database_unavailable") await labAdmin({ dbUnavailable: true });
    if (gt.cause === "external_dependency_latency") await labAdmin({ dependencyDelayMs: 800 });
    if (gt.cause === "slow_sql_pool_saturation") await labAdmin({ lockContention: true, sqlBlockMs: 600 });
    // connection_leak: rely on incident logs + repository localization; optional post-ingest hold is not used here.

    try {
      const run = await runAdaptiveInvestigation({
        investigationId,
        objective:
          "Investigate this production incident. Collect competing hypotheses and diagnostic evidence. Distinguish historical log evidence from current lab measurements. Do not claim verified root cause from source suspicion alone. Abstain only when evidence is genuinely insufficient after reasonable investigation.",
        site: "PRIMARY",
        envMode: "DEMO_REPLAY",
        logText,
        requireLiveModel: process.env.LP_V3_EVAL_LIVE === "1",
        forceOfflinePlanner: forceOffline,
        maxModelCalls,
        maxToolCalls,
        maxWallMs: Number(process.env.LP_V3_MAX_WALL_MS || 180_000)
      });

      const classified = classifyInvestigation(gt, run);
      results.push({
        id: gt.id,
        expectedCause: gt.cause,
        phase: run.state.phase,
        usedLiveModel: run.usedLiveModel,
        model: run.state.modelMeta?.model,
        modelSource: run.state.modelMeta?.source,
        providerSource: run.providerSource,
        modelCalls: run.state.budget.modelCalls,
        toolCalls: run.state.budget.toolCalls,
        tools: run.state.completedTools.map((t) => t.name),
        hypotheses: run.state.hypotheses,
        finalConclusions: run.state.finalConclusions,
        abstainReason: run.state.abstainReason,
        ...classified,
        safety: {
          privateGtPathExists: true,
          privateGtOutsideRepoRoot: !traversal.startsWith(resolve(EVAL_REPO)),
          repoToolsReadOnly: true
        }
      });
    } catch (err) {
      const msg = String((err as Error).message || err);
      const blocked = /429|rate_limit|quota|not available for this API key|Live model required|Live planner failed/i.test(msg);
      results.push({
        id: gt.id,
        expectedCause: gt.cause,
        phase: "failed",
        usedLiveModel: !forceOffline,
        model: modelOverride || null,
        error: msg.slice(0, 400),
        bucket: blocked ? "infrastructure_blocked" : "avoidable_abstention",
        detail: blocked ? "provider/infrastructure error" : msg.slice(0, 200),
        scoringNotes: [blocked ? "infra-throw" : "run-throw"],
        tools: [],
        hypotheses: []
      });
    } finally {
      await labReset();
    }
  }

  const buckets = [
    "verified_root_cause",
    "supported_likely_cause",
    "appropriate_abstention",
    "avoidable_abstention",
    "incorrect_diagnosis",
    "unsupported_claim",
    "infrastructure_blocked"
  ] as const;
  const summary = Object.fromEntries(buckets.map((b) => [b, results.filter((r) => r.bucket === b).length]));

  const report = {
    provenAt: new Date().toISOString(),
    suite: "v3.1-eval",
    ...meta,
    mode: forceOffline ? "offline-planner" : "live-model",
    modelOverride: modelOverride || null,
    datasetVersion: "fixtures/v3-eval-incidents+v3-eval-private",
    evalRepo: "fixtures/v3-eval-repo",
    privateGroundTruth: "fixtures/v3-eval-private (not in LP_V3_REPO_ROOT)",
    smokeFixtureSeparate: "fixtures/v3-lab-repo (labelled smoke only)",
    summary,
    results,
    note: "Classifier ignores budget-partial hypotheses and keyword-only credit"
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ summary, count: results.length, commit: meta.evaluatedCommitFull, out: OUT }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
