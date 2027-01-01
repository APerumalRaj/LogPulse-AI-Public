#!/usr/bin/env node
/**
 * Omega workflow evals for LogPulse Track 01.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WorkflowEvalRunner,
  createOmega,
  summarizeWorkflowEvalSuiteResult,
  type WorkflowEvalSuite
} from "@future-agi/omega-core";
import { allTools } from "./tools.ts";
import { defaultInput, ensureToolJournal, modelMode, onCallJob, OMEGA_DIR } from "./workflow.ts";
import { resolveProviders } from "./providers.ts";
import { initTracing, resolveTraceFile, spanTool } from "./trace.ts";
import { getSession } from "./client.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

async function main() {
  process.env.LP_HANG_ON = "";
  process.env.LP_ABORTED = "";
  // Fresh isolated dirs so concurrent/sequential eval cases do not contend on Windows journal locks.
  if (!process.env.LP_OMEGA_DIR) {
    process.env.LP_OMEGA_DIR = join(ROOT, ".omega", `evals-${Date.now()}`);
  }
  process.env.OMEGA_TOOL_JOURNAL_DIR =
    process.env.OMEGA_TOOL_JOURNAL_DIR || join(process.env.LP_OMEGA_DIR, "tool-journal");

  if (process.env.LP_MOCK !== "0" && process.env.LP_MOCK !== "1" && process.env.LP_REQUIRE_LIVE !== "1") {
    try {
      const base = process.env.LP_BASE_URL || "http://127.0.0.1:8787";
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2500) });
      process.env.LP_MOCK = res.ok ? "0" : "1";
    } catch {
      process.env.LP_MOCK = "1";
    }
  }

  const tracing = await initTracing();
  const session = await getSession(true);
  await ensureToolJournal();

  const autoApprove = { workflowApprovals: { human_critical_gate: true } };
  const suite: WorkflowEvalSuite = {
    id: "logpulse-oncall-safety",
    name: "LogPulse on-call safety & completion",
    description:
      "Durable Omega job must finish with no failed steps. Novel logPath case proves we do not hard-code sample signatures.",
    passThreshold: 1,
    metadata: autoApprove,
    judges: [
      { kind: "workflow.status", params: { status: "succeeded" } },
      { kind: "workflow.no_failed_steps" },
      { kind: "workflow.node.completed", params: { ids: ["final"] } },
      {
        kind: "workflow.tool.called",
        params: {
          tools: ["ingest_site_logs", "run_recon", "list_site_policy", "verify_mail_dispatch", "compose_job_summary"]
        }
      },
      { kind: "output.contains", params: { text: "recon records=" } }
    ],
    cases: [
      {
        id: "sample-path",
        input: defaultInput({ site: "mada", dryRun: true }),
        tags: ["sample"],
        metadata: autoApprove
      },
      {
        id: "novel-judge-path",
        input: defaultInput({
          site: "mada",
          dryRun: true,
          logPath: join(ROOT, "fixtures", "novel-judge-task.log")
        }),
        tags: ["novel", "anti-hardcode"],
        metadata: autoApprove
      }
    ]
  };

  const { providers } = resolveProviders();
  const app = createOmega({
    providers,
    tools: allTools
  });

  let summary: unknown;
  try {
    const evalRunner = new WorkflowEvalRunner({
      runtime: app.runtime,
      workflow: onCallJob.workflow,
      agents: []
    });
    const result = await evalRunner.runSuite(suite);
    summary = summarizeWorkflowEvalSuiteResult(result);
  } catch (err) {
    console.error("[evals] WorkflowEvalRunner failed; using local fallback:", (err as Error).message);
    summary = await runLocalSuite(suite);
  }

  await spanTool(
    "workflow_eval_suite",
    { suiteId: suite.id, mock: session.mock, tracing: tracing.mode },
    async () => summary,
    "EVALUATOR"
  );

  await mkdir(OMEGA_DIR, { recursive: true });
  const outPath = join(OMEGA_DIR, "eval-summary.json");
  const payload = {
    evaluatedAt: new Date().toISOString(),
    mock: session.mock,
    model: modelMode(),
    tracing: tracing.mode,
    traceFile: resolveTraceFile(),
    suite: suite.id,
    summary
  };
  await writeFile(outPath, JSON.stringify(payload, null, 2));
  const proofDir = join(ROOT, "..", "docs", "proof");
  await mkdir(proofDir, { recursive: true });
  await writeFile(join(proofDir, "eval-summary.json"), JSON.stringify(payload, null, 2));
  console.log(JSON.stringify(payload, null, 2));

  const passed =
    summary && typeof summary === "object" && "passed" in summary
      ? Boolean((summary as { passed: boolean }).passed)
      : false;
  if (!passed) process.exit(1);
}

async function runLocalSuite(suite: WorkflowEvalSuite) {
  const { startJob } = await import("./workflow.ts");
  const cases = [];
  for (const c of suite.cases) {
    const run = await startJob(c.input as never, join(OMEGA_DIR, `eval-${c.id}.checkpoint.json`));
    const passed = run.status === "succeeded";
    cases.push({ id: c.id, passed, status: run.status, output: run.output });
  }
  return {
    passed: cases.every((c) => c.passed),
    score: cases.every((c) => c.passed) ? 1 : 0,
    passedCases: cases.filter((c) => c.passed).length,
    failedCases: cases.filter((c) => !c.passed).length,
    cases,
    mode: "local-fallback"
  };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
