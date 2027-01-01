#!/usr/bin/env node
/**
 * LogPulse V2 adaptive investigation CLI.
 * Usage:
 *   npx tsx src/v2-run.ts --objective "..." --log-text "..." [--site mada]
 *   npx tsx src/v2-run.ts --resume private/v2-checkpoints/<id>
 *   npx tsx src/v2-run.ts --objective "..." --log-path fixtures/timeout-200.log --interrupt-after 2
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";

function arg(name: string, fallback = ""): string {
  const i = process.argv.indexOf(name);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return fallback;
}

function flag(name: string): boolean {
  return process.argv.includes(name);
}

async function main() {
  const resume = arg("--resume");
  const objective = arg("--objective", "Investigate the supplied incident and report grounded findings");
  const site = arg("--site", "mada");
  const envMode = arg("--env", "DEMO_REPLAY");
  const logText = arg("--log-text");
  const logPath = arg("--log-path");
  const investigationId = arg("--investigation-id") || undefined;
  const interruptAfter = arg("--interrupt-after");
  const outDir = arg("--out", "private/v2-runs");

  const result = await runAdaptiveInvestigation({
    resumeDir: resume || undefined,
    investigationId,
    objective,
    site,
    envMode,
    logText: logText || undefined,
    logPath: logPath || undefined,
    dryRun: !flag("--live-side-effects"),
    autoApprove: flag("--auto-approve") || process.env.LP_AUTO_APPROVE === "1",
    deny: flag("--deny"),
    cancel: flag("--cancel"),
    interruptAfterSteps: interruptAfter ? Number(interruptAfter) : undefined,
    requireLiveModel: flag("--require-live") || process.env.LP_COMPETITION_MODE === "1",
    maxModelCalls: Number(arg("--max-model", "12")),
    maxToolCalls: Number(arg("--max-tools", "20")),
    categoryHint: arg("--category") || undefined
  });

  await mkdir(outDir, { recursive: true });
  const stamp = result.state.investigationId;
  const reportPath = join(outDir, `${stamp}.json`);
  const report = {
    investigationId: result.state.investigationId,
    phase: result.state.phase,
    interrupted: result.interrupted,
    usedLiveModel: result.usedLiveModel,
    modelLabel: result.modelLabel,
    providerSource: result.providerSource,
    checkpointDir: result.checkpointDir,
    steps: result.steps,
    hypotheses: result.state.hypotheses,
    rejectedHypotheses: result.state.rejectedHypotheses,
    evidence: result.state.evidence.map((e) => ({
      id: e.id,
      kind: e.kind,
      statement: e.statement,
      sourceTool: e.sourceTool,
      refs: e.refs
    })),
    finalConclusions: result.state.finalConclusions,
    abstainReason: result.state.abstainReason,
    approval: result.state.approval,
    cancelled: result.state.cancelled,
    budget: result.state.budget,
    modelMeta: result.state.modelMeta,
    completedTools: result.state.completedTools.map((t) => ({
      name: t.name,
      ok: t.ok,
      summary: t.summary
    }))
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: true, reportPath, ...report }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }, null, 2));
  process.exit(1);
});
