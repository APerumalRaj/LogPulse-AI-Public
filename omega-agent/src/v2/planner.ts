import type { ModelProvider, ModelRequest, ModelUsage } from "@future-agi/omega-core";
import {
  isCircuitOpen,
  loadCircuitsFromDisk,
  recordProviderFailure,
  recordProviderSuccess,
  parseRetryAfterMs
} from "../v4/provider-circuit.ts";
import { timeoutSignal } from "../v4/bounded-exec.ts";
import { loadProviderLedger, recordProviderRequest } from "../v4/provider-request-ledger.ts";
import {
  classifyGatewayOutcomeUnknown,
  unknownOutcomeAttemptId
} from "../v4/gateway-outcome.ts";
import { resolveQuotaProfile, estimateInputTokensFromText } from "../v4/quota-profiles.ts";
import {
  defaultQuotaScope,
  reconcileQuotaUsage,
  releaseReservation,
  reserveQuotaCapacity,
  rollingTokenBurnRatio
} from "../v4/quota-governor.ts";
import { buildSanitizedRateLimitMeta } from "../v4/rate-limit-sanitize.ts";
import {
  detectAggressiveTimeoutConfig,
  detectSourceLeakSignal,
  detectSqlContention,
  detectJdbcUnavailable,
  detectDominantAppTimeout,
  detectDominantJavaException,
  leakIsActionable,
  pendingLeakLocalizationPath,
  gateDiagnosticCompletion
} from "../v4/causal-discrimination.ts";
import { isOfflineQuarantineEnforced } from "../v4/offline-quarantine.ts";
import { refineApplicationExceptionHypothesis } from "../v4/exception-localization.ts";
import {
  buildPlannerTelemetry,
  circuitClassForPlannerExecution,
  classifyPlannerExecution,
  extractFinishReason,
  extractReasoningTokens,
  isTruncationClass,
  looksLikeTruncatedJson,
  type PlannerExecutionTelemetry,
  type PlannerParseStatus
} from "../v4/planner-execution.ts";
import { spanOp } from "../trace.ts";
import type { InvestigationState, PlanDecision } from "./investigation-state.ts";
import { ALLOWED_TOOLS, PLAN_ACTIONS_LIST } from "./planner-constants.ts";
import {
  assertActionSpecificFields,
  buildCompactDigest,
  COMPACT_PLAN_WIRE_SCHEMA,
  COMPACT_PLANNER_INSTRUCTIONS,
  normalizeCompactToPlanDecision,
  WHY_MAX_CHARS
} from "./planner-compact.ts";

export { ALLOWED_TOOLS } from "./planner-constants.ts";
export {
  buildCompactDigest,
  COMPACT_PLAN_WIRE_SCHEMA,
  COMPACT_PLANNER_INSTRUCTIONS,
  WHY_MAX_CHARS
} from "./planner-compact.ts";

const PLAN_ACTIONS = PLAN_ACTIONS_LIST;

/** Canonical schema (code-side validation). */
export const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["action", "rationale"],
  properties: {
    action: { type: "string", enum: [...PLAN_ACTIONS] },
    rationale: { type: "string" },
    toolName: { type: "string" },
    toolNames: { type: "array", items: { type: "string" } },
    toolArgs: { type: "object" },
    hypothesisId: { type: "string" },
    hypothesisText: { type: "string" },
    rejectReason: { type: "string" },
    missingInformation: { type: "array", items: { type: "string" } },
    conclusions: { type: "array", items: { type: "string" } },
    evidenceIds: { type: "array", items: { type: "string" } }
  }
} as const;

/**
 * C2 wire schema — compact next-action; additionalProperties false.
 * Legacy alias PLAN_WIRE_SCHEMA points at compact schema.
 */
export const PLAN_WIRE_SCHEMA: Record<string, unknown> = COMPACT_PLAN_WIRE_SCHEMA;

/** Max live attempts: 1 primary + at most 1 bounded truncation retry with config change. */
const MAX_PLANNER_ATTEMPTS = 2;

export type PlannerModelMeta = {
  providerId?: string;
  modelLabel?: string;
  routedProvider?: string | null;
  routedModel?: string | null;
  usage?: ModelUsage | null;
  attempts: number;
  normalizedFrom?: string | null;
  /** Actual upstream finish_reason — never hardcoded "stop". */
  finishReason?: string | null;
  transportOk?: boolean;
  executionOk?: boolean;
  executionClass?: string;
  parseStatus?: PlannerParseStatus;
  reasoningTokens?: number | null;
  visibleCompletionTokens?: number | null;
  tokenAccounting?: string;
  contentEmpty?: boolean;
  contentTruncated?: boolean;
  reasoningEffortConfigured?: string | null;
  reasoningEffortHonored?: boolean | null;
  omittedEvidenceIds?: string[];
  telemetry?: PlannerExecutionTelemetry;
};

export type PlannerResult = {
  decision: PlanDecision;
  raw: string;
  latencyMs: number;
  usedLiveModel: boolean;
  modelMeta?: PlannerModelMeta;
};

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && "text" in part ? String((part as { text: string }).text) : ""
      )
      .join("\n");
  }
  if (content && typeof content === "object") {
    const o = content as Record<string, unknown>;
    if (typeof o.text === "string") return o.text;
    if (typeof o.content === "string") return o.content;
  }
  return String(content ?? "");
}

function routingFromGatewayEvidence(evidence: unknown): {
  routedProvider: string | null;
  routedModel: string | null;
} {
  if (!evidence || typeof evidence !== "object") return { routedProvider: null, routedModel: null };
  const e = evidence as Record<string, unknown>;
  const headers = (e.headers || e.responseHeaders || e.chatHeaders || {}) as Record<string, unknown>;
  const provider =
    (typeof headers["x-agentcc-provider"] === "string" && headers["x-agentcc-provider"]) ||
    (typeof e.provider === "string" && e.provider) ||
    null;
  const model =
    (typeof headers["x-agentcc-model-used"] === "string" && headers["x-agentcc-model-used"]) ||
    (typeof e.modelUsed === "string" && e.modelUsed) ||
    (typeof e.model === "string" && e.model) ||
    null;
  return { routedProvider: provider, routedModel: model };
}

function resolvePlannerReasoningEffort(): string | null {
  const raw = (process.env.LP_PLANNER_REASONING_EFFORT || "low").trim().toLowerCase();
  if (!raw || raw === "off" || raw === "none" || raw === "disable") return null;
  return raw;
}

async function askPlannerModel(
  model: ModelProvider,
  id: string,
  instructions: string,
  prompt: string,
  signal: AbortSignal,
  responseFormat: { name: string; schema: Record<string, unknown> },
  maxOutputTokens?: number,
  reasoningEffort?: string | null
): Promise<{
  text: string;
  usage: ModelUsage | null;
  gatewayEvidence: unknown;
  rawResponse: unknown;
  reasoningEffortConfigured: string | null;
  reasoningEffortHonored: boolean | null;
}> {
  const effort = reasoningEffort === undefined ? resolvePlannerReasoningEffort() : reasoningEffort;
  const requestBase: ModelRequest = {
    agent: { id, name: id, instructions, model: model.id },
    messages: [
      { role: "system", content: instructions },
      { role: "user", content: prompt }
    ],
    tools: [],
    modalities: ["text"],
    responseFormat: { type: "json_schema", name: responseFormat.name, schema: responseFormat.schema },
    maxOutputTokens: maxOutputTokens && maxOutputTokens > 0 ? maxOutputTokens : undefined,
    signal
  };
  let response;
  let reasoningEffortHonored: boolean | null = null;
  if (effort) {
    try {
      response = await model.generate({ ...requestBase, reasoningEffort: effort } as ModelRequest);
      reasoningEffortHonored = true;
    } catch (err) {
      // Never replay after gateway outcome unknown (SDK replaySafe=false / no-retry).
      if (classifyGatewayOutcomeUnknown(err).isOutcomeUnknown) throw err;
      const msg = String((err as Error).message || err);
      // C1: unsupported parameter → strip and retry once; do not claim honor.
      if (/reasoning|effort|unsupported|400|unknown.?field|unrecognized/i.test(msg)) {
        response = await model.generate(requestBase);
        reasoningEffortHonored = false;
      } else {
        throw err;
      }
    }
  } else {
    response = await model.generate(requestBase);
    reasoningEffortHonored = null;
  }
  return {
    text: extractTextContent(response.content),
    usage: response.usage || null,
    gatewayEvidence: response.gatewayEvidence || null,
    rawResponse: response.raw || null,
    reasoningEffortConfigured: effort,
    reasoningEffortHonored
  };
}

/** Strip markdown fences and extract the first JSON value. */
export function extractJsonText(raw: string): string {
  let s = String(raw || "").trim();
  if (!s) return s;
  const fence = s.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  if (/^[\[{]/.test(s)) return s;
  const obj = s.match(/\{[\s\S]*\}/);
  if (obj) return obj[0];
  const arr = s.match(/\[[\s\S]*\]/);
  if (arr) return arr[0];
  return s;
}

export function parsePlannerJson(raw: string): unknown {
  const text = extractJsonText(raw);
  if (!text) throw new Error("Planner returned empty content");
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Planner JSON parse failed: ${(err as Error).message}`);
  }
}

/**
 * Normalize provider-specific shapes into the canonical PlanDecision object
 * without inventing a new investigation choice. Only rewrites unambiguous aliases.
 */
export function normalizePlannerObject(raw: unknown): {
  value: Record<string, unknown>;
  normalizedFrom: string | null;
} {
  if (raw == null) throw new Error("Planner returned null/undefined");
  let value: unknown = raw;
  let normalizedFrom: string | null = null;

  // Single-element array wrapper
  if (Array.isArray(value)) {
    if (value.length === 1 && value[0] && typeof value[0] === "object") {
      value = value[0];
      normalizedFrom = "array-wrapper";
    } else {
      throw new Error("Planner returned a non-singleton array");
    }
  }
  if (!value || typeof value !== "object") throw new Error("Planner returned non-object");

  let o = { ...(value as Record<string, unknown>) };

  // Nested { plan: {...} } / { decision: {...} } / { PlanDecision: {...} }
  for (const wrapKey of ["plan", "decision", "PlanDecision", "result", "output"]) {
    const inner = o[wrapKey];
    if (inner && typeof inner === "object" && !Array.isArray(inner) && o.action == null) {
      o = { ...(inner as Record<string, unknown>) };
      normalizedFrom = normalizedFrom || `nested:${wrapKey}`;
      break;
    }
  }

  // Alias fields
  if (o.toolArgs == null && o.parameters && typeof o.parameters === "object") {
    o.toolArgs = o.parameters;
    normalizedFrom = normalizedFrom || "parameters→toolArgs";
  }
  if (o.toolArgs == null && o.args && typeof o.args === "object") {
    o.toolArgs = o.args;
    normalizedFrom = normalizedFrom || "args→toolArgs";
  }
  if (o.toolName == null && typeof o.tool === "string") {
    o.toolName = o.tool;
    normalizedFrom = normalizedFrom || "tool→toolName";
  }

  const actionRaw = o.action == null ? "" : String(o.action).trim();
  const toolNameRaw = o.toolName == null ? "" : String(o.toolName).trim();

  // Model put an allowed tool name in `action` (observed with Gateway auto / Gemini).
  // Rewrite only the verb/tool fields — do not invent rationale (retry if missing).
  if (actionRaw && (ALLOWED_TOOLS as readonly string[]).includes(actionRaw)) {
    o.toolName = toolNameRaw || actionRaw;
    o.action = "call_tool";
    normalizedFrom = normalizedFrom || "tool-name-as-action";
  } else if (!actionRaw && toolNameRaw && (ALLOWED_TOOLS as readonly string[]).includes(toolNameRaw)) {
    o.action = "call_tool";
    normalizedFrom = normalizedFrom || "toolName-implies-call_tool";
  } else if (actionRaw) {
    // Common aliases
    const aliases: Record<string, PlanDecision["action"]> = {
      tool: "call_tool",
      call: "call_tool",
      use_tool: "call_tool",
      run_tool: "call_tool",
      finish: "complete",
      done: "complete",
      stop: "complete",
      skip: "abstain",
      unknown: "abstain"
    };
    const lower = actionRaw.toLowerCase();
    if (aliases[lower]) {
      o.action = aliases[lower];
      normalizedFrom = normalizedFrom || `alias:${lower}`;
    } else {
      o.action = actionRaw;
    }
  }

  return { value: o, normalizedFrom };
}

export function validateDecision(raw: unknown): PlanDecision {
  const compact = normalizeCompactToPlanDecision(raw);
  const { value: o } = normalizePlannerObject(compact.value);
  const action = String(o.action || "").trim();
  const allowed = new Set<string>(PLAN_ACTIONS);
  if (!action) throw new Error("Invalid planner action: <empty>");
  if (!allowed.has(action)) throw new Error(`Invalid planner action: ${action}`);
  const rationale = String(o.rationale || o.why || "").trim();
  if (!rationale) throw new Error("Planner rationale/why is required");

  const toolNames = Array.isArray(o.toolNames)
    ? o.toolNames.map(String).filter(Boolean).slice(0, 3)
    : undefined;
  const decision: PlanDecision = {
    action: action as PlanDecision["action"],
    rationale: rationale.slice(0, WHY_MAX_CHARS),
    toolName: o.toolName ? String(o.toolName) : toolNames?.[0],
    toolNames,
    toolArgs: o.toolArgs && typeof o.toolArgs === "object" ? (o.toolArgs as Record<string, unknown>) : undefined,
    hypothesisId: o.hypothesisId ? String(o.hypothesisId) : undefined,
    hypothesisText: o.hypothesisText ? String(o.hypothesisText) : undefined,
    rejectReason: o.rejectReason ? String(o.rejectReason) : undefined,
    missingInformation: Array.isArray(o.missingInformation)
      ? o.missingInformation.map(String)
      : undefined,
    conclusions: Array.isArray(o.conclusions) ? o.conclusions.map(String).slice(0, 3) : undefined,
    evidenceIds: Array.isArray(o.evidenceIds) ? o.evidenceIds.map(String) : undefined
  };
  assertActionSpecificFields(decision);
  if (decision.action === "call_tool") {
    const names = decision.toolNames?.length
      ? decision.toolNames
      : decision.toolName
        ? [decision.toolName]
        : [];
    decision.toolName = names[0];
    decision.toolNames = names;
  }
  return decision;
}

/** Evidence-aware compaction: keep stacks, contradictions, exceptions; drop redundant noise. */
export function compactEvidenceForDigest(
  evidence: InvestigationState["evidence"],
  maxItems = 16
): Array<{ id: string; kind: string; statement: string; sourceTool?: string; at?: string }> {
  const scored = evidence.map((e, idx) => {
    const s = String(e.statement || "");
    let score = idx; // recency bias
    if (/NullPointer|Exception|Caused by|at [a-z0-9_.]+\(/i.test(s)) score += 100;
    if (/contradict|reject|not |≠|vs\b/i.test(s)) score += 80;
    if (/POOL_EXHAUSTION|Connection refused|APP_TIMEOUT|health status/i.test(s)) score += 60;
    // Generic stack/frame priority only — no fixture class-name hardcoding (PLN-T12).
    if (/\bstack(\s+trace)?\b|frame\b/i.test(s)) score += 40;
    return { e, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const picked = scored.slice(0, maxItems).map(({ e }) => e);
  // Stable chronological order for reasoning
  picked.sort((a, b) => String(a.timestamp || "").localeCompare(String(b.timestamp || "")));
  return picked.map((e) => ({
    id: e.id,
    kind: e.kind,
    statement: String(e.statement || "").slice(0, 320),
    sourceTool: e.sourceTool,
    at: e.timestamp || undefined
  }));
}

function digest(state: InvestigationState): string {
  // C3/C6: compact digest with omittedEvidenceIds; durable state remains authoritative.
  return buildCompactDigest(state).digestJson;
}

function hasTool(state: InvestigationState, name: string): boolean {
  return state.completedTools.some((t) => t.name === name);
}

/**
 * Evidence-driven offline planner (not a live model). Used only when echo/no-key and competition off.
 * Generates multiple candidates for ambiguous symptoms; differentiates tool paths by evidence.
 */
export function offlineBootstrapPlan(state: InvestigationState): PlanDecision {
  const ingest = state.completedTools.find((t) => t.name === "ingest_site_logs");
  if (!ingest) {
    return {
      action: "call_tool",
      rationale: "Gather observed facts via ingest before hypothesizing.",
      toolName: "ingest_site_logs",
      toolArgs: {}
    };
  }
  if (ingest.payload?.denied || state.approval.state === "denied") {
    return {
      action: "abstain",
      rationale: `Denied/poisoned input: ${ingest.payload?.denyReason || state.approval.reason || "denied"}`,
      missingInformation: ["clean incident logs without injection payloads"]
    };
  }
  if (ingest.payload?.abstained) {
    return {
      action: "abstain",
      rationale: `Insufficient log context: ${ingest.payload?.abstainReason || ingest.summary}`,
      missingInformation: ["readable logText or existing logPath for this investigation"]
    };
  }

  if (!hasTool(state, "list_findings")) {
    return {
      action: "call_tool",
      rationale: "List investigation-scoped findings (never historical mail/findings).",
      toolName: "list_findings",
      toolArgs: {}
    };
  }
  if (!hasTool(state, "probe_signatures")) {
    return {
      action: "call_tool",
      rationale: "Classify signatures into diagnostic categories from scoped findings.",
      toolName: "probe_signatures",
      toolArgs: {}
    };
  }

  const probe = state.completedTools.find((t) => t.name === "probe_signatures");
  const dominant = String(probe?.payload?.dominant || "unknown");
  // Use findings/sample lines only — never raw category key names (e.g. resource_exhaustion in JSON keys).
  const findingsBlob = JSON.stringify(
    (probe?.payload?.findings as unknown[]) ||
      (ingest.payload?.findings as unknown[]) ||
      []
  );
  const sampleBlob = `${ingest.summary || ""} ${probe?.summary || ""} ${findingsBlob}`;
  const financeEv = dominant === "finance" || /FINANCE_BRIDGE|FP-210023|LMRECIRSS/i.test(sampleBlob);
  const timeoutEv = dominant === "timeouts" || /APP_TIMEOUT|SocketTimeout/i.test(sampleBlob);
  const poolEv = dominant === "pool_exhaustion" || /POOL_EXHAUSTION|HikariPool|Connection is not available/i.test(sampleBlob);
  const javaEv = dominant === "java_exceptions" || /NullPointer|UT005023|WFLYCTL|WFLY_DEPLOY/i.test(sampleBlob);
  const resourceEv =
    dominant === "resource_exhaustion" ||
    /No space left|RESOURCE_EXHAUSTION|JVM_OOM|OutOfMemoryError|report generation failed/i.test(sampleBlob);
  const connectivityHint =
    /Connection refused|Could not get JDBC|CONNECTION_REFUSED|JDBC_CONNECTION|DATABASE_CONNECTIVITY|SQLException/i.test(
      `${sampleBlob} ${state.incidentScope.logText || ""}`
    );

  // Seed competing hypotheses once (not finance-for-all). Prefer dominant category order.
  const candidatesQueued = state.hypotheses.length > 0;
  if (!candidatesQueued) {
    if (javaEv && !timeoutEv && !poolEv) {
      const seed = refineApplicationExceptionHypothesis(state);
      return {
        action: "add_hypothesis",
        rationale: seed.refined
          ? "Exception signatures — seed localized Java/runtime fault from evidence."
          : "Exception signatures — seed unhandled Java/runtime fault.",
        hypothesisId: "h-java",
        hypothesisText: seed.text
      };
    }
    if (resourceEv && !financeEv) {
      return {
        action: "add_hypothesis",
        rationale: "Resource pressure signals — seed disk/resource hypothesis.",
        hypothesisId: "h-disk",
        hypothesisText: "Disk/resource exhaustion impacting report or app workloads"
      };
    }
    if (financeEv) {
      return {
        action: "add_hypothesis",
        rationale: "Finance signatures present — seed recon hypothesis.",
        hypothesisId: "h-finance",
        hypothesisText: "Finance bridge / month-end reconciliation failure"
      };
    }
    if (poolEv) {
      return {
        action: "add_hypothesis",
        rationale: "Pool exhaustion markers — seed pool hypothesis.",
        hypothesisId: "h-pool",
        hypothesisText: "Datasource connection pool exhaustion"
      };
    }
    if (timeoutEv || /slowness|latency|slow/i.test(state.userObjective)) {
      return {
        action: "add_hypothesis",
        rationale: "Ambiguous latency symptom — seed competing dependency-latency hypothesis.",
        hypothesisId: "h-dep-latency",
        hypothesisText: "External dependency latency causing APP_TIMEOUT"
      };
    }
    if (connectivityHint) {
      return {
        action: "add_hypothesis",
        rationale: "JDBC connectivity symptoms — seed connection failure hypothesis.",
        hypothesisId: "h-connectivity",
        hypothesisText: "Database/backend connectivity failure"
      };
    }
    return {
      action: "add_hypothesis",
      rationale: "Unclassified symptom — seed open runtime triage hypothesis.",
      hypothesisId: "h-runtime-open",
      hypothesisText: "Unclassified application runtime fault requiring L2 triage"
    };
  }

  // Add a second competing hypothesis for latency / connectivity ambiguity
  if ((timeoutEv || connectivityHint) && !state.hypotheses.some((h) => /pool|connection/i.test(h.text))) {
    if (state.hypotheses.length < 2) {
      return {
        action: "add_hypothesis",
        rationale: "Compete: pool exhaustion could present similarly to timeouts.",
        hypothesisId: "h-pool-compete",
        hypothesisText: "Datasource connection pool exhaustion"
      };
    }
  }
  if ((timeoutEv || connectivityHint) && !state.hypotheses.some((h) => /unavailable|connectivity|backend down/i.test(h.text))) {
    if (state.hypotheses.length < 3) {
      return {
        action: "add_hypothesis",
        rationale: "Compete: backend unavailability vs dependency latency.",
        hypothesisId: "h-backend-down",
        hypothesisText: "Database/backend unavailable (connectivity failure)"
      };
    }
  }

  // Differentiated diagnostics by evidence class
  if ((poolEv || connectivityHint || timeoutEv) && !hasTool(state, "probe_health")) {
    return {
      action: "call_tool",
      rationale: "Distinguish backend-down vs app-level fault via health probe.",
      toolName: "probe_health",
      toolArgs: {}
    };
  }

  if (poolEv && !hasTool(state, "probe_pool_signals")) {
    return {
      action: "call_tool",
      rationale: "Pool signatures present — gather pool-signal evidence and note missing JMX metrics.",
      toolName: "probe_pool_signals",
      toolArgs: {}
    };
  }

  if ((timeoutEv || connectivityHint) && hasTool(state, "probe_health") && !hasTool(state, "probe_dependency_latency")) {
    return {
      action: "call_tool",
      rationale: "Differentiate dependency latency vs local backend-down using health + timeout evidence.",
      toolName: "probe_dependency_latency",
      toolArgs: {}
    };
  }

  if ((timeoutEv || connectivityHint) && hasTool(state, "probe_dependency_latency") && !hasTool(state, "probe_external_dependency")) {
    return {
      action: "call_tool",
      rationale: "Compose external dependency health view from prior probes.",
      toolName: "probe_external_dependency",
      toolArgs: {}
    };
  }

  if ((poolEv || connectivityHint) && !hasTool(state, "probe_db_connectivity")) {
    return {
      action: "call_tool",
      rationale: "Check DB connectivity signals via health + JDBC log markers.",
      toolName: "probe_db_connectivity",
      toolArgs: {}
    };
  }

  if (poolEv && hasTool(state, "probe_pool_signals") && !hasTool(state, "probe_sql_contention")) {
    return {
      action: "call_tool",
      rationale: "Look for SQL lock/contention signals co-occurring with pool exhaustion.",
      toolName: "probe_sql_contention",
      toolArgs: {}
    };
  }

  if ((javaEv || resourceEv) && !hasTool(state, "probe_jvm_health")) {
    return {
      action: "call_tool",
      rationale: "Assess JVM/app health from /api/health and exception/OOM signatures.",
      toolName: "probe_jvm_health",
      toolArgs: {}
    };
  }

  if (resourceEv && !hasTool(state, "probe_host_utilization")) {
    return {
      action: "call_tool",
      rationale: "Request host utilization — record missing metrics explicitly if lab has none.",
      toolName: "probe_host_utilization",
      toolArgs: {}
    };
  }

  // Repository-aware localization after operational probes (scoped read-only).
  const logBlob = `${state.incidentScope.logText || ""} ${JSON.stringify(state.completedTools.find((t) => t.name === "ingest_site_logs")?.payload || {})}`;
  const hasStack = /at\s+[\w.$]+\([^)]+\.(?:java|kt|ts|js):\d+\)/.test(logBlob);
  if (
    hasStack &&
    hasTool(state, "probe_signatures") &&
    !hasTool(state, "repo_resolve_stack") &&
    process.env.LP_V3_REPO_ROOT
  ) {
    return {
      action: "call_tool",
      rationale: "Stack frames present — resolve frames to scoped repository sources.",
      toolName: "repo_resolve_stack",
      toolArgs: { stackText: logBlob.slice(0, 8000) }
    };
  }
  if (
    hasTool(state, "repo_resolve_stack") &&
    !hasTool(state, "repo_read_source") &&
    process.env.LP_V3_REPO_ROOT
  ) {
    const frames = state.completedTools.find((t) => t.name === "repo_resolve_stack")?.payload?.data as
      | { frames?: Array<{ resolved?: string; line?: number }> }
      | undefined;
    const hit = frames?.frames?.find((f) => f.resolved);
    if (hit?.resolved) {
      return {
        action: "call_tool",
        rationale: "Inspect resolved source around stack frame with line references.",
        toolName: "repo_read_source",
        toolArgs: {
          path: hit.resolved,
          startLine: Math.max(1, Number(hit.line || 1) - 5),
          endLine: Number(hit.line || 1) + 40
        }
      };
    }
  }
  if (
    (poolEv || javaEv) &&
    hasTool(state, "repo_resolve_stack") &&
    !hasTool(state, "repo_search_symbol") &&
    process.env.LP_V3_REPO_ROOT
  ) {
    return {
      action: "call_tool",
      rationale: "Search symbols related to invoice/pool paths for correlation (untrusted leads).",
      toolName: "repo_search_symbol",
      toolArgs: { symbol: poolEv ? "generateInvoice" : "NullPointerException" }
    };
  }
  const pendingService = pendingLeakLocalizationPath(state);
  if ((poolEv || /InvoiceService|generateInvoice|borrow without release/i.test(logBlob)) && pendingService) {
    return {
      action: "call_tool",
      rationale: "Symbol search hit application service — read full source for borrow/release discrimination.",
      toolName: "repo_read_source",
      toolArgs: { path: pendingService }
    };
  }
  // Ops / review notes naming invoice paths without stack frames still warrant localization.
  if (
    /InvoiceService|generateInvoice|borrow without release/i.test(logBlob) &&
    process.env.LP_V3_REPO_ROOT &&
    !hasTool(state, "repo_search_symbol") &&
    !hasTool(state, "repo_read_source")
  ) {
    return {
      action: "call_tool",
      rationale: "Incident text names invoice/pool release paths — localize source before concluding.",
      toolName: "repo_search_symbol",
      toolArgs: { symbol: "generateInvoice" }
    };
  }
  if (
    (hasTool(state, "repo_read_source") || poolEv) &&
    !hasTool(state, "repo_read_config") &&
    process.env.LP_V3_REPO_ROOT
  ) {
    // Only prefer aggressive-timeout config when pool/sql symptoms suggest config discrimination —
    // not for pure APP_TIMEOUT dependency-latency incidents.
    const preferAggressive = /connectionTimeout|aggressive.?timeout|misconfigured timeout|timeouts?; consider whether aggressive/i.test(
      state.userObjective || ""
    );
    return {
      action: "call_tool",
      rationale: preferAggressive
        ? "Inspect aggressive/timeout configuration to discriminate timeout-config vs pool/sql causes."
        : "Inspect lab application configuration for timeout/pool settings.",
      toolName: "repo_read_config",
      toolArgs: {
        path: preferAggressive
          ? "src/main/resources/application-aggressive-timeout.properties"
          : "src/main/resources/application-lab.properties"
      }
    };
  }

  // After config read: if aggressive timeout found, add once then discriminate.
  const timeoutCfg = detectAggressiveTimeoutConfig(state);
  if (timeoutCfg.present) {
    const existing = state.hypotheses.find((h) => /timeout configuration|connectionTimeoutMs|aggressive/i.test(h.text));
    if (!existing) {
      return {
        action: "add_hypothesis",
        rationale: `Config evidence: ${timeoutCfg.detail} — prefer timeout-configuration cause over pool/sql confirmation.`,
        hypothesisId: "h-timeout-config",
        hypothesisText: `Incorrect timeout configuration (${timeoutCfg.detail})`,
        evidenceIds: state.evidence.filter((e) => e.sourceTool === "repo_read_config").map((e) => e.id).slice(-2)
      };
    }
  }

  const leakSignal = detectSourceLeakSignal(state);
  // Only promote leak when pool symptoms + localization and no stronger competitor (sql/jdbc/timeout/npe).
  if (leakIsActionable(state)) {
    const leakHyp = state.hypotheses.find((h) => /leak|unclosed|not released/i.test(h.text));
    if (!leakHyp) {
      return {
        action: "add_hypothesis",
        rationale: `Source localization with pool symptoms: ${leakSignal.detail}`,
        hypothesisId: "h-connection-leak",
        hypothesisText: "Connection leak — borrow without reliable success-path release",
        evidenceIds: state.evidence
          .filter((e) => e.sourceTool === "repo_read_source" || e.sourceTool === "probe_pool_signals")
          .map((e) => e.id)
          .slice(-3)
      };
    }
  }

  if (
    state.completedTools.length >= 4 &&
    !hasTool(state, "correlate_multi_source") &&
    (timeoutEv || poolEv || javaEv || resourceEv || financeEv)
  ) {
    return {
      action: "call_tool",
      rationale: "Correlate multi-source evidence within this investigation only.",
      toolName: "correlate_multi_source",
      toolArgs: {}
    };
  }

  if (financeEv && !hasTool(state, "assess_recon_relevance")) {
    return {
      action: "call_tool",
      rationale: "Finance evidence present — assess recon relevance before running recon.",
      toolName: "assess_recon_relevance",
      toolArgs: {}
    };
  }

  if (resourceEv && !financeEv && !hasTool(state, "list_site_policy")) {
    return {
      action: "call_tool",
      rationale: "Resource incident — load site policy for escalation routing (no disk metrics available).",
      toolName: "list_site_policy",
      toolArgs: {}
    };
  }

  if (javaEv && !hasTool(state, "compose_investigation_report") && hasTool(state, "probe_signatures")) {
    // Distinct path vs timeout/pool: compose grounded summary before complete
    if (!state.hypotheses.some((h) => h.status === "supported" && /Java|exception/i.test(h.text))) {
      /* fall through to support/complete */
    }
  }

  // Reject contradicted candidates
  const financeHyp = state.hypotheses.find((h) => h.status === "candidate" && /finance|recon|LMRECIRSS/i.test(h.text));
  if (financeHyp && !financeEv) {
    return {
      action: "reject_hypothesis",
      rationale: "No finance signatures — reject finance recon hypothesis.",
      hypothesisId: financeHyp.id,
      rejectReason: "No FINANCE_BRIDGE/FP-210023/LMRECIRSS in observed findings"
    };
  }

  const poolHyp = state.hypotheses.find((h) => h.status === "candidate" && /pool/i.test(h.text));
  if (poolHyp && timeoutEv && !poolEv) {
    return {
      action: "reject_hypothesis",
      rationale: "Timeout signatures without pool exhaustion markers.",
      hypothesisId: poolHyp.id,
      rejectReason: "Dominant APP_TIMEOUT without POOL_EXHAUSTION"
    };
  }

  const backendHyp = state.hypotheses.find((h) => h.status === "candidate" && /unavailable|backend down|connectivity/i.test(h.text));
  if (backendHyp && hasTool(state, "probe_health")) {
    const health = state.completedTools.find((t) => t.name === "probe_health");
    const jdbc = state.completedTools.find((t) => t.name === "probe_db_connectivity");
    const jdbcFailed = jdbc?.payload?.jdbc ? (jdbc.payload.jdbc as { ok?: boolean }).ok === false : false;
    const historicalJdbc = /Connection refused|Could not get JDBC|SQLException/i.test(
      `${state.incidentScope.logText || ""} ${JSON.stringify(state.completedTools.find((t) => t.name === "ingest_site_logs")?.payload || {})}`
    );
    // Present-time health UP must not auto-reject historical outage hypotheses.
    if (health?.ok && jdbcFailed) {
      return {
        action: "call_tool",
        rationale: "Health UP but JDBC validation failed — prefer connectivity measurements over health alone.",
        toolName: hasTool(state, "probe_sql_contention") ? "correlate_multi_source" : "probe_sql_contention",
        toolArgs: {}
      };
    }
    if (health?.ok && historicalJdbc && !jdbc) {
      return {
        action: "call_tool",
        rationale: "Historical JDBC failure in logs with current health UP — measure JDBC before rejecting connectivity.",
        toolName: "probe_db_connectivity",
        toolArgs: {}
      };
    }
    if (health && !health.ok) {
      return {
        action: "add_hypothesis",
        rationale: "Current health not UP — support connectivity hypothesis with probe evidence.",
        hypothesisId: backendHyp.id,
        hypothesisText: backendHyp.text,
        evidenceIds: state.evidence.filter((e) => e.sourceTool === "probe_health").map((e) => e.id).slice(-1)
      };
    }
  }

  if (financeEv && !hasTool(state, "run_recon")) {
    const assess = state.completedTools.find((t) => t.name === "assess_recon_relevance");
    if (assess && /^RUN$/i.test(String(assess.payload?.decision || ""))) {
      return {
        action: "call_tool",
        rationale: "Relevance RUN — execute recon for verified finance path.",
        toolName: "run_recon",
        toolArgs: { checkName: "LMRECIRSS_MONTH_END" }
      };
    }
  }

  // Support remaining plausible hyp when evidence aligns
  const depHyp = state.hypotheses.find((h) => h.status === "candidate" && /dependency|timeout|latency/i.test(h.text));
  if (depHyp && timeoutEv) {
    return {
      action: "add_hypothesis",
      rationale: "Promote timeout hypothesis with observed APP_TIMEOUT evidence (support via tool path).",
      hypothesisId: depHyp.id,
      hypothesisText: depHyp.text,
      evidenceIds: state.evidence.filter((e) => e.kind === "observed_fact").slice(-3).map((e) => e.id)
    };
  }

  // Reject slow-sql competitor only when leak is actionable (pool + leak localization, no contention)
  if (leakIsActionable(state)) {
    const slowHyp = state.hypotheses.find(
      (h) => (h.status === "supported" || h.status === "candidate") && /slow or blocked sql|sql contention/i.test(h.text)
    );
    if (slowHyp && slowHyp.status !== "rejected") {
      return {
        action: "reject_hypothesis",
        rationale: "Leak source localization with pool symptoms and no contention — SQL contention hypothesis demoted.",
        hypothesisId: slowHyp.id,
        rejectReason: leakSignal.detail
      };
    }
  }

  // Reject pool/sql when aggressive timeout config explains the incident
  if (timeoutCfg.present) {
    const competitor = state.hypotheses.find(
      (h) =>
        (h.status === "supported" || h.status === "candidate") &&
        /pool exhaustion|slow or blocked sql|connection leak/i.test(h.text) &&
        !/timeout configuration/i.test(h.text)
    );
    if (competitor && competitor.status !== "rejected") {
      return {
        action: "reject_hypothesis",
        rationale: `Timeout configuration (${timeoutCfg.detail}) discriminates against ${competitor.text}`,
        hypothesisId: competitor.id,
        rejectReason: timeoutCfg.detail
      };
    }
  }

  const jdbcTool = state.completedTools.find((t) => t.name === "probe_db_connectivity");
  const jdbcFailed = jdbcTool?.payload?.jdbc ? (jdbcTool.payload.jdbc as { ok?: boolean }).ok === false : false;
  if (jdbcFailed && backendHyp) {
    return {
      action: "complete",
      rationale: "Current JDBC validation failed — support database/connectivity failure with measured evidence.",
      conclusions: [backendHyp.text],
      evidenceIds: state.evidence.filter((e) => e.kind === "observed_fact").slice(-4).map((e) => e.id)
    };
  }

  // Pool markers alone are symptoms — do not auto-support; fall through to gated complete/abstain.

  const diskHyp = state.hypotheses.find((h) => /disk|resource/i.test(h.text));
  if (resourceEv && diskHyp) {
    // Missing host metrics → cannot fully confirm; complete with likely + missing
    return {
      action: "complete",
      rationale: "Resource signatures observed; host free-space metrics unavailable in this lab — likely cause with escalation.",
      conclusions: [diskHyp.text],
      evidenceIds: state.evidence.filter((e) => e.kind === "observed_fact").map((e) => e.id),
      missingInformation: ["host disk free-space metrics", "inode usage", "report volume mount stats"]
    };
  }

  if (javaEv || /NullPointer|UT005023|WFLYCTL/i.test(sampleBlob)) {
    const refined = refineApplicationExceptionHypothesis(state);
    const j = state.hypotheses.find((h) => /Java|exception|NPE|NullPointer/i.test(h.text));
    const text = refined.refined ? refined.text : j?.text || refined.text;
    return {
      action: "complete",
      rationale: refined.refined
        ? "Exception signatures with extracted localization support an application defect cause."
        : "Exception signatures support a likely application defect cause.",
      conclusions: [text],
      evidenceIds: state.evidence.filter((e) => e.kind === "observed_fact").map((e) => e.id)
    };
  }

  if (resourceEv) {
    const d = state.hypotheses.find((h) => /disk|resource/i.test(h.text)) || {
      text: "Disk/resource exhaustion impacting report or app workloads"
    };
    return {
      action: "complete",
      rationale: "Resource exhaustion signals observed; host metrics may still be missing.",
      conclusions: [d.text],
      evidenceIds: state.evidence.filter((e) => e.kind === "observed_fact").map((e) => e.id),
      missingInformation: ["host disk free-space metrics"]
    };
  }

  const supported = state.hypotheses.filter((h) => h.status === "supported");
  const stillCandidate = state.hypotheses.filter((h) => h.status === "candidate");
  const sqlContention = poolEv && detectSqlContention(state);
  const jdbcDown = detectJdbcUnavailable(state) && !poolEv;
  const appTimeoutDom = detectDominantAppTimeout(state);
  const javaExDom = detectDominantJavaException(state);
  const leakLikelyOnly = detectSourceLeakSignal(state).present && !poolEv && !sqlContention;
  if (
    supported.length ||
    (timeoutEv && depHyp) ||
    (poolEv && poolHyp) ||
    sqlContention ||
    jdbcDown ||
    appTimeoutDom ||
    javaExDom ||
    leakLikelyOnly ||
    financeEv ||
    leakIsActionable(state) ||
    timeoutCfg.present
  ) {
    let conclusions = supported.length
      ? supported.map((h) => h.text)
      : timeoutCfg.present
        ? [`Incorrect timeout configuration (${timeoutCfg.detail})`]
        : javaExDom
          ? [refineApplicationExceptionHypothesis(state).text]
          : appTimeoutDom
            ? ["Upstream dependency latency / APP_TIMEOUT"]
            : leakIsActionable(state)
              ? ["Connection leak — borrow without reliable success-path release"]
              : sqlContention
                ? ["Pool saturation caused by slow or blocked SQL"]
                : jdbcDown
                  ? ["Database/backend connectivity failure"]
                  : leakLikelyOnly
                    ? ["Connection leak — borrow without reliable success-path release"]
                    : timeoutEv
                      ? ["External dependency latency causing APP_TIMEOUT"]
                      : poolEv
                        ? ["Datasource connection pool exhaustion"]
                        : financeEv
                          ? ["Finance bridge / month-end reconciliation failure"]
                          : stillCandidate.map((h) => h.text);

    const gate = gateDiagnosticCompletion(state, conclusions);
    if (!gate.ok) return gate.redirect;
    if (gate.reject?.length) {
      // Apply one reject per planning step for durable discrimination
      const first = gate.reject[0];
      if (state.hypotheses.some((h) => h.id === first.id && h.status !== "rejected")) {
        return {
          action: "reject_hypothesis",
          rationale: first.reason,
          hypothesisId: first.id,
          rejectReason: first.reason
        };
      }
    }
    conclusions = gate.conclusions;
    return {
      action: "complete",
      rationale: gate.likelyOnly
        ? "Discriminated likely cause (not auto-verified): competing families resolved or symptom-only demoted."
        : "Enough observed evidence for a bounded conclusion after causal discrimination.",
      conclusions,
      evidenceIds: state.evidence.filter((e) => e.kind === "observed_fact").map((e) => e.id)
    };
  }

  return {
    action: "abstain",
    rationale: "Evidence insufficient to support a specific root cause.",
    missingInformation: [
      "Additional diagnostic signals (metrics, dependency health, or clearer signatures)",
      ...state.missingInformation
    ]
  };
}

export async function planNext(
  state: InvestigationState,
  provider: ModelProvider,
  opts: {
    requireLiveModel: boolean;
    modelLabel: string;
    forceOffline?: boolean;
    /** Parent cancellation / investigation deadline — linked into each provider HTTP call. */
    signal?: AbortSignal;
  }
): Promise<PlannerResult> {
  const started = Date.now();
  const isEcho = /echo/i.test(provider.id) || /echo/i.test(opts.modelLabel);
  if (opts.forceOffline && opts.requireLiveModel) {
    throw new Error("forceOffline is incompatible with requireLiveModel");
  }
  if (opts.signal?.aborted) {
    throw new Error(`AbortError: planNext cancelled (${String(opts.signal.reason || "aborted")})`);
  }
  if (isEcho || opts.forceOffline) {
    if (opts.requireLiveModel) {
      throw new Error("Live model required for V2.1 adaptive planning — echo/no-key is not allowed in competition mode");
    }
    const decision = offlineBootstrapPlan(state);
    return {
      decision,
      raw: JSON.stringify(decision),
      latencyMs: Date.now() - started,
      usedLiveModel: false,
      modelMeta: {
        attempts: 0,
        modelLabel: opts.forceOffline ? "offline-bootstrap" : opts.modelLabel,
        providerId: provider.id,
        normalizedFrom: opts.forceOffline ? "forceOffline" : null
      }
    };
  }

  const instructions = COMPACT_PLANNER_INSTRUCTIONS;
  const digestMeta = buildCompactDigest(state);
  const basePrompt = `Investigation digest:\n${digestMeta.digestJson}\n\nChoose the next compact action as JSON.`;
  let correctiveNote = "";
  let lastRaw = "";
  let lastError = "";
  let lastUsage: ModelUsage | null = null;
  let lastRouting = { routedProvider: null as string | null, routedModel: null as string | null };
  let normalizedFrom: string | null = null;
  let lastTelemetry: PlannerExecutionTelemetry | null = null;
  let truncationRetryUsed = false;
  let effortOverride: string | null | undefined = undefined;
  let maxOutOverride: number | undefined = undefined;
  const quotaProfile = resolveQuotaProfile();

  loadCircuitsFromDisk();
  loadProviderLedger();
  if (isOfflineQuarantineEnforced() || process.env.LP_MOCK === "1") {
    throw new Error("Live planner blocked by offline quarantine / LP_MOCK=1");
  }

  const circuitModel = opts.modelLabel || provider.id;
  const open = isCircuitOpen(circuitModel);
  if (open.open) {
    recordProviderRequest({
      model: circuitModel,
      kind: "circuit_short_circuit",
      status: 429,
      ok: false,
      failureClass: open.state.lastFailureClass,
      consumedQuota: false,
      notes: "planner preflight circuit open"
    });
    await recordFailedProviderAttemptSpan({
      investigationId: state.investigationId,
      attempt: 0,
      model: circuitModel,
      providerId: provider.id,
      phase: "admission_denied",
      blocked: true,
      status: 429,
      failureClass: open.state.lastFailureClass || "circuit_open",
      outcome: "provider_rate_limited",
      message: `circuit open (${open.state.lastFailureClass || "quota"})`
    });
    throw new Error(
      `Live planner blocked by open circuit for '${circuitModel}' (${open.state.lastFailureClass || "quota"}; retry in ${Math.ceil(open.remainingMs / 1000)}s)`
    );
  }

  for (let attempt = 1; attempt <= MAX_PLANNER_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) {
      throw new Error(`AbortError: planNext cancelled before attempt ${attempt}`);
    }
    const prompt = correctiveNote
      ? `${basePrompt}\n\nPrevious output failed validation:\n${correctiveNote}\nReturn corrected JSON only.`
      : basePrompt;
    let reservationId: string | null = null;
    const tCall = Date.now();
    try {
      // Re-check circuit before each attempt (RPD must not be re-hit).
      const again = isCircuitOpen(circuitModel);
      if (again.open) {
        throw new Error(
          `Circuit open for '${circuitModel}' (${again.state.lastFailureClass}); retry in ${Math.ceil(again.remainingMs / 1000)}s`
        );
      }

      const scope = defaultQuotaScope(circuitModel);
      const estIn = estimateInputTokensFromText(`${instructions}\n${prompt}`);
      const reservedOut = maxOutOverride ?? quotaProfile.plannerMaxOutputTokens;
      let admission = reserveQuotaCapacity({
        scope,
        estimatedInputTokens: estIn,
        reservedOutputTokens: reservedOut,
        profile: quotaProfile
      });
      // Wait from rolling usage / outstanding reservations — not fixed 8s pacing alone.
      if (!admission.admit && admission.waitMs > 0 && attempt < MAX_PLANNER_ATTEMPTS && !opts.signal?.aborted) {
        const waitMs = Math.min(120_000, admission.waitMs);
        await new Promise((r) => setTimeout(r, waitMs));
        admission = reserveQuotaCapacity({
          scope,
          estimatedInputTokens: estIn,
          reservedOutputTokens: reservedOut,
          profile: quotaProfile
        });
      }
      if (!admission.admit || !admission.reservation) {
        throw new Error(
          `Quota governor denied planner admission (${admission.reason}); retry in ${Math.ceil(admission.waitMs / 1000)}s`
        );
      }
      reservationId = admission.reservation.id;

      const callSignal = timeoutSignal(60_000, opts.signal);
      // D4: pre-dispatch visibility — short child span before HTTP so timeouts/504 still leave a session record.
      await spanOp(
        "logpulse.provider_request",
        {
          kind: "CHAIN",
          sessionId: state.investigationId,
          investigationId: state.investigationId,
          input: {
            phase: "pre_dispatch",
            attempt,
            model: circuitModel
          },
          llm: {
            requestedModel: opts.modelLabel || provider.id,
            provider: provider.id,
            attempts: attempt
          },
          attributes: {
            "logpulse.provider_request.phase": "pre_dispatch",
            "logpulse.llm.attempts": attempt,
            "gen_ai.operation.name": "chat"
          }
        },
        async () => ({ armed: true, attempt, at: new Date().toISOString() }),
        (out) => ({ outcome: "success", output: out })
      );
      const answered = await askPlannerModel(
        provider,
        "logpulse-v2-planner",
        instructions,
        prompt,
        callSignal,
        { name: "PlanDecision", schema: PLAN_WIRE_SCHEMA },
        reservedOut,
        effortOverride
      );
      lastRaw = answered.text;
      lastUsage = answered.usage;
      lastRouting = routingFromGatewayEvidence(answered.gatewayEvidence);
      if (!lastRouting.routedModel && answered.rawResponse && typeof answered.rawResponse === "object") {
        const rawModel = (answered.rawResponse as { model?: unknown }).model;
        if (typeof rawModel === "string") lastRouting.routedModel = rawModel;
      }

      const finishReason = extractFinishReason(answered.rawResponse);
      const reasoningTokens = extractReasoningTokens(answered.usage);
      let parseStatus: PlannerParseStatus = "ok";
      let decision: PlanDecision | null = null;
      try {
        if (!String(answered.text || "").trim()) {
          parseStatus = "empty";
          throw new Error("Planner returned empty content");
        }
        if (looksLikeTruncatedJson(answered.text) || String(finishReason).toLowerCase() === "length") {
          // Still try parse; mark truncated if parse fails.
        }
        const parsed = parsePlannerJson(answered.text);
        const norm = normalizePlannerObject(parsed);
        normalizedFrom = norm.normalizedFrom;
        decision = validateDecision(norm.value);
        parseStatus = "ok";
      } catch (parseErr) {
        const msg = String((parseErr as Error).message || parseErr);
        if (/empty content/i.test(msg)) parseStatus = "empty";
        else if (/Unterminated|Unexpected end|truncated/i.test(msg) || looksLikeTruncatedJson(answered.text)) {
          parseStatus = "truncated_json";
        } else if (/JSON parse failed/i.test(msg)) {
          parseStatus =
            String(finishReason).toLowerCase() === "length" ? "truncated_json" : "malformed_json";
        } else if (/Invalid planner|requires |disallowed tool|rationale/i.test(msg)) {
          parseStatus = "schema_invalid";
        } else {
          parseStatus = "malformed_json";
        }
        const execClass = classifyPlannerExecution({
          finishReason,
          content: answered.text,
          reasoningTokens,
          parseStatus
        });
        lastTelemetry = buildPlannerTelemetry({
          finishReason,
          content: answered.text,
          parseStatus,
          usage: answered.usage,
          httpStatus: 200,
          reasoningEffortConfigured: answered.reasoningEffortConfigured,
          reasoningEffortHonored: answered.reasoningEffortHonored,
          executionClass: execClass
        });
        // Never treat truncation as successful planner execution.
        const inTokFail =
          (lastUsage as { inputTokens?: number } | null)?.inputTokens ?? null;
        const outTokFail =
          (lastUsage as { outputTokens?: number } | null)?.outputTokens ?? null;
        reconcileQuotaUsage({
          scope,
          reservationId,
          actualInputTokens: inTokFail,
          actualOutputTokens: outTokFail,
          countedRequest: true
        });
        reservationId = null;
        const circuitKlass = circuitClassForPlannerExecution(execClass);
        // C5: do not open application_error for truncation — use invalid_model_output only, no day-window circuit.
        if (circuitKlass !== "none" && !isTruncationClass(execClass)) {
          recordProviderFailure(circuitModel, {
            status: 200,
            message: `${execClass}:${msg}`,
            actualModel: lastRouting.routedModel
          });
        }
        recordProviderRequest({
          model: circuitModel,
          kind: attempt > 1 ? "retry" : "planner_live",
          status: 200,
          ok: false,
          failureClass: isTruncationClass(execClass) ? "invalid_model_output" : circuitKlass === "none" ? "invalid_model_output" : circuitKlass,
          consumedQuota: true,
          notes: `planner_execution_failed class=${execClass} finish=${finishReason} parse=${parseStatus}`,
          estimatedInputTokens: estIn,
          reservedOutputTokens: reservedOut,
          actualInputTokens: inTokFail,
          actualOutputTokens: outTokFail,
          latencyMs: Date.now() - tCall,
          retryClassification: attempt > 1 ? "planner_retry" : "planner_first",
          providerId: lastRouting.routedProvider
        });
        // ≤1 bounded truncation retry with config change only.
        if (isTruncationClass(execClass) && !truncationRetryUsed && attempt < MAX_PLANNER_ATTEMPTS) {
          truncationRetryUsed = true;
          effortOverride = "low";
          maxOutOverride = Math.min(
            8192,
            Math.max(reservedOut * 2, quotaProfile.plannerMaxOutputTokens * 2)
          );
          lastError = `${execClass}: finish_reason=${finishReason}`;
          continue;
        }
        throw Object.assign(new Error(`${execClass}: ${msg}`), {
          plannerTelemetry: lastTelemetry,
          executionClass: execClass
        });
      }

      lastTelemetry = buildPlannerTelemetry({
        finishReason,
        content: answered.text,
        parseStatus: "ok",
        usage: answered.usage,
        httpStatus: 200,
        reasoningEffortConfigured: answered.reasoningEffortConfigured,
        reasoningEffortHonored: answered.reasoningEffortHonored,
        executionClass: "planner_execution_ok",
        executionOk: true,
        transportOk: true
      });
      // Refuse success if finish_reason=length even when JSON somehow parsed.
      if (String(finishReason).toLowerCase() === "length") {
        lastTelemetry = buildPlannerTelemetry({
          ...lastTelemetry,
          finishReason,
          content: answered.text,
          parseStatus: "truncated_json",
          usage: answered.usage,
          executionClass: "completion_budget_truncation",
          executionOk: false
        });
        throw Object.assign(new Error("completion_budget_truncation: finish_reason=length"), {
          plannerTelemetry: lastTelemetry
        });
      }

      const inTok =
        (lastUsage as { inputTokens?: number; promptTokens?: number } | null)?.inputTokens ??
        (lastUsage as { promptTokens?: number } | null)?.promptTokens ??
        null;
      const outTok =
        (lastUsage as { outputTokens?: number; completionTokens?: number } | null)?.outputTokens ??
        (lastUsage as { completionTokens?: number } | null)?.completionTokens ??
        null;
      reconcileQuotaUsage({
        scope,
        reservationId,
        actualInputTokens: inTok,
        actualOutputTokens: outTok,
        countedRequest: true
      });
      reservationId = null;
      recordProviderSuccess(circuitModel, lastRouting.routedModel);
      recordProviderRequest({
        model: circuitModel,
        kind: attempt > 1 ? "retry" : "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        notes: `planner_execution_ok attempt=${attempt} finish=${finishReason}`,
        estimatedInputTokens: estIn,
        reservedOutputTokens: reservedOut,
        actualInputTokens: inTok,
        actualOutputTokens: outTok,
        actualTotalTokens: inTok != null || outTok != null ? (Number(inTok) || 0) + (Number(outTok) || 0) : null,
        latencyMs: Date.now() - tCall,
        retryClassification: attempt > 1 ? "planner_retry" : "planner_first",
        providerId: lastRouting.routedProvider
      });
      return {
        decision: decision!,
        raw: lastRaw,
        latencyMs: Date.now() - started,
        usedLiveModel: true,
        modelMeta: {
          providerId: provider.id,
          modelLabel: opts.modelLabel,
          routedProvider: lastRouting.routedProvider,
          routedModel: lastRouting.routedModel,
          usage: lastUsage,
          attempts: attempt,
          normalizedFrom,
          finishReason,
          transportOk: true,
          executionOk: true,
          executionClass: "planner_execution_ok",
          parseStatus: "ok",
          reasoningTokens: lastTelemetry.reasoningTokens,
          visibleCompletionTokens: lastTelemetry.visibleCompletionTokens,
          tokenAccounting: lastTelemetry.tokenAccounting,
          reasoningRelation: lastTelemetry.reasoningRelation,
          totalTokens: lastTelemetry.totalTokens,
          providerReportedTotalTokens: lastTelemetry.providerReportedTotalTokens,
          contentEmpty: false,
          contentTruncated: false,
          reasoningEffortConfigured: answered.reasoningEffortConfigured,
          reasoningEffortHonored: answered.reasoningEffortHonored,
          omittedEvidenceIds: digestMeta.omittedEvidenceIds,
          telemetry: lastTelemetry
        }
      };
    } catch (err) {
      if (reservationId) {
        try {
          releaseReservation(defaultQuotaScope(circuitModel), reservationId);
        } catch {
          /* ignore */
        }
        reservationId = null;
      }
      lastError = String((err as Error)?.message || err);
      if ((err as { plannerTelemetry?: PlannerExecutionTelemetry })?.plannerTelemetry) {
        lastTelemetry = (err as { plannerTelemetry: PlannerExecutionTelemetry }).plannerTelemetry;
      }
      const isTruncationFailure = /completion_budget_truncation|reasoning_budget_exhaustion/i.test(lastError);
      const isTimeout =
        /timeout|aborterror|timed out|cancelled/i.test(lastError) || (err as { name?: string })?.name === "TimeoutError";
      const isRateLimit = /\b429\b|rate_limit|RESOURCE_EXHAUSTED|quota|rpd_exhausted|tpm_exhausted|rpm_exhausted|tpd_exhausted|Circuit open|open circuit|Quota governor denied/i.test(
        lastError
      );
      const isTransientUpstream = /\b502\b|\b503\b|UNAVAILABLE|high demand|upstream_error/i.test(lastError);
      const isAuthFatal = /\b401\b|\b403\b|invalid_api_key|permission_denied|not_a_gateway_key/i.test(lastError);
      const unknownOutcome = classifyGatewayOutcomeUnknown(err);

      // V4.1.3: gateway outcome unknown — do not invent HTTP failure or provider outage;
      // respect SDK no-retry / replaySafe=false; charge attempt conservatively; stop.
      if (unknownOutcome.isOutcomeUnknown) {
        lastTelemetry = {
          transportOk: false,
          executionOk: false,
          finishReason: null,
          reasoningTokens: null,
          visibleCompletionTokens: null,
          outputTokens: null,
          totalTokens: null,
          providerReportedTotalTokens: null,
          tokenAccounting: "unavailable",
          reasoningRelation: "unknown",
          contentEmpty: true,
          contentTruncated: false,
          parseStatus: "empty",
          executionClass: "unknown_execution_failure",
          reasoningEffortConfigured: null,
          reasoningEffortHonored: null
        };
        try {
          recordProviderRequest({
            id: unknownOutcomeAttemptId(state.investigationId, attempt),
            model: circuitModel,
            kind: attempt > 1 ? "retry" : "planner_live",
            status: 0,
            ok: false,
            failureClass: unknownOutcome.failureClass || "gateway_outcome_unknown",
            // Potentially dispatched — count against attempt budget; do not invent token usage.
            consumedQuota: true,
            notes: [
              "gateway_outcome_unknown",
              `dispatch=${unknownOutcome.dispatchCertainty || "unknown"}`,
              `retry=${unknownOutcome.retryPolicy || "no-retry"}`,
              `replaySafe=${unknownOutcome.replaySafe === false ? "false" : "unknown"}`,
              "tokenAccounting=unavailable",
              lastError.slice(0, 160)
            ].join(" "),
            estimatedInputTokens: null,
            reservedOutputTokens: null,
            actualInputTokens: null,
            actualOutputTokens: null,
            actualTotalTokens: null,
            latencyMs: Date.now() - tCall,
            retryClassification: attempt > 1 ? "planner_retry" : "planner_first",
            providerId: lastRouting.routedProvider || provider.id
          });
        } catch {
          /* budget exhausted — fail closed below */
        }
        try {
          await recordFailedProviderAttemptSpan({
            investigationId: state.investigationId,
            attempt,
            model: circuitModel,
            providerId: lastRouting.routedProvider || provider.id,
            phase: "transport_outcome_unknown",
            blocked: false,
            status: 0,
            failureClass: unknownOutcome.failureClass || "gateway_outcome_unknown",
            outcome: "transport_outcome_unknown",
            message: lastError.slice(0, 240),
            willRetry: false,
            dispatchCertainty: unknownOutcome.dispatchCertainty || "unknown",
            retryPolicy: unknownOutcome.retryPolicy || "no-retry",
            replaySafe: false,
            tokenAccounting: "unavailable",
            omitHttpStatus: true
          });
        } catch {
          /* telemetry best-effort */
        }
        break;
      }

      // C5: truncation already ledgered above — do not open application_error; stop after bounded retry.
      if (isTruncationFailure) {
        break;
      }

      // Already-open circuit: wait once (TPM) or fail closed (RPD) — do not re-record as a new failure.
      if (/open circuit|Circuit open/i.test(lastError)) {
        const openNow = isCircuitOpen(circuitModel);
        if (openNow.state.lastFailureClass === "rpd_exhausted" || openNow.state.lastFailureClass === "tpd_exhausted") {
          break;
        }
        if (attempt < MAX_PLANNER_ATTEMPTS && openNow.remainingMs > 0 && openNow.remainingMs <= 120_000) {
          await new Promise((r) => setTimeout(r, openNow.remainingMs + 250));
          continue;
        }
        break;
      }

      if (isAuthFatal || isRateLimit || isTimeout || isTransientUpstream) {
        const burn = rollingTokenBurnRatio(defaultQuotaScope(circuitModel), quotaProfile);
        const recorded = recordProviderFailure(circuitModel, {
          status: isRateLimit ? 429 : isAuthFatal ? 401 : isTimeout ? 0 : 503,
          message: lastError,
          actualModel: lastRouting.routedModel,
          recentTokenBurnRatio: burn
        });
        const blockedAdmission = /Circuit open|open circuit|Quota governor denied/i.test(lastError);
        try {
          recordProviderRequest({
            model: circuitModel,
            kind: attempt > 1 ? "retry" : "planner_live",
            status: isRateLimit ? 429 : isAuthFatal ? 401 : 0,
            ok: false,
            failureClass: recorded.klass,
            consumedQuota: !blockedAdmission,
            notes: lastError.slice(0, 200),
            latencyMs: Date.now() - tCall,
            retryClassification: attempt > 1 ? "planner_retry" : "planner_first",
            rateLimitMeta: buildSanitizedRateLimitMeta({
              bodyOrMessage: lastError,
              retryAfterMs: parseRetryAfterMs(null, lastError) || recorded.cooldownWaitMs,
              inferredCooldownPolicy: recorded.inferredCooldownPolicy,
              confirmedFailureClass: recorded.klass
            })
          });
        } catch {
          /* budget exhausted */
        }
        // V4.1.1 D: Observe-visible failed attempt (ledger alone is insufficient).
        // Do not fabricate provider usage for blocked/failed attempts.
        try {
          await recordFailedProviderAttemptSpan({
            investigationId: state.investigationId,
            attempt,
            model: circuitModel,
            providerId: lastRouting.routedProvider || provider.id,
            phase: blockedAdmission ? "admission_denied" : "http_failure",
            blocked: blockedAdmission,
            status: isRateLimit ? 429 : isAuthFatal ? 401 : isTimeout ? 0 : 503,
            failureClass: recorded.klass,
            outcome: isRateLimit
              ? "provider_rate_limited"
              : isTimeout
                ? "provider_timeout"
                : "error",
            message: lastError.slice(0, 240),
            willRetry: Boolean(
              recorded.shouldRetrySameModel && attempt < MAX_PLANNER_ATTEMPTS && !opts.signal?.aborted
            )
          });
        } catch {
          /* telemetry best-effort */
        }
        // Day windows: do not keep calling the same exhausted model.
        if (recorded.klass === "rpd_exhausted" || recorded.klass === "tpd_exhausted") break;
        if (recorded.shouldRetrySameModel && attempt < MAX_PLANNER_ATTEMPTS && !opts.signal?.aborted) {
          const waitMs = Math.min(120_000, Math.max(1_000, recorded.cooldownWaitMs));
          if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        if (isAuthFatal) break;
      }

      if (isTimeout && attempt >= 2) break;

      // Schema/validation failures may retry once with corrective note (not identical truncation).
      if (truncationRetryUsed && /empty content|JSON parse|truncated/i.test(lastError)) {
        break;
      }
      correctiveNote = [
        `error: ${lastError}`,
        lastRaw ? `rawPreview: ${lastRaw.slice(0, 240)}` : "rawPreview: <empty>",
        `Remember: action must be one of ${PLAN_ACTIONS.join(", ")} with why≤${WHY_MAX_CHARS}.`,
        'If calling a tool, use {"action":"call_tool","toolName":"<allowed>","why":"..."}.',
        'reject_hypothesis requires hypothesisId+rejectReason; abstain requires missingInformation.'
      ].join("\n");
    }
  }

  const fail = new Error(
    `Live planner failed after ${MAX_PLANNER_ATTEMPTS} attempts: ${lastError || "unknown"}` +
      (lastRaw ? ` | lastRawPreview=${JSON.stringify(lastRaw.slice(0, 240))}` : "")
  ) as Error & { plannerTelemetry?: PlannerExecutionTelemetry & { attempts?: number } };
  // D4: always surface cumulative attempt count on failure telemetry (not stuck at open-time 0).
  fail.plannerTelemetry = {
    ...(lastTelemetry || {
      transportOk: false,
      executionOk: false,
      finishReason: null,
      reasoningTokens: null,
      visibleCompletionTokens: null,
      outputTokens: null,
      totalTokens: null,
      providerReportedTotalTokens: null,
      tokenAccounting: "unavailable",
      reasoningRelation: "unknown",
      contentEmpty: true,
      contentTruncated: false,
      parseStatus: "empty",
      executionClass: "unknown_execution_failure",
      reasoningEffortConfigured: null,
      reasoningEffortHonored: null
    }),
    attempts: MAX_PLANNER_ATTEMPTS
  };
  throw fail;
}

/** Emit Observe span for governor-blocked, HTTP-failed, or transport-unknown planner attempts (no fabricated usage). */
async function recordFailedProviderAttemptSpan(opts: {
  investigationId: string;
  attempt: number;
  model: string;
  providerId: string;
  phase: "admission_denied" | "http_failure" | "retry_outcome" | "transport_outcome_unknown";
  blocked: boolean;
  status: number;
  failureClass: string;
  outcome: "provider_rate_limited" | "provider_timeout" | "error" | "transport_outcome_unknown";
  message: string;
  willRetry?: boolean;
  dispatchCertainty?: string;
  retryPolicy?: string;
  replaySafe?: boolean | null;
  tokenAccounting?: string;
  /** When true, do not invent http.status_code attributes (unknown transport outcomes). */
  omitHttpStatus?: boolean;
}): Promise<void> {
  const attrs: Record<string, unknown> = {
    "logpulse.provider_request.phase": opts.phase,
    "logpulse.blocked": opts.blocked,
    "logpulse.provider_called": !opts.blocked && opts.phase === "http_failure",
    "logpulse.failure_class": opts.failureClass,
    "logpulse.llm.attempts": opts.attempt,
    "logpulse.will_retry": Boolean(opts.willRetry),
    "gen_ai.request.model": opts.model,
    "gen_ai.provider.name": opts.providerId
    // Intentionally omit gen_ai.usage.* — do not fabricate tokens for failed/blocked/unknown attempts.
  };
  if (!opts.omitHttpStatus) {
    attrs["http.status_code"] = opts.status;
    attrs["logpulse.http_status"] = opts.status;
  }
  if (opts.dispatchCertainty) attrs["logpulse.dispatch_certainty"] = opts.dispatchCertainty;
  if (opts.retryPolicy) attrs["logpulse.retry_policy"] = opts.retryPolicy;
  if (opts.replaySafe != null) attrs["logpulse.replay_safe"] = opts.replaySafe;
  if (opts.tokenAccounting) attrs["logpulse.usage.token_accounting"] = opts.tokenAccounting;

  await spanOp(
    "logpulse.provider_attempt",
    {
      kind: "CHAIN",
      sessionId: opts.investigationId,
      investigationId: opts.investigationId,
      input: {
        phase: opts.phase,
        attempt: opts.attempt,
        model: opts.model,
        blocked: opts.blocked,
        dispatchCertainty: opts.dispatchCertainty,
        retryPolicy: opts.retryPolicy,
        replaySafe: opts.replaySafe,
        tokenAccounting: opts.tokenAccounting
      },
      attributes: attrs
    },
    async () => ({
      ok: false,
      phase: opts.phase,
      blocked: opts.blocked,
      failureClass: opts.failureClass,
      dispatchCertainty: opts.dispatchCertainty,
      retryPolicy: opts.retryPolicy,
      replaySafe: opts.replaySafe,
      tokenAccounting: opts.tokenAccounting,
      message: opts.message.slice(0, 240)
    }),
    (out) => ({
      outcome: opts.outcome,
      output: out,
      error: opts.message.slice(0, 240)
    })
  );
}
