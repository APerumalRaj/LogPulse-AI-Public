/**
 * V4 Phase A — owner-authorized single-case live smoke (connection leak).
 * Pin GPT-OSS 120B; no automatic fallback; max provider requests via LP_V4_MAX_PROVIDER_REQUESTS (default 8); 5-minute deadline.
 * Never silent offline.
 */
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { chatOnce } from "./gateway-routing.ts";
import { isCircuitOpen, loadCircuitsFromDisk } from "./v4/provider-circuit.ts";
import { raceHangWatchdog } from "./v4/bounded-exec.ts";
import { hydrateModelEnvFromAliases } from "./providers.ts";
import { assertLiveProviderAllowed } from "./v4/offline-quarantine.ts";
import {
  loadProviderLedger,
  recordProviderRequest,
  remainingProviderBudget,
  snapshotProviderLedger
} from "./v4/provider-request-ledger.ts";
import { acquireLiveSingleFlight, releaseLiveSingleFlight } from "./v4/quota-governor.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-phase-a-conn-leak-live.json");
const PINNED = "openai/gpt-oss-120b";
const PINNED_OMEGA = "futureagi:openai/gpt-oss-120b";
const MAX_PROVIDER_REQUESTS = Math.max(
  1,
  Number(process.env.LP_V4_MAX_PROVIDER_REQUESTS || process.env.LP_PROVIDER_MAX_ATTEMPTS || 8)
);
const DEADLINE_MS = Math.max(
  30_000,
  Number(process.env.LP_V4_CASE_DEADLINE_MS || 5 * 60_000)
);

function gitMeta() {
  const cwd = ROOT;
  const full = execSync("git rev-parse HEAD", { cwd, encoding: "utf8" }).trim();
  const short = execSync("git rev-parse --short HEAD", { cwd, encoding: "utf8" }).trim();
  const dirty = execSync("git status --porcelain", { cwd, encoding: "utf8" }).trim();
  const origin = execSync("git rev-parse origin/main", { cwd, encoding: "utf8" }).trim();
  return {
    evaluatedCommitFull: full,
    evaluatedCommit: short,
    originMain: origin,
    dirtyWorkingTree: Boolean(dirty),
    dirtySummary: dirty
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => l.slice(0, 80))
      .slice(0, 10)
  };
}

async function main() {
  if (process.env.LP_V4_OWNER_LIVE_OK !== "1") {
    throw new Error("Refused: LP_V4_OWNER_LIVE_OK=1 required for Phase A");
  }

  assertLiveProviderAllowed("v4-phase-a-smoke");
  hydrateModelEnvFromAliases();
  // Interim single-flight: smoke acquires then shares holder with adaptive-runner (no nested deadlock).
  // Runner renews the same lease at the investigation lifecycle boundary / resume.
  const flightHolder = `phase-a-${process.pid}-${Date.now().toString(36)}`;
  process.env.LP_LIVE_SINGLE_FLIGHT_HOLDER = flightHolder;
  const flight = acquireLiveSingleFlight(flightHolder);
  if (!flight.ok) {
    throw new Error(`Refused: live single-flight lock unavailable (${flight.detail})`);
  }
  const releaseFlight = () => {
    try {
      // Holder-only release: runner may have renewed and rotated the fence under the same holder.
      releaseLiveSingleFlight(flightHolder);
    } catch {
      /* ignore */
    }
  };
  process.once("exit", releaseFlight);
  process.once("SIGINT", () => {
    releaseFlight();
    process.exit(130);
  });

  // Reload durable circuits — never wipe RPD state across process restarts.
  const circuitLoad = loadCircuitsFromDisk();

  process.env.LP_MOCK = "0";
  process.env.LP_COMPETITION_MODE = "1";
  process.env.LP_AUTO_APPROVE = process.env.LP_AUTO_APPROVE || "1";
  process.env.LP_OMEGA_MODEL = PINNED_OMEGA;
  process.env.LP_GATEWAY_MODEL = PINNED_OMEGA;
  // Disable automatic multi-model fallback for this evaluation
  process.env.LP_GATEWAY_PRIMARY = PINNED;
  process.env.LP_GATEWAY_FALLBACK = PINNED;
  process.env.LP_GATEWAY_MODEL_CANDIDATES = PINNED_OMEGA;
  process.env.LP_GATEWAY_RETRY = "1";
  process.env.LP_V3_REPO_ROOT = process.env.LP_V3_REPO_ROOT || join(ROOT, "fixtures/v3-eval-repo");
  process.env.LP_PROVIDER_LEDGER_JOB = process.env.LP_PROVIDER_LEDGER_JOB || "v4-phase-a-conn-leak";
  process.env.LP_PROVIDER_MAX_ATTEMPTS = String(MAX_PROVIDER_REQUESTS);
  process.env.LP_CHECKPOINT_DIR =
    process.env.LP_CHECKPOINT_DIR || join(ROOT, "omega-agent/.omega/phase-a");

  const ledger = loadProviderLedger({
    jobId: process.env.LP_PROVIDER_LEDGER_JOB,
    maxAttempts: MAX_PROVIDER_REQUESTS
  });
  // Cumulative across resumed runs — do not reset attempts.
  let providerRequests = ledger.totals.attempts;

  const meta = gitMeta();
  const startedAt = new Date().toISOString();
  const t0 = Date.now();

  const report: Record<string, unknown> = {
    provenAt: startedAt,
    suite: "v4-phase-a-conn-leak-live",
    phase: "A",
    pinnedModelRequested: PINNED_OMEGA,
    automaticFallback: false,
    maxProviderRequests: MAX_PROVIDER_REQUESTS,
    deadlineMs: DEADLINE_MS,
    circuitStateLoaded: circuitLoad,
    priorLedgerAttempts: ledger.totals.attempts,
    ...meta,
    availability: null as unknown,
    investigation: null as unknown,
    comparisonToV31: null as unknown,
    terminalStatus: "in_progress"
  };

  // Stop immediately if durable RPD circuit still open from a prior process.
  {
    const open = isCircuitOpen(PINNED);
    if (open.open && open.state.lastFailureClass === "rpd_exhausted") {
      report.terminalStatus = "blocked_quota";
      report.partial = true;
      report.availability = {
        skipped: true,
        reason: "durable_rpd_circuit_open",
        remainingMs: open.remainingMs,
        circuit: open.state,
        providerRequestsSoFar: providerRequests,
        ledger: snapshotProviderLedger().totals
      };
      await mkdir(dirname(OUT), { recursive: true });
      await writeFile(OUT, JSON.stringify(report, null, 2));
      console.log(JSON.stringify(report, null, 2));
      process.exit(2);
    }
  }

  // 1) Minimal availability probe (counts via ledger inside chatOnce)
  {
    if (remainingProviderBudget() === 0) {
      throw new Error("Provider request budget already exhausted before availability probe");
    }
    const probe = await chatOnce(
      PINNED,
      [{ role: "user", content: "Reply with exactly OK" }],
      { maxTokens: 16, temperature: 0, kind: "availability_probe" }
    );
    providerRequests = snapshotProviderLedger().totals.attempts;
    report.availability = {
      requestedModel: PINNED,
      status: probe.status,
      providerHeader: probe.providerHeader,
      modelUsedHeader: probe.modelUsedHeader,
      rateLimited: probe.rateLimited,
      failureClass: probe.failureClass || null,
      preview: probe.preview,
      providerRequestsSoFar: providerRequests
    };
    if (probe.status !== 200 || probe.rateLimited) {
      report.terminalStatus = probe.failureClass === "rpd_exhausted" ? "blocked_quota" : "blocked_unavailable";
      report.partial = true;
      await mkdir(dirname(OUT), { recursive: true });
      await writeFile(OUT, JSON.stringify(report, null, 2));
      console.log(JSON.stringify(report, null, 2));
      process.exit(2);
    }
  }

  // Remaining budget for investigation planner calls (ledger is source of truth)
  const maxModelCalls = Math.max(1, remainingProviderBudget() ?? MAX_PROVIDER_REQUESTS - providerRequests);
  const logPath = join(ROOT, "fixtures/v3-eval-incidents/conn-leak.log");

  const investigationId = `v4-phase-a-conn-leak-${Date.now().toString(36)}`;
  const runOpts = {
    investigationId,
    objective:
      "Investigate production connection leak / pool exhaustion. Localize source defect if present. Distinguish historical log evidence from current lab state.",
    site: "mada",
    envMode: "DEMO_REPLAY",
    logPath,
    requireLiveModel: true as const,
    forceOfflinePlanner: false,
    dryRun: true,
    autoApprove: true,
    maxModelCalls,
    maxToolCalls: 20,
    maxWallMs: DEADLINE_MS
  };

  let run: Awaited<ReturnType<typeof runAdaptiveInvestigation>> | null = null;
  let lastError: string | null = null;
  const attemptNotes: string[] = [];

  // Up to 2 investigation attempts within deadline; wait out TPM circuit, stop hard on RPD.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const remaining = DEADLINE_MS - (Date.now() - t0);
    if (remaining < 20_000) {
      attemptNotes.push(`attempt ${attempt} skipped — insufficient deadline remaining (${remaining}ms)`);
      break;
    }
    const open = isCircuitOpen(PINNED);
    if (open.open) {
      if (open.state.lastFailureClass === "rpd_exhausted") {
        lastError = `RPD exhausted for ${PINNED}; stopping as required`;
        attemptNotes.push(lastError);
        break;
      }
      const wait = Math.min(open.remainingMs + 500, remaining - 15_000);
      if (wait > 0) {
        attemptNotes.push(`waiting ${wait}ms for ${open.state.lastFailureClass} before attempt ${attempt}`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }

    const work = runAdaptiveInvestigation({
      ...runOpts,
      maxWallMs: Math.min(runOpts.maxWallMs, DEADLINE_MS - (Date.now() - t0))
    });
    const raced = await raceHangWatchdog(work, Math.min(DEADLINE_MS - (Date.now() - t0), DEADLINE_MS), "phase-a-conn-leak");
    if (raced.ok) {
      run = raced.value;
      attemptNotes.push(`attempt ${attempt} ok phase=${run.state.phase} modelCalls=${run.state.budget.modelCalls}`);
      break;
    }
    lastError = raced.error || "unknown";
    attemptNotes.push(`attempt ${attempt} failed: ${lastError}`);
    // Planner failures that did not go through chatOnce still need explicit accounting.
    if (!/budget exhausted|durable_rpd/i.test(lastError)) {
      try {
        recordProviderRequest({
          model: PINNED,
          kind: "other",
          status: 0,
          ok: false,
          failureClass: /rpd/i.test(lastError) ? "rpd_exhausted" : "application_error",
          consumedQuota: false,
          notes: `phase-a attempt ${attempt}: ${lastError.slice(0, 160)}`
        });
      } catch {
        /* budget exhausted */
      }
    }
    providerRequests = snapshotProviderLedger().totals.attempts;
    if (/rpd_exhausted|requests per day/i.test(lastError)) break;
    // TPM / generic 429 — one more try after circuit wait
  }

  const durationMs = Date.now() - t0;
  providerRequests = snapshotProviderLedger().totals.attempts;

  if (!run) {
    const open = isCircuitOpen(PINNED);
    report.terminalStatus = /rpd|requests per day/i.test(lastError || "")
      ? "blocked_quota"
      : /429|tpm|rate_limit|Circuit open/i.test(lastError || "")
        ? "blocked_quota"
        : "blocked_timeout";
    report.investigation = {
      error: lastError,
      durationMs,
      providerRequests,
      ledgerTotals: snapshotProviderLedger().totals,
      attemptNotes,
      circuit: open.state,
      investigationId
    };
    report.partial = true;
    await writeFile(OUT, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    process.exit(2);
  }

  // modelCalls are also recorded when Gateway path is used; ledger remains authoritative.
  providerRequests = snapshotProviderLedger().totals.attempts;
  (report as { attemptNotes?: string[] }).attemptNotes = attemptNotes;
  (report as { providerLedger?: unknown }).providerLedger = snapshotProviderLedger();

  let artifact: unknown = null;
  if (run.incidentArtifactPath) {
    try {
      artifact = JSON.parse(await readFile(run.incidentArtifactPath, "utf8"));
    } catch {
      artifact = { path: run.incidentArtifactPath, readError: true };
    }
  }

  const tools = run.state.completedTools.map((t) => ({
    name: t.name,
    ok: t.ok,
    summary: t.summary,
    at: t.at
  }));
  const sourceTools = tools.filter((t) => t.name.startsWith("repo_"));
  const usage = run.state.modelMeta?.calls || [];
  // Planner usage is on last plan meta when available via steps — capture from state if present
  const modelMetaCalls = (run.state.modelMeta as { calls?: Array<{ at: string; latencyMs: number }> })?.calls || [];

  const supported = run.state.hypotheses.filter((h) => h.status === "supported").map((h) => h.text);
  const confirmed = run.report?.confirmedCauses || [];
  const likely = run.report?.likelyCauses || [];

  const diagnosis =
    confirmed[0] || likely[0] || supported[0] || run.state.abstainReason || run.state.finalConclusions[0] || null;

  // Independent verification criteria (not keyword credit alone)
  const hasPoolEvidence = tools.some((t) => /pool|hikari|leak|connection/i.test(t.summary));
  const hasRepoLocalization = sourceTools.length > 0;
  const causeMentionsLeak = /leak|pool.?exhaust|connection.*not.?clos|unclosed/i.test(String(diagnosis || ""));
  const independentlyVerified =
    run.state.phase === "completed" &&
    (confirmed.length > 0 || (likely.length > 0 && hasPoolEvidence && hasRepoLocalization && causeMentionsLeak));

  report.investigation = {
    investigationId: run.state.investigationId,
    phase: run.state.phase,
    interrupted: run.interrupted,
    usedLiveModel: run.usedLiveModel,
    modelLabelRequested: run.modelLabel,
    providerSource: run.providerSource,
    modelCalls: run.state.budget.modelCalls,
    toolCalls: run.state.budget.toolCalls,
    providerRequestsTotal: providerRequests,
    durationMs,
    bootstrapTools: run.steps.filter((s) => s.action === "bootstrap_tool").map((s) => s.detail),
    tools,
    sourceCodeLocalization: sourceTools,
    hypotheses: run.state.hypotheses,
    rejected: run.state.rejectedHypotheses,
    evidence: run.state.evidence.map((e) => ({
      id: e.id,
      kind: e.kind,
      statement: e.statement.slice(0, 400),
      sourceTool: e.sourceTool,
      timestamp: e.timestamp
    })),
    report: run.report,
    finalDiagnosis: diagnosis,
    independentlyVerifiedRootCause: independentlyVerified,
    verificationNotes: {
      hasPoolEvidence,
      hasRepoLocalization,
      causeMentionsLeak,
      confirmedCount: confirmed.length,
      likelyCount: likely.length,
      rule: "verified only if completed with confirmed cause OR (likely + pool evidence + repo localization + leak/pool framing)"
    },
    incidentArtifactPath: run.incidentArtifactPath || null,
    incidentArtifact: artifact,
    modelLatencySamples: modelMetaCalls,
    steps: run.steps.slice(0, 80),
    abstainReason: run.state.abstainReason || null,
    checkpointDir: run.checkpointDir
  };

  // Compare to V3.1 baseline (13 model calls, supported likely)
  let v31: Record<string, unknown> | null = null;
  try {
    const prev = JSON.parse(
      await readFile(join(ROOT, "docs/proof/v3.1-eval-futureagi_openai_gpt-oss-120b.json"), "utf8")
    );
    const row = (prev.results || []).find((r: { id: string }) => r.id === "conn-leak");
    v31 = row || null;
  } catch {
    /* missing */
  }

  report.comparisonToV31 = {
    baseline: v31
      ? {
          modelCalls: (v31 as { modelCalls?: number }).modelCalls,
          bucket: (v31 as { bucket?: string }).bucket,
          tools: ((v31 as { tools?: string[] }).tools || []).length
        }
      : { modelCalls: 13, bucket: "supported_likely_cause", note: "from prior report summary" },
    phaseA: {
      modelCalls: run.state.budget.modelCalls,
      phase: run.state.phase,
      independentlyVerifiedRootCause: independentlyVerified,
      providerRequestsTotal: providerRequests
    },
    modelCallDelta:
      typeof (v31 as { modelCalls?: number } | null)?.modelCalls === "number"
        ? run.state.budget.modelCalls - ((v31 as { modelCalls: number }).modelCalls)
        : run.state.budget.modelCalls - 13
  };

  const incomplete = run.state.phase !== "completed" && run.state.phase !== "abstained";
  if (incomplete) {
    report.terminalStatus = "incomplete_not_success";
    report.partial = true;
  } else if (independentlyVerified) {
    report.terminalStatus = "completed_verified";
  } else if (run.state.phase === "abstained") {
    report.terminalStatus = "completed_abstained";
  } else {
    report.terminalStatus = "completed_unverified";
  }

  report.futureAgi = {
    project: process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega",
    note: "TraceAI spans emitted during investigation; owner confirms dashboard Trace IDs",
    investigationId: run.state.investigationId,
    otlpConfigured: Boolean(process.env.FI_API_KEY && process.env.FI_SECRET_KEY)
  };

  report.phaseB = {
    prepared: true,
    pinnedCandidate: "futureagi:gemini-3.5-flash-lite",
    status: "AWAITING_OWNER_AUTHORIZATION",
    note: "Do not run Gemini Phase B until owner authorizes"
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  if (report.terminalStatus === "incomplete_not_success" || String(report.terminalStatus).startsWith("blocked")) {
    process.exitCode = 2;
  }
}

main().catch(async (e) => {
  const err = {
    provenAt: new Date().toISOString(),
    suite: "v4-phase-a-conn-leak-live",
    terminalStatus: "failed",
    error: String((e as Error)?.message || e).slice(0, 800)
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(err, null, 2));
  console.error(JSON.stringify(err, null, 2));
  process.exit(1);
});
