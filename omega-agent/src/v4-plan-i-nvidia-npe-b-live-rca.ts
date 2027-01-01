/**
 * Plan I — V4.1.3 focused live RCA verification (npe-b). PREPARED ONLY — do not execute without owner auth.
 * Requires V4.1.3 product successor + ledger isolation preflight.
 * NVIDIA BYOK · dryRun · require-live · no Groq · no paid · no mandatory interrupt.
 * On gateway outcome unknown: terminate safely (no automatic replay).
 *
 * Product/tip placeholders updated after V4.1.3 product commit.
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
  remainingProviderBudget,
  snapshotProviderLedger
} from "./v4/provider-request-ledger.ts";
import {
  assertExperimentLedgerIsolation,
  loadIsolatedExperimentLedger
} from "./v4/harness-ledger-isolation.ts";
import { acquireLiveSingleFlight, releaseLiveSingleFlight } from "./v4/quota-governor.ts";
import { flushTracing, initTracing, resolveTraceFile } from "./trace.ts";
import { ensureObserveCredentials } from "./env-hygiene.ts";
import { getSession } from "./client.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-plan-i-nvidia-npe-b-live-rca.json");
const OUT_MD = join(ROOT, "docs/ATLAS_PLAN_I_LIVE_RCA_REPORT.md");
const PRODUCT_SHA = "ee4b4f4f6e4bfaf02544c16f654e47860e502f28";
const TIP_STAMP = "0ca9c92c126548dec7be19dc502273e637d4fad4";
const PRIOR_TIP = "277781b5e60ff986b3c56b3c37073976a743e1c0";
const IMMUTABLE_FREEZE = "cdcd820c6309c9fb569aaf6884d91fa45e47888c";
const PLAN_G_EVIDENCE = "3687321";
const PLAN_H_EVIDENCE = "9b602c1";
const AEGIS_ACCEPT = "863b4be";
const SENTINEL_ACCEPT = "7599e0d";
const V412_PRODUCT = "d17c3430bec3067cadc98685ea05398a1e6bb486";
const PINNED = "nvidia/nemotron-3.5-super-vl-120b-a12b";
const PINNED_OMEGA = "futureagi:nvidia/nemotron-3.5-super-vl-120b-a12b";
const LOG_PATH = join(ROOT, "fixtures/v3-eval-incidents/npe-b.log");
const EVAL_REPO = join(ROOT, "fixtures/v3-eval-repo");
const MAX_PROVIDER_REQUESTS = 18;
const DEADLINE_MS = 1_800_000; // 30 minutes
const TOKEN_HARD = 60_000;
const BASE = process.env.LP_BASE_URL || "http://127.0.0.1:8787";
const TOKEN = process.env.LP_LAB_ADMIN_TOKEN || "atlas-plan-f2-2026";
const RUNTIME =
  process.env.LP_RUNTIME_ROOT || "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-runtime\\atlas\\plan-i";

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
  const jdbc = await labFetch(`/api/lab/jdbc?investigationId=plan-i-restore-${Date.now().toString(36)}`);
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
    gatewayBaseConfigured: Boolean(base),
    billingNote:
      "Owner-authorized NVIDIA native BYOK; LP_V4_NO_PAID_USAGE=1 required. BYOK≠guaranteed free."
  };
}

function assertNoGtLeakage(objective: string, logText: string) {
  const blob = `${objective}\n${logText}`;
  if (/expected_root_cause|GROUND_TRUTH|passBucket|verifiedRequires|expected_behavior/i.test(blob)) {
    return { ok: false, detail: "GT phrase leaked into agent-visible inputs" };
  }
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

/** Harness-only localization / dual-bar contract (not shown to planner). */
function scoreLocalization(state: NonNullable<Awaited<ReturnType<typeof loadState>>>) {
  const conclusions = (state.finalConclusions || []).join("\n");
  const supported = state.hypotheses
    .filter((h) => h.status === "supported")
    .map((h) => h.text)
    .join("\n");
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
  const confirmed = (state.finalConclusions || []).some((c) => /^CONFIRMED:/i.test(c));
  const applicationExceptionFamily =
    familyOk &&
    (/application.?exception|NullPointer|Java exception|Exception in/i.test(outcomeBlob) ||
      namedExceptionInOutcome);

  const localizationPass =
    familyOk &&
    namedExceptionInOutcome &&
    appFramesInOutcome &&
    (mechanismInOutcome || mechanismInEvidence) &&
    !genericOnly;

  const verifiedRcaAcceptance = localizationPass && confirmed && state.phase === "completed";

  return {
    distinctFamilyReached: applicationExceptionFamily,
    verifiedRcaAcceptance,
    namedExceptionPresence: namedExceptionInOutcome,
    namedExceptionInEvidence,
    applicationFramePresence: appFramesInOutcome,
    appFramesInEvidence,
    finalConclusionLocalization: namedExceptionInOutcome && appFramesInOutcome && !genericOnly,
    causalGrounding: mechanismInOutcome || (mechanismInEvidence && namedExceptionInOutcome),
    mechanismInOutcome,
    mechanismInEvidence,
    genericOnly,
    familyOk,
    distinctFromLeakAndDbUnavailable: familyOk,
    localizationPass,
    evidencePresenceOk: namedExceptionInEvidence && appFramesInEvidence,
    outcomePreview: outcomeBlob.slice(0, 800),
    evidenceHasStack: /at com\.example\.billing/i.test(allBlob)
  };
}

function productTreeOk(): {
  ok: boolean;
  head: string;
  detail: string;
  dirtyProduct: string;
  productDiffEmpty: boolean;
  tipOk: boolean;
} {
  const head = execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim();
  const diffFreeze = execSync(
    `git diff --name-only ${PRODUCT_SHA} HEAD -- omega-agent/src/v2 omega-agent/src/v3 omega-agent/src/v4 omega-agent/src/client.ts omega-agent/src/trace.ts omega-agent/src/providers.ts`,
    { cwd: ROOT, encoding: "utf8" }
  ).trim();
  const dirty = execSync(
    "git status --porcelain -- omega-agent/src/v2 omega-agent/src/v3 omega-agent/src/v4 omega-agent/src/client.ts omega-agent/src/trace.ts omega-agent/src/providers.ts",
    { cwd: ROOT, encoding: "utf8" }
  ).trim();
  let tipOk = head === TIP_STAMP || head.startsWith(TIP_STAMP.slice(0, 7));
  if (!tipOk) {
    try {
      execSync(`git merge-base --is-ancestor ${TIP_STAMP} HEAD`, { cwd: ROOT, stdio: "ignore" });
      tipOk = true;
    } catch {
      tipOk = false;
    }
  }
  const productDiffEmpty = diffFreeze === "";
  // Tip-only docs commits after product SHA are allowed; product tree must still match PRODUCT_SHA.
  const ok = productDiffEmpty && dirty === "" && tipOk;
  return {
    ok,
    head,
    dirtyProduct: dirty || "",
    productDiffEmpty,
    tipOk,
    detail: !tipOk
      ? `head=${head} expected tip ${TIP_STAMP}`
      : dirty
        ? `uncommitted product changes: ${dirty}`
        : !productDiffEmpty
          ? `product diff vs ${PRODUCT_SHA}: ${diffFreeze}`
          : `head=${head} product-src identical to ${PRODUCT_SHA}`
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
  const successes = entries.filter((e) => e.ok === true && e.consumedQuota === true);

  let spanTotalSum = 0;
  let spanOutSum = 0;
  let spanInSum = 0;
  let exclusiveSamples = 0;
  let rawProviderTotalSum = 0;
  const samples: unknown[] = [];
  for (const s of llm) {
    const a = s.attributes || {};
    const inn = Number(a["gen_ai.usage.input_tokens"]);
    const out = Number(a["gen_ai.usage.output_tokens"]);
    const total = Number(a["gen_ai.usage.total_tokens"]);
    const reasoning = Number(a["gen_ai.usage.reasoning_tokens"]);
    const providerOut = Number(a["logpulse.usage.provider_output_tokens"]);
    const rawTotal = Number(a["logpulse.usage.provider_reported_total_tokens"]);
    if (Number.isFinite(inn)) spanInSum += inn;
    if (Number.isFinite(out)) spanOutSum += out;
    if (Number.isFinite(total)) spanTotalSum += total;
    if (Number.isFinite(rawTotal)) rawProviderTotalSum += rawTotal;
    const exclusive =
      Number.isFinite(reasoning) &&
      Number.isFinite(providerOut) &&
      reasoning > providerOut &&
      out === providerOut;
    if (exclusive) exclusiveSamples += 1;
    const expectedNorm =
      Number.isFinite(inn) && Number.isFinite(providerOut || out) ? inn + (Number.isFinite(providerOut) ? providerOut : out) : null;
    samples.push({
      name: s.name,
      outcome: s.outcome,
      input: inn,
      output: out,
      total,
      reasoning,
      providerOut,
      providerReportedTotal: Number.isFinite(rawTotal) ? rawTotal : null,
      relation: a["logpulse.usage.reasoning_relation"],
      expectedNormalized: expectedNorm,
      normalizedMatchesExclusiveConvention:
        exclusive && expectedNorm != null ? Math.abs(total - expectedNorm) <= 2 : null
    });
  }

  const expectedLedger = Number((ledger.totals as any)?.actualTokens || 0);
  const aggregateOk =
    expectedLedger > 0 &&
    Math.abs(spanTotalSum - (spanInSum + spanOutSum)) <= 2 &&
    (Math.abs(spanTotalSum - expectedLedger) <= Math.max(5, expectedLedger * 0.05) ||
      Math.abs(spanInSum + spanOutSum - expectedLedger) <= Math.max(5, expectedLedger * 0.05));

  const ledgerVsJsonl =
    successes.length === llm.filter((s) => /success/i.test(String(s.outcome || ""))).length ||
    Math.abs(successes.length - llm.length) <= 0;

  const blob = JSON.stringify(spans);
  const sanitizationOk =
    !/sk-[a-zA-Z0-9]{10,}/.test(blob) &&
    !/Bearer\s+[A-Za-z0-9._\-]{12,}/.test(blob) &&
    !/FI_SECRET|AGENTCC_API_KEY\s*[:=]\s*\S+/i.test(blob);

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
    ledgerSuccessCount: successes.length,
    spanInSum,
    spanOutSum,
    spanTotalSum,
    rawProviderTotalSum,
    expectedLedger,
    exclusiveSamples,
    aggregateOk,
    ledgerVsJsonlOk: ledgerVsJsonl,
    recoveryExercised: recovery.length > 0 || interrupt.length > 0,
    recoveryStatus: recovery.length || interrupt.length ? "EXERCISED" : "NOT_EXERCISED",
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
  assertLiveProviderAllowed("v4-plan-i-nvidia-npe-b-live-rca");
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
  process.env.LP_V3_REPO_ROOT = process.env.LP_V3_REPO_ROOT || EVAL_REPO;
  // V4.1.3: force overwrite — never inherit foreign LP_PROVIDER_* via `||`.
  const LEDGER_JOB = "v4-plan-i-npe-b";
  const LEDGER_FILE = join(RUNTIME, "ledger", "provider-ledger.json");
  process.env.FI_PROJECT_NAME = process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega";
  process.env.LP_V4_OWNER_TELEMETRY_OK = process.env.LP_V4_OWNER_TELEMETRY_OK || "1";
  process.env.LP_MOCK = "0";
  process.env.LP_COMPETITION_MODE = "1";
  delete process.env.LP_TRACE_FORCE_LOCAL;
  // Residual containment: never auto-resume / re-arm ambiguous in-flight work for Plan I.
  delete process.env.LP_PLAN_I_RESUME_ID;
  delete process.env.LP_PLAN_G_RESUME_ID;
  delete process.env.LP_PLAN_H_RESUME_ID;
  delete process.env.LP_PROVIDER_LEDGER_JOB;
  delete process.env.LP_PROVIDER_LEDGER_FILE;

  const freeze = productTreeOk();
  const report: Record<string, unknown> = {
    provenAt: new Date().toISOString(),
    suite: "v4-plan-i-nvidia-npe-b-live-rca",
    plan: "I",
    scenario: "npe_b_application_exception_source_localization",
    immutableFreeze: IMMUTABLE_FREEZE,
    planGEvidence: PLAN_G_EVIDENCE,
    planHEvidence: PLAN_H_EVIDENCE,
    aegisAccept: AEGIS_ACCEPT,
    sentinelAccept: SENTINEL_ACCEPT,
    priorTip: PRIOR_TIP,
    productCommit: PRODUCT_SHA,
    tipStamp: TIP_STAMP,
    freezeCheck: freeze,
    pinnedModel: PINNED_OMEGA,
    groqGenerationRequests: 0,
    automaticFallback: false,
    paidInference: false,
    interruptAtStage: null,
    mandatoryControlledInterrupt: false,
    maxProviderRequests: MAX_PROVIDER_REQUESTS,
    tokenHardMax: TOKEN_HARD,
    tokenMonitor: TOKEN_HARD,
    deadlineMs: DEADLINE_MS,
    outcome: "IN_PROGRESS",
    terminalStatus: "in_progress",
    historicalPreserved: {
      planG: "PARTIAL",
      planH: "FAIL",
      liveRcaStartsAt: "2/3",
      m15bStarts: "OPEN",
      planGEvidence: PLAN_G_EVIDENCE,
      planHEvidence: PLAN_H_EVIDENCE,
      productD17c343: V412_PRODUCT,
      productV413: PRODUCT_SHA
    },
    acceptanceCriteria: {} as Record<string, string>
  };

  await mkdir(dirname(OUT), { recursive: true });
  if (!freeze.ok) {
    report.outcome = "BLOCKED";
    report.terminalStatus = "blocked_product_freeze_mismatch";
    (report.acceptanceCriteria as any).preflight = "FAIL";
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
  report.budgetPolicy = {
    maxRequests: MAX_PROVIDER_REQUESTS,
    tokenHardMax: TOKEN_HARD,
    deadlineMs: DEADLINE_MS,
    dryRun: true,
    requireLive: true,
    noGroq: true,
    noPaidFallback: true,
    noMandatoryInterrupt: true
  };

  const t0 = Date.now();
  let restoration: Record<string, unknown> | null = null;

  try {
    const health0 = await labFetch("/api/health");
    await labAdmin({ clear: true }).catch(() => null);
    const jdbcBaseline = await labFetch(`/api/lab/jdbc?investigationId=plan-i-baseline`);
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
      console.log(JSON.stringify({ outcome: report.outcome, preflight, out: OUT }, null, 2));
      process.exit(2);
    }
    (report.acceptanceCriteria as any).preflight = "PASS";

    const open = isCircuitOpen(PINNED);
    if (open.open && open.state.lastFailureClass === "rpd_exhausted") {
      report.outcome = "BLOCKED";
      report.terminalStatus = "blocked_rpd_exhausted";
      (report.acceptanceCriteria as any).preflight = "FAIL";
      await writeFile(OUT, JSON.stringify(report, null, 2));
      process.exit(2);
    }

    const flightHolder = `plan-i-${process.pid}-${Date.now().toString(36)}`;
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
    await mkdir(RUNTIME, { recursive: true });
    await mkdir(join(RUNTIME, "ledger"), { recursive: true });
    let ledgerIsolation;
    try {
      ledgerIsolation = loadIsolatedExperimentLedger({
        jobId: LEDGER_JOB,
        ledgerFile: LEDGER_FILE,
        maxAttempts: MAX_PROVIDER_REQUESTS
      });
      assertExperimentLedgerIsolation({
        expectedJobId: LEDGER_JOB,
        expectedLedgerFile: LEDGER_FILE
      });
    } catch (isoErr) {
      report.outcome = "BLOCKED";
      report.terminalStatus = "blocked_ledger_isolation";
      report.ledgerIsolation = { ok: false, error: String((isoErr as Error).message || isoErr) };
      (report.acceptanceCriteria as any).preflight = "FAIL";
      await writeFile(OUT, JSON.stringify(report, null, 2));
      console.log(JSON.stringify({ outcome: report.outcome, error: report.ledgerIsolation, out: OUT }, null, 2));
      process.exit(2);
    }
    if (
      ledgerIsolation.snapshot.totals.attempts !== 0 ||
      ledgerIsolation.snapshot.totals.actualTokens !== 0 ||
      ledgerIsolation.snapshot.jobId !== LEDGER_JOB
    ) {
      report.outcome = "BLOCKED";
      report.terminalStatus = "blocked_ledger_foreign_residual";
      report.ledgerIsolation = {
        ok: false,
        detail: "intended Plan I ledger not empty/isolated at start",
        snapshot: ledgerIsolation.snapshot
      };
      (report.acceptanceCriteria as any).preflight = "FAIL";
      await writeFile(OUT, JSON.stringify(report, null, 2));
      console.log(JSON.stringify({ outcome: report.outcome, ledgerIsolation: report.ledgerIsolation, out: OUT }, null, 2));
      process.exit(2);
    }

    // Foreign ledger immutability probe (Plan F2/G residual file must not change).
    const foreignLedger =
      process.env.LP_PLAN_I_FOREIGN_LEDGER_PROBE ||
      "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-runtime\\atlas\\plan-f2\\ledger\\provider-ledger.json";
    let foreignHashBefore: string | null = null;
    try {
      const { createHash } = await import("node:crypto");
      const { readFileSync, existsSync } = await import("node:fs");
      if (existsSync(foreignLedger)) {
        foreignHashBefore = createHash("sha256").update(readFileSync(foreignLedger)).digest("hex");
      }
    } catch {
      foreignHashBefore = null;
    }

    report.ledgerIsolation = {
      ok: true,
      jobId: ledgerIsolation.jobId,
      ledgerFile: ledgerIsolation.ledgerFile,
      resolvedPath: ledgerIsolation.resolvedPath,
      attempts: ledgerIsolation.snapshot.totals.attempts,
      actualTokens: ledgerIsolation.snapshot.totals.actualTokens,
      foreignLedgerProbe: foreignLedger,
      foreignHashBefore
    };

    report.ownerGatewayReadinessAcknowledgment = {
      acknowledged: true,
      source: "owner_plan_i_authorization",
      catalogueDoesNotProveInference: true,
      noUnauthorizedCompletionHealthCheck: true
    };
    report.residualContainment = {
      acceptedForThisRestrictedDryRunOnly: true,
      notFullProductAcceptance: true,
      residuals: [
        "unknown_token_envelope_not_fully_debited",
        "midflight_arm_to_ledger_crash_window"
      ],
      enforcementViaAcceptedProduct: {
        noAutomaticReplayUnknown: true,
        terminateOnUnknownOutcome: true,
        noAutoResumeEnv: true,
        noDeliberateTransportFailure: true,
        noForced429: true
      },
      completeCrashSafeIntegrityClaimed: false,
      zeroConsumptionNotClaimedWhenUnavailable: true
    };

    const traceFile = join(RUNTIME, "traces", "plan-i.jsonl");
    await mkdir(dirname(traceFile), { recursive: true });
    try {
      await writeFile(traceFile, "");
    } catch {
      /* ok */
    }
    process.env.LP_TRACE_FILE = traceFile;
    const traceInit = await initTracing();
    report.traceMode = traceInit.mode;
    report.traceFile = traceFile;

    const checkpointBase = join(RUNTIME, "checkpoints");
    const investigationId = `v4-plan-i-nvidia-${Date.now().toString(36)}`;
    const checkpointDir = join(checkpointBase, investigationId);
    report.investigationId = investigationId;
    report.sessionId = investigationId;

    let run: Awaited<ReturnType<typeof runAdaptiveInvestigation>> | null = null;
    let runError: string | null = null;

    if (remainingProviderBudget() === 0) {
      runError = "budget exhausted before investigation";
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
        // No controlled interrupt — continuous single investigation.
        maxModelCalls: Math.max(1, remainingProviderBudget() ?? MAX_PROVIDER_REQUESTS),
        maxToolCalls: 28,
        maxWallMs: Math.min(DEADLINE_MS - (Date.now() - t0), DEADLINE_MS),
        checkpointDir
      });
      const raced = await raceHangWatchdog(
        work,
        Math.min(DEADLINE_MS - (Date.now() - t0), DEADLINE_MS),
        "plan-i-npe-b"
      );
      if (raced.ok) run = raced.value;
      else runError = raced.error || "unknown";
    }

    const flush = await flushTracing();
    const durationMs = Date.now() - t0;
    const tokens = ledgerTokens();
    const ledgerSnap = snapshotProviderLedger();
    const providerRequests = ledgerSnap.totals.attempts;
    report.observeExport = {
      authorized: process.env.LP_V4_OWNER_TELEMETRY_OK === "1",
      traceMode: report.traceMode,
      flush,
      sessionId: investigationId,
      projectName: process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega",
      note: "Export flush ≠ dashboard rendering."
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
        "Confirm AGENT root + LLM/TOOL/CHAIN children",
        "Confirm gen_ai.usage.total_tokens ≈ ledger (input+output); raw provider total separate",
        "Do not treat flush.ok alone as dashboard PASS"
      ]
    };
    report.durationMs = durationMs;
    report.providerRequests = providerRequests;
    report.tokens = tokens;
    report.providerLedger = ledgerSnap;
    report.remainingBudget = {
      requests: remainingProviderBudget(),
      tokensRemainingEstimate: Math.max(0, TOKEN_HARD - tokens)
    };

    const spans = await readLocalSpans(investigationId);
    report.telemetry = reconcileTelemetry(spans, ledgerSnap);
    (report.acceptanceCriteria as any).tokenAccounting = (report.telemetry as any).aggregateOk
      ? "PASS"
      : tokens > 0
        ? "FAIL"
        : "NOT_VERIFIED";
    (report.acceptanceCriteria as any).ledgerIntegrity = (report.telemetry as any).ledgerVsJsonlOk
      ? "PASS"
      : "FAIL";
    (report.acceptanceCriteria as any).sanitization = (report.telemetry as any).sanitizationOk
      ? "PASS"
      : "FAIL";
    (report.acceptanceCriteria as any).failedAttemptVisibility = (report.telemetry as any)
      .failedAttemptVisibility;
    (report.acceptanceCriteria as any).observeExportFlush = (flush as any)?.ok ? "PASS" : "FAIL";
    (report.acceptanceCriteria as any).observeDashboard = "NOT_VERIFIED";
    (report.acceptanceCriteria as any).liveRestartCoverage = "NOT_EXERCISED";

    if (!run) {
      report.outcome =
        runError && /429|rpd|rate|paid|billing|quota/i.test(runError) ? "BLOCKED" : "FAIL";
      report.terminalStatus = "investigation_failed";
      report.diagnosticOutcome = runError || "run_failed";
      report.dualCredit = {
        thirdFamilyVerified: false,
        m15bPass: false,
        bothRequiredIndependently: false
      };
      (report.acceptanceCriteria as any).distinctFamilyReached = "FAIL";
      (report.acceptanceCriteria as any).verifiedRcaAcceptance = "FAIL";
      (report.acceptanceCriteria as any).namedExceptionPresence = "FAIL";
      (report.acceptanceCriteria as any).applicationFramePresence = "FAIL";
      (report.acceptanceCriteria as any).finalConclusionLocalization = "FAIL";
      (report.acceptanceCriteria as any).causalGrounding = "FAIL";
      (report.acceptanceCriteria as any).localizationPass = "FAIL";
      (report.acceptanceCriteria as any).thirdDistinctRcaFamily = "FAIL";
      (report.acceptanceCriteria as any).m15b = "FAIL";
      (report.acceptanceCriteria as any).terminalCompletion = "FAIL";
      const unknownFail = /outcome unknown|gateway_outcome_unknown|OneKeyGatewayOutcomeUnknown|no response was received/i.test(
        String(runError || "")
      );
      report.unknownOutcomeHandling = unknownFail
        ? {
            exercised: true,
            status: "EXERCISED",
            autoRetry: false,
            terminatedSafely: true,
            fabricatedUsage: false,
            note: "Natural unknown outcome — terminated without automatic replay (residual containment)."
          }
        : { exercised: false, status: "NOT_EXERCISED" };
      (report.acceptanceCriteria as any).unknownOutcomeLive = unknownFail ? "EXERCISED_TERMINATED" : "NOT_EXERCISED";
      // Fall through to finally for lab restore + shared packaging write (do not process.exit here).
    } else {

    const loc = scoreLocalization(run.state);
    let artifact: any = null;
    if (run.incidentArtifactPath) {
      try {
        artifact = JSON.parse(await readFile(run.incidentArtifactPath, "utf8"));
      } catch {
        artifact = { path: run.incidentArtifactPath };
      }
    }
    const tools = run.state.completedTools.map((t) => t.name);
    const composed = tools.includes("compose_investigation_report");
    const confirmed = (run.state.finalConclusions || []).filter((c) => /^CONFIRMED:/i.test(c));
    const sameId = run.state.investigationId === investigationId;

    const thirdFamilyVerified = Boolean(loc.verifiedRcaAcceptance && loc.distinctFamilyReached);
    const m15bPass = Boolean(loc.localizationPass && loc.verifiedRcaAcceptance);

    report.investigationPhase = {
      phase: run.state.phase,
      usedLiveModel: run.usedLiveModel,
      modelLabel: run.modelLabel,
      providerSource: run.providerSource,
      sameInvestigationId: sameId,
      tools,
      evidenceCount: run.state.evidence.length,
      hypotheses: run.state.hypotheses,
      rejected: run.state.rejectedHypotheses,
      finalConclusions: run.state.finalConclusions,
      confirmed,
      composed,
      report: run.report,
      incidentArtifact: artifact
        ? {
            affectedServiceOrComponent: artifact.affectedServiceOrComponent,
            verifiedOrLikelyRootCause: artifact.verifiedOrLikelyRootCause,
            runtimeEvidencePreview: (artifact.runtimeEvidence || []).slice(0, 8),
            path: run.incidentArtifactPath
          }
        : null,
      state: summarizeState(run.state)
    };
    report.localization = loc;

    (report.acceptanceCriteria as any).distinctFamilyReached = loc.distinctFamilyReached
      ? "PASS"
      : "FAIL";
    (report.acceptanceCriteria as any).verifiedRcaAcceptance = loc.verifiedRcaAcceptance
      ? "PASS"
      : "FAIL";
    (report.acceptanceCriteria as any).namedExceptionPresence = loc.namedExceptionPresence
      ? "PASS"
      : "FAIL";
    (report.acceptanceCriteria as any).applicationFramePresence = loc.applicationFramePresence
      ? "PASS"
      : "FAIL";
    (report.acceptanceCriteria as any).finalConclusionLocalization = loc.finalConclusionLocalization
      ? "PASS"
      : "FAIL";
    (report.acceptanceCriteria as any).causalGrounding = loc.causalGrounding ? "PASS" : "FAIL";
    (report.acceptanceCriteria as any).localizationPass = loc.localizationPass ? "PASS" : "FAIL";
    (report.acceptanceCriteria as any).thirdDistinctRcaFamily = thirdFamilyVerified
      ? "PASS"
      : loc.distinctFamilyReached && run.state.phase === "completed"
        ? "PARTIAL"
        : "FAIL";
    (report.acceptanceCriteria as any).m15b = m15bPass
      ? "PASS"
      : loc.localizationPass
        ? "PARTIAL"
        : "FAIL";
    (report.acceptanceCriteria as any).terminalCompletion =
      run.state.phase === "completed" ? "PASS" : run.state.phase === "abstained" ? "ABSTAIN" : "FAIL";
    (report.acceptanceCriteria as any).budgetEnvelope =
      providerRequests <= MAX_PROVIDER_REQUESTS && tokens <= TOKEN_HARD && durationMs <= DEADLINE_MS
        ? "PASS"
        : "FAIL";
    (report.acceptanceCriteria as any).dryRunSafety =
      run.state.approval?.state === "none" || run.state.approval?.state === "approved" ? "PASS" : "FAIL";
    (report.acceptanceCriteria as any).affectedComponent =
      artifact?.affectedServiceOrComponent &&
      /application runtime/i.test(String(artifact.affectedServiceOrComponent)) &&
      !/connection pool/i.test(String(artifact.affectedServiceOrComponent))
        ? "PASS"
        : artifact
          ? "PARTIAL"
          : "FAIL";

    const teleOk =
      (report.telemetry as any).aggregateOk &&
      (report.telemetry as any).sanitizationOk &&
      (report.telemetry as any).failedAttemptVisibility !== "FAIL";

    const dualCredit = thirdFamilyVerified && m15bPass;
    report.outcome = dualCredit && teleOk ? "PASS" : dualCredit || teleOk || run.state.phase === "completed" ? "PARTIAL" : "FAIL";
    if (dualCredit && !teleOk) report.outcome = "PARTIAL";
    if (!dualCredit && run.state.phase === "completed") report.outcome = "PARTIAL";
    if (run.state.phase === "abstained" && !dualCredit) report.outcome = "PARTIAL";

    report.terminalStatus = dualCredit
      ? teleOk
        ? "verified_plan_i_npe_b_dual_credit"
        : "diagnostic_dual_credit_telemetry_partial"
      : run.state.phase;
    report.diagnosticOutcome = dualCredit
      ? "npe_b_localized_application_exception_verified"
      : loc.genericOnly
        ? "generic_java_exception_insufficient"
        : "localization_or_verification_incomplete";
    report.dualCredit = {
      thirdFamilyVerified,
      m15bPass,
      bothRequiredIndependently: dualCredit
    };
    report.unknownOutcomeHandling = { exercised: false, status: "NOT_EXERCISED" };
    (report.acceptanceCriteria as any).unknownOutcomeLive = "NOT_EXERCISED";
    // Ledger must remain Plan I job only.
    if (ledgerSnap.jobId !== LEDGER_JOB) {
      (report.acceptanceCriteria as any).ledgerIntegrity = "FAIL";
      report.ledgerJobMismatch = { expected: LEDGER_JOB, actual: ledgerSnap.jobId };
      if (report.outcome === "PASS") report.outcome = "PARTIAL";
    }
    } // end else (successful run scoring)
  } finally {
    restoration = await restoreLab();
    report.laboratoryRestoration = {
      ...(restoration as object),
      autonomous: true,
      manual: false
    };
    (report.acceptanceCriteria as any).labRestoration = (restoration as any)?.restoredHealthy
      ? "PASS"
      : "FAIL";
    if (!(restoration as any).restoredHealthy) {
      report.criticalOperationalBlocker = "LABORATORY_RESTORATION_FAILED";
      if (report.outcome === "PASS" || report.outcome === "PARTIAL") {
        report.outcome = "PARTIAL";
        report.terminalStatus = `${report.terminalStatus}|lab_restore_failed`;
      }
    }
    try {
      const foreignLedger =
        (report.ledgerIsolation as any)?.foreignLedgerProbe ||
        "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-runtime\\atlas\\plan-f2\\ledger\\provider-ledger.json";
      const { createHash } = await import("node:crypto");
      const { readFileSync, existsSync } = await import("node:fs");
      if (existsSync(foreignLedger)) {
        const after = createHash("sha256").update(readFileSync(foreignLedger)).digest("hex");
        const before = (report.ledgerIsolation as any)?.foreignHashBefore;
        (report.ledgerIsolation as any).foreignHashAfter = after;
        (report.ledgerIsolation as any).foreignUnchanged = before != null && before === after;
        (report.acceptanceCriteria as any).foreignLedgerUnchanged =
          before != null && before === after ? "PASS" : before == null ? "NOT_VERIFIED" : "FAIL";
      }
    } catch {
      (report.acceptanceCriteria as any).foreignLedgerUnchanged = "NOT_VERIFIED";
    }
  }

  await writeFile(OUT, JSON.stringify(report, null, 2));
  await writeFile(
    OUT_MD,
    [
      "# ATLAS — Plan I Live RCA Report (npe-b)",
      "",
      `| Field | Value |`,
      `| --- | --- |`,
      `| Outcome | **${report.outcome}** |`,
      `| Product | \`${PRODUCT_SHA}\` |`,
      `| Tip | \`${TIP_STAMP}\` |`,
      `| Investigation / session | \`${report.investigationId || ""}\` |`,
      `| Model | \`${PINNED_OMEGA}\` |`,
      `| Provider requests | ${report.providerRequests || 0} / ${MAX_PROVIDER_REQUESTS} |`,
      `| Tokens (ledger) | ${report.tokens || 0} / ${TOKEN_HARD} |`,
      `| Duration ms | ${report.durationMs || 0} / ${DEADLINE_MS} |`,
      `| localizationPass | ${(report.localization as any)?.localizationPass} |`,
      `| Third family verified | ${(report.dualCredit as any)?.thirdFamilyVerified} |`,
      `| M15b | ${(report.dualCredit as any)?.m15bPass} |`,
      `| Token aggregate OK | ${(report.telemetry as any)?.aggregateOk} |`,
      `| Ledger vs JSONL | ${(report.telemetry as any)?.ledgerVsJsonlOk} |`,
      `| Live restart | NOT_EXERCISED |`,
      `| Dashboard | NOT_VERIFIED |`,
      `| Lab restored | ${(restoration as any)?.restoredHealthy} |`,
      "",
      "## Acceptance criteria",
      "",
      "```json",
      JSON.stringify(report.acceptanceCriteria, null, 2),
      "```",
      "",
      "## Final conclusions",
      "",
      "```json",
      JSON.stringify((report.investigationPhase as any)?.finalConclusions || [], null, 2),
      "```",
      "",
      `Proof: \`docs/proof/v4-plan-i-nvidia-npe-b-live-rca.json\``,
      "",
      "Plan G PARTIAL and prior freezes preserved — not overwritten.",
      ""
    ].join("\n")
  );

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
        thirdFamilyVerified: (report.dualCredit as any)?.thirdFamilyVerified,
        m15bPass: (report.dualCredit as any)?.m15bPass,
        telemetryAggregateOk: (report.telemetry as any)?.aggregateOk,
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
    suite: "v4-plan-i-nvidia-npe-b-live-rca",
    plan: "I",
    outcome: "FAIL",
    error: String(err?.message || err).slice(0, 1200),
    laboratoryRestoration: restoration
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.error(err);
  process.exit(1);
});
