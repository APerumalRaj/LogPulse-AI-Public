/**
 * Future AGI TraceAI + local JSONL instrumentation for LogPulse.
 * Uses @traceai/fi-semantic-conventions (fi.span.kind / session.id / input.value)
 * and OTel context propagation. Does not invent token/cost fields.
 */
import { randomBytes } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  context as otelContext,
  SpanStatusCode,
  trace as otelTrace,
  type Context,
  type Span
} from "@opentelemetry/api";

/** When set, spanTool skips emitting a second span for the same logical tool. */
const activeWrapperTool = new AsyncLocalStorage<string | undefined>();

/**
 * Local-only parent/trace stack for JSONL fidelity when FI/OTel exporter is off.
 * Does not replace OTel hierarchy when FI is active.
 */
type LocalTraceState = { traceId: string; stack: string[] };
const localTraceState = new AsyncLocalStorage<LocalTraceState | undefined>();

function newLocalSpanId(): string {
  return randomBytes(8).toString("hex");
}

function newLocalTraceId(): string {
  return randomBytes(16).toString("hex");
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function resolveTraceFile(): string {
  return process.env.LP_TRACE_FILE || join(ROOT, ".omega", "local-traces.jsonl");
}
export const LOCAL_TRACE_FILE = resolveTraceFile();

/** FI docs: AsyncLocalStorage context manager is required for session.id across await. */
let contextManagerEnabled = false;
async function ensureAsyncContextManagerAsync(): Promise<void> {
  if (contextManagerEnabled) return;
  try {
    const mod = await import("@opentelemetry/context-async-hooks");
    const Ctor = (mod as { AsyncLocalStorageContextManager: new () => { enable: () => unknown } })
      .AsyncLocalStorageContextManager;
    otelContext.setGlobalContextManager(new Ctor().enable() as never);
    contextManagerEnabled = true;
  } catch (err) {
    console.error(
      "[trace] AsyncLocalStorageContextManager unavailable — session propagation across await may fail:",
      (err as Error).message
    );
  }
}

/** FI-recognized span kinds (uppercase per FISpanKind enum). */
export type FiSpanKind =
  | "AGENT"
  | "LLM"
  | "TOOL"
  | "CHAIN"
  | "RETRIEVER"
  | "GUARDRAIL"
  | "EVALUATOR";

export type SpanOutcome =
  | "success"
  | "tool_failure"
  | "provider_rate_limited"
  | "provider_timeout"
  | "infrastructure_blocked"
  | "cancelled"
  | "safety_rejection"
  | "investigation_abstention"
  | "insufficient_evidence"
  | "invalid_input"
  | "invalid_model_output"
  | "error";

/** Allowlisted telemetry object keys (nested objects still scanned). Everything else dropped. */
const TELEMETRY_KEY_ALLOWLIST = new Set([
  "investigationId",
  "sessionId",
  "session.id",
  "toolName",
  "tool",
  "name",
  "description",
  "parameters",
  "phase",
  "action",
  "objective",
  "hypothesisCount",
  "toolCount",
  "argsKeys",
  "ok",
  "summary",
  "outcome",
  "statusCode",
  "http.status_code",
  "kind",
  "ms",
  "latencyMs",
  "requestedModel",
  "actualModel",
  "provider",
  "attempts",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "usedLiveModel",
  "fallback",
  "retry",
  "retries",
  "rateLimited",
  "site",
  "envMode",
  "dryRun",
  "hasLogPath",
  "hasLogText",
  "checkpointDir",
  "interrupted",
  "interruptSource",
  "parseStatus",
  "finishReason",
  "transportOk",
  "executionOk",
  "executionClass",
  "reasoningTokens",
  "visibleCompletionTokens",
  "tokenAccounting",
  "contentEmpty",
  "contentTruncated",
  "reasoningEffortConfigured",
  "reasoningEffortHonored",
  "omittedEvidenceIds",
  "criticalAlerts",
  "patterns",
  "findings",
  "count",
  "denied",
  "abstained",
  "abstainReason",
  "path",
  "verified",
  "likely",
  "confirmed",
  "tools",
  "budget",
  "artifact",
  "modelLabel",
  "payload",
  "component",
  "gen_ai.operation.name",
  "gen_ai.usage.input_tokens",
  "gen_ai.usage.output_tokens",
  "gen_ai.usage.total_tokens",
  "gen_ai.usage.reasoning_tokens",
  "gen_ai.response.finish_reasons",
  "logpulse.force_offline",
  "logpulse.component",
  "logpulse.outcome",
  "logpulse.investigation_id",
  "logpulse.llm.attempts",
  "logpulse.usage.reasoning_tokens",
  "logpulse.usage.provider_output_tokens",
  "logpulse.usage.provider_reported_total_tokens",
  "logpulse.usage.total_tokens",
  "logpulse.parent_span_id",
  "logpulse.transport_ok",
  "logpulse.execution_ok",
  "logpulse.interrupt_source",
  "logpulse.interrupt",
  "logpulse.interrupt_stage",
  "logpulse.resume",
  "logpulse.interrupted",
  "logpulse.finish_reason",
  "logpulse.execution_class",
  "logpulse.parse_status",
  "logpulse.content_empty",
  "logpulse.content_truncated",
  "logpulse.usage.token_accounting",
  "logpulse.usage.output_tokens_total",
  "fi.span.kind",
  "gen_ai.span.kind",
  "truncated",
  "preview",
  "error",
  "error.type",
  "type",
  "message",
  "stage",
  "resume",
  "parentName",
  "httpStatus",
  "providerRequest",
  "armed",
  "attempt",
  "at",
  "recoveredAt",
  "priorPhase",
  "pendingTools",
  "modelCalls"
]);

const recentToolInstrument = new Map<string, number>();

function toolDedupeKey(sessionId: string | undefined, toolName: string): string {
  return `${sessionId || "nosession"}::${toolName}`;
}

export function noteLogicalToolSpan(sessionId: string | undefined, toolName: string): void {
  recentToolInstrument.set(toolDedupeKey(sessionId, toolName), Date.now());
}

export function wasLogicalToolRecentlyInstrumented(
  sessionId: string | undefined,
  toolName: string,
  withinMs = 120_000
): boolean {
  const t = recentToolInstrument.get(toolDedupeKey(sessionId, toolName));
  return typeof t === "number" && Date.now() - t < withinMs;
}

export function resetToolDedupeForTests(): void {
  recentToolInstrument.clear();
}

/** Forced-echo / offline deterministic planners are CHAIN, not genuine LLM. */
export function resolveSpanKind(
  name: string,
  opts: {
    kind: FiSpanKind;
    attributes?: Record<string, unknown>;
    llm?: { requestedModel?: string; provider?: string | null };
  }
): FiSpanKind {
  if (opts.kind !== "LLM") return opts.kind;
  const offlineAttr = opts.attributes?.["logpulse.force_offline"] === true;
  const echoModel = /echo/i.test(String(opts.llm?.requestedModel || ""));
  const echoProvider = /forced-echo|echo/i.test(String(opts.llm?.provider || ""));
  const offlineName = /planner\.offline/i.test(name);
  if (offlineAttr || echoModel || echoProvider || offlineName) return "CHAIN";
  return "LLM";
}

export type LocalSpanRec = {
  ts: string;
  name: string;
  kind: FiSpanKind;
  ok: boolean;
  ms: number;
  sessionId?: string;
  investigationId?: string;
  parentName?: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  outcome?: SpanOutcome;
  statusCode?: "OK" | "ERROR" | "UNSET";
  input?: unknown;
  output?: unknown;
  error?: string;
  attributes?: Record<string, unknown>;
};

type FiTracerLike = {
  startActiveSpan: (...args: unknown[]) => unknown;
};

let fiReady: boolean | null = null;
let fiTracer: FiTracerLike | null = null;
let fiProvider: { forceFlush?: () => Promise<void>; getTracer?: (name: string) => unknown } | null = null;

const ATTR = {
  FI_SPAN_KIND: "fi.span.kind",
  GEN_AI_SPAN_KIND: "gen_ai.span.kind",
  SESSION_ID: "session.id",
  USER_ID: "user.id",
  INPUT_VALUE: "input.value",
  OUTPUT_VALUE: "output.value",
  INPUT_MIME: "input.mime_type",
  OUTPUT_MIME: "output.mime_type",
  TOOL_NAME: "tool.name",
  TOOL_DESCRIPTION: "tool.description",
  TOOL_PARAMETERS: "tool.parameters",
  GEN_AI_REQUEST_MODEL: "gen_ai.request.model",
  GEN_AI_RESPONSE_MODEL: "gen_ai.response.model",
  GEN_AI_PROVIDER: "gen_ai.provider.name",
  GEN_AI_INPUT_TOKENS: "gen_ai.usage.input_tokens",
  GEN_AI_OUTPUT_TOKENS: "gen_ai.usage.output_tokens",
  GEN_AI_TOTAL_TOKENS: "gen_ai.usage.total_tokens",
  GEN_AI_REASONING_TOKENS: "gen_ai.usage.reasoning_tokens",
  GEN_AI_FINISH_REASONS: "gen_ai.response.finish_reasons",
  METADATA: "metadata",
  TAG_TAGS: "tag.tags"
} as const;

/** Finish-path planner/LLM telemetry promoted into exported attributes (P1 D1–D3). */
export type FinishTelemetry = {
  finishReason?: string | null;
  transportOk?: boolean;
  executionOk?: boolean;
  executionClass?: string | null;
  parseStatus?: string | null;
  reasoningTokens?: number | null;
  visibleCompletionTokens?: number | null;
  inputTokens?: number | null;
  /** Provider-reported completion total (may include reasoning when unsplit). */
  outputTokens?: number | null;
  /** Normalized total for gen_ai.usage.total_tokens. */
  totalTokens?: number | null;
  /** Raw provider total_tokens when present (may include exclusive reasoning). */
  providerReportedTotalTokens?: number | null;
  /** inclusive | exclusive | unknown — exclusive: reasoning not subset of provider output. */
  reasoningRelation?: string | null;
  tokenAccounting?: string | null;
  attempts?: number | null;
  contentEmpty?: boolean;
  contentTruncated?: boolean;
  reasoningEffortConfigured?: string | null;
  httpStatus?: number | null;
};

export function extractFinishTelemetry(output: unknown): FinishTelemetry {
  if (!output || typeof output !== "object") return {};
  const o = output as Record<string, unknown>;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
  const str = (v: unknown): string | null => (typeof v === "string" ? v : v == null ? null : String(v));
  return {
    finishReason: o.finishReason === undefined ? undefined : str(o.finishReason),
    transportOk: bool(o.transportOk),
    executionOk: bool(o.executionOk),
    executionClass: o.executionClass === undefined ? undefined : str(o.executionClass),
    parseStatus: o.parseStatus === undefined ? undefined : str(o.parseStatus),
    reasoningTokens: num(o.reasoningTokens),
    visibleCompletionTokens: num(o.visibleCompletionTokens),
    inputTokens: num(o.inputTokens),
    outputTokens: num(o.outputTokens),
    totalTokens: num(o.totalTokens),
    providerReportedTotalTokens: num(o.providerReportedTotalTokens),
    reasoningRelation: o.reasoningRelation === undefined ? undefined : str(o.reasoningRelation),
    tokenAccounting: o.tokenAccounting === undefined ? undefined : str(o.tokenAccounting),
    attempts: num(o.attempts),
    contentEmpty: bool(o.contentEmpty),
    contentTruncated: bool(o.contentTruncated),
    reasoningEffortConfigured:
      o.reasoningEffortConfigured === undefined ? undefined : str(o.reasoningEffortConfigured),
    httpStatus: num(o.httpStatus)
  };
}

/**
 * Build exported usage/finish/transport attributes from finish telemetry.
 * Unknown usage is omitted (never forged as 0). Split accounting never double-counts reasoning into output_tokens.
 */
export function buildPromotedTelemetryAttributes(telem: FinishTelemetry): Record<string, unknown> {
  const attrs: Record<string, unknown> = {};

  if (telem.finishReason != null && telem.finishReason !== "") {
    attrs[ATTR.GEN_AI_FINISH_REASONS] = telem.finishReason;
    attrs.finishReason = telem.finishReason;
  }

  if (typeof telem.transportOk === "boolean") {
    attrs["logpulse.transport_ok"] = telem.transportOk;
    attrs.transportOk = telem.transportOk;
  }
  if (typeof telem.executionOk === "boolean") {
    attrs["logpulse.execution_ok"] = telem.executionOk;
    attrs.executionOk = telem.executionOk;
  }
  if (telem.executionClass != null && telem.executionClass !== "") {
    attrs.executionClass = telem.executionClass;
  }
  if (telem.parseStatus != null && telem.parseStatus !== "") {
    attrs.parseStatus = telem.parseStatus;
  }
  if (typeof telem.contentEmpty === "boolean") attrs.contentEmpty = telem.contentEmpty;
  if (typeof telem.contentTruncated === "boolean") attrs.contentTruncated = telem.contentTruncated;
  if (telem.reasoningEffortConfigured != null) {
    attrs.reasoningEffortConfigured = telem.reasoningEffortConfigured;
  }
  if (typeof telem.attempts === "number") {
    attrs["logpulse.llm.attempts"] = telem.attempts;
    attrs.attempts = telem.attempts;
  }
  if (typeof telem.httpStatus === "number") attrs.httpStatus = telem.httpStatus;

  const accounting = telem.tokenAccounting;
  const hasAnyUsage =
    typeof telem.inputTokens === "number" ||
    typeof telem.outputTokens === "number" ||
    typeof telem.reasoningTokens === "number" ||
    typeof telem.visibleCompletionTokens === "number" ||
    typeof telem.totalTokens === "number";

  if (accounting === "unavailable" || (!hasAnyUsage && accounting == null)) {
    if (accounting === "unavailable") attrs.tokenAccounting = "unavailable";
    return attrs;
  }

  if (accounting) attrs.tokenAccounting = accounting;

  if (typeof telem.inputTokens === "number") {
    attrs[ATTR.GEN_AI_INPUT_TOKENS] = telem.inputTokens;
    attrs.inputTokens = telem.inputTokens;
  }

  if (telem.reasoningRelation) {
    attrs["logpulse.usage.reasoning_relation"] = telem.reasoningRelation;
    attrs.reasoningRelation = telem.reasoningRelation;
  }

  if (accounting === "split") {
    if (typeof telem.reasoningTokens === "number") {
      attrs[ATTR.GEN_AI_REASONING_TOKENS] = telem.reasoningTokens;
      attrs["logpulse.usage.reasoning_tokens"] = telem.reasoningTokens;
      attrs.reasoningTokens = telem.reasoningTokens;
    }
    // Visible completion only in gen_ai.usage.output_tokens — do not add reasoning.
    // Exclusive relation: visible already equals provider output (not zeroed).
    if (typeof telem.visibleCompletionTokens === "number") {
      attrs[ATTR.GEN_AI_OUTPUT_TOKENS] = telem.visibleCompletionTokens;
      attrs.visibleCompletionTokens = telem.visibleCompletionTokens;
    }
    if (typeof telem.outputTokens === "number") {
      attrs["logpulse.usage.provider_output_tokens"] = telem.outputTokens;
      attrs.outputTokens = telem.outputTokens;
    }
    if (typeof telem.providerReportedTotalTokens === "number") {
      attrs["logpulse.usage.provider_reported_total_tokens"] = telem.providerReportedTotalTokens;
    }
    // Normalized total: exclusive → input+provider_output (already in telem.totalTokens when built).
    // Never inflate via input+visible+reasoning when exclusive reasoning > output.
    const total =
      typeof telem.totalTokens === "number"
        ? telem.totalTokens
        : typeof telem.outputTokens === "number"
          ? (typeof telem.inputTokens === "number" ? telem.inputTokens : 0) + telem.outputTokens
          : null;
    if (typeof telem.totalTokens === "number" || total != null) {
      attrs[ATTR.GEN_AI_TOTAL_TOKENS] = typeof telem.totalTokens === "number" ? telem.totalTokens : total!;
      attrs["logpulse.usage.total_tokens"] = attrs[ATTR.GEN_AI_TOTAL_TOKENS];
      attrs.totalTokens = attrs[ATTR.GEN_AI_TOTAL_TOKENS];
    }
  } else {
    // unsplit or unspecified with some usage: provider output_tokens as-is; do not invent reasoning split
    if (typeof telem.outputTokens === "number") {
      attrs[ATTR.GEN_AI_OUTPUT_TOKENS] = telem.outputTokens;
      attrs.outputTokens = telem.outputTokens;
    }
    if (typeof telem.reasoningTokens === "number") {
      attrs[ATTR.GEN_AI_REASONING_TOKENS] = telem.reasoningTokens;
      attrs["logpulse.usage.reasoning_tokens"] = telem.reasoningTokens;
      attrs.reasoningTokens = telem.reasoningTokens;
    }
    if (typeof telem.visibleCompletionTokens === "number") {
      attrs.visibleCompletionTokens = telem.visibleCompletionTokens;
    }
    if (typeof telem.totalTokens === "number") {
      attrs[ATTR.GEN_AI_TOTAL_TOKENS] = telem.totalTokens;
      attrs.totalTokens = telem.totalTokens;
    } else if (typeof telem.inputTokens === "number" || typeof telem.outputTokens === "number") {
      const t =
        (typeof telem.inputTokens === "number" ? telem.inputTokens : 0) +
        (typeof telem.outputTokens === "number" ? telem.outputTokens : 0);
      attrs[ATTR.GEN_AI_TOTAL_TOKENS] = t;
      attrs.totalTokens = t;
    }
    if (!accounting && hasAnyUsage) attrs.tokenAccounting = "unsplit";
  }

  return attrs;
}

export async function initTracing(): Promise<{ mode: "futureagi" | "local" }> {
  if (fiReady !== null) return { mode: fiReady ? "futureagi" : "local" };
  await ensureAsyncContextManagerAsync();
  await mkdir(dirname(resolveTraceFile()), { recursive: true });

  try {
    const { ensureObserveCredentials } = await import("./env-hygiene.ts");
    ensureObserveCredentials();
  } catch {
    /* optional */
  }

  // Offline/local capture force (unit tests / mocked observability)
  if (process.env.LP_TRACE_FORCE_LOCAL === "1") {
    fiReady = false;
    return { mode: "local" };
  }

  const key = process.env.FI_API_KEY || process.env.FUTUREAGI_API_KEY || "";
  const secret = process.env.FI_SECRET_KEY || process.env.FUTUREAGI_SECRET_KEY || "";
  if (!key || !secret) {
    fiReady = false;
    return { mode: "local" };
  }

  try {
    const mod = await import("@traceai/fi-core");
    const register = (mod as { register?: Function }).register;
    const ProjectType = (mod as { ProjectType?: { OBSERVE: unknown } }).ProjectType;
    const FITracer = (
      mod as { FITracer?: new (opts: { tracer: unknown }) => FiTracerLike }
    ).FITracer;
    if (typeof register !== "function") throw new Error("register missing");

    const provider = register({
      projectName: process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega",
      projectType: ProjectType?.OBSERVE,
      verbose: process.env.FI_VERBOSE === "1",
      setGlobalTracerProvider: true,
      batch: false
    }) as { getTracer?: (name: string) => unknown; forceFlush?: () => Promise<void> };

    const otelTracer = provider?.getTracer?.("logpulse-omega");
    if (!otelTracer) throw new Error("register() did not return a TracerProvider");

    fiTracer = FITracer ? new FITracer({ tracer: otelTracer }) : (otelTracer as FiTracerLike);
    fiProvider = provider;
    fiReady = true;
    console.error(
      "[trace] Future AGI TraceAI registered (OBSERVE) project=",
      process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega"
    );
    return { mode: "futureagi" };
  } catch (err) {
    fiReady = false;
    fiTracer = null;
    fiProvider = null;
    console.error("[trace] Future AGI TraceAI register failed; using local JSONL only:", (err as Error).message);
    return { mode: "local" };
  }
}

export async function flushTracing(): Promise<{ ok: boolean; detail: string }> {
  await initTracing();
  if (fiProvider && typeof fiProvider.forceFlush === "function") {
    await fiProvider.forceFlush();
    return { ok: true, detail: "fiProvider.forceFlush()" };
  }
  try {
    const provider = otelTrace.getTracerProvider() as { forceFlush?: () => Promise<void> };
    if (typeof provider.forceFlush === "function") {
      await provider.forceFlush();
      return { ok: true, detail: "global TracerProvider.forceFlush()" };
    }
  } catch {
    /* optional */
  }
  return { ok: false, detail: "forceFlush unavailable — confirm spans manually in Observe dashboard" };
}

function sanitizeString(s: string): string {
  let out = s
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(sk-|api[_-]?key|secret|password|token)[=:]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/\bFI_(API|SECRET)_KEY\b/gi, "FI_*_KEY")
    .replace(/\bAGENTCC_API_KEY\b/gi, "AGENTCC_API_KEY")
    .replace(/\bAIza[0-9A-Za-z\-_]{20,}/g, "[REDACTED_GOOGLE_KEY]")
    .replace(/\bghp_[A-Za-z0-9]{20,}/g, "[REDACTED_GH_TOKEN]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[REDACTED_SECRET]")
    // Absolute paths (Windows + POSIX)
    .replace(/[A-Za-z]:\\[^\s"']+/g, "[PATH]")
    .replace(/\/(?:home|Users|var|tmp|opt|etc)\/[^\s"']+/g, "[PATH]");
  if (out.length > 1200) out = out.slice(0, 1200) + "…[truncated]";
  return out;
}

/**
 * Allowlist-based sanitization before telemetry export.
 * Non-allowlisted object keys are dropped; strings are path/secret-scrubbed.
 */
export function redactTelemetry(v: unknown, depth = 0): unknown {
  if (v == null) return v;
  if (depth > 6) return "[max-depth]";
  if (typeof v === "string") return sanitizeString(v);
  if (typeof v !== "object") return v;
  if (Array.isArray(v)) return v.slice(0, 40).map((x) => redactTelemetry(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!TELEMETRY_KEY_ALLOWLIST.has(k) && !k.startsWith("gen_ai.") && !k.startsWith("fi.") && !k.startsWith("logpulse.")) {
      continue; // allowlist drop
    }
    if (
      /api[_-]?key|secret|password|authorization|credential|private.?gt|ground.?truth|expectedRca|hidden.?reasoning|proprietary|sourceCode|customer.?log|logText|sourceText|fileContent|rawLog|stackText|javaSource|repoSnippet/i.test(
        k
      )
    ) {
      out[k] = typeof val === "string" ? `[omitted len=${val.length}]` : "[REDACTED]";
      continue;
    }
    out[k] = redactTelemetry(val, depth + 1);
  }
  try {
    const s = JSON.stringify(out);
    if (s.length > 4000) return { truncated: true, preview: s.slice(0, 4000) };
  } catch {
    return String(v).slice(0, 500);
  }
  return out;
}

function withCloudParityAttrs(rec: LocalSpanRec): LocalSpanRec {
  const attrs: Record<string, unknown> = { ...(rec.attributes || {}) };
  attrs[ATTR.FI_SPAN_KIND] = rec.kind;
  attrs[ATTR.GEN_AI_SPAN_KIND] = rec.kind;
  if (rec.sessionId) attrs[ATTR.SESSION_ID] = rec.sessionId;
  if (rec.investigationId) attrs["logpulse.investigation_id"] = rec.investigationId;
  if (rec.outcome) attrs["logpulse.outcome"] = rec.outcome;
  return { ...rec, attributes: attrs };
}

async function appendLocal(rec: LocalSpanRec): Promise<void> {
  const file = resolveTraceFile();
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, JSON.stringify(withCloudParityAttrs(rec)) + "\n", "utf8");
}

async function withSessionContext<T>(sessionId: string, fn: (ctx: Context) => Promise<T>): Promise<T> {
  let ctx = otelContext.active();
  try {
    const { setSession } = await import("@traceai/fi-core");
    ctx = setSession(ctx, { sessionId });
  } catch {
    /* local-only: still stamp attributes manually */
  }
  return await otelContext.with(ctx, () => fn(ctx));
}

/** Exported for offline taxonomy regression — abstention/insufficient/invalid ≠ infra ERROR. */
export function statusForOutcome(outcome: SpanOutcome): { code: SpanStatusCode; message?: string } {
  switch (outcome) {
    case "success":
    case "investigation_abstention":
    case "insufficient_evidence":
    case "invalid_input":
    case "safety_rejection":
    case "cancelled":
      return { code: SpanStatusCode.OK };
    case "tool_failure":
    case "provider_rate_limited":
    case "provider_timeout":
    case "infrastructure_blocked":
    case "invalid_model_output":
    case "error":
      return { code: SpanStatusCode.ERROR, message: outcome };
    default:
      return { code: SpanStatusCode.UNSET };
  }
}

/** Classify tool execute payloads so wrapper vs tools.ts stay consistent. */
export function classifyToolPayload(out: unknown): SpanOutcome {
  const root = (out || {}) as Record<string, unknown>;
  const content =
    root.content && typeof root.content === "object" ? (root.content as Record<string, unknown>) : root;
  if (content.denied === true) return "safety_rejection";
  if (content.abstained === true) {
    const reason = String(content.abstainReason || content.sourceOrigin || "");
    if (/missing-investigation|EMPTY_INPUT|invalid/i.test(reason)) return "invalid_input";
    if (/insufficient|sparse|no.?evidence/i.test(reason)) return "insufficient_evidence";
    return "investigation_abstention";
  }
  if (content.ok === false) return "tool_failure";
  return "success";
}

export function statusLabel(outcome: SpanOutcome): "OK" | "ERROR" | "UNSET" {
  const st = statusForOutcome(outcome);
  if (st.code === SpanStatusCode.OK) return "OK";
  if (st.code === SpanStatusCode.ERROR) return "ERROR";
  return "UNSET";
}

async function readActiveSessionId(): Promise<string | undefined> {
  try {
    const { getSession } = await import("@traceai/fi-core");
    const session = getSession?.(otelContext.active()) as { sessionId?: string } | undefined;
    return session?.sessionId || undefined;
  } catch {
    return undefined;
  }
}

function investigationIdFromInput(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const id = (input as { investigationId?: unknown }).investigationId;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

export type SpanOptions = {
  kind: FiSpanKind;
  sessionId?: string;
  investigationId?: string;
  input?: unknown;
  attributes?: Record<string, unknown>;
  tool?: { name: string; description?: string; parameters?: Record<string, unknown> };
  llm?: {
    requestedModel?: string;
    actualModel?: string | null;
    provider?: string | null;
    inputTokens?: number | null;
    outputTokens?: number | null;
    attempts?: number;
  };
  parentName?: string;
  links?: Array<{ traceId: string; spanId: string }>;
};

export type SpanResultMeta = {
  outcome?: SpanOutcome;
  output?: unknown;
  error?: string;
};

/**
 * Primary instrumentation helper. Always writes local JSONL; optionally exports via FITracer.
 */
export async function spanOp<T>(
  name: string,
  opts: SpanOptions,
  fn: () => Promise<T>,
  finish?: (result: T | undefined, err: unknown | null) => SpanResultMeta
): Promise<T> {
  await initTracing();
  const start = Date.now();
  const sessionId = opts.sessionId || opts.investigationId;
  const kind = resolveSpanKind(name, opts);

  const logicalTool = opts.tool?.name || (/^tool\./.test(name) ? name.replace(/^tool\./, "") : undefined);

  // Suppress duplicate wrapper tool.* spans when tools.ts already instrumented the same logical tool
  // (bootstrap path: execute/spanTool first, then post-hoc tool.* span).
  if (/^tool\./.test(name) && sessionId && logicalTool && wasLogicalToolRecentlyInstrumented(sessionId, logicalTool)) {
    return fn();
  }

  const writeSpanRecord = async (
    meta: SpanResultMeta,
    ids: { traceId?: string; spanId?: string; parentSpanId?: string },
    activeSpan: Span | null | undefined
  ): Promise<{ outcome: SpanOutcome; st: { code: SpanStatusCode; message?: string } }> => {
    const outcome = meta.outcome || "success";
    const st = statusForOutcome(outcome);
    const telem = extractFinishTelemetry(meta.output);
    const promoted = buildPromotedTelemetryAttributes(telem);
    if (ids.parentSpanId) {
      promoted["logpulse.parent_span_id"] = ids.parentSpanId;
    }
    const attributes = redactTelemetry({
      ...opts.attributes,
      ...(opts.llm || {}),
      ...(opts.tool || {}),
      ...promoted
    }) as Record<string, unknown>;
    await appendLocal({
      ts: new Date().toISOString(),
      name,
      kind,
      ok: st.code !== SpanStatusCode.ERROR,
      ms: Date.now() - start,
      sessionId,
      investigationId: opts.investigationId,
      parentName: opts.parentName,
      traceId: ids.traceId,
      spanId: ids.spanId,
      parentSpanId: ids.parentSpanId,
      outcome,
      statusCode: st.code === SpanStatusCode.OK ? "OK" : st.code === SpanStatusCode.ERROR ? "ERROR" : "UNSET",
      input: redactTelemetry(opts.input),
      output: redactTelemetry(meta.output),
      error: meta.error ? sanitizeString(String(meta.error)) : undefined,
      attributes
    });
    if (activeSpan) {
      applyCloudAttributes(activeSpan, { ...opts, kind }, meta, st, ids.parentSpanId);
      activeSpan.end();
    }
    return { outcome, st };
  };

  const runBody = async (
    activeSpan: Span | null | undefined,
    ids: { traceId?: string; spanId?: string; parentSpanId?: string }
  ): Promise<T> => {
    try {
      const result = await fn();
      const meta = finish?.(result, null) || { outcome: "success" as SpanOutcome, output: result };
      if (logicalTool) noteLogicalToolSpan(sessionId, logicalTool);
      const sc = activeSpan?.spanContext();
      await writeSpanRecord(
        meta,
        {
          traceId: sc?.traceId || ids.traceId,
          spanId: sc?.spanId || ids.spanId,
          parentSpanId: ids.parentSpanId
        },
        activeSpan
      );
      return result as T;
    } catch (e) {
      const meta = finish?.(undefined, e) || {
        outcome: "error" as SpanOutcome,
        error: (e as Error).message
      };
      const sc = activeSpan?.spanContext();
      if (activeSpan && meta.outcome !== "success") {
        try {
          activeSpan.recordException?.(e as Error);
        } catch {
          /* ignore */
        }
      }
      await writeSpanRecord(
        meta,
        {
          traceId: sc?.traceId || ids.traceId,
          spanId: sc?.spanId || ids.spanId,
          parentSpanId: ids.parentSpanId
        },
        activeSpan
      );
      throw e;
    }
  };

  const invoke = async (): Promise<T> => {
    // Capture parent BEFORE starting child (OTel active span is the parent).
    let parentSpanId: string | undefined;
    try {
      const parentSc = otelTrace.getActiveSpan()?.spanContext();
      if (parentSc && isValidOtelSpanId(parentSc.spanId)) parentSpanId = parentSc.spanId;
    } catch {
      /* ignore */
    }

    if (!fiTracer?.startActiveSpan) {
      // Local JSONL hierarchy mirror — does not affect cloud OTel when FI is off.
      const prev = localTraceState.getStore();
      const traceId = prev?.traceId || newLocalTraceId();
      const stack = prev?.stack ? [...prev.stack] : [];
      const localParent = parentSpanId || stack[stack.length - 1];
      const spanId = newLocalSpanId();
      const next: LocalTraceState = { traceId, stack: [...stack, spanId] };
      return localTraceState.run(next, () =>
        runBody(null, { traceId, spanId, parentSpanId: localParent })
      );
    }

    const attrs: Record<string, unknown> = {
      [ATTR.FI_SPAN_KIND]: kind,
      [ATTR.GEN_AI_SPAN_KIND]: kind,
      ...(sessionId ? { [ATTR.SESSION_ID]: sessionId } : {}),
      ...(opts.investigationId ? { "logpulse.investigation_id": opts.investigationId } : {}),
      [ATTR.INPUT_MIME]: "application/json",
      [ATTR.OUTPUT_MIME]: "application/json"
    };
    if (parentSpanId) attrs["logpulse.parent_span_id"] = parentSpanId;
    if (opts.input !== undefined) {
      attrs[ATTR.INPUT_VALUE] = JSON.stringify(redactTelemetry(opts.input)).slice(0, 4000);
    }
    if (opts.tool) {
      attrs[ATTR.TOOL_NAME] = opts.tool.name;
      if (opts.tool.description) attrs[ATTR.TOOL_DESCRIPTION] = opts.tool.description;
      if (opts.tool.parameters) attrs[ATTR.TOOL_PARAMETERS] = JSON.stringify(redactTelemetry(opts.tool.parameters));
    }
    if (opts.llm) {
      if (opts.llm.requestedModel) attrs[ATTR.GEN_AI_REQUEST_MODEL] = opts.llm.requestedModel;
      if (opts.llm.actualModel) attrs[ATTR.GEN_AI_RESPONSE_MODEL] = opts.llm.actualModel;
      if (opts.llm.provider) attrs[ATTR.GEN_AI_PROVIDER] = opts.llm.provider;
      // Open-time usage only if already known; finish path overwrites via applyCloudAttributes.
      if (typeof opts.llm.inputTokens === "number") attrs[ATTR.GEN_AI_INPUT_TOKENS] = opts.llm.inputTokens;
      if (typeof opts.llm.outputTokens === "number") attrs[ATTR.GEN_AI_OUTPUT_TOKENS] = opts.llm.outputTokens;
      if (typeof opts.llm.attempts === "number") attrs["logpulse.llm.attempts"] = opts.llm.attempts;
    }
    if (opts.attributes) {
      for (const [k, v] of Object.entries(opts.attributes)) {
        if (v == null) continue;
        attrs[k] = typeof v === "object" ? JSON.stringify(redactTelemetry(v)).slice(0, 2000) : (v as string | number | boolean);
      }
    }

    const startOpts: { attributes: Record<string, unknown>; links?: Array<{ context: { traceId: string; spanId: string; traceFlags: number } }> } = {
      attributes: attrs
    };
    if (opts.links?.length) {
      startOpts.links = opts.links.map((l) => ({
        context: { traceId: l.traceId, spanId: l.spanId, traceFlags: 1 }
      }));
    }

    try {
      return (await fiTracer.startActiveSpan(name, startOpts, async (span: Span) =>
        runBody(span, { parentSpanId })
      )) as T;
    } catch (err) {
      if ((err as Error).message?.includes("startSpan") || (err as Error).message?.includes("Cannot read")) {
        console.error("[trace] FITracer span failed; continuing with local spans:", (err as Error).message);
        const prev = localTraceState.getStore();
        const traceId = prev?.traceId || newLocalTraceId();
        const stack = prev?.stack ? [...prev.stack] : [];
        const localParent = parentSpanId || stack[stack.length - 1];
        const spanId = newLocalSpanId();
        return localTraceState.run({ traceId, stack: [...stack, spanId] }, () =>
          runBody(null, { traceId, spanId, parentSpanId: localParent })
        );
      }
      throw err;
    }
  };

  const runWithScopes = async (): Promise<T> => {
    if (sessionId) return withSessionContext(sessionId, () => invoke());
    return invoke();
  };

  // Planner/adaptive-runner wraps executeDiagnosticTool in tool.* — mark scope so spanTool does not double-count.
  if (/^tool\./.test(name) && logicalTool) {
    return activeWrapperTool.run(logicalTool, () => runWithScopes());
  }
  return runWithScopes();
}

function applyCloudAttributes(
  span: Span,
  opts: SpanOptions,
  meta: SpanResultMeta,
  st: { code: SpanStatusCode; message?: string },
  parentSpanId?: string
): void {
  try {
    if (meta.output !== undefined) {
      span.setAttribute?.(ATTR.OUTPUT_VALUE, JSON.stringify(redactTelemetry(meta.output)).slice(0, 4000));
    }
    if (meta.outcome) span.setAttribute?.("logpulse.outcome", meta.outcome);
    if (meta.error) span.setAttribute?.("error.type", meta.outcome || "error");
    if (opts.llm?.actualModel) span.setAttribute?.(ATTR.GEN_AI_RESPONSE_MODEL, opts.llm.actualModel);
    if (opts.llm?.requestedModel) span.setAttribute?.(ATTR.GEN_AI_REQUEST_MODEL, opts.llm.requestedModel);
    if (opts.llm?.provider) span.setAttribute?.(ATTR.GEN_AI_PROVIDER, opts.llm.provider);

    // ATLAS may mutate opts.attributes at finish (promotePlannerFinishTelemetry); mirror before promotion wins.
    if (opts.attributes) {
      for (const [k, v] of Object.entries(opts.attributes)) {
        if (v == null) continue;
        if (!(k.startsWith("logpulse.") || k.startsWith("gen_ai.") || k.startsWith("fi."))) continue;
        span.setAttribute?.(
          k,
          typeof v === "object" ? JSON.stringify(redactTelemetry(v)).slice(0, 2000) : (v as string | number | boolean)
        );
      }
    }

    const telem = extractFinishTelemetry(meta.output);
    // Prefer finish-path usage over stale open-time opts.llm tokens.
    const promoted = buildPromotedTelemetryAttributes(telem);
    if (parentSpanId) promoted["logpulse.parent_span_id"] = parentSpanId;

    // If finish telem has no usage but opts.llm does, apply opts only when present (still no forged zeros).
    if (
      telem.tokenAccounting !== "unavailable" &&
      typeof telem.inputTokens !== "number" &&
      typeof opts.llm?.inputTokens === "number"
    ) {
      promoted[ATTR.GEN_AI_INPUT_TOKENS] = opts.llm.inputTokens;
    }
    if (
      telem.tokenAccounting !== "unavailable" &&
      typeof telem.outputTokens !== "number" &&
      typeof telem.visibleCompletionTokens !== "number" &&
      typeof opts.llm?.outputTokens === "number"
    ) {
      promoted[ATTR.GEN_AI_OUTPUT_TOKENS] = opts.llm.outputTokens;
    }

    for (const [k, v] of Object.entries(promoted)) {
      if (v == null) continue;
      span.setAttribute?.(k, v as string | number | boolean);
    }
    span.setStatus?.({ code: st.code, message: st.message });
  } catch {
    /* ignore attribute failures */
  }
}

/**
 * D4 — Pre-dispatch provider request visibility (session-bound).
 * ATLAS should call before HTTP send so 504/timeout still leave an Observe record.
 */
export async function spanProviderRequest(opts: {
  sessionId: string;
  investigationId?: string;
  attempt: number;
  model?: string;
  provider?: string;
  phase?: "pre_dispatch" | "post_dispatch" | "failed";
}): Promise<{ armed: boolean; attempt: number; at: string }> {
  const phase = opts.phase || "pre_dispatch";
  return spanOp(
    "logpulse.provider_request",
    {
      kind: "CHAIN",
      sessionId: opts.sessionId,
      investigationId: opts.investigationId || opts.sessionId,
      input: { phase, attempt: opts.attempt, model: opts.model },
      llm: {
        requestedModel: opts.model,
        provider: opts.provider,
        attempts: opts.attempt
      },
      attributes: {
        "logpulse.provider_request.phase": phase,
        "logpulse.llm.attempts": opts.attempt,
        "gen_ai.operation.name": "chat"
      }
    },
    async () => ({ armed: true, attempt: opts.attempt, at: new Date().toISOString() }),
    (out) => ({ outcome: "success", output: out })
  );
}

/**
 * D4 — Recovery-side abrupt interruption record from durable checkpoint evidence only.
 * Never fabricates pre-crash span completion, error events, or termination timestamps.
 */
export async function recordAbruptInterruptRecovery(opts: {
  sessionId: string;
  investigationId?: string;
  priorPhase?: string;
  interruptSource?: "abrupt_process_exit" | "controlled_interrupt" | "resume";
  pendingTools?: number;
  modelCalls?: number;
  /** Recovery wall-clock only — do not invent pre-crash end time. */
  recoveredAt?: string;
}): Promise<{ ok: true; resume: true; interruptSource: string; recoveredAt: string }> {
  const interruptSource = opts.interruptSource || "abrupt_process_exit";
  const recoveredAt = opts.recoveredAt || new Date().toISOString();
  return spanOp(
    "logpulse.recovery",
    {
      kind: "CHAIN",
      sessionId: opts.sessionId,
      investigationId: opts.investigationId || opts.sessionId,
      input: {
        resume: true,
        priorPhase: opts.priorPhase,
        interruptSource
      },
      attributes: {
        "logpulse.resume": true,
        "logpulse.interrupted":
          interruptSource === "abrupt_process_exit" || interruptSource === "controlled_interrupt",
        "logpulse.interrupt_source": interruptSource,
        "logpulse.recovery.prior_phase": opts.priorPhase,
        "logpulse.recovery.pending_tools": opts.pendingTools ?? 0,
        "logpulse.recovery.model_calls": opts.modelCalls ?? 0
      }
    },
    async () => ({
      ok: true as const,
      resume: true as const,
      interrupted: true,
      interruptSource,
      priorPhase: opts.priorPhase,
      recoveredAt
    }),
    (out) => ({ outcome: "success", output: out })
  );
}

/** Back-compat wrapper used by tools.ts / evals — inherits session.id when available. */
export async function spanTool<T>(
  name: string,
  input: unknown,
  fn: () => Promise<T>,
  kind: FiSpanKind | "TOOL" | "AGENT" | "CHAIN" | "EVALUATOR" | "GUARDRAIL" = "TOOL"
): Promise<T> {
  const fiKind = (kind as FiSpanKind) || "TOOL";
  const fromInput = investigationIdFromInput(input);
  const fromCtx = await readActiveSessionId();
  const sessionId = fromInput || fromCtx;
  // Outer adaptive-runner tool.* span already open for this tool — avoid duplicate.
  if (activeWrapperTool.getStore() === name) {
    return fn();
  }
  return spanOp(
    name,
    {
      kind: fiKind,
      sessionId,
      investigationId: fromInput || sessionId,
      input,
      tool:
        fiKind === "TOOL"
          ? {
              name,
              parameters:
                typeof input === "object" && input ? (input as Record<string, unknown>) : {}
            }
          : undefined
    },
    fn,
    (out, err) => {
      if (err) return { outcome: "tool_failure" as SpanOutcome, error: (err as Error).message };
      const outcome = classifyToolPayload(out);
      return { outcome, output: out };
    }
  );
}

/** Run work under a durable investigation session.id (parent AGENT span). */
export async function withInvestigationSpan<T>(
  investigationId: string,
  input: unknown,
  fn: () => Promise<T>,
  opts?: { resumeLink?: { traceId: string; spanId: string }; userObjective?: string }
): Promise<T> {
  return spanOp(
    "logpulse.investigation",
    {
      kind: "AGENT",
      sessionId: investigationId,
      investigationId,
      input: {
        investigationId,
        objective: opts?.userObjective,
        payload: input
      },
      attributes: {
        "logpulse.component": "adaptive-runner",
        [ATTR.TAG_TAGS]: JSON.stringify(["investigation", "v4"]),
        [ATTR.METADATA]: JSON.stringify({ investigationId, vision: "five-zeros" })
      },
      links: opts?.resumeLink ? [opts.resumeLink] : undefined
    },
    fn,
    (out, err) => {
      if (err) {
        const msg = String((err as Error).message || err);
        let outcome: SpanOutcome = "error";
        if (/429|rate_limit|rpd_exhausted|tpm/i.test(msg)) outcome = "provider_rate_limited";
        else if (/timeout|Deadline/i.test(msg)) outcome = "provider_timeout";
        return { outcome, error: msg };
      }
      const phase = (out as { state?: { phase?: string } })?.state?.phase;
      if (phase === "abstained") return { outcome: "investigation_abstention", output: summarizeInvestigationOut(out) };
      if (phase === "cancelled" || phase === "denied") return { outcome: "cancelled", output: summarizeInvestigationOut(out) };
      return { outcome: "success", output: summarizeInvestigationOut(out) };
    }
  );
}

function summarizeInvestigationOut(out: unknown): unknown {
  const o = out as {
    state?: { phase?: string; investigationId?: string; budget?: unknown; completedTools?: Array<{ name: string }> };
    usedLiveModel?: boolean;
    modelLabel?: string;
    incidentArtifactPath?: string;
  };
  return redactTelemetry({
    investigationId: o?.state?.investigationId,
    phase: o?.state?.phase,
    usedLiveModel: o?.usedLiveModel,
    modelLabel: o?.modelLabel,
    toolNames: o?.state?.completedTools?.map((t) => t.name),
    budget: o?.state?.budget,
    artifact: Boolean(o?.incidentArtifactPath)
  });
}

export function resetTracingForTests(): void {
  fiReady = null;
  fiTracer = null;
  fiProvider = null;
  // Keep contextManagerEnabled — re-setting the global manager is unnecessary across tests.
}

/** Valid OTel IDs only — never fabricate continuity across restarts. */
export function isValidOtelTraceId(id: string | undefined | null): boolean {
  return typeof id === "string" && /^[0-9a-f]{32}$/i.test(id);
}

export function isValidOtelSpanId(id: string | undefined | null): boolean {
  return typeof id === "string" && /^[0-9a-f]{16}$/i.test(id);
}

/** Snapshot of the active span context when FI/OTel is live; undefined in local-only mode. */
export function captureActiveSpanLink(): { traceId: string; spanId: string } | undefined {
  try {
    const span = otelTrace.getActiveSpan();
    const sc = span?.spanContext();
    if (sc && isValidOtelTraceId(sc.traceId) && isValidOtelSpanId(sc.spanId)) {
      return { traceId: sc.traceId, spanId: sc.spanId };
    }
  } catch {
    /* local-only */
  }
  return undefined;
}
