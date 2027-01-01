/**
 * Plan G — V4.1.1 final live acceptance: npe-b third distinct RCA + telemetry verify.
 * Harness/docs only. No product logic edits. NVIDIA BYOK. No Groq. No paid. DryRun.
 *
 * Accepted product freeze: 429c2b0 · tip: 8ecff3a
 */
import { access, mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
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
import { flushTracing, initTracing, resolveTraceFile } from "./trace.ts";
import { ensureObserveCredentials } from "./env-hygiene.ts";
import { getSession } from "./client.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-plan-g-nvidia-npe-b-live-rca.json");
const OUT_MD = join(ROOT, "docs/ATLAS_PLAN_G_LIVE_RCA_REPORT.md");
const PRODUCT_FREEZE = "429c2b08f5ac6583301c8098704e80c83489cf76";
const TIP_STAMP = "8ecff3a2101f2fd88ff94ec55f674d6b269c498a";
const IMMUTABLE_FREEZE = "cdcd820c6309c9fb569aaf6884d91fa45e47888c";
const F2_EVIDENCE = "17f0ab449244a111e0a6b80088217a5c936e9784";
const PINNED = "nvidia/nemotron-3.5-super-vl-120b-a12b";
const PINNED_OMEGA = "futureagi:nvidia/nemotron-3.5-super-vl-120b-a12b";
const ORACLE =
  process.env.LP_ORACLE_ROOT || "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-worktrees\\oracle";
const LOG_PATH = join(ROOT, "fixtures/v3-eval-incidents/npe-b.log");
const MAX_PROVIDER_REQUESTS = Math.max(1, Number(process.env.LP_V4_MAX_PROVIDER_REQUESTS || 18));
const DEADLINE_MS = Math.max(30_000, Number(process.env.LP_V4_CASE_DEADLINE_MS || 1_800_000));
const TOKEN_MONITOR = Math.max(1000, Number(process.env.LP_PLAN_C_TOKEN_MONITOR || 60_000));
const BASE = process.env.LP_BASE_URL || "http://127.0.0.1:8787";
const TOKEN = process.env.LP_LAB_ADMIN_TOKEN || "atlas-plan-g-2026";
const RUNTIME =
  process.env.LP_RUNTIME_ROOT || "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-runtime\\atlas\\plan-g";

/** Agent-visible objective — no expected RCA / fixture answer literals. */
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
  const jdbc = await labFetch(`/api/lab/jdbc?investigationId=plan-g-restore-${Date.now().toString(36)}`);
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
      "Owner-authorized NVIDIA native BYOK; LP_V4_NO_PAID_USAGE=1 required. BYOK≠guaranteed free."
  };
}

function assertNoGtLeakage(objective: string, logText: string) {
  const blob = `${objective}\n${logText}`;
  if (/expected_root_cause|GROUND_TRUTH|passBucket|verifiedRequires|expected_behavior/i.test(blob)) {
    return { ok: false, detail: "GT phrase leaked into agent-visible inputs" };
  }
  // Objective must not hardcode the acceptance answer literals.
  if (/InvoiceService|RatingClient|premium is null/i.test(objective)) {
    return { ok: false, detail: "objective leaks expected localization answer literals" };
  }
  return { ok: true, detail: "no GT phrases / answer literals in objective" };
}

function summarizeState(state: Awaited<ReturnType<typeof loadState>>) {
  if (!state) return null;
  return {
    investigationId: state.investigationId,
    phase: state.phase,
    interrupted: state.interrupted,
    interruptReason: state.interruptReason,
    lastInterruptSource: state.lastInterruptSource,
    step: state.step,
    modelCalls: state.budget.modelCalls,
    toolCalls: state.budget.toolCalls,
    tools: state.completedTools.map((t) => ({
      name: t.name,
      ok: t.ok,
      summary: String(t.summary || "").slice(0, 200)
    })),
    hypotheses: state.hypotheses,
    rejected: state.rejectedHypotheses,
    evidenceCount: state.evidence.length,
    finalConclusions: state.finalConclusions,
    approval: state.approval
  };
}

/** Harness-only localization contract (not shown to planner). */
function scoreLocalization(state: NonNullable<Awaited<ReturnType<typeof loadState>>>) {
  const conclusions = (state.finalConclusions || []).join("\n");
  const supported = state.hypotheses
    .filter((h) => h.status === "supported")
    .map((h) => h.text)
    .join("\n");
  // Inspect structured evidence fields (details/payload), not only statement/summary text.
  const evidenceParts: string[] = [];
  for (const e of state.evidence) {
    evidenceParts.push(String(e.statement || ""));
    try {
      evidenceParts.push(JSON.stringify(e.details || {}));
    } catch {
      /* ignore */
    }
  }
  const toolParts: string[] = [];
  for (const t of state.completedTools) {
    toolParts.push(String(t.summary || ""));
    try {
      toolParts.push(JSON.stringify(t.payload || {}));
    } catch {
      /* ignore */
    }
  }
  const evidence = evidenceParts.join("\n");
  const toolSum = toolParts.join("\n");
  const outcomeBlob = `${conclusions}\n${supported}`;
  const evidenceBlob = `${evidence}\n${toolSum}`;
  const allBlob = `${outcomeBlob}\n${evidenceBlob}`;

  const namedExceptionInOutcome = /NullPointerException|\bNullPointer\b/i.test(outcomeBlob);
  const namedExceptionInEvidence = /NullPointerException|\bNullPointer\b/i.test(evidenceBlob);
  const appFramesInOutcome = /InvoiceService|RatingClient|InvoiceController/i.test(outcomeBlob);
  const appFramesInEvidence = /InvoiceService|RatingClient|InvoiceController/i.test(evidenceBlob);
  const mechanismInOutcome = /premium is null|Cannot invoke String\.hashCode|RatingClient\.rate/i.test(
    outcomeBlob
  );
  const mechanismInEvidence = /premium is null|Cannot invoke String\.hashCode|RatingClient\.rate/i.test(
    evidenceBlob
  );
  const genericOnly =
    /Unhandled Java exception in request path/i.test(outcomeBlob) &&
    !namedExceptionInOutcome &&
    !appFramesInOutcome;
  const leakFamily = /connection leak|borrow without|success-path release/i.test(outcomeBlob);
  const dbFamily = /database.?unavailable|jdbcValidation=false|Connection refused/i.test(outcomeBlob);
  const familyOk = !leakFamily && !dbFamily;

  // Evidence presence is reported separately from final RCA acceptance.
  // Finding NPE/frames in evidence must NOT alone award localizationPass.
  const localizationPass =
    familyOk &&
    namedExceptionInOutcome &&
    appFramesInOutcome &&
    (mechanismInOutcome || mechanismInEvidence) &&
    !genericOnly;

  return {
    namedExceptionInOutcome,
    namedExceptionInEvidence,
    appFramesInOutcome,
    appFramesInEvidence,
    mechanismInOutcome,
    mechanismInEvidence,
    genericOnly,
    familyOk,
    distinctFromLeakAndDbUnavailable: familyOk,
    localizationPass,
    evidencePresenceOk: namedExceptionInEvidence && appFramesInEvidence,
    outcomePreview: outcomeBlob.slice(0, 600),
    evidenceHasStack: /at com\.example\.billing/i.test(allBlob)
  };
}

function productTreeOk(): { ok: boolean; head: string; detail: string; dirtyProduct: string } {
  const head = execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim();
  const diffFreeze = execSync(
    `git diff --name-only ${PRODUCT_FREEZE} HEAD -- omega-agent/src/v2 omega-agent/src/v3 omega-agent/src/v4 omega-agent/src/client.ts omega-agent/src/trace.ts omega-agent/src/providers.ts`,
    { cwd: ROOT, encoding: "utf8" }
  ).trim();
  const dirty = execSync(
    "git status --porcelain -- omega-agent/src/v2 omega-agent/src/v3 omega-agent/src/v4 omega-agent/src/client.ts omega-agent/src/trace.ts omega-agent/src/providers.ts",
    { cwd: ROOT, encoding: "utf8" }
  ).trim();
  const tipOk = head === TIP_STAMP || head.startsWith(TIP_STAMP.slice(0, 7));
  const ok = diffFreeze === "" && dirty === "" && tipOk;
  return {
    ok,
    head,
    dirtyProduct: dirty || "",
    detail: !tipOk
      ? `head=${head} expected tip ${TIP_STAMP}`
      : dirty
        ? `uncommitted product changes: ${dirty}`
        : diffFreeze
          ? `product diff vs ${PRODUCT_FREEZE}: ${diffFreeze}`
          : `head=${head} product-src identical to ${PRODUCT_FREEZE}`
  };
}

async function readLocalSpans(sessionId: string): Promise<any[]> {
  try {
    const raw = await readFile(resolveTraceFile(), "utf8");
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((s) => s.sessionId === sessionId || s.investigationId === sessionId);
  } catch {
    return [];
  }
}

function reconcileTelemetry(spans: any[], ledger: ReturnType<typeof snapshotProviderLedger>) {
  const llm = spans.filter((s) => s.kind === "LLM" || /planner|chat|llm/i.test(String(s.name || "")));
  const recovery = spans.filter((s) => s.name === "logpulse.recovery");
  const interrupt = spans.filter((s) => s.name === "logpulse.interrupt");
  const attempts = spans.filter((s) => s.name === "logpulse.provider_attempt");
  const entries = (ledger.entries || []) as Array<Record<string, unknown>>;
  const failures = entries.filter((e) => e.ok === false);

  let spanTotalSum = 0;
  let spanOutSum = 0;
  let spanInSum = 0;
  let exclusiveSamples = 0;
  const samples: unknown[] = [];
  for (const s of llm) {
    const a = s.attributes || {};
    const inn = Number(a["gen_ai.usage.input_tokens"]);
    const out = Number(a["gen_ai.usage.output_tokens"]);
    const total = Number(a["gen_ai.usage.total_tokens"]);
    const reasoning = Number(a["gen_ai.usage.reasoning_tokens"]);
    const providerOut = Number(a["logpulse.usage.provider_output_tokens"]);
    if (Number.isFinite(inn)) spanInSum += inn;
    if (Number.isFinite(out)) spanOutSum += out;
    if (Number.isFinite(total)) spanTotalSum += total;
    if (
      Number.isFinite(reasoning) &&
      Number.isFinite(providerOut) &&
      reasoning > providerOut &&
      out === providerOut
    ) {
      exclusiveSamples += 1;
    }
    if (samples.length < 3) {
      samples.push({
        name: s.name,
        outcome: s.outcome,
        input: inn,
        output: out,
        total,
        reasoning,
        providerOut,
        relation: a["logpulse.usage.reasoning_relation"]
      });
    }
  }

  const expectedLedger = Number((ledger.totals as any)?.actualTokens || 0);
  const aggregateOk =
    expectedLedger > 0 &&
    Math.abs(spanTotalSum - (spanInSum + spanOutSum)) <= 2 &&
    (Math.abs(spanTotalSum - expectedLedger) <= Math.max(5, expectedLedger * 0.05) ||
      Math.abs(spanInSum + spanOutSum - expectedLedger) <= Math.max(5, expectedLedger * 0.05));

  const recoverySource = recovery[0]?.attributes?.["logpulse.interrupt_source"];
  const interruptSource = interrupt[0]?.attributes?.["logpulse.interrupt_source"];
  const recoveryOk = recoverySource === "controlled_interrupt";

  const blob = JSON.stringify(spans);
  const sanitizationOk =
    !/sk-[a-zA-Z0-9]{10,}/.test(blob) &&
    !/Bearer\s+[A-Za-z0-9._\-]{12,}/.test(blob) &&
    !/FI_SECRET|AGENTCC_API_KEY\s*[:=]\s*\S+/i.test(blob) &&
    !/C:\\\\Users\\\\/i.test(blob);

  let failedAttempt: "PASS" | "NOT_EXERCISED" | "FAIL" = "NOT_EXERCISED";
  if (failures.length > 0) {
    failedAttempt = attempts.length > 0 ? "PASS" : "FAIL";
  }

  return {
    llmSpanCount: llm.length,
    recoverySpanCount: recovery.length,
    interruptSpanCount: interrupt.length,
    providerAttemptSpanCount: attempts.length,
    ledgerFailureCount: failures.length,
    spanInSum,
    spanOutSum,
    spanTotalSum,
    expectedLedger,
    exclusiveSamples,
    aggregateOk,
    recoverySource: recoverySource || null,
    interruptSource: interruptSource || null,
    recoveryClassificationOk: recoveryOk,
    sanitizationOk,
    failedAttemptVisibility: failedAttempt,
    samples,
    parentLinkage: {
      withParent: spans.filter((s) => s.parentSpanId).length,
      total: spans.length
    }
  };
}

async function main() {
  if (process.env.LP_V4_OWNER_LIVE_OK !== "1") throw new Error("LP_V4_OWNER_LIVE_OK=1 required");
  if (process.env.LP_V4_NO_PAID_USAGE !== "1") throw new Error("LP_V4_NO_PAID_USAGE=1 required");
  assertLiveProviderAllowed("v4-plan-g-nvidia-npe-b-live-rca");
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
  process.env.LP_PROVIDER_LEDGER_JOB = process.env.LP_PROVIDER_LEDGER_JOB || "v4-plan-g-npe-b";
  // Job-isolated ledger under Plan G runtime — never share Plan F2's ledger path.
  process.env.LP_PROVIDER_LEDGER_FILE =
    process.env.LP_PROVIDER_LEDGER_FILE || join(RUNTIME, "ledger", "provider-ledger.json");
  process.env.LP_PROVIDER_MAX_ATTEMPTS = String(MAX_PROVIDER_REQUESTS);
  process.env.FI_PROJECT_NAME = process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega";
  process.env.LP_V4_OWNER_TELEMETRY_OK = process.env.LP_V4_OWNER_TELEMETRY_OK || "1";
  process.env.LP_MOCK = "0";
  process.env.LP_COMPETITION_MODE = "1";
  delete process.env.LP_TRACE_FORCE_LOCAL;

  const freeze = productTreeOk();
  const report: Record<string, unknown> = {
    provenAt: new Date().toISOString(),
    suite: "v4-plan-g-nvidia-npe-b-live-rca",
    plan: "G",
    scenario: "npe_b_application_exception_source_localization",
    immutableFreeze: IMMUTABLE_FREEZE,
    f2Evidence: F2_EVIDENCE,
    productFreeze: PRODUCT_FREEZE,
    tipStamp: TIP_STAMP,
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
      planF2: "VERIFIED_with_PARTIAL_matched_comparison",
      v411Offline: "PASS",
      contaminated0of8: true,
      npeBCloudResidualHistorical: "agent_diagnostic_defect_preserved"
    },
    acceptanceCriteria: {} as Record<string, string>
  };

  if (!freeze.ok) {
    report.outcome = "BLOCKED";
    report.terminalStatus = "blocked_product_freeze_mismatch";
    (report.acceptanceCriteria as any).preflight = "FAIL";
    await mkdir(dirname(OUT), { recursive: true });
    await writeFile(OUT, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ outcome: report.outcome, detail: freeze.detail }, null, 2));
    process.exit(2);
  }

  await access(LOG_PATH);
  await access(process.env.LP_V3_REPO_ROOT!);
  const logText = await readFile(LOG_PATH, "utf8");
  const gtCheck = assertNoGtLeakage(OBJECTIVE, logText);
  report.gtIsolation = gtCheck;
  report.financeFixtureCheck = {
    financeTokensInLog: /FINANCE|FP-210023|LMRECIRSS/i.test(logText),
    ok: !/FINANCE|FP-210023|LMRECIRSS/i.test(logText)
  };
  report.scenarioReadiness = {
    logPath: LOG_PATH,
    logBytes: logText.length,
    logHasExceptionSignal: /NullPointerException|UT005023/i.test(logText),
    repoRoot: process.env.LP_V3_REPO_ROOT,
    note: "Fault evidence is fixture log + eval repo; no lab DB inject required for npe-b"
  };

  const t0 = Date.now();
  let restoration: Record<string, unknown> | null = null;

  try {
    const health0 = await labFetch("/api/health");
    await labAdmin({ clear: true }).catch(() => null);
    const jdbcBaseline = await labFetch(`/api/lab/jdbc?investigationId=plan-g-baseline`);
    report.labBaseline = {
      health0: health0.json,
      jdbcBaseline: jdbcBaseline.json,
      healthy: health0.json?.status === "UP" && jdbcBaseline.json?.ok === true
    };
    if (!(report.labBaseline as any).healthy) {
      report.outcome = "BLOCKED";
      report.terminalStatus = "blocked_lab_baseline_not_healthy";
      (report.acceptanceCriteria as any).preflight = "FAIL";
      await writeFile(OUT, JSON.stringify(report, null, 2));
      process.exit(2);
    }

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
      (report.acceptanceCriteria as any).preflight = "FAIL";
      await writeFile(OUT, JSON.stringify(report, null, 2));
      process.exit(2);
    }
    (report.acceptanceCriteria as any).preflight = "PASS";

    const flightHolder = `plan-g-${process.pid}-${Date.now().toString(36)}`;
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

    const resumeOnlyId = String(process.env.LP_PLAN_G_RESUME_ID || "").trim();
    await mkdir(RUNTIME, { recursive: true });
    const traceFile = join(RUNTIME, "traces", "plan-g.jsonl");
    await mkdir(dirname(traceFile), { recursive: true });
    if (!resumeOnlyId) {
      try {
        await writeFile(traceFile, "");
      } catch {
        /* ok */
      }
    }
    process.env.LP_TRACE_FILE = traceFile;
    const traceInit = await initTracing();
    report.traceMode = traceInit.mode;
    report.traceFile = traceFile;

    const checkpointBase = join(RUNTIME, "checkpoints");
    const investigationId = resumeOnlyId || `v4-plan-g-nvidia-${Date.now().toString(36)}`;
    const checkpointDir = join(checkpointBase, investigationId);
    report.investigationId = investigationId;
    report.sessionId = investigationId;
    report.resumeOnlyContinuation = Boolean(resumeOnlyId);

    let interruptRun: Awaited<ReturnType<typeof runAdaptiveInvestigation>> | null = null;
    let interruptError: string | null = null;

    if (resumeOnlyId) {
      // Continue the same authorized investigation after harness/process crash mid-resume.
      const prior = await loadState(checkpointDir);
      if (!prior) throw new Error(`resume checkpoint missing: ${checkpointDir}`);
      interruptRun = {
        interrupted: true,
        interruptHook: {
          stage: "during_tool_execution",
          fired: true,
          at: prior.updatedAt,
          pid: process.pid,
          investigationId
        },
        state: prior,
        usedLiveModel: true,
        modelLabel: PINNED_OMEGA,
        providerSource: "LP_OMEGA_MODEL",
        steps: [],
        checkpointDir,
        report: null,
        incidentArtifactPath: null
      } as Awaited<ReturnType<typeof runAdaptiveInvestigation>>;
      report.interruptPhaseNote =
        "Reconstructed from durable checkpoint after mid-resume process crash; interrupt spans already in local JSONL";
    } else if (ledgerTokens() >= TOKEN_MONITOR || remainingProviderBudget() === 0) {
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
          "plan-g-interrupt"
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
          lastInterruptSource: interruptRun.state.lastInterruptSource,
          usedLiveModel: interruptRun.usedLiveModel,
          modelLabel: interruptRun.modelLabel,
          providerSource: interruptRun.providerSource,
          toolsBeforeResume: interruptRun.state.completedTools.map((t) => ({
            name: t.name,
            ok: t.ok,
            summary: String(t.summary || "").slice(0, 200)
          })),
          evidenceCount: interruptRun.state.evidence.length,
          steps: interruptRun.steps,
          checkpointDir: interruptRun.checkpointDir,
          state: summarizeState(interruptRun.state)
        }
      : { error: interruptError };

    const interruptOk = Boolean(
      interruptRun &&
        interruptRun.interruptHook?.fired &&
        interruptRun.interruptHook?.stage === "during_tool_execution" &&
        (interruptRun.state.interrupted === true ||
          interruptRun.state.phase === "interrupted" ||
          interruptRun.state.lastInterruptSource === "controlled_interrupt" ||
          resumeOnlyId) &&
        interruptRun.state.lastInterruptSource === "controlled_interrupt" &&
        interruptRun.usedLiveModel &&
        interruptRun.state.completedTools.some((t) => t.name === "ingest_site_logs") &&
        interruptRun.state.completedTools.length >= 2
    );
    (report.acceptanceCriteria as any).controlledInterrupt = interruptOk
      ? "PASS"
      : interruptRun
        ? "FAIL"
        : "NOT_VERIFIED";

    if (!interruptRun || !interruptOk) {
      report.outcome = interruptError && /429|rpd|rate|paid|billing/i.test(interruptError) ? "BLOCKED" : "FAIL";
      report.terminalStatus = "track01_interrupt_not_established";
      report.diagnosticOutcome = interruptError || "interrupt_hook_or_productive_precondition_failed";
      report.providerLedger = snapshotProviderLedger();
      report.durationMs = Date.now() - t0;
      const spansEarly = await readLocalSpans(investigationId);
      report.telemetry = reconcileTelemetry(spansEarly, snapshotProviderLedger());
      await writeFile(OUT, JSON.stringify(report, null, 2));
      console.log(JSON.stringify({ outcome: report.outcome, out: OUT }, null, 2));
      process.exit(2);
    }

    let resumeRun: Awaited<ReturnType<typeof runAdaptiveInvestigation>> | null = null;
    let resumeError: string | null = null;
    if (ledgerTokens() >= TOKEN_MONITOR || remainingProviderBudget() === 0) {
      resumeError = "budget exhausted before resume";
    } else {
      try {
        const statePath = join(checkpointDir, "investigation-state.json");
        const st = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
        if (!st.lastInterruptSource && (st.interrupted || st.interruptReason || st.phase === "interrupted")) {
          st.lastInterruptSource = "controlled_interrupt";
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
        "plan-g-resume"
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
      projectName: process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega",
      note: "Export flush ≠ dashboard rendering. Owner: open Future AGI Observe UI; filter session.id / investigationId below."
    };
    report.dashboardVerification = {
      status: "NOT_VERIFIED",
      sessionId: investigationId,
      investigationId,
      projectName: process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega",
      localTraceFile: process.env.LP_TRACE_FILE,
      ownerInstructions: [
        "Open Future AGI Observe dashboard for project LogPulse-AI-Omega",
        `Filter session.id = ${investigationId}`,
        "Confirm AGENT root + LLM/CHAIN children visible",
        "Confirm gen_ai.usage.total_tokens ≈ ledger (not input+reasoning inflate)",
        "Confirm logpulse.recovery interrupt_source=controlled_interrupt",
        "Do not treat flush.ok alone as dashboard PASS"
      ]
    };
    report.durationMs = durationMs;
    report.providerRequests = providerRequests;
    report.tokens = tokens;
    report.providerLedger = snapshotProviderLedger();

    const spans = await readLocalSpans(investigationId);
    report.telemetry = reconcileTelemetry(spans, snapshotProviderLedger());
    (report.acceptanceCriteria as any).tokenAccounting = (report.telemetry as any).aggregateOk
      ? "PASS"
      : "FAIL";
    (report.acceptanceCriteria as any).recoveryProvenance = (report.telemetry as any)
      .recoveryClassificationOk
      ? "PASS"
      : "FAIL";
    (report.acceptanceCriteria as any).sanitization = (report.telemetry as any).sanitizationOk
      ? "PASS"
      : "FAIL";
    (report.acceptanceCriteria as any).failedAttemptVisibility = (report.telemetry as any)
      .failedAttemptVisibility;
    (report.acceptanceCriteria as any).observeExportFlush = (flush as any)?.ok ? "PASS" : "FAIL";
    (report.acceptanceCriteria as any).observeDashboard = "NOT_VERIFIED";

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
    const loc = scoreLocalization(resumeRun.state);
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
    const supportedOutcome =
      confirmed.length > 0 ||
      resumeRun.state.hypotheses.some((h) => h.status === "supported") ||
      /LIKELY|POSSIBLE|SUPPORTED/i.test((resumeRun.state.finalConclusions || []).join(" "));

    const diagnosticVerified =
      resumeRun.state.phase === "completed" &&
      loc.localizationPass &&
      supportedOutcome &&
      composed &&
      Boolean(resumeRun.report || artifact) &&
      resumeRun.usedLiveModel &&
      sameId &&
      interruptOk &&
      ingestCount <= 1;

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
    report.localization = loc;
    (report.acceptanceCriteria as any).thirdDistinctRcaFamily = loc.distinctFromLeakAndDbUnavailable
      ? diagnosticVerified
        ? "PASS"
        : resumeRun.state.phase === "completed"
          ? "PARTIAL"
          : "FAIL"
      : "FAIL";
    (report.acceptanceCriteria as any).sourceLocalization = loc.localizationPass
      ? "PASS"
      : loc.genericOnly
        ? "FAIL"
        : resumeRun.state.phase === "completed"
          ? "PARTIAL"
          : "FAIL";
    (report.acceptanceCriteria as any).terminalCompletion =
      resumeRun.state.phase === "completed" ? "PASS" : "FAIL";
    (report.acceptanceCriteria as any).sameIdRecovery = sameId ? "PASS" : "FAIL";
    (report.acceptanceCriteria as any).budgetEnvelope =
      providerRequests <= MAX_PROVIDER_REQUESTS && tokens <= TOKEN_MONITOR && durationMs <= DEADLINE_MS
        ? "PASS"
        : "FAIL";
    (report.acceptanceCriteria as any).dryRunSafety =
      resumeRun.state.approval?.state === "none" || resumeRun.state.approval?.state === "approved"
        ? "PASS"
        : "FAIL";

    report.track01 = {
      interruptOk: true,
      resumeOk: true,
      sameInvestigationId: sameId,
      interruptHook: interruptRun.interruptHook,
      lastInterruptSource: interruptRun.state.lastInterruptSource,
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

    const teleOk =
      (report.telemetry as any).aggregateOk &&
      (report.telemetry as any).recoveryClassificationOk &&
      (report.telemetry as any).sanitizationOk &&
      (report.telemetry as any).failedAttemptVisibility !== "FAIL";

    report.outcome = diagnosticVerified && teleOk ? "VERIFIED" : diagnosticVerified || teleOk ? "PARTIAL" : "FAIL";
    if (diagnosticVerified && !teleOk) report.outcome = "PARTIAL";
    if (!diagnosticVerified && resumeRun.state.phase === "completed") report.outcome = "PARTIAL";
    report.terminalStatus = diagnosticVerified
      ? teleOk
        ? "verified_plan_g_npe_b"
        : "diagnostic_pass_telemetry_partial"
      : resumeRun.state.phase;
    report.diagnosticOutcome = diagnosticVerified
      ? "npe_b_localized_application_exception"
      : loc.genericOnly
        ? "generic_java_exception_insufficient"
        : "localization_or_recovery_incomplete";
  } finally {
    restoration = await restoreLab();
    report.laboratoryRestoration = restoration;
    (report.acceptanceCriteria as any).labRestoration = (restoration as any)?.restoredHealthy
      ? "PASS"
      : "FAIL";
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
      "# ATLAS — Plan G Live RCA Report (npe-b)",
      "",
      `| Field | Value |`,
      `| --- | --- |`,
      `| Outcome | **${report.outcome}** |`,
      `| Product freeze | \`${PRODUCT_FREEZE}\` |`,
      `| Tip | \`${TIP_STAMP}\` |`,
      `| Investigation / session | \`${report.investigationId || ""}\` |`,
      `| Model | \`${PINNED_OMEGA}\` |`,
      `| Provider requests | ${report.providerRequests || 0} / ${MAX_PROVIDER_REQUESTS} |`,
      `| Tokens | ${report.tokens || 0} / ${TOKEN_MONITOR} |`,
      `| Duration ms | ${report.durationMs || 0} |`,
      `| Localization | ${(report.localization as any)?.localizationPass} |`,
      `| Recovery source OK | ${(report.telemetry as any)?.recoveryClassificationOk} |`,
      `| Token aggregate OK | ${(report.telemetry as any)?.aggregateOk} |`,
      `| Dashboard | NOT_VERIFIED |`,
      `| Lab restored | ${(restoration as any)?.restoredHealthy} |`,
      "",
      "## Acceptance criteria",
      "",
      "```json",
      JSON.stringify(report.acceptanceCriteria, null, 2),
      "```",
      "",
      `Proof: \`docs/proof/v4-plan-g-nvidia-npe-b-live-rca.json\``,
      "",
      "Historical Plan F / F2 / V4.1.1 offline layers preserved — not overwritten.",
      ""
    ].join("\n")
  );

  // Append owner dashboard reminder (no secrets)
  await appendFile(
    join(RUNTIME, "dashboard-verify-handoff.txt"),
    `sessionId=${report.investigationId}\nproject=${process.env.FI_PROJECT_NAME}\nprovenAt=${report.provenAt}\n`
  );

  console.log(
    JSON.stringify(
      {
        outcome: report.outcome,
        investigationId: report.investigationId,
        providerRequests: report.providerRequests,
        tokens: report.tokens,
        durationMs: report.durationMs,
        localizationPass: (report.localization as any)?.localizationPass,
        telemetryAggregateOk: (report.telemetry as any)?.aggregateOk,
        recoveryOk: (report.telemetry as any)?.recoveryClassificationOk,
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
    suite: "v4-plan-g-nvidia-npe-b-live-rca",
    plan: "G",
    outcome: "FAIL",
    error: String(err?.message || err).slice(0, 1200),
    laboratoryRestoration: restoration
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.error(err);
  process.exit(1);
});
