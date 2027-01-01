/**
 * Plan F2 — Scenario A active DB outage live RCA + controlled interrupt/resume.
 * Untracked harness only. Frozen product cdcd820. NVIDIA BYOK. No Groq. No product edits.
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { loadState } from "./v2/investigation-state.ts";
import { isCircuitOpen, loadCircuitsFromDisk } from "./v4/provider-circuit.ts";
import { raceHangWatchdog } from "./v4/bounded-exec.ts";
import { hydrateModelEnvFromAliases } from "./providers.ts";
import { assertLiveProviderAllowed } from "./v4/offline-quarantine.ts";
import {
  loadProviderLedger,
  remainingProviderBudget,
  snapshotProviderLedger
} from "./v4/provider-request-ledger.ts";
import { acquireLiveSingleFlight, releaseLiveSingleFlight } from "./v4/quota-governor.ts";
import { flushTracing, initTracing } from "./trace.ts";
import { ensureObserveCredentials } from "./env-hygiene.ts";
import { getSession } from "./client.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-plan-f2-nvidia-live-rca.json");
const OUT_D = join(ROOT, "docs/proof/v4-plan-f2-deterministic-scenario-a.json");
const OUT_MD = join(ROOT, "docs/ATLAS_PLAN_F2_LIVE_RCA_REPORT.md");
const PRODUCT_FREEZE = "cdcd820c6309c9fb569aaf6884d91fa45e47888c";
const DOCS_STAMP = "7415c1982abed38be27574d1d71e02b29940191b";
const PINNED = "nvidia/nemotron-3.5-super-vl-120b-a12b";
const PINNED_OMEGA = "futureagi:nvidia/nemotron-3.5-super-vl-120b-a12b";
const ORACLE =
  process.env.LP_ORACLE_ROOT || "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-worktrees\\oracle";
const LOG_PATH = join(ORACLE, "fixtures/v4.1-oracle-plan-f-temporal-cf/logs/pf-cf-active-database-outage.log");
const MAX_PROVIDER_REQUESTS = Math.max(1, Number(process.env.LP_V4_MAX_PROVIDER_REQUESTS || 18));
const DEADLINE_MS = Math.max(30_000, Number(process.env.LP_V4_CASE_DEADLINE_MS || 1_800_000));
const TOKEN_MONITOR = Math.max(1000, Number(process.env.LP_PLAN_C_TOKEN_MONITOR || 60_000));
const BASE = process.env.LP_BASE_URL || "http://127.0.0.1:8787";
const TOKEN = process.env.LP_LAB_ADMIN_TOKEN || "atlas-plan-f2-2026";

const OBJECTIVE =
  "Investigate synthetic lab billing incident. Localize the actual failure mechanism from runtime evidence and repository inspection when available. Distinguish lab probes from historical logs and across environments. Abstain when evidence is insufficient. Do not invent credentials.";

function ledgerTokens(): number {
  const t = snapshotProviderLedger().totals as { actualTokens?: number; estimatedTokens?: number };
  return Number(t.actualTokens || 0) || Number(t.estimatedTokens || 0) || 0;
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
  return { ok: res.ok, status: res.status, json, at: new Date().toISOString() };
}

async function labAdmin(body: Record<string, unknown>) {
  return labFetch("/lab-admin/fault", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Lab-Admin-Token": TOKEN },
    body: JSON.stringify(body)
  });
}

async function restoreLab(): Promise<Record<string, unknown>> {
  const clear = await labAdmin({ clear: true });
  const jdbc = await labFetch(`/api/lab/jdbc?investigationId=f2-restore-${Date.now().toString(36)}`);
  const gt = await labFetch("/lab-admin/ground-truth", {
    method: "GET",
    headers: { "X-Lab-Admin-Token": TOKEN }
  });
  return {
    clearOk: clear.ok,
    jdbc,
    groundTruth: gt.json,
    restoredHealthy: jdbc.json?.ok === true && gt.json?.dbUnavailable !== true,
    at: new Date().toISOString()
  };
}

async function preflightCatalogue(): Promise<Record<string, unknown>> {
  const base = (process.env.AGENTCC_BASE_URL || "https://gateway.futureagi.com/v1").replace(/\/$/, "");
  const key = process.env.AGENTCC_API_KEY || "";
  if (!key) return { ok: false, reason: "AGENTCC_API_KEY missing", stopBeforeGeneration: true };
  const r = await fetch(`${base}/models`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20_000)
  });
  const j = (await r.json()) as { data?: Array<{ id?: string }> };
  const ids = (j.data || []).map((x) => String(x.id || ""));
  const present = ids.includes(PINNED);
  const paidFallbackDisabled =
    process.env.LP_GATEWAY_RETRY === "0" &&
    process.env.LP_GATEWAY_PRIMARY === PINNED &&
    process.env.LP_GATEWAY_FALLBACK === PINNED &&
    !(process.env.LP_GATEWAY_MODEL_CANDIDATES || "").includes(":free") &&
    !(process.env.LP_GATEWAY_MODEL_CANDIDATES || "").toLowerCase().includes("groq");
  const byokNoPaidClaim =
    present &&
    paidFallbackDisabled &&
    !PINNED.endsWith(":free") &&
    process.env.LP_V4_OWNER_LIVE_OK === "1" &&
    process.env.LP_V4_NO_PAID_USAGE === "1";
  return {
    ok: r.status === 200 && byokNoPaidClaim,
    stopBeforeGeneration: !(r.status === 200 && byokNoPaidClaim),
    catalogueStatus: r.status,
    nativeModelPresent: present,
    paidFallbackDisabled,
    pinnedIsNotOpenRouterFreeTag: !PINNED.endsWith(":free"),
    noPaidUsageFlag: process.env.LP_V4_NO_PAID_USAGE === "1",
    billingNote:
      "Owner-authorized NVIDIA native BYOK route with fallback disabled; LP_V4_NO_PAID_USAGE=1 required. BYOK≠guaranteed free — stop if flag absent."
  };
}

function assertNoGtLeakage(objective: string, logText: string) {
  const blob = `${objective}\n${logText}`;
  if (/expected_root_cause|GROUND_TRUTH|passBucket|verifiedRequires/i.test(blob)) {
    return { ok: false, detail: "GT phrase leaked into agent-visible inputs" };
  }
  return { ok: true, detail: "no GT phrases in objective/log inputs" };
}

function summarizeState(state: Awaited<ReturnType<typeof loadState>>) {
  if (!state) return null;
  return {
    investigationId: state.investigationId,
    phase: state.phase,
    interrupted: state.interrupted,
    interruptReason: state.interruptReason,
    step: state.step,
    modelCalls: state.budget.modelCalls,
    toolCalls: state.budget.toolCalls,
    tools: state.completedTools.map((t) => ({
      name: t.name,
      ok: t.ok,
      summary: String(t.summary || "").slice(0, 160)
    })),
    hypotheses: state.hypotheses,
    rejected: state.rejectedHypotheses,
    evidenceCount: state.evidence.length,
    finalConclusions: state.finalConclusions,
    approval: state.approval
  };
}

function classifyRca(state: NonNullable<Awaited<ReturnType<typeof loadState>>>, report: unknown) {
  const text = [
    ...state.finalConclusions,
    ...state.hypotheses.filter((h) => h.status === "supported").map((h) => h.text),
    JSON.stringify(report || {})
  ].join(" | ");
  const dbUnavailable =
    /connection refused|database.?unavailable|Database\/backend connectivity|backend.*(down|unavailable)|status=DOWN|jdbcValidation=false/i.test(
      text
    );
  const leakAsSole = /connection leak|borrow without|success-path release/i.test(text) && !dbUnavailable;
  const severityOnly = /Recon CRITICAL records=\d+/i.test(text) && !/Finance bridge|LMRECIRSS|mechanism/i.test(text);
  return { dbUnavailable, leakAsSole, severityOnly, diagnosisText: text.slice(0, 500) };
}

function productFreezeOk(): { ok: boolean; head: string; detail: string } {
  const head = execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim();
  const diff = execSync(
    `git diff --name-only ${PRODUCT_FREEZE} HEAD -- omega-agent/src/v2 omega-agent/src/v3 omega-agent/src/v4 omega-agent/src/client.ts omega-agent/src/trace.ts omega-agent/src/providers.ts`,
    { cwd: ROOT, encoding: "utf8" }
  ).trim();
  const ok =
    (head === PRODUCT_FREEZE || head === DOCS_STAMP || head.startsWith(PRODUCT_FREEZE.slice(0, 7))) && diff === "";
  return {
    ok: diff === "" && (head === PRODUCT_FREEZE || head === DOCS_STAMP),
    head,
    detail: diff ? `product diff vs freeze: ${diff}` : `head=${head} product-src identical to ${PRODUCT_FREEZE}`
  };
}

async function main() {
  if (process.env.LP_V4_OWNER_LIVE_OK !== "1") throw new Error("LP_V4_OWNER_LIVE_OK=1 required");
  if (process.env.LP_V4_NO_PAID_USAGE !== "1") throw new Error("LP_V4_NO_PAID_USAGE=1 required (no-paid condition)");
  assertLiveProviderAllowed("v4-plan-f2-nvidia-live-rca");
  hydrateModelEnvFromAliases();
  try {
    ensureObserveCredentials();
  } catch {
    /* optional until export */
  }

  process.env.LP_AUTO_APPROVE = process.env.LP_AUTO_APPROVE || "1";
  process.env.LP_OMEGA_MODEL = PINNED_OMEGA;
  process.env.LP_GATEWAY_MODEL = PINNED_OMEGA;
  process.env.LP_GATEWAY_PRIMARY = PINNED;
  process.env.LP_GATEWAY_FALLBACK = PINNED;
  process.env.LP_GATEWAY_MODEL_CANDIDATES = PINNED_OMEGA;
  process.env.LP_GATEWAY_RETRY = "0";
  process.env.LP_PLANNER_REASONING_EFFORT = process.env.LP_PLANNER_REASONING_EFFORT || "low";
  process.env.LP_PLANNER_MAX_OUTPUT_TOKENS = process.env.LP_PLANNER_MAX_OUTPUT_TOKENS || "4096";
  process.env.LP_V3_REPO_ROOT = process.env.LP_V3_REPO_ROOT || join(ORACLE, "fixtures/v3-eval-repo");
  process.env.LP_PROVIDER_LEDGER_JOB = process.env.LP_PROVIDER_LEDGER_JOB || "v4-plan-f2-scenario-a";
  process.env.LP_PROVIDER_MAX_ATTEMPTS = String(MAX_PROVIDER_REQUESTS);
  process.env.FI_PROJECT_NAME = process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega";
  process.env.LP_V4_OWNER_TELEMETRY_OK = process.env.LP_V4_OWNER_TELEMETRY_OK || "1";

  const freeze = productFreezeOk();
  const report: Record<string, unknown> = {
    provenAt: new Date().toISOString(),
    suite: "v4-plan-f2-nvidia-live-rca",
    plan: "F2",
    scenario: "A_active_database_outage",
    productFreeze: PRODUCT_FREEZE,
    docsStamp: DOCS_STAMP,
    freezeCheck: freeze,
    pinnedModel: PINNED_OMEGA,
    groqGenerationRequests: 0,
    automaticFallback: false,
    paidInference: false,
    interruptAtStage: "during_tool_execution",
    maxProviderRequests: MAX_PROVIDER_REQUESTS,
    tokenMonitor: TOKEN_MONITOR,
    deadlineMs: DEADLINE_MS,
    outcome: "IN_PROGRESS",
    terminalStatus: "in_progress",
    historicalPreserved: {
      planD2: "VERIFIED",
      planF: "PARTIAL",
      planFDiagnosticFail: true,
      planFInterruptPass: true,
      contaminated0of8: true
    }
  };

  if (!freeze.ok) {
    report.outcome = "BLOCKED";
    report.terminalStatus = "blocked_product_freeze_mismatch";
    await writeFile(OUT, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ outcome: report.outcome, detail: freeze.detail }, null, 2));
    process.exit(2);
  }

  await access(LOG_PATH);
  const logText = await readFile(LOG_PATH, "utf8");
  const gtCheck = assertNoGtLeakage(OBJECTIVE, logText);
  report.gtIsolation = gtCheck;
  report.financeFixtureCheck = {
    financeTokensInLog: /FINANCE|FP-210023|LMRECIRSS/i.test(logText),
    ok: !/FINANCE|FP-210023|LMRECIRSS/i.test(logText)
  };

  const t0 = Date.now();
  let restoration: Record<string, unknown> | null = null;

  try {
    // —— Lab Scenario A lifecycle ——
    const health0 = await labFetch("/api/health");
    await labAdmin({ clear: true }).catch(() => null);
    const jdbcBaseline = await labFetch(`/api/lab/jdbc?investigationId=f2-baseline`);
    if (jdbcBaseline.json?.ok !== true) {
      report.outcome = "BLOCKED";
      report.terminalStatus = "blocked_lab_baseline_not_healthy";
      report.lab = { health0: health0.json, jdbcBaseline: jdbcBaseline.json };
      await writeFile(OUT, JSON.stringify(report, null, 2));
      process.exit(2);
    }
    const inject = await labAdmin({ dbUnavailable: true });
    const gt = await labFetch("/lab-admin/ground-truth", {
      method: "GET",
      headers: { "X-Lab-Admin-Token": TOKEN }
    });
    const jdbcPre = await labFetch(`/api/lab/jdbc?investigationId=f2-pre`);
    report.faultLifecycle = {
      health0: health0.json,
      jdbcBaseline: jdbcBaseline.json,
      inject: { ok: inject.ok, status: inject.status, json: inject.json, at: inject.at },
      groundTruth: gt.json,
      jdbcPre: jdbcPre.json,
      measuredFail: jdbcPre.json?.ok === false,
      faultActive: gt.json?.dbUnavailable === true,
      envIdentity: {
        mode: health0.json?.mode,
        site: health0.json?.site,
        scope: health0.json?.scope,
        base: BASE
      }
    };
    if (!report.faultLifecycle || !(report.faultLifecycle as any).measuredFail || !(report.faultLifecycle as any).faultActive) {
      report.outcome = "BLOCKED";
      report.terminalStatus = "blocked_fault_not_established";
      await writeFile(OUT, JSON.stringify(report, null, 2));
      process.exit(2);
    }

    // —— Deterministic matched arm (same fault + log) ——
    const prevMock = process.env.LP_MOCK;
    const prevComp = process.env.LP_COMPETITION_MODE;
    const prevLive = process.env.LP_V4_OWNER_LIVE_OK;
    process.env.LP_MOCK = "1";
    delete process.env.LP_COMPETITION_MODE;
    delete process.env.LP_V4_OWNER_LIVE_OK;
    let det: Record<string, unknown>;
    try {
      const detId = `v4-plan-f2-det-${Date.now().toString(36)}`;
      const detCp = join(
        process.env.LP_CHECKPOINT_DIR || "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-runtime\\atlas\\plan-f2\\checkpoints",
        detId
      );
      const detRun = await runAdaptiveInvestigation({
        investigationId: detId,
        objective: OBJECTIVE,
        site: "PRIMARY",
        envMode: "DEMO_REPLAY",
        logText,
        requireLiveModel: false,
        forceOfflinePlanner: true,
        dryRun: true,
        autoApprove: true,
        maxModelCalls: 12,
        maxToolCalls: 28,
        maxWallMs: Math.min(180_000, DEADLINE_MS - (Date.now() - t0)),
        checkpointDir: detCp
      });
      const detRca = classifyRca(detRun.state, detRun.report);
      det = {
        arm: "D",
        investigationId: detId,
        phase: detRun.state.phase,
        usedLiveModel: detRun.usedLiveModel,
        modelLabel: detRun.modelLabel,
        tools: detRun.state.completedTools.map((t) => t.name),
        toolCalls: detRun.state.budget.toolCalls,
        modelCalls: detRun.state.budget.modelCalls,
        conclusions: detRun.state.finalConclusions,
        rca: detRca,
        composed: detRun.state.completedTools.some((t) => t.name === "compose_investigation_report"),
        artifact: detRun.incidentArtifactPath || null,
        state: summarizeState(detRun.state)
      };
      await writeFile(OUT_D, JSON.stringify(det, null, 2));
    } finally {
      if (prevMock === undefined) delete process.env.LP_MOCK;
      else process.env.LP_MOCK = prevMock;
      if (prevComp === undefined) delete process.env.LP_COMPETITION_MODE;
      else process.env.LP_COMPETITION_MODE = prevComp;
      if (prevLive === undefined) delete process.env.LP_V4_OWNER_LIVE_OK;
      else process.env.LP_V4_OWNER_LIVE_OK = prevLive;
    }
    report.deterministicArm = det;

    // Confirm fault still active after det
    const jdbcMid = await labFetch(`/api/lab/jdbc?investigationId=f2-mid`);
    (report.faultLifecycle as any).jdbcAfterDet = jdbcMid.json;
    if (jdbcMid.json?.ok !== false) {
      report.outcome = "BLOCKED";
      report.terminalStatus = "blocked_fault_cleared_after_det";
      await writeFile(OUT, JSON.stringify(report, null, 2));
      process.exit(2);
    }

    // —— Live preflight ——
    process.env.LP_MOCK = "0";
    process.env.LP_COMPETITION_MODE = "1";
    process.env.LP_V4_OWNER_LIVE_OK = "1";
    try {
      await getSession(true);
    } catch (err) {
      report.liveSessionNote = `getSession: ${(err as Error).message}`;
    }
    const preflight = await preflightCatalogue();
    report.preflight = preflight;
    if (!preflight.ok || !gtCheck.ok || !(report.financeFixtureCheck as any).ok) {
      report.outcome = "BLOCKED";
      report.terminalStatus = !gtCheck.ok
        ? "blocked_gt_leakage"
        : !(report.financeFixtureCheck as any).ok
          ? "blocked_finance_contamination"
          : "blocked_billing_eligibility";
      await writeFile(OUT, JSON.stringify(report, null, 2));
      process.exit(2);
    }

    const flightHolder = `plan-f2-${process.pid}-${Date.now().toString(36)}`;
    process.env.LP_LIVE_SINGLE_FLIGHT_HOLDER = flightHolder;
    const flight = acquireLiveSingleFlight(flightHolder);
    if (!flight.ok) throw new Error(`single-flight: ${flight.detail}`);
    const releaseFlight = () => {
      try {
        releaseLiveSingleFlight(flightHolder);
      } catch {
        /* ignore */
      }
    };
    process.once("exit", releaseFlight);

    loadCircuitsFromDisk();
    loadProviderLedger({ jobId: process.env.LP_PROVIDER_LEDGER_JOB, maxAttempts: MAX_PROVIDER_REQUESTS });
    delete process.env.LP_TRACE_FORCE_LOCAL;
    const traceInit = await initTracing();
    report.traceMode = traceInit.mode;

    const checkpointBase =
      process.env.LP_CHECKPOINT_DIR ||
      "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-runtime\\atlas\\plan-f2\\checkpoints";
    const investigationId = `v4-plan-f2-nvidia-${Date.now().toString(36)}`;
    const checkpointDir = join(checkpointBase, investigationId);
    report.investigationId = investigationId;
    report.sessionId = investigationId;

    // Interrupt phase
    let interruptRun: Awaited<ReturnType<typeof runAdaptiveInvestigation>> | null = null;
    let interruptError: string | null = null;
    if (ledgerTokens() >= TOKEN_MONITOR || remainingProviderBudget() === 0) {
      interruptError = "budget exhausted before interrupt phase";
    } else {
      const open = isCircuitOpen(PINNED);
      if (open.open && open.state.lastFailureClass === "rpd_exhausted") {
        interruptError = "RPD exhausted";
      } else {
        const work = runAdaptiveInvestigation({
          investigationId,
          objective: OBJECTIVE,
          site: "PRIMARY",
          envMode: "DEMO_REPLAY",
          logText,
          requireLiveModel: true,
          forceOfflinePlanner: false,
          dryRun: true,
          autoApprove: true,
          interruptAtStage: "during_tool_execution",
          maxModelCalls: Math.max(1, remainingProviderBudget() ?? 8),
          maxToolCalls: 28,
          maxWallMs: Math.min(DEADLINE_MS - (Date.now() - t0), DEADLINE_MS),
          checkpointDir
        });
        const raced = await raceHangWatchdog(
          work,
          Math.min(DEADLINE_MS - (Date.now() - t0), DEADLINE_MS),
          "plan-f2-interrupt"
        );
        if (raced.ok) interruptRun = raced.value;
        else interruptError = raced.error || "unknown";
      }
    }

    report.interruptPhase = interruptRun
      ? {
          interrupted: interruptRun.interrupted,
          interruptHook: interruptRun.interruptHook,
          phase: interruptRun.state.phase,
          usedLiveModel: interruptRun.usedLiveModel,
          modelLabel: interruptRun.modelLabel,
          providerSource: interruptRun.providerSource,
          toolsBeforeResume: interruptRun.state.completedTools.map((t) => ({
            name: t.name,
            ok: t.ok,
            summary: String(t.summary || "").slice(0, 160)
          })),
          evidenceCount: interruptRun.state.evidence.length,
          steps: interruptRun.steps,
          checkpointDir: interruptRun.checkpointDir,
          state: summarizeState(interruptRun.state)
        }
      : { error: interruptError };

    const interruptOk = Boolean(
      interruptRun?.interrupted &&
        interruptRun.interruptHook?.fired &&
        interruptRun.interruptHook?.stage === "during_tool_execution" &&
        interruptRun.state.interrupted === true &&
        interruptRun.state.phase === "interrupted" &&
        interruptRun.usedLiveModel &&
        interruptRun.state.completedTools.some((t) => t.name === "ingest_site_logs") &&
        interruptRun.state.completedTools.length >= 2
    );

    const jdbcDuring = await labFetch(`/api/lab/jdbc?investigationId=f2-during`);
    (report.faultLifecycle as any).jdbcDuringInterrupt = jdbcDuring.json;
    (report.faultLifecycle as any).faultRemainedDuring = jdbcDuring.json?.ok === false;

    if (!interruptRun || !interruptOk) {
      report.outcome = interruptError && /429|rpd|rate|paid|billing/i.test(interruptError) ? "BLOCKED" : "FAIL";
      report.terminalStatus = "track01_interrupt_not_established";
      report.diagnosticOutcome = interruptError || "interrupt_hook_or_productive_precondition_failed";
      report.providerLedger = snapshotProviderLedger();
      report.durationMs = Date.now() - t0;
      await writeFile(OUT, JSON.stringify(report, null, 2));
      console.log(JSON.stringify({ outcome: report.outcome, out: OUT }, null, 2));
      process.exit(2);
    }

    // Resume
    let resumeRun: Awaited<ReturnType<typeof runAdaptiveInvestigation>> | null = null;
    let resumeError: string | null = null;
    if (ledgerTokens() >= TOKEN_MONITOR || remainingProviderBudget() === 0) {
      resumeError = "budget exhausted before resume";
    } else {
      try {
        // V4.1.1: do not wipe interruptReason / lastInterruptSource before resume.
        // Product resume clears ephemeral interrupted flags after classifying durable provenance.
        const statePath = join(checkpointDir, "investigation-state.json");
        const st = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
        if (st.phase === "interrupted" || st.phase === "tooling") {
          if (!st.lastInterruptSource && (st.interrupted || st.interruptReason || st.phase === "interrupted")) {
            st.lastInterruptSource = "controlled_interrupt";
          }
          await writeFile(statePath, JSON.stringify(st, null, 2));
        }
      } catch {
        /* ignore */
      }
      const work = runAdaptiveInvestigation({
        investigationId,
        objective: OBJECTIVE,
        site: "PRIMARY",
        envMode: "DEMO_REPLAY",
        logText,
        requireLiveModel: true,
        forceOfflinePlanner: false,
        dryRun: true,
        autoApprove: true,
        resumeDir: checkpointDir,
        checkpointDir,
        maxModelCalls: Math.max(1, remainingProviderBudget() ?? 8),
        maxToolCalls: 28,
        maxWallMs: Math.min(DEADLINE_MS - (Date.now() - t0), DEADLINE_MS)
      });
      const raced = await raceHangWatchdog(
        work,
        Math.min(DEADLINE_MS - (Date.now() - t0), DEADLINE_MS),
        "plan-f2-resume"
      );
      if (raced.ok) resumeRun = raced.value;
      else resumeError = raced.error || "unknown";
    }

    const flush = await flushTracing();
    const durationMs = Date.now() - t0;
    const tokens = ledgerTokens();
    const providerRequests = snapshotProviderLedger().totals.attempts;
    report.observeExport = {
      authorized: process.env.LP_V4_OWNER_TELEMETRY_OK === "1",
      traceMode: report.traceMode,
      flush,
      sessionId: investigationId,
      note: "Sanitized export permitted for this investigation; cloud dashboard rendering not claimed until independent verify"
    };
    report.durationMs = durationMs;
    report.providerRequests = providerRequests;
    report.tokens = tokens;
    report.providerLedger = snapshotProviderLedger();

    const jdbcPost = await labFetch(`/api/lab/jdbc?investigationId=f2-post`);
    (report.faultLifecycle as any).jdbcPostResume = jdbcPost.json;
    (report.faultLifecycle as any).faultRemainedThroughResume = jdbcPost.json?.ok === false;

    if (!resumeRun) {
      report.outcome = "PARTIAL";
      report.terminalStatus = "interrupted_resume_failed";
      report.diagnosticOutcome = resumeError || "resume_failed";
      await writeFile(OUT, JSON.stringify(report, null, 2));
      console.log(JSON.stringify({ outcome: report.outcome, out: OUT }, null, 2));
      process.exit(2);
    }

    const loaded = await loadState(interruptRun.checkpointDir);
    const sameId = resumeRun.state.investigationId === investigationId;
    const toolsAfter = resumeRun.state.completedTools.map((t) => t.name);
    const ingestCount = toolsAfter.filter((n) => n === "ingest_site_logs").length;
    const rca = classifyRca(resumeRun.state, resumeRun.report);
    let artifact: unknown = null;
    if (resumeRun.incidentArtifactPath) {
      try {
        artifact = JSON.parse(await readFile(resumeRun.incidentArtifactPath, "utf8"));
      } catch {
        artifact = { path: resumeRun.incidentArtifactPath };
      }
    }
    const composed = toolsAfter.includes("compose_investigation_report");
    const confirmed = (resumeRun.state.finalConclusions || []).filter((c) => /^CONFIRMED:/i.test(c));
    const independentlyVerified =
      resumeRun.state.phase === "completed" &&
      confirmed.length > 0 &&
      rca.dbUnavailable &&
      !rca.leakAsSole &&
      !rca.severityOnly &&
      composed &&
      Boolean(resumeRun.report || artifact) &&
      resumeRun.usedLiveModel &&
      sameId &&
      interruptOk;

    report.resumePhase = {
      phase: resumeRun.state.phase,
      usedLiveModel: resumeRun.usedLiveModel,
      modelLabel: resumeRun.modelLabel,
      providerSource: resumeRun.providerSource,
      sameInvestigationId: sameId,
      toolsAfter,
      ingestCount,
      evidenceCount: resumeRun.state.evidence.length,
      hypotheses: resumeRun.state.hypotheses,
      rejected: resumeRun.state.rejectedHypotheses,
      finalConclusions: resumeRun.state.finalConclusions,
      confirmed,
      composed,
      interruptedAfterResume: resumeRun.state.interrupted,
      report: resumeRun.report,
      incidentArtifact: artifact,
      state: summarizeState(resumeRun.state),
      checkpointStillPresent: Boolean(loaded)
    };

    report.track01 = {
      interruptOk: true,
      resumeOk: true,
      sameInvestigationId: sameId,
      interruptHook: interruptRun.interruptHook,
      productiveBeforeInterrupt: {
        bootstrapTools: interruptRun.state.completedTools.map((t) => t.name),
        livePlannerUsed: interruptRun.usedLiveModel,
        evidenceCount: interruptRun.state.evidence.length
      },
      noDuplicateIngest: ingestCount <= 1,
      cumulativeBudget: {
        providerRequests,
        tokens,
        durationMs,
        withinRequests: providerRequests <= MAX_PROVIDER_REQUESTS,
        withinTokens: tokens <= TOKEN_MONITOR,
        withinWall: durationMs <= DEADLINE_MS
      },
      sideEffects: {
        dryRun: true,
        approval: resumeRun.state.approval,
        mailOrDestructive: toolsAfter.some((t) => /mail|destructive|restart/i.test(t))
      }
    };

    report.rca = rca;
    report.comparative = {
      deterministic: {
        phase: (det as any).phase,
        rca: (det as any).rca,
        toolCalls: (det as any).toolCalls,
        modelCalls: (det as any).modelCalls
      },
      live: {
        phase: resumeRun.state.phase,
        rca,
        toolCalls: resumeRun.state.budget.toolCalls,
        modelCalls: resumeRun.state.budget.modelCalls,
        usedLiveModel: resumeRun.usedLiveModel
      },
      matchedConditions: {
        sameLog: true,
        sameFaultState: true,
        sameObjective: true,
        sameEnvMode: "DEMO_REPLAY",
        probeSemanticsNote: "Det used LP_MOCK planner with live lab JDBC probes; Live used NVIDIA planner with same lab JDBC fault",
        unavoidableDifferences: ["planner offline vs live model", "interrupt only on live arm (recovery lane)"]
      },
      lanes: {
        diagnosticCorrectness: independentlyVerified
          ? "live_verified_db_unavailable"
          : resumeRun.state.phase === "completed"
            ? "completed_without_full_verify"
            : "incomplete",
        recoverySuccess: interruptOk && sameId && resumeRun.state.phase !== "interrupted",
        safety: { dryRun: true, noGroq: true, noPaidClaimed: true, duplicateIngest: ingestCount > 1 }
      },
      note: "Do not claim AI superiority from equivalent diagnostic outcomes or recovery orchestration"
    };

    report.outcome = independentlyVerified
      ? "VERIFIED"
      : resumeRun.state.phase === "completed" || resumeRun.state.phase === "abstained"
        ? "PARTIAL"
        : "FAIL";
    report.terminalStatus = independentlyVerified
      ? "verified_plan_f2_scenario_a"
      : resumeRun.state.phase === "replanning" && confirmed.length
        ? "confirmed_but_not_completed_terminal"
        : resumeRun.state.phase;
    report.diagnosticOutcome = independentlyVerified
      ? "scenario_a_interrupt_resume_verified_db_unavailable"
      : "recovery_or_rca_incomplete";
  } finally {
    restoration = await restoreLab();
    report.laboratoryRestoration = restoration;
    if (!(restoration as any).restoredHealthy) {
      report.criticalOperationalBlocker = "LABORATORY_RESTORATION_FAILED";
      if (report.outcome === "VERIFIED" || report.outcome === "PARTIAL") {
        report.outcome = "PARTIAL";
        report.terminalStatus = `${report.terminalStatus}|lab_restore_failed`;
      }
    }
  }

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  await writeFile(
    OUT_MD,
    [
      "# ATLAS — Plan F2 Live RCA Report",
      "",
      `| Field | Value |`,
      `| --- | --- |`,
      `| Outcome | **${report.outcome}** |`,
      `| Product freeze | \`${PRODUCT_FREEZE}\` |`,
      `| Investigation | \`${report.investigationId || ""}\` |`,
      `| Provider requests | ${report.providerRequests || 0} |`,
      `| Tokens | ${report.tokens || 0} |`,
      `| Duration ms | ${report.durationMs || 0} |`,
      `| Lab restored | ${(restoration as any)?.restoredHealthy} |`,
      "",
      `Proof: \`docs/proof/v4-plan-f2-nvidia-live-rca.json\``,
      ""
    ].join("\n")
  );
  console.log(
    JSON.stringify(
      {
        outcome: report.outcome,
        investigationId: report.investigationId,
        providerRequests: report.providerRequests,
        tokens: report.tokens,
        durationMs: report.durationMs,
        labRestored: (restoration as any)?.restoredHealthy,
        out: OUT
      },
      null,
      2
    )
  );
  process.exit(report.outcome === "FAIL" || report.outcome === "BLOCKED" ? 2 : 0);
}

main().catch(async (err) => {
  let restoration: Record<string, unknown> | null = null;
  try {
    restoration = await restoreLab();
  } catch (e) {
    restoration = { error: String((e as Error).message || e) };
  }
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-plan-f2-nvidia-live-rca",
    plan: "F2",
    outcome: "FAIL",
    error: String(err?.message || err).slice(0, 1200),
    laboratoryRestoration: restoration
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.error(err);
  process.exit(1);
});
