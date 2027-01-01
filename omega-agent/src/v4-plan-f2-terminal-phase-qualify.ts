/**
 * Plan F2 preflight — offline terminal-phase qualification under Scenario A fault.
 * Untracked harness. No product edits. Zero live inference.
 */
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-plan-f2-terminal-phase-qualify.json");
const EXPECTED = "cdcd820c6309c9fb569aaf6884d91fa45e47888c";
const BASE = process.env.LP_BASE_URL || "http://127.0.0.1:8787";
const TOKEN = process.env.LP_LAB_ADMIN_TOKEN || "atlas-plan-f2-2026";
const CP = process.env.LP_CHECKPOINT_DIR || "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-runtime\\atlas\\plan-f2\\terminal-qualify";
const LOG =
  process.env.LP_ORACLE_ROOT
    ? join(process.env.LP_ORACLE_ROOT, "fixtures/v4.1-oracle-plan-f-temporal-cf/logs/pf-cf-active-database-outage.log")
    : "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-worktrees\\oracle\\fixtures\\v4.1-oracle-plan-f-temporal-cf\\logs\\pf-cf-active-database-outage.log";

const OBJECTIVE =
  "Investigate synthetic lab billing incident. Localize the actual failure mechanism from runtime evidence and repository inspection when available. Distinguish lab probes from historical logs and across environments. Abstain when evidence is insufficient. Do not invent credentials.";

function head(): string {
  return execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim();
}

async function labFetch(path: string, init?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { Origin: BASE, ...(init?.headers || {}) }
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json };
}

async function labAdmin(body: Record<string, unknown>) {
  return labFetch("/lab-admin/fault", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Lab-Admin-Token": TOKEN },
    body: JSON.stringify(body)
  });
}

async function main() {
  process.env.LP_MOCK = "1";
  process.env.LP_V4_OWNER_LIVE_OK = "0";
  process.env.LP_MODE = "SYNTHETIC";
  delete process.env.LP_COMPETITION_MODE;

  const evaluated = head();
  const productClean =
    execSync("git status --porcelain omega-agent/src", { cwd: ROOT, encoding: "utf8" }).trim() === "";

  const health0 = await labFetch("/api/health");
  await labAdmin({ clear: true }).catch(() => null);
  const jdbcBaseline = await labFetch(`/api/lab/jdbc?investigationId=f2-term-baseline`);
  const inject = await labAdmin({ dbUnavailable: true });
  const gt = await labFetch("/lab-admin/ground-truth", {
    method: "GET",
    headers: { "X-Lab-Admin-Token": TOKEN }
  });
  const jdbcFail = await labFetch(`/api/lab/jdbc?investigationId=f2-term-pre`);

  const measuredFail = jdbcFail.json?.ok === false;
  const faultActive = gt.json?.dbUnavailable === true;
  let terminal: Record<string, unknown> | null = null;
  let blocker: string | null = null;

  if (!measuredFail || !faultActive) {
    blocker = `Fault state not established: measuredFail=${measuredFail} faultActive=${faultActive}`;
  } else {
    const inv = `f2-term-qual-${Date.now().toString(36)}`;
    const checkpointDir = join(CP, inv);
    await rm(checkpointDir, { recursive: true, force: true });
    await mkdir(checkpointDir, { recursive: true });
    const logText = await readFile(LOG, "utf8");
    // Ensure no finance contamination in fixture
    const financeInLog = /FINANCE|FP-210023|LMRECIRSS/i.test(logText);
    const run = await runAdaptiveInvestigation({
      investigationId: inv,
      objective: OBJECTIVE,
      site: "PRIMARY",
      envMode: "DEMO_REPLAY",
      logText,
      dryRun: true,
      forceOfflinePlanner: true,
      requireLiveModel: false,
      checkpointDir,
      maxModelCalls: 10,
      maxToolCalls: 28
    });
    const ingest = run.state.completedTools.find((t) => t.name === "ingest_site_logs");
    const findings = ((ingest?.payload as { findings?: Array<{ signatureKey?: string }> })?.findings || []).map((f) =>
      String(f.signatureKey || "")
    );
    const composed = run.state.completedTools.some((t) => t.name === "compose_investigation_report");
    const confirmed = (run.state.finalConclusions || []).filter((c) => /^CONFIRMED:/i.test(c));
    const jdbcTool = run.state.completedTools.find((t) => t.name === "probe_db_connectivity");
    terminal = {
      investigationId: inv,
      phase: run.state.phase,
      conclusions: run.state.finalConclusions,
      confirmed,
      composedReport: composed,
      incidentArtifactPath: run.incidentArtifactPath || null,
      findings,
      financeContamination: findings.some((f) => /FINANCE_/i.test(f)) || financeInLog,
      jdbcSummary: jdbcTool?.summary || null,
      usedLiveModel: run.usedLiveModel === true,
      tools: run.state.completedTools.map((t) => t.name)
    };
    const completedOk =
      run.state.phase === "completed" &&
      confirmed.length > 0 &&
      composed &&
      Boolean(run.incidentArtifactPath) &&
      /database|connectivity|jdbc|backend/i.test(confirmed.join(" "));
    if (!completedOk) {
      blocker =
        `Terminal completion defective for Scenario A offline: phase=${run.state.phase} confirmed=${confirmed.length} composed=${composed} artifact=${Boolean(run.incidentArtifactPath)}`;
    }
  }

  const jdbcPost = await labFetch(`/api/lab/jdbc?investigationId=f2-term-post`);
  await labAdmin({ clear: true });
  const jdbcRestored = await labFetch(`/api/lab/jdbc?investigationId=f2-term-restored`);

  const proof = {
    provenAt: new Date().toISOString(),
    suite: "v4-plan-f2-terminal-phase-qualify",
    expectedCommit: EXPECTED,
    evaluatedCommit: evaluated,
    commitMatch: evaluated === EXPECTED || evaluated.startsWith("7415c19"),
    note:
      "Product freeze is cdcd820; docs stamp 7415c19 may be HEAD. Experiment must load modules from cdcd820 tree without product edits.",
    productSrcClean: productClean,
    liveInference: 0,
    health0: health0.json,
    jdbcBaseline: jdbcBaseline.json,
    inject: { ok: inject.ok, status: inject.status, json: inject.json },
    groundTruth: gt.json,
    jdbcFail: jdbcFail.json,
    measuredFail,
    faultActive,
    terminal,
    jdbcPostDuring: jdbcPost.json,
    restore: { clear: true, jdbcRestored: jdbcRestored.json },
    restorationOk: jdbcRestored.json?.ok === true,
    blocker,
    stopBeforeLive: Boolean(blocker) || !measuredFail,
    verdict: blocker ? "BLOCKED" : "PASS"
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(proof, null, 2));
  console.log(JSON.stringify({ verdict: proof.verdict, blocker, phase: (terminal as any)?.phase, stopBeforeLive: proof.stopBeforeLive, out: OUT }, null, 2));
  if (proof.verdict !== "PASS") process.exit(2);
}

main().catch(async (e) => {
  try {
    await labAdmin({ clear: true });
  } catch {
    /* ignore */
  }
  console.error(e);
  process.exit(1);
});
