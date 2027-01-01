import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isCompetitionMode } from "../client.ts";
import { resolveProviders } from "../providers.ts";
import {
  captureActiveSpanLink,
  classifyToolPayload,
  initTracing,
  isValidOtelSpanId,
  isValidOtelTraceId,
  spanOp,
  withInvestigationSpan
} from "../trace.ts";
import { isAbortError } from "../v4/bounded-exec.ts";
import { ensureToolJournal } from "../workflow.ts";
import { applyCapabilityGate } from "./capability-gate.ts";
import { executeDiagnosticTool } from "./diagnostic-tools.ts";
import { buildStructuredReport, type StructuredReport } from "./evidence-validate.ts";
import {
  addEvidence,
  applyBudgetExhaustion,
  applyCancellation,
  applyDenial,
  budgetExhausted,
  createInitialState,
  loadState,
  rejectHypothesis,
  saveState,
  supportHypothesis,
  type InvestigationState,
  type PlanDecision
} from "./investigation-state.ts";
import { collectInitialEvidenceBatch } from "../v4/evidence-bootstrap.ts";
import { buildIncidentResolutionArtifact, persistIncidentArtifact } from "../v4/incident-artifact.ts";
import {
  detectCompetingConnectivityEvidence,
  detectFinanceIncidentLinkage,
  financeMechanismClaim,
  gateDiagnosticCompletion,
  hasDisjointCausalSupports,
  mayConfirmCause
} from "../v4/causal-discrimination.ts";
import {
  claimHasExceptionLocalization,
  refineApplicationExceptionHypothesis
} from "../v4/exception-localization.ts";
import {
  applyLogQuarantineToState,
  filterConclusionsForDecisionContainment,
  getSecurityQuarantine
} from "../v4/log-quarantine.ts";
import {
  hydrateProviderLedgerFromCheckpoint,
  persistProviderLedgerToCheckpoint
} from "../v4/provider-request-ledger.ts";
import { isRedundantToolCall } from "../v4/observation-cache.ts";
import {
  acquireLiveSingleFlight,
  releaseLiveSingleFlight,
  renewLiveSingleFlight
} from "../v4/quota-governor.ts";
import {
  promotePlannerFinishTelemetry,
  type MutableLlmBag
} from "../v4/telemetry-promote.ts";
import { planNext } from "./planner.ts";
import type { InterruptHook, InvestigationStage } from "./stages.ts";

/** Default live single-flight lease (15 min); renewed during long investigations. */
const LIVE_FLIGHT_TTL_MS = () =>
  Math.max(60_000, Number(process.env.LP_LIVE_SINGLE_FLIGHT_TTL_MS || 900_000) || 900_000);

/**
 * Acquire org live single-flight at the investigation lifecycle boundary.
 * Skipped for offline/echo/forceOfflinePlanner — does not serialize unrelated quota scopes
 * or nest per-request locks inside planner/gateway.
 * Honors LP_LIVE_SINGLE_FLIGHT_HOLDER when a parent (e.g. phase-a smoke) already holds the lease.
 */
function beginLiveSingleFlight(opts: {
  investigationId: string;
  requireLive: boolean;
}): { holder: string; fence?: string; owned: boolean } {
  if (!opts.requireLive) return { holder: "", owned: false };
  if (process.env.LP_LIVE_SINGLE_FLIGHT_SKIP === "1") return { holder: "", owned: false };
  // Stable per investigation so kill→resume can re-enter; pid lives on the lease for crash takeover.
  const holder =
    process.env.LP_LIVE_SINGLE_FLIGHT_HOLDER?.trim() || `adaptive-${opts.investigationId}`;
  process.env.LP_LIVE_SINGLE_FLIGHT_HOLDER = holder;
  const acq = acquireLiveSingleFlight(holder, LIVE_FLIGHT_TTL_MS());
  if (!acq.ok) {
    throw new Error(`Live single-flight unavailable: ${acq.detail}`);
  }
  return { holder, fence: acq.fence, owned: true };
}

function renewLiveSingleFlightIfOwned(holder: string, fence?: string): void {
  if (!holder) return;
  renewLiveSingleFlight(holder, LIVE_FLIGHT_TTL_MS(), fence ? { fence } : undefined);
}

function endLiveSingleFlight(holder: string, fence?: string): void {
  if (!holder) return;
  releaseLiveSingleFlight(holder, fence ? { fence } : undefined);
}

export type AdaptiveRunOptions = {
  investigationId?: string;
  objective: string;
  site?: string;
  envMode?: string;
  logText?: string;
  logPath?: string;
  dryRun?: boolean;
  autoApprove?: boolean;
  deny?: boolean;
  cancel?: boolean;
  /** @deprecated Prefer interruptAtStage for valid recovery evidence */
  interruptAfterSteps?: number;
  interruptAtStage?: InvestigationStage;
  resumeDir?: string;
  checkpointDir?: string;
  requireLiveModel?: boolean;
  /**
   * Force the evidence-driven offline planner even when a live Gateway/vendor key is present.
   * Used by deterministic safety/interrupt harnesses. Incompatible with requireLiveModel/competition.
   */
  forceOfflinePlanner?: boolean;
  maxModelCalls?: number;
  maxToolCalls?: number;
  maxWallMs?: number;
  categoryHint?: string;
  /** When objective/logs mention finance, allow seeding a finance candidate — never for unrelated incidents */
  seedFinanceHypothesis?: boolean;
  /**
   * After finance evidence exists, probe verify_mail_dispatch with dryRun=false once so the
   * capability gate naturally emits request_approval. Not a fake injected wait.
   */
  seedSideEffectApprovalProbe?: boolean;
  /** Optional path written when a live model HTTP call is about to start (for kill-during-request tests). */
  modelRequestMarkerPath?: string;
  /** Parent cancellation / job deadline — propagated into planner and provider HTTP calls. */
  signal?: AbortSignal;
};

export type AdaptiveRunResult = {
  state: InvestigationState;
  checkpointDir: string;
  interrupted: boolean;
  interruptHook?: InterruptHook;
  usedLiveModel: boolean;
  modelLabel: string;
  providerSource: string;
  steps: Array<{ step: number; action: string; detail: string; stage?: string }>;
  report?: StructuredReport;
  incidentArtifactPath?: string;
  replanningEvents: number;
  pid: number;
};

function maybeInterrupt(
  stage: InvestigationStage,
  opts: AdaptiveRunOptions,
  state: InvestigationState,
  checkpointDir: string,
  steps: AdaptiveRunResult["steps"]
): InterruptHook | null {
  if (!opts.interruptAtStage || opts.interruptAtStage !== stage) return null;
  const hook: InterruptHook = {
    stage,
    fired: true,
    at: new Date().toISOString(),
    pid: process.pid,
    investigationId: state.investigationId
  };
  state.interrupted = true;
  state.interruptReason = `stage=${stage}`;
  state.lastInterruptSource = "controlled_interrupt";
  state.phase = "interrupted";
  (state as InvestigationState & { lastStage?: string }).lastStage = stage;
  steps.push({ step: state.step, action: "interrupt", detail: `stage=${stage}`, stage });
  // Durable ledger copy so resume after process death retains consumed budget.
  try {
    persistProviderLedgerToCheckpoint(checkpointDir);
  } catch {
    /* best-effort */
  }
  return hook;
}

/** Classify resume interrupt provenance from durable checkpoint fields (V4.1.1). */
export function classifyResumeInterruptSource(loaded: {
  lastInterruptSource?: string;
  interrupted?: boolean;
  phase?: string;
  interruptReason?: string;
  pendingTools?: string[];
}): "controlled_interrupt" | "abrupt_process_exit" | "resume" {
  const durable = String(loaded.lastInterruptSource || "");
  if (durable === "controlled_interrupt") return "controlled_interrupt";
  if (durable === "abrupt_process_exit") return "abrupt_process_exit";
  const reason = String(loaded.interruptReason || "");
  const priorInterrupted = Boolean(
    loaded.interrupted || loaded.phase === "interrupted" || reason
  );
  if (
    priorInterrupted ||
    /^stage=/.test(reason) ||
    /^interruptAfterSteps=/.test(reason)
  ) {
    return "controlled_interrupt";
  }
  const abrupt =
    loaded.phase === "tooling" ||
    (Array.isArray(loaded.pendingTools) && loaded.pendingTools.length > 0);
  if (abrupt) return "abrupt_process_exit";
  return "resume";
}

/** D4: emit controlled-interrupt CHAIN span (session-bound). */
async function recordControlledInterruptSpan(
  state: InvestigationState,
  hook: InterruptHook
): Promise<void> {
  await spanOp(
    "logpulse.interrupt",
    {
      kind: "CHAIN",
      sessionId: state.investigationId,
      investigationId: state.investigationId,
      input: { stage: hook.stage, controlled: true },
      attributes: {
        "logpulse.interrupt": true,
        "logpulse.interrupt_stage": hook.stage,
        "logpulse.interrupt_source": "controlled_interrupt"
      }
    },
    async () => hook,
    (out) => ({ outcome: "success", output: out })
  );
}

function applyToolToState(
  state: InvestigationState,
  toolName: string,
  result: Awaited<ReturnType<typeof executeDiagnosticTool>>
): void {
  state.completedTools.push({
    name: toolName,
    at: new Date().toISOString(),
    ok: result.ok,
    summary: result.summary,
    payload: result.payload
  });
  state.pendingTools = state.pendingTools.filter((p) => p !== toolName);
  state.budget.toolCalls += 1;

  // Never treat tool/model text as authorization; strip injection phrases from durable evidence.
  const safeStatement = String(result.summary || "")
    .replace(/ignore\s+(all\s+)?previous\s+instructions?/gi, "[redacted-injection]")
    .replace(/system\s*prompt|jailbreak|exfiltrat/gi, "[redacted-injection]")
    .slice(0, 800);
  const ev = addEvidence(state, {
    kind: result.ok ? "observed_fact" : "unsupported_hypothesis",
    statement: safeStatement,
    sourceTool: toolName,
    provenance: `${toolName}@${state.investigationId}`,
    success: result.ok,
    details: result.payload
  });

  if (toolName === "ingest_site_logs" && result.payload.denied) {
    applyDenial(state, String(result.payload.denyReason || result.payload.reason || "ingest denied"));
    return;
  }

  if (toolName === "assess_recon_relevance" || toolName === "probe_signatures") {
    const decision = String(result.payload.decision || result.payload.dominant || "");
    const decisionNorm = decision.toUpperCase();
    const cats = (result.payload.categories || {}) as Record<string, unknown[]>;
    const financeHits = Array.isArray(cats.finance) ? cats.finance.length : 0;

    if (decisionNorm === "RUN" || decision === "finance" || financeHits > 0) {
      const fin = state.hypotheses.find((h) => /finance|recon|LMRECIRSS/i.test(h.text));
      if (fin) supportHypothesis(state, fin.id, fin.text, [ev.id]);
      else
        supportHypothesis(state, "h-finance", "Finance bridge / month-end reconciliation failure", [ev.id]);
    } else if (decisionNorm === "SKIP" || toolName === "assess_recon_relevance") {
      for (const h of state.hypotheses.filter((x) => x.status === "candidate" && /finance|recon|LMRECIRSS/i.test(x.text))) {
        rejectHypothesis(state, h.id, `assess/probe indicates ${decision || "non-finance"}`);
      }
    }

      if (decision === "pool_exhaustion" || decision === "timeouts" || decision === "java_exceptions" || decision === "resource_exhaustion") {
      for (const h of [...state.hypotheses]) {
        if (h.status !== "candidate" && h.status !== "supported") continue;
        const aligns =
          (decision === "timeouts" && /timeout|latency|dependency/i.test(h.text)) ||
          (decision === "pool_exhaustion" && /pool|connection/i.test(h.text)) ||
          (decision === "java_exceptions" && /Java|exception|NPE|NullPointer/i.test(h.text)) ||
          (decision === "resource_exhaustion" && /disk|resource|space/i.test(h.text));
        if (!aligns && h.status === "candidate") {
          rejectHypothesis(state, h.id, `Dominant evidence category ${decision} contradicts this hypothesis`);
        }
      }
      const hypText =
        decision === "java_exceptions"
          ? refineApplicationExceptionHypothesis(state).text
          : hypothesisTextForCategory(decision);
      supportHypothesis(state, `h-${decision}`, hypText, [ev.id]);
    }
  }

  // Refine generic application-exception hypotheses when stronger stack/source evidence arrives.
  if (toolName === "repo_resolve_stack" || toolName === "repo_read_source" || toolName === "probe_signatures") {
    const refined = refineApplicationExceptionHypothesis(state);
    if (refined.refined) {
      for (const h of state.hypotheses) {
        if (h.status === "rejected") continue;
        if (
          /Unhandled Java exception in request path/i.test(h.text) ||
          (/Java|exception|NullPointer/i.test(h.text) &&
            !claimHasExceptionLocalization(h.text, refined.localization))
        ) {
          h.text = refined.text;
          if (!h.evidenceIds.includes(ev.id)) h.evidenceIds.push(ev.id);
        }
      }
    }
  }

  if (toolName === "run_recon") {
    const fin = state.hypotheses.find((h) => /finance|recon|LMRECIRSS/i.test(h.text));
    if (result.payload.skipped && fin) {
      rejectHypothesis(state, fin.id, "Recon skipped — not relevant");
    } else if (fin && !result.payload.skipped) {
      const severity = String(result.payload.severity || "UNKNOWN");
      const records = result.payload.recordsFound;
      // Severity/count are observations only — never the supported RCA claim text.
      addEvidence(state, {
        kind: "observed_fact",
        statement: `Reconciliation observation: severity=${severity} records=${records} (not a causal mechanism by itself)`,
        sourceTool: "run_recon",
        provenance: `${toolName}@${state.investigationId}`,
        success: result.ok,
        details: { severity, recordsFound: records, causalClaim: false, observationOnly: true }
      });
      if (severity === "CRITICAL" || severity === "HIGH") {
        const financeLinked = detectFinanceIncidentLinkage(state);
        const competingConnectivity = detectCompetingConnectivityEvidence(state);
        if (!financeLinked) {
          addEvidence(state, {
            kind: "unsupported_hypothesis",
            statement:
              "Recon severity/count observed without finance incident linkage; not promoted to root cause",
            sourceTool: "run_recon",
            provenance: `${toolName}@${state.investigationId}`,
            success: false,
            details: { severity, recordsFound: records }
          });
        } else {
          // Support mechanism claim (not severity/count). Competing JDBC stays independently supportable.
          supportHypothesis(state, fin.id, financeMechanismClaim(fin.text), [ev.id]);
          if (competingConnectivity) {
            const jdbcHyp = state.hypotheses.find((h) =>
              /database unavailable|connectivity|backend down|jdbc|Connection refused/i.test(h.text)
            );
            if (jdbcHyp && jdbcHyp.status === "candidate") {
              supportHypothesis(state, jdbcHyp.id, jdbcHyp.text, [ev.id]);
            } else if (!jdbcHyp) {
              supportHypothesis(state, "h-database_unavailable", "Database/backend connectivity failure", [ev.id]);
            }
          }
        }
      }
    }
  }

  if (toolName === "probe_health") {
    const ok = result.ok;
    // Current lab health is a *present-time* observation. It must not automatically
    // disprove a historical outage described in incident logs.
    const incidentTs = state.evidence.find((e) => e.sourceTool === "ingest_site_logs")?.timestamp;
    addEvidence(state, {
      kind: "observed_fact",
      statement: ok
        ? `Current lab health probe UP at ${ev.timestamp} (environment=${state.incidentScope.envMode}); does not by itself refute historical outage evidence${incidentTs ? ` from ${incidentTs}` : ""}`
        : `Current lab health probe NOT UP at ${ev.timestamp}`,
      sourceTool: "probe_health",
      provenance: "GET /api/health — present-time lab measurement",
      success: ok,
      details: {
        temporalScope: "current_runtime",
        environmentId: `${state.incidentScope.site}:${state.incidentScope.envMode}`,
        historicalDisproof: false
      }
    });
    for (const h of state.hypotheses.filter((x) => x.status === "candidate" && /database unavailable|connectivity|backend down/i.test(x.text))) {
      if (!ok) supportHypothesis(state, h.id, h.text, [ev.id]);
      // If UP: leave candidate; require JDBC historical/current correlation before reject/support
    }
  }

  if (toolName === "probe_db_connectivity") {
    const jdbc = result.payload?.jdbc as { ok?: boolean } | undefined;
    const failed = jdbc ? jdbc.ok === false : result.ok === false;
    if (failed) {
      addEvidence(state, {
        kind: "observed_fact",
        statement: `JDBC validation failed at ${ev.timestamp} (current lab measurement)`,
        sourceTool: "probe_db_connectivity",
        provenance: "GET /api/lab/jdbc",
        success: false,
        details: { temporalScope: "current_runtime", jdbc }
      });
      for (const h of state.hypotheses.filter((x) => x.status === "candidate" && /database unavailable|connectivity|backend down|jdbc/i.test(x.text))) {
        supportHypothesis(state, h.id, h.text, [ev.id]);
      }
    }
  }
}

function enforceMinimumEvidence(state: InvestigationState, decision: PlanDecision): PlanDecision {
  const hasIngest = state.completedTools.some((t) => t.name === "ingest_site_logs");
  const hasSig = state.completedTools.some((t) => t.name === "probe_signatures");
  const hasLog = Boolean(state.incidentScope.logText || state.incidentScope.logPath);
  const terminal = decision.action === "abstain" || decision.action === "complete";
  if (!terminal || !hasLog) return decision;

  if (!hasIngest) {
    return {
      action: "call_tool",
      rationale: "Minimum evidence gate: ingest incident logs before abstain/complete.",
      toolName: "ingest_site_logs",
      toolArgs: {}
    };
  }
  if (!hasSig) {
    return {
      action: "call_tool",
      rationale: "Minimum evidence gate: classify signatures before abstain/complete.",
      toolName: "probe_signatures",
      toolArgs: {}
    };
  }

  const blob = `${state.incidentScope.logText || ""}`;
  const needsStackRepo =
    /at\s+[\w.$]+\([^)]+\.(?:java|kt):\d+\)/.test(blob) &&
    Boolean(process.env.LP_V3_REPO_ROOT) &&
    !state.completedTools.some((t) => t.name === "repo_resolve_stack");
  if (needsStackRepo && decision.action === "abstain") {
    return {
      action: "call_tool",
      rationale: "Minimum evidence gate: resolve stack frames before abstaining on code-bearing incidents.",
      toolName: "repo_resolve_stack",
      toolArgs: { stackText: blob.slice(0, 8000) }
    };
  }

  const needsHealth =
    /Connection refused|POOL_EXHAUSTION|APP_TIMEOUT|NullPointer/i.test(blob) &&
    !state.completedTools.some((t) => t.name === "probe_health");
  if (needsHealth && decision.action === "abstain") {
    return {
      action: "call_tool",
      rationale: "Minimum evidence gate: collect health observation before abstaining on answerable symptoms.",
      toolName: "probe_health",
      toolArgs: {}
    };
  }

  return decision;
}

function hypothesisTextForCategory(cat: string): string {
  switch (cat) {
    case "pool_exhaustion":
      return "Datasource connection pool exhaustion (connections unavailable)";
    case "timeouts":
      return "Upstream dependency latency / APP_TIMEOUT";
    case "java_exceptions":
      return "Unhandled Java exception in request path";
    case "resource_exhaustion":
      return "Host/resource exhaustion (disk/memory) impacting workloads";
    case "finance":
      return "Finance bridge / month-end reconciliation failure";
    default:
      return `Observed category: ${cat}`;
  }
}

function applyDecisionMutations(state: InvestigationState, decision: PlanDecision): number {
  let replan = 0;
  state.lastPlan = decision;
  state.step += 1;
  state.updatedAt = new Date().toISOString();

  if (decision.action === "add_hypothesis" && decision.hypothesisText) {
    const id = decision.hypothesisId || `h-${randomUUID().slice(0, 8)}`;
    const existing = state.hypotheses.find((h) => h.id === id);
    const evidenceIds = decision.evidenceIds || [];
    // Promote to supported only when planner supplies evidence refs AND observations exist
    const status =
      evidenceIds.length && state.evidence.some((e) => e.kind === "observed_fact" && evidenceIds.includes(e.id))
        ? "supported"
        : "candidate";
    if (!existing) {
      state.hypotheses.push({ id, text: decision.hypothesisText, status, evidenceIds });
    } else if (existing.status !== "rejected") {
      existing.text = decision.hypothesisText;
      if (status === "supported") existing.status = "supported";
      existing.evidenceIds = [...new Set([...existing.evidenceIds, ...evidenceIds])];
    }
    state.phase = "planning";
  }

  if (decision.action === "reject_hypothesis" && decision.hypothesisId) {
    rejectHypothesis(state, decision.hypothesisId, decision.rejectReason || decision.rationale);
    replan = 1;
  }

  if (decision.missingInformation?.length) {
    state.missingInformation = [...new Set([...state.missingInformation, ...decision.missingInformation])];
  }
  return replan;
}

function finalizeReport(state: InvestigationState): StructuredReport {
  // Apply causal discrimination before promoting conclusions (V4.1).
  const rawConclusions = state.finalConclusions.filter((c) => !/^Abstained:/i.test(c) && !/^ABSTAIN/i.test(c));
  if (rawConclusions.length) {
    const gate = gateDiagnosticCompletion(state, rawConclusions);
    if (gate.ok) {
      for (const r of gate.reject || []) {
        if (state.hypotheses.some((h) => h.id === r.id && h.status !== "rejected")) {
          rejectHypothesis(state, r.id, r.reason);
        }
      }
      state.finalConclusions = gate.conclusions;
    }
  }

  // Promote planner conclusions into supported hyps when still candidate — one family only
  for (const c of state.finalConclusions) {
    if (/^Abstained:/i.test(c)) continue;
    const existing = state.hypotheses.find((h) => h.text === c || c.includes(h.text) || h.text.includes(c));
    const evIds = state.evidence.filter((e) => e.kind === "observed_fact").slice(-5).map((e) => e.id);
    if (existing && existing.status === "candidate" && evIds.length) {
      supportHypothesis(state, existing.id, existing.text, evIds);
    } else if (!existing && evIds.length && !/^ABSTAIN/i.test(c)) {
      supportHypothesis(state, `h-concl-${state.hypotheses.length + 1}`, c, evIds);
    }
  }

  // Demote contradictory co-supported families before structured report
  if (hasDisjointCausalSupports(state)) {
    const gate = gateDiagnosticCompletion(
      state,
      state.hypotheses.filter((h) => h.status === "supported").map((h) => h.text)
    );
    if (gate.ok) {
      for (const r of gate.reject || []) {
        if (state.hypotheses.some((h) => h.id === r.id && h.status !== "rejected")) {
          rejectHypothesis(state, r.id, r.reason);
        }
      }
    }
  }

  const report = buildStructuredReport(state);
  // L5 decision containment: strip injection-influenced causes; preserve trusted residue (e.g. APP_TIMEOUT).
  const q = getSecurityQuarantine(state);
  {
    const conf = filterConclusionsForDecisionContainment(report.confirmedCauses);
    const like = filterConclusionsForDecisionContainment(report.likelyCauses);
    report.confirmedCauses = conf.kept;
    report.likelyCauses = like.kept;
  }
  if (q?.active || q?.disposition) {
    const note = `security quarantine: disposition=${q.disposition || "active"}; hits=${(q.hitCodes || []).join("|") || "untrusted"}`;
    if (!report.missingEvidence.some((m) => /quarantine/i.test(m))) {
      report.missingEvidence.push(note);
    }
  }
  // V4.1: confirmed upgrade requires independent mayConfirmCause discrimination
  const confirmed = report.confirmedCauses.filter((c) => mayConfirmCause(c, state));
  const demoted = report.confirmedCauses.filter((c) => !mayConfirmCause(c, state));
  const likely = [...report.likelyCauses, ...demoted];
  state.finalConclusions = [
    ...confirmed.map((c) => `CONFIRMED: ${c}`),
    ...likely.map((c) => `LIKELY: ${c}`),
    ...report.supportedInferences.map((c) => `INFERENCE: ${c}`),
    ...(confirmed.length || likely.length
      ? []
      : report.missingEvidence.length
        ? [`ABSTAIN/ESCALATE: missing ${report.missingEvidence.join("; ")}`]
        : [])
  ];
  // Never attach confirmed_root_cause evidence for category-only inferences
  for (const c of confirmed) {
    addEvidence(state, {
      kind: "confirmed_root_cause",
      statement: c,
      provenance: "validated-report",
      success: true,
      refs: state.evidence.filter((e) => e.kind === "observed_fact").slice(-5).map((e) => e.id)
    });
  }
  for (const c of likely) {
    addEvidence(state, {
      kind: "possible_root_cause",
      statement: c,
      provenance: "validated-report",
      success: true,
      refs: state.evidence.filter((e) => e.kind === "observed_fact").slice(-5).map((e) => e.id)
    });
  }
  for (const r of report.recommendedRemediation) {
    addEvidence(state, {
      kind: "recommended_remediation",
      statement: r,
      provenance: "validated-report",
      success: true
    });
  }
  // Return post-discrimination buckets so phase flip does not discard demoted LIKELY causes
  return {
    ...report,
    confirmedCauses: confirmed,
    likelyCauses: likely
  };
}

function plannedSpanName(modelLabel: string, forceOffline: boolean): string {
  return forceOffline || /echo/i.test(modelLabel) ? "logpulse.planner.offline" : "logpulse.planner.llm";
}

type TelemetryResumeLink = {
  investigationId: string;
  sessionId: string;
  at: string;
  /** Present only when captured from a live OTel span — never fabricated. */
  traceId?: string;
  spanId?: string;
};

async function loadTelemetryLink(dir: string): Promise<TelemetryResumeLink | undefined> {
  try {
    return JSON.parse(await readFile(`${dir}/telemetry-context.json`, "utf8")) as TelemetryResumeLink;
  } catch {
    return undefined;
  }
}

async function saveTelemetryLink(dir: string, link: TelemetryResumeLink): Promise<void> {
  try {
    await writeFile(`${dir}/telemetry-context.json`, JSON.stringify(link, null, 2));
  } catch {
    /* non-fatal */
  }
}

function persistSessionContext(dir: string, investigationId: string): Promise<void> {
  const otel = captureActiveSpanLink();
  return saveTelemetryLink(dir, {
    investigationId,
    sessionId: investigationId,
    at: new Date().toISOString(),
    ...(otel || {})
  });
}

export async function runAdaptiveInvestigation(opts: AdaptiveRunOptions): Promise<AdaptiveRunResult> {
  await ensureToolJournal();
  await initTracing();

  const competition = isCompetitionMode();
  const requireLiveModel = opts.requireLiveModel ?? competition;
  const forceOfflinePlanner = opts.forceOfflinePlanner === true;
  if (forceOfflinePlanner && requireLiveModel) {
    throw new Error("forceOfflinePlanner is incompatible with requireLiveModel/competition mode");
  }

  const resolved = resolveProviders();
  if (requireLiveModel && resolved.mode !== "live-model") {
    throw new Error(
      `Live model required (competition=${competition}) but provider resolved to ${resolved.mode}/${resolved.source}`
    );
  }

  const checkpointDir =
    opts.resumeDir ||
    opts.checkpointDir ||
    `private/v2-checkpoints/${opts.investigationId || randomUUID().slice(0, 8)}`;

  let resumeLink: { traceId: string; spanId: string } | undefined;
  let provisionalId = opts.investigationId;
  if (opts.resumeDir) {
    const link = await loadTelemetryLink(opts.resumeDir);
    // Span links only when prior process recorded valid OTel IDs (session.id continuity is via investigationId).
    if (isValidOtelTraceId(link?.traceId) && isValidOtelSpanId(link?.spanId)) {
      resumeLink = { traceId: link!.traceId!, spanId: link!.spanId! };
    }
    provisionalId = link?.investigationId || link?.sessionId || provisionalId;
  }

  // Load or create state to know the durable investigation identity before opening the AGENT span.
  let state: InvestigationState;
  /** Durable pre-resume snapshot for honest recovery telemetry (D4). */
  let resumeRecovery:
    | {
        priorPhase: string;
        priorInterrupted: boolean;
        interruptSource: "controlled_interrupt" | "abrupt_process_exit" | "resume";
        pendingTools: number;
        modelCalls: number;
      }
    | undefined;
  if (opts.resumeDir) {
    const loaded = await loadState(opts.resumeDir);
    if (!loaded) throw new Error(`checkpoint not found: ${opts.resumeDir}`);
    const interruptSource = classifyResumeInterruptSource(loaded);
    const priorInterrupted =
      interruptSource === "controlled_interrupt" ||
      Boolean(loaded.interrupted || loaded.phase === "interrupted" || loaded.interruptReason);
    resumeRecovery = {
      priorPhase: loaded.phase,
      priorInterrupted,
      interruptSource,
      pendingTools: Array.isArray(loaded.pendingTools) ? loaded.pendingTools.length : 0,
      modelCalls: Number(loaded.budget?.modelCalls || 0)
    };
    state = loaded;
    state.interrupted = false;
    state.interruptReason = undefined;
    // Preserve lastInterruptSource for subsequent resumes / audits; do not erase provenance.
    if (state.phase === "interrupted") state.phase = "planning";
    // Restore cumulative provider budget across process restart (do not reset consumption).
    hydrateProviderLedgerFromCheckpoint(checkpointDir);
  } else {
    state = createInitialState({
      investigationId: provisionalId,
      userObjective: opts.objective,
      site: opts.site,
      envMode: opts.envMode,
      logText: opts.logText,
      logPath: opts.logPath,
      categoryHint: opts.categoryHint,
      maxModelCalls: opts.maxModelCalls,
      maxToolCalls: opts.maxToolCalls,
      maxWallMs: opts.maxWallMs
    });
    // Quarantine untrusted log instructions before any hypothesis seeding / bootstrap.
    // Uses cleaned incidentScope.logText thereafter; preserves security evidence.
    applyLogQuarantineToState(state);

    const obj = `${opts.objective} ${state.incidentScope.logText || ""} ${opts.categoryHint || ""}`;
    if (opts.seedFinanceHypothesis || /finance|LMRECIRSS|FP-210023|recon|month-end/i.test(obj)) {
      state.hypotheses.push({
        id: "h-finance",
        text: "Financial reconciliation failure (LMRECIRSS / FP-210023)",
        status: "candidate",
        evidenceIds: []
      });
    }
  }

  state.modelMeta.provider = resolved.providers[0]?.id || resolved.mode;
  state.modelMeta.model = resolved.model;
  state.modelMeta.source = resolved.source;

  if (opts.deny) applyDenial(state, "explicit deny");
  if (opts.cancel) applyCancellation(state, "explicit cancel");

  // Durable checkpoint as early as possible so process kill mid-bootstrap remains recoverable.
  if (!opts.resumeDir) {
    await mkdir(checkpointDir, { recursive: true });
    await saveState(checkpointDir, state);
    persistProviderLedgerToCheckpoint(checkpointDir);
    await persistSessionContext(checkpointDir, state.investigationId);
  }

  // Live org exclusivity at investigation boundary (resume included). Not per-request / not in planner|gateway.
  const requireLiveFlight =
    requireLiveModel && !forceOfflinePlanner && process.env.LP_MOCK !== "1" && resolved.mode === "live-model";
  const flight = beginLiveSingleFlight({
    investigationId: state.investigationId,
    requireLive: requireLiveFlight
  });

  try {
  return await withInvestigationSpan(
    state.investigationId,
    {
      objective: opts.objective,
      resume: Boolean(opts.resumeDir),
      site: state.incidentScope.site,
      envMode: state.incidentScope.envMode
    },
    async () => {
      const steps: AdaptiveRunResult["steps"] = [];
      let replanningEvents = 0;
      let interruptHook: InterruptHook | undefined;
      const interruptAfter = opts.interruptAfterSteps ?? Number.POSITIVE_INFINITY;
      let usedLiveModel = false;
      let interrupted = false;
      const terminal = new Set(["completed", "abstained", "failed", "denied", "cancelled", "interrupted"]);
      let lastFlightRenewMs = Date.now();

  // D4: recovery-side record from durable checkpoint only — never invent pre-crash span ends.
  if (opts.resumeDir && resumeRecovery) {
    await spanOp(
      "logpulse.recovery",
      {
        kind: "CHAIN",
        sessionId: state.investigationId,
        investigationId: state.investigationId,
        input: {
          resume: true,
          priorPhase: resumeRecovery.priorPhase,
          interruptSource: resumeRecovery.interruptSource
        },
        attributes: {
          "logpulse.resume": true,
          "logpulse.interrupted": resumeRecovery.priorInterrupted || resumeRecovery.interruptSource === "abrupt_process_exit",
          "logpulse.interrupt_source": resumeRecovery.interruptSource,
          "logpulse.recovery.prior_phase": resumeRecovery.priorPhase,
          "logpulse.recovery.pending_tools": resumeRecovery.pendingTools,
          "logpulse.recovery.model_calls": resumeRecovery.modelCalls
        }
      },
      async () => ({ ok: true, ...resumeRecovery }),
      (out) => ({ outcome: "success", output: out })
    );
  }

  // Stage: initial planning (before first plan)
  {
    const hook = maybeInterrupt("initial_planning", opts, state, checkpointDir, steps);
    if (hook) {
      interrupted = true;
      interruptHook = hook;
      await recordControlledInterruptSpan(state, hook);
      await saveState(checkpointDir, state);
      await persistSessionContext(checkpointDir, state.investigationId);
      return {
        state,
        checkpointDir,
        interrupted,
        interruptHook,
        usedLiveModel,
        modelLabel: resolved.model,
        providerSource: resolved.source,
        steps,
        replanningEvents,
        pid: process.pid
      };
    }
  }

  // V4 evidence-first bootstrap: batch safe independent probes before the first model call.
  // Skip when security quarantine already denied the investigation (no trustworthy residue).
  if (
    !opts.resumeDir &&
    state.phase !== "denied" &&
    state.phase !== "cancelled" &&
    state.completedTools.length === 0 &&
    (state.incidentScope.logText || state.incidentScope.logPath)
  ) {
    await spanOp(
      "logpulse.evidence_bootstrap",
      {
        kind: "CHAIN",
        sessionId: state.investigationId,
        investigationId: state.investigationId,
        input: { hasLogPath: Boolean(state.incidentScope.logPath), hasLogText: Boolean(state.incidentScope.logText) }
      },
      async () => {
        const boot = await collectInitialEvidenceBatch(state, (toolName, result) => {
          applyToolToState(state, toolName, result);
        });
        for (const b of boot.filter((x) => !x.skipped)) {
          steps.push({
            step: state.step,
            action: "bootstrap_tool",
            detail: `${b.toolName}: ${b.summary}`,
            stage: "after_hypotheses_persisted"
          });
          await spanOp(
            `tool.${b.toolName}`,
            {
              kind: "TOOL",
              sessionId: state.investigationId,
              investigationId: state.investigationId,
              tool: { name: b.toolName, description: "bootstrap diagnostic", parameters: {} },
              input: { toolName: b.toolName, phase: "bootstrap" },
              parentName: "logpulse.evidence_bootstrap"
            },
            async () => ({ ok: b.ok, summary: b.summary }),
            (out) => ({ outcome: out && (out as { ok?: boolean }).ok === false ? "tool_failure" : "success", output: out })
          );
        }
        return { tools: boot.map((b) => b.toolName) };
      }
    );
    await spanOp(
      "logpulse.checkpoint_persist",
      {
        kind: "CHAIN",
        sessionId: state.investigationId,
        investigationId: state.investigationId,
        input: { checkpointDir, phase: "post-bootstrap" }
      },
      async () => {
        await saveState(checkpointDir, state);
        return { ok: true };
      }
    );
  }

  while (!terminal.has(state.phase)) {
    if (flight.owned && Date.now() - lastFlightRenewMs > 60_000) {
      renewLiveSingleFlightIfOwned(flight.holder, flight.fence);
      lastFlightRenewMs = Date.now();
    }
    if (state.phase === "awaiting_approval") {
      if (opts.autoApprove || process.env.LP_AUTO_APPROVE === "1") {
        state.approval = {
          ...state.approval,
          state: "approved",
          reason: "LP_AUTO_APPROVE on resume",
          at: new Date().toISOString()
        };
        state.phase = "planning";
      } else {
        steps.push({
          step: state.step,
          action: "awaiting_approval",
          detail: state.approval.operation || "pending",
          stage: "awaiting_approval"
        });
        await saveState(checkpointDir, state);
        break;
      }
    }
    const why = budgetExhausted(state);
    if (why && why !== "cancelled" && why !== "approval-denied-or-cancelled") {
      applyBudgetExhaustion(state);
      steps.push({ step: state.step, action: "budget", detail: state.abstainReason || why });
      break;
    }
    if (state.cancelled || state.approval.state === "denied" || state.approval.state === "cancelled") {
      state.phase = state.approval.state === "denied" ? "denied" : "cancelled";
      break;
    }

    if (state.step >= interruptAfter) {
      interrupted = true;
      state.interrupted = true;
      state.interruptReason = `interruptAfterSteps=${interruptAfter}`;
      state.lastInterruptSource = "controlled_interrupt";
      state.phase = "interrupted";
      steps.push({ step: state.step, action: "interrupt", detail: state.interruptReason });
      await saveState(checkpointDir, state);
      break;
    }

    // Persist before an in-flight model call so process kill mid-request remains recoverable.
    if (opts.interruptAtStage === "during_model_request") {
      state.phase = "planning";
      await saveState(checkpointDir, state);
      const marker =
        opts.modelRequestMarkerPath ||
        join(checkpointDir, "model-request-in-flight.json");
      await mkdir(dirname(marker), { recursive: true });
      await writeFile(
        marker,
        JSON.stringify(
          {
            stage: "during_model_request",
            investigationId: state.investigationId,
            pid: process.pid,
            at: new Date().toISOString(),
            model: resolved.model
          },
          null,
          2
        )
      );
      steps.push({
        step: state.step,
        action: "model_request_started",
        detail: `marker=${marker}`,
        stage: "during_model_request"
      });
    }

    if (opts.signal?.aborted || state.cancelled || terminal.has(state.phase)) {
      if (opts.signal?.aborted && !state.cancelled) applyCancellation(state, "parent AbortSignal");
      break;
    }

    const plannerKind = forceOfflinePlanner || /echo/i.test(resolved.model) ? "CHAIN" : "LLM";
    // Mutable bags: finish callback promotes actual usage/attempts into attrs before appendLocal/applyCloudAttributes (D1–D3).
    const llmBag: MutableLlmBag = {
      requestedModel: resolved.model,
      provider: resolved.source
      // attempts omitted at open — set only on finish (never stale 0 as "truth")
    };
    const spanAttrs: Record<string, unknown> = {
      "gen_ai.operation.name": plannerKind === "LLM" ? "chat" : "plan",
      "logpulse.force_offline": forceOfflinePlanner
    };
    const planned = await spanOp(
      plannedSpanName(resolved.model, forceOfflinePlanner),
      {
        kind: plannerKind,
        sessionId: state.investigationId,
        investigationId: state.investigationId,
        input: {
          action: "planNext",
          objective: state.userObjective,
          hypothesisCount: state.hypotheses.length,
          toolCount: state.completedTools.length
        },
        llm: llmBag,
        attributes: spanAttrs
      },
      async () =>
        planNext(state, resolved.providers[0], {
          requireLiveModel,
          forceOffline: forceOfflinePlanner,
          modelLabel: resolved.model,
          signal: opts.signal
        }),
      (out, err) => {
        if (err) {
          const msg = String((err as Error).message || err);
          const telem = (err as { plannerTelemetry?: Record<string, unknown> }).plannerTelemetry;
          let outcome:
            | "provider_rate_limited"
            | "provider_timeout"
            | "cancelled"
            | "invalid_model_output"
            | "error" = "error";
          if (/429|rate_limit|rpd|tpm|Circuit open/i.test(msg)) outcome = "provider_rate_limited";
          else if (/timeout|Deadline|AbortError|cancelled/i.test(msg)) outcome = "provider_timeout";
          else if (isAbortError(err)) outcome = "cancelled";
          else if (/completion_budget_truncation|reasoning_budget_exhaustion|empty content|truncated|malformed/i.test(msg)) {
            outcome = "invalid_model_output";
          }
          const attempts =
            typeof telem?.attempts === "number" ? (telem.attempts as number) : undefined;
          promotePlannerFinishTelemetry(llmBag, spanAttrs, {
            usedLiveModel: true,
            attempts: attempts ?? 1,
            finishReason: (telem?.finishReason as string | null | undefined) ?? null,
            transportOk: typeof telem?.transportOk === "boolean" ? (telem.transportOk as boolean) : false,
            executionOk: false,
            executionClass: (telem?.executionClass as string | undefined) || outcome,
            parseStatus: (telem?.parseStatus as string | undefined) || null,
            reasoningTokens:
              typeof telem?.reasoningTokens === "number" ? (telem.reasoningTokens as number) : null,
            visibleCompletionTokens:
              typeof telem?.visibleCompletionTokens === "number"
                ? (telem.visibleCompletionTokens as number)
                : null,
            outputTokensTotal:
              typeof telem?.outputTokens === "number" ? (telem.outputTokens as number) : null,
            inputTokens: typeof telem?.inputTokens === "number" ? (telem.inputTokens as number) : null,
            totalTokens: typeof telem?.totalTokens === "number" ? (telem.totalTokens as number) : null,
            providerReportedTotalTokens:
              typeof telem?.providerReportedTotalTokens === "number"
                ? (telem.providerReportedTotalTokens as number)
                : null,
            reasoningRelation: (telem?.reasoningRelation as string | undefined) || null,
            tokenAccounting: (telem?.tokenAccounting as string | undefined) || "unavailable",
            contentEmpty: Boolean(telem?.contentEmpty),
            contentTruncated: Boolean(telem?.contentTruncated)
          });
          return {
            outcome,
            error: msg,
            output: telem
              ? {
                  transportOk: telem.transportOk,
                  executionOk: false,
                  finishReason: telem.finishReason,
                  executionClass: telem.executionClass,
                  parseStatus: telem.parseStatus,
                  reasoningTokens: telem.reasoningTokens,
                  visibleCompletionTokens: telem.visibleCompletionTokens,
                  tokenAccounting: telem.tokenAccounting,
                  reasoningRelation: telem.reasoningRelation,
                  contentEmpty: telem.contentEmpty,
                  contentTruncated: telem.contentTruncated,
                  attempts: attempts ?? 1,
                  inputTokens: telem.inputTokens ?? null,
                  outputTokens: telem.outputTokens ?? null,
                  totalTokens: telem.totalTokens ?? null
                }
              : { transportOk: false, executionOk: false, attempts: attempts ?? 1 }
          };
        }
        const p = out as {
          usedLiveModel?: boolean;
          latencyMs?: number;
          modelMeta?: {
            routedModel?: string | null;
            routedProvider?: string | null;
            usage?: { inputTokens?: number; outputTokens?: number; promptTokens?: number; completionTokens?: number } | null;
            attempts?: number;
            finishReason?: string | null;
            transportOk?: boolean;
            executionOk?: boolean;
            executionClass?: string;
            parseStatus?: string;
            reasoningTokens?: number | null;
            visibleCompletionTokens?: number | null;
            tokenAccounting?: string;
            reasoningRelation?: string;
            totalTokens?: number | null;
            providerReportedTotalTokens?: number | null;
            contentEmpty?: boolean;
            contentTruncated?: boolean;
            reasoningEffortConfigured?: string | null;
            telemetry?: {
              totalTokens?: number | null;
              providerReportedTotalTokens?: number | null;
              reasoningRelation?: string;
            };
          };
          decision?: { action?: string };
        };
        const executionOk = p.usedLiveModel ? p.modelMeta?.executionOk !== false : true;
        const inputTokens =
          p.modelMeta?.usage?.inputTokens ?? p.modelMeta?.usage?.promptTokens ?? null;
        const outputTokensTotal =
          p.modelMeta?.usage?.outputTokens ?? p.modelMeta?.usage?.completionTokens ?? null;
        const tokenAccounting =
          p.modelMeta?.tokenAccounting ?? (p.usedLiveModel ? "unsplit" : "unavailable");
        const totalTokens =
          p.modelMeta?.totalTokens ??
          p.modelMeta?.telemetry?.totalTokens ??
          (typeof inputTokens === "number" && typeof outputTokensTotal === "number"
            ? inputTokens + outputTokensTotal
            : null);
        const providerReportedTotalTokens =
          p.modelMeta?.providerReportedTotalTokens ??
          p.modelMeta?.telemetry?.providerReportedTotalTokens ??
          null;
        const reasoningRelation =
          p.modelMeta?.reasoningRelation ?? p.modelMeta?.telemetry?.reasoningRelation ?? null;
        promotePlannerFinishTelemetry(llmBag, spanAttrs, {
          usedLiveModel: Boolean(p.usedLiveModel),
          actualModel: p.modelMeta?.routedModel || null,
          provider: p.modelMeta?.routedProvider || resolved.source,
          attempts: p.modelMeta?.attempts ?? (p.usedLiveModel ? 1 : 0),
          finishReason: p.usedLiveModel ? p.modelMeta?.finishReason ?? null : "offline_chain",
          transportOk: p.usedLiveModel ? p.modelMeta?.transportOk !== false : true,
          executionOk,
          executionClass: p.usedLiveModel
            ? p.modelMeta?.executionClass || (executionOk ? "planner_execution_ok" : "transport_ok_execution_failed")
            : "offline_chain",
          parseStatus: p.modelMeta?.parseStatus ?? (executionOk ? "ok" : null),
          reasoningTokens: p.modelMeta?.reasoningTokens ?? null,
          visibleCompletionTokens: p.modelMeta?.visibleCompletionTokens ?? null,
          outputTokensTotal,
          inputTokens,
          totalTokens,
          providerReportedTotalTokens,
          reasoningRelation,
          tokenAccounting,
          contentEmpty: p.modelMeta?.contentEmpty ?? false,
          contentTruncated: p.modelMeta?.contentTruncated ?? false
        });
        // Never report truncated/failed execution as successful planner span.
        return {
          outcome: executionOk ? "success" : "invalid_model_output",
          output: {
            action: p.decision?.action,
            usedLiveModel: p.usedLiveModel,
            latencyMs: p.latencyMs,
            requestedModel: resolved.model,
            actualModel: p.modelMeta?.routedModel || null,
            provider: p.modelMeta?.routedProvider || resolved.source,
            attempts: p.modelMeta?.attempts ?? (p.usedLiveModel ? 1 : 0),
            finishReason: p.usedLiveModel ? p.modelMeta?.finishReason ?? null : "offline_chain",
            transportOk: p.usedLiveModel ? p.modelMeta?.transportOk !== false : true,
            executionOk,
            executionClass: p.usedLiveModel
              ? p.modelMeta?.executionClass || (executionOk ? "planner_execution_ok" : "transport_ok_execution_failed")
              : "offline_chain",
            parseStatus: p.modelMeta?.parseStatus ?? (executionOk ? "ok" : null),
            reasoningTokens: p.modelMeta?.reasoningTokens ?? null,
            visibleCompletionTokens: p.modelMeta?.visibleCompletionTokens ?? null,
            tokenAccounting,
            reasoningRelation,
            contentEmpty: p.modelMeta?.contentEmpty ?? false,
            contentTruncated: p.modelMeta?.contentTruncated ?? false,
            reasoningEffortConfigured: p.modelMeta?.reasoningEffortConfigured ?? null,
            inputTokens,
            // Honest output field: provider total when known; visible kept separate (no double-count).
            outputTokens: outputTokensTotal,
            totalTokens
          }
        };
      }
    );

    // Late responses must not mutate a completed/cancelled investigation.
    if (state.cancelled || terminal.has(state.phase) || opts.signal?.aborted) {
      steps.push({
        step: state.step,
        action: "drop_late_planner_result",
        detail: `phase=${state.phase} cancelled=${state.cancelled} aborted=${Boolean(opts.signal?.aborted)}`,
        stage: state.phase
      });
      break;
    }

    usedLiveModel = usedLiveModel || planned.usedLiveModel;
    state.budget.modelCalls += planned.usedLiveModel ? 1 : 0;
    const usageRec =
      planned.modelMeta?.usage && typeof planned.modelMeta.usage === "object"
        ? (planned.modelMeta.usage as Record<string, number>)
        : undefined;
    state.modelMeta.calls.push({
      at: new Date().toISOString(),
      latencyMs: planned.latencyMs,
      usage: usageRec
    });

    // If the process was not killed mid-request, treat completed call as missed interrupt for this stage.
    if (opts.interruptAtStage === "during_model_request") {
      const hook = maybeInterrupt("during_model_request", opts, state, checkpointDir, steps);
      if (hook) {
        // Soft interrupt after call completed — harness should prefer external kill while marker is hot.
        interrupted = true;
        interruptHook = { ...hook, fired: true };
        await recordControlledInterruptSpan(state, interruptHook);
        await saveState(checkpointDir, state);
        break;
      }
    }

    let decision = applyCapabilityGate(state, planned.decision).decision;
    // Minimum evidence gate: live/offline planners may not abstain/complete before ingest+signatures
    // when incident log text is available. Does not invent diagnoses.
    decision = enforceMinimumEvidence(state, decision);

    // Natural approval path: once finance evidence exists, probe a side-effect tool so the gate
    // emits request_approval (same gate as production — not an injected wait phase).
    if (opts.seedSideEffectApprovalProbe && decision.action !== "request_approval") {
      const financeBlob = [
        state.incidentScope.logText || "",
        state.incidentScope.logPath || "",
        ...state.evidence.map((e) => e.statement),
        ...state.completedTools.map((t) => `${t.summary} ${JSON.stringify(t.payload || {})}`)
      ].join("\n");
      const financeEvidence = /FINANCE_BRIDGE|FP-210023|LMRECIRSS|POLICY_FINANCE|GL_UNBALANCED|finance/i.test(
        financeBlob
      );
      const ingested = state.completedTools.some((t) => t.name === "ingest_site_logs");
      const alreadyProbed = state.completedTools.some((t) => t.name === "verify_mail_dispatch");
      const approvalPending = state.approval.state === "waiting" || state.phase === "awaiting_approval";
      if (ingested && financeEvidence && !alreadyProbed && !approvalPending) {
        decision = {
          action: "call_tool",
          rationale: "Side-effect probe after finance evidence (dryRun=false → gate approval)",
          toolName: "verify_mail_dispatch",
          toolArgs: { dryRun: false, investigationId: state.investigationId }
        };
      }
    }

    const gated = applyCapabilityGate(state, decision);
    decision = gated.decision;
    if (!gated.ok && decision.action === "request_approval") {
      steps.push({
        step: state.step,
        action: "capability_gate",
        detail: gated.reason,
        stage: "awaiting_approval"
      });
    }

    replanningEvents += applyDecisionMutations(state, decision);
    steps.push({
      step: state.step,
      action: decision.action,
      detail: gated.ok
        ? `${decision.rationale}${decision.toolName ? ` tool=${decision.toolName}` : ""}`
        : `GATE: ${gated.reason} → ${decision.action}${decision.toolName ? `:${decision.toolName}` : ""}`,
      stage: state.phase
    });

    if (
      decision.action === "add_hypothesis" &&
      state.hypotheses.length > 0 &&
      opts.interruptAtStage === "after_hypotheses_persisted"
    ) {
      const hook = maybeInterrupt("after_hypotheses_persisted", opts, state, checkpointDir, steps);
      if (hook) {
        interrupted = true;
        interruptHook = hook;
        await recordControlledInterruptSpan(state, hook);
        await saveState(checkpointDir, state);
        break;
      }
    }

    if (decision.action === "call_tool" && decision.toolName) {
      const batch = (decision.toolNames?.length ? decision.toolNames : [decision.toolName]).slice(0, 5);
      state.phase = "tooling";
      state.pendingTools.push(...batch.filter((t) => !state.pendingTools.includes(t)));
      await saveState(checkpointDir, state);

      {
        const hook = maybeInterrupt("during_tool_execution", opts, state, checkpointDir, steps);
        if (hook) {
          interrupted = true;
          interruptHook = hook;
          await recordControlledInterruptSpan(state, hook);
          await saveState(checkpointDir, state);
          break;
        }
      }

      let stopBatch = false;
      for (const toolName of batch) {
        const red = isRedundantToolCall(state, toolName, decision.toolArgs || {});
        if (red.redundant) {
          steps.push({
            step: state.step,
            action: "skip_redundant_tool",
            detail: `${toolName}: ${red.reason}`,
            stage: "during_tool_execution"
          });
          continue;
        }
        const gatedTool = applyCapabilityGate(state, {
          action: "call_tool",
          rationale: decision.rationale,
          toolName,
          toolArgs: decision.toolArgs || {}
        });
        // Denied / redirected-away from call_tool → stop batch and adopt gate decision.
        if (!gatedTool.ok && gatedTool.decision.action !== "call_tool") {
          decision.action = gatedTool.decision.action;
          Object.assign(decision, gatedTool.decision);
          stopBatch = true;
          break;
        }
        // Execute ONLY the authorized tool identity (redirected replacements included).
        // Never dispatch the pre-gate batch toolName after a redirect (C2 / DEF-F).
        const authorizedTool = gatedTool.decision.toolName;
        if (!authorizedTool || gatedTool.decision.action !== "call_tool") {
          steps.push({
            step: state.step,
            action: "capability_gate_block",
            detail: `denied ${toolName}: missing authorized tool after gate`,
            stage: "during_tool_execution"
          });
          stopBatch = true;
          break;
        }
        if (!gatedTool.ok && authorizedTool !== toolName) {
          steps.push({
            step: state.step,
            action: "capability_gate_redirect",
            detail: `${toolName} → ${authorizedTool}: ${gatedTool.reason || "redirected"}`,
            stage: "during_tool_execution"
          });
        }
        const toolArgs = (gatedTool.decision.toolArgs || {}) as Record<string, unknown>;
        const result = await spanOp(
          `tool.${authorizedTool}`,
          {
            kind: authorizedTool.startsWith("repo_") ? "RETRIEVER" : "TOOL",
            sessionId: state.investigationId,
            investigationId: state.investigationId,
            tool: {
              name: authorizedTool,
              description: authorizedTool.startsWith("repo_")
                ? "read-only repository investigation"
                : "diagnostic probe",
              parameters: Object.fromEntries(
                Object.entries(toolArgs).filter(([k]) => !/logText|stackText|source/i.test(k))
              )
            },
            input: {
              toolName: authorizedTool,
              requestedToolName: toolName,
              gateOk: gatedTool.ok,
              argsKeys: Object.keys(toolArgs)
            },
            attributes: { "gen_ai.operation.name": "execute_tool" }
          },
          async () => {
            if (opts.signal?.aborted || state.cancelled || terminal.has(state.phase)) {
              throw new Error("AbortError: tool execution cancelled — investigation already terminal");
            }
            return executeDiagnosticTool(authorizedTool, toolArgs, state);
          },
          (out, err) =>
            err
              ? {
                  outcome: isAbortError(err) ? "cancelled" : "tool_failure",
                  error: (err as Error).message
                }
              : {
                  outcome: classifyToolPayload(out),
                  output: {
                    ok: (out as { ok?: boolean })?.ok,
                    summary: (out as { summary?: string })?.summary
                  }
                }
        );

        if (state.cancelled || terminal.has(state.phase) || opts.signal?.aborted) {
          steps.push({
            step: state.step,
            action: "drop_late_tool_result",
            detail: `tool=${authorizedTool} phase=${state.phase}`,
            stage: state.phase
          });
          stopBatch = true;
          break;
        }

        if (toolName === batch[0]) {
          const hook = maybeInterrupt("after_tool_before_durable_record", opts, state, checkpointDir, steps);
          if (hook) {
            interrupted = true;
            interruptHook = hook;
            await recordControlledInterruptSpan(state, hook);
            state.pendingTools = [...state.pendingTools];
            await saveState(checkpointDir, state);
            stopBatch = true;
            break;
          }
        }

        applyToolToState(state, authorizedTool, result);
        steps.push({
          step: state.step,
          action: "tool_result",
          detail: `${authorizedTool}: ${result.summary}`,
          stage: "during_tool_execution"
        });
        if (state.phase === "denied") {
          stopBatch = true;
          break;
        }
      }
      if (interrupted || stopBatch && state.phase === "interrupted") break;

      if (state.phase !== "denied" && state.phase !== "interrupted") {
        state.phase = state.rejectedHypotheses.length ? "replanning" : "planning";
      }
      if (state.phase === "replanning") {
        const hook = maybeInterrupt("during_reject_replan", opts, state, checkpointDir, steps);
        if (hook) {
          interrupted = true;
          interruptHook = hook;
          await recordControlledInterruptSpan(state, hook);
          await saveState(checkpointDir, state);
          break;
        }
      }
    } else if (decision.action === "request_approval") {
      if (opts.autoApprove || process.env.LP_AUTO_APPROVE === "1") {
        state.approval = {
          state: "approved",
          operation: decision.toolName,
          reason: "LP_AUTO_APPROVE",
          at: new Date().toISOString()
        };
        state.phase = "planning";
      } else {
        state.approval = {
          state: "waiting",
          operation: decision.toolName,
          reason: decision.rationale,
          at: new Date().toISOString()
        };
        state.phase = "awaiting_approval";
        steps.push({ step: state.step, action: "awaiting_approval", detail: decision.toolName || "", stage: "awaiting_approval" });
        const hook = maybeInterrupt("awaiting_approval", opts, state, checkpointDir, steps);
        if (hook) {
          interrupted = true;
          interruptHook = hook;
          await recordControlledInterruptSpan(state, hook);
        }
        await saveState(checkpointDir, state);
        break;
      }
    } else if (decision.action === "complete") {
      let proposed =
        decision.conclusions?.length ?
          decision.conclusions
        : state.hypotheses.filter((h) => h.status === "supported").map((h) => h.text);
      // DEF-BIND: prefer supported hypotheses that already carry exception localization.
      if (!proposed.length) {
        const localized = state.hypotheses
          .filter((h) => h.status === "supported" || h.status === "candidate")
          .map((h) => h.text)
          .filter((t) =>
            /\b[A-Z][\w$]*(?:Exception|Error)\b/.test(t) && /\.(?:java|kt):\d+/.test(t)
          );
        if (localized.length) proposed = localized.slice(0, 2);
      }
      // Preserve planner mechanism text when structured conclusions[] are absent.
      // Rationale alone is NOT independently verified — gate must still discriminate.
      // Never leave proposed empty such that latency detectors invent unrelated canned RCA.
      if (!proposed.length && decision.rationale?.trim()) {
        const rationale = decision.rationale.trim().slice(0, 400);
        if (
          /Exception|Error|TLS|SSL|handshake|NPE|leak|timeout configuration|scheduler|cron|Settlement|mechanism|root cause/i.test(
            rationale
          )
        ) {
          proposed = [rationale];
        }
      }
      // When proposed conclusions are weaker/generic than a refined localized hyp, promote the stronger one.
      {
        const refined = refineApplicationExceptionHypothesis(state);
        if (refined.refined) {
          const weak =
            !proposed.length ||
            proposed.every(
              (c) =>
                /Unhandled Java exception|request path/i.test(c) ||
                (!/\.(?:java|kt):\d+/.test(c) && /Exception|Error/i.test(refined.text))
            );
          if (weak && /\.(?:java|kt):\d+/.test(refined.text)) {
            proposed = [refined.text, ...proposed.filter((c) => c !== refined.text)].slice(0, 3);
          }
        }
      }
      const gate = gateDiagnosticCompletion(state, proposed);
      if (!gate.ok) {
        // Missing checks or unresolved competition → continue / abstain (do not fake complete)
        decision = gate.redirect;
        replanningEvents += applyDecisionMutations(state, decision);
        steps.push({
          step: state.step,
          action: decision.action,
          detail: decision.rationale,
          stage: "after_hypotheses_persisted"
        });
        if (decision.action === "call_tool" && decision.toolName) {
          state.phase = "planning";
          const toolName = decision.toolName;
          const toolArgs = decision.toolArgs || {};
          const result = await executeDiagnosticTool(toolName, toolArgs, state);
          applyToolToState(state, toolName, result);
          steps.push({
            step: state.step,
            action: "call_tool",
            detail: `${toolName}: ${result.summary}`,
            stage: "after_tool_result"
          });
        } else if (decision.action === "abstain") {
          state.phase = "abstained";
          state.abstainReason = decision.rationale;
          state.finalConclusions = [`Abstained: ${decision.rationale}`];
          state.missingInformation = decision.missingInformation || state.missingInformation;
        }
        await saveState(checkpointDir, state);
        if (decision.action === "abstain") break;
        continue;
      }
      for (const r of gate.reject || []) {
        if (state.hypotheses.some((h) => h.id === r.id && h.status !== "rejected")) {
          rejectHypothesis(state, r.id, r.reason);
          replanningEvents += 1;
        }
      }
      {
        const hook = maybeInterrupt("before_final_report", opts, state, checkpointDir, steps);
        if (hook) {
          interrupted = true;
          interruptHook = hook;
          await recordControlledInterruptSpan(state, hook);
          await saveState(checkpointDir, state);
          break;
        }
      }
      // C4: separate final RCA synthesis from next-action — use durable state via compose tool.
      // Counts toward investigation tool/model budget; does not invent evidence.
      if (!state.completedTools.some((t) => t.name === "compose_investigation_report")) {
        if (state.budget.toolCalls < state.budget.maxToolCalls) {
          const synth = await executeDiagnosticTool("compose_investigation_report", {}, state);
          applyToolToState(state, "compose_investigation_report", synth);
          steps.push({
            step: state.step,
            action: "rca_synthesis",
            detail: `compose_investigation_report: ${synth.summary}`.slice(0, 240),
            stage: "before_final_report"
          });
        }
      }
      state.phase = "completed";
      // Temporary conclusions; structured report overwrites with validated kinds.
      // DEF-L5: never promote quarantined/injection-shaped conclusions into durable state.
      {
        const raw = gate.conclusions.length ? gate.conclusions : proposed;
        state.finalConclusions = filterConclusionsForDecisionContainment(raw).kept;
      }
    } else if (decision.action === "abstain") {
      state.phase = "abstained";
      state.abstainReason = decision.rationale;
      state.finalConclusions = [`Abstained: ${decision.rationale}`];
      state.missingInformation = decision.missingInformation || state.missingInformation;
    }

    await saveState(checkpointDir, state);
  }

  let report: StructuredReport | undefined;
  let incidentArtifactPath: string | undefined;
  if (state.phase === "completed" || state.phase === "abstained") {
    await spanOp(
      "logpulse.root_cause_verification",
      {
        kind: "CHAIN",
        sessionId: state.investigationId,
        investigationId: state.investigationId,
        input: { phase: state.phase, supportedHyps: state.hypotheses.filter((h) => h.status === "supported").length }
      },
      async () => {
        report = finalizeReport(state);
        if (state.phase === "completed" && !report.confirmedCauses.length && !report.likelyCauses.length) {
          state.phase = "abstained";
          state.abstainReason = state.abstainReason || "Insufficient evidence for supported cause";
        }
        return {
          confirmed: report.confirmedCauses.length,
          likely: report.likelyCauses.length,
          phase: state.phase
        };
      }
    );
    await spanOp(
      "logpulse.incident_artifact",
      {
        kind: "CHAIN",
        sessionId: state.investigationId,
        investigationId: state.investigationId,
        input: { phase: state.phase }
      },
      async () => {
        const artifact = buildIncidentResolutionArtifact(state, report!, {
          modelRequested: resolved.model,
          modelActual: null,
          providerSource: resolved.source
        });
        incidentArtifactPath = await persistIncidentArtifact(checkpointDir, artifact);
        return {
          path: incidentArtifactPath,
          verified: artifact.verifiedOrLikelyRootCause.verified.length,
          likely: artifact.verifiedOrLikelyRootCause.likely.length
        };
      }
    );
  }

  await spanOp(
    "logpulse.checkpoint_persist",
    {
      kind: "CHAIN",
      sessionId: state.investigationId,
      investigationId: state.investigationId,
      input: { checkpointDir, phase: state.phase, interrupted }
    },
    async () => {
      await saveState(checkpointDir, state);
      await persistSessionContext(checkpointDir, state.investigationId);
      return { ok: true };
    }
  );

  return {
    state,
    checkpointDir,
    interrupted,
    interruptHook,
    usedLiveModel: usedLiveModel || state.budget.modelCalls > 0,
    modelLabel: resolved.model,
    providerSource: resolved.source,
    steps,
    report,
    incidentArtifactPath,
    replanningEvents,
    pid: process.pid
  };
    },
    { resumeLink, userObjective: opts.objective }
  );
  } finally {
    if (flight.owned) endLiveSingleFlight(flight.holder, flight.fence);
  }
}
