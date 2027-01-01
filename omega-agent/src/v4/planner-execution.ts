/**
 * C5 — Honest planner execution classification (transport vs execution).
 * Offline-safe; no live I/O.
 */

export type PlannerParseStatus =
  | "ok"
  | "empty"
  | "truncated_json"
  | "malformed_json"
  | "schema_invalid";

export type PlannerExecutionClass =
  | "planner_execution_ok"
  | "completion_budget_truncation"
  | "reasoning_budget_exhaustion"
  | "empty_content_no_reasoning"
  | "malformed_complete_json"
  | "schema_invalid"
  | "provider_outage"
  | "auth_fatal"
  | "http_429"
  | "quota_exhausted"
  | "provider_timeout"
  | "transport_ok_execution_failed"
  | "unknown_execution_failure";

export type PlannerTokenAccounting = "split" | "unsplit" | "unavailable";

/**
 * Provider-aware split of completion vs reasoning.
 * - inclusive: provider output/completion includes reasoning → visible = max(0, output − reasoning)
 * - exclusive: reasoning is reported separately and is NOT a subset of output (e.g. reasoning > output)
 *   → do not zero visible; gen_ai.output_tokens should reflect provider completion/output
 */
export type ReasoningRelation = "inclusive" | "exclusive" | "unknown";

export type PlannerExecutionTelemetry = {
  transportOk: boolean;
  executionOk: boolean;
  finishReason: string | null;
  reasoningTokens: number | null;
  visibleCompletionTokens: number | null;
  outputTokens: number | null;
  /**
   * Normalized total for gen_ai.usage.total_tokens.
   * Exclusive reasoning → input + provider_output (not provider total that folds reasoning).
   * Inclusive / unknown → prefer provider total when present, else input+output.
   */
  totalTokens: number | null;
  /** Raw provider total_tokens when present (may include exclusive reasoning). */
  providerReportedTotalTokens: number | null;
  tokenAccounting: PlannerTokenAccounting;
  reasoningRelation: ReasoningRelation;
  contentEmpty: boolean;
  contentTruncated: boolean;
  parseStatus: PlannerParseStatus;
  executionClass: PlannerExecutionClass;
  reasoningEffortConfigured: string | null;
  reasoningEffortHonored: boolean | null;
};

const STOP_FINISH = new Set(["stop", "end_turn", "eos", "completed"]);

export function extractFinishReason(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const choice = (r.choices as Array<Record<string, unknown>> | undefined)?.[0];
  if (choice?.finish_reason != null) return String(choice.finish_reason);
  if (r.finish_reason != null) return String(r.finish_reason);
  return null;
}

export function extractReasoningTokens(usage: unknown): number | null {
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  if (typeof u.reasoningTokens === "number") return u.reasoningTokens;
  const details = u.completion_tokens_details as { reasoning_tokens?: number } | undefined;
  if (typeof details?.reasoning_tokens === "number") return details.reasoning_tokens;
  const alt = u.output_tokens_details as { reasoning_tokens?: number } | undefined;
  if (typeof alt?.reasoning_tokens === "number") return alt.reasoning_tokens;
  return null;
}

export function classifyReasoningRelation(
  outputTotal: number,
  reasoning: number
): ReasoningRelation {
  if (!Number.isFinite(outputTotal) || !Number.isFinite(reasoning)) return "unknown";
  // Reasoning larger than provider output cannot be contained in it.
  if (reasoning > outputTotal) return "exclusive";
  return "inclusive";
}

/**
 * Under exclusive reasoning semantics, provider total often equals input+output+reasoning.
 * Normalized gen_ai total must be input+provider_output; raw provider total is preserved separately.
 */
export function normalizeTotalTokens(opts: {
  input: number | null;
  outputTotal: number | null;
  reasoning: number | null;
  explicitTotal: number | null;
  reasoningRelation: ReasoningRelation;
}): number | null {
  const { input, outputTotal, reasoning, explicitTotal, reasoningRelation } = opts;
  const exclusiveLike =
    reasoningRelation === "exclusive" ||
    (reasoning != null &&
      outputTotal != null &&
      reasoning > outputTotal &&
      input != null &&
      explicitTotal != null &&
      Math.abs(explicitTotal - (input + outputTotal + reasoning)) <= 2);

  if (exclusiveLike) {
    if (outputTotal == null) return null;
    if (input == null) return outputTotal;
    return input + outputTotal;
  }
  // Inclusive / unknown: prefer provider total when present; never invent missing pieces.
  if (explicitTotal != null) return explicitTotal;
  if (outputTotal == null) return null;
  if (input == null) return outputTotal;
  return input + outputTotal;
}

export function extractVisibleCompletionTokens(usage: unknown, contentLen: number): {
  visible: number | null;
  outputTotal: number | null;
  accounting: PlannerTokenAccounting;
  reasoningRelation: ReasoningRelation;
  explicitTotal: number | null;
  reasoning: number | null;
  /** Normalized total given input; exclusive → input+output (not provider total with reasoning). */
  preferredTotalWithInput: ((input: number | null) => number | null) | null;
} {
  if (!usage || typeof usage !== "object") {
    return {
      visible: null,
      outputTotal: null,
      accounting: "unavailable",
      reasoningRelation: "unknown",
      explicitTotal: null,
      reasoning: null,
      preferredTotalWithInput: null
    };
  }
  const u = usage as Record<string, unknown>;
  const outputTotal =
    typeof u.outputTokens === "number"
      ? u.outputTokens
      : typeof u.completionTokens === "number"
        ? u.completionTokens
        : typeof u.completion_tokens === "number"
          ? u.completion_tokens
          : null;
  const explicitTotal =
    typeof u.totalTokens === "number"
      ? u.totalTokens
      : typeof u.total_tokens === "number"
        ? u.total_tokens
        : null;
  const reasoning = extractReasoningTokens(usage);
  if (outputTotal != null && reasoning != null) {
    const relation = classifyReasoningRelation(outputTotal, reasoning);
    const withInput = (input: number | null): number | null =>
      normalizeTotalTokens({
        input,
        outputTotal,
        reasoning,
        explicitTotal,
        reasoningRelation: relation
      });
    if (relation === "exclusive") {
      // Provider completion/output is authoritative for gen_ai.usage.output_tokens.
      return {
        visible: outputTotal,
        outputTotal,
        accounting: "split",
        reasoningRelation: "exclusive",
        explicitTotal,
        reasoning,
        preferredTotalWithInput: withInput
      };
    }
    return {
      visible: Math.max(0, outputTotal - reasoning),
      outputTotal,
      accounting: "split",
      reasoningRelation: "inclusive",
      explicitTotal,
      reasoning,
      preferredTotalWithInput: withInput
    };
  }
  if (outputTotal != null) {
    const withInput = (input: number | null): number | null =>
      normalizeTotalTokens({
        input,
        outputTotal,
        reasoning,
        explicitTotal,
        reasoningRelation: "unknown"
      });
    return {
      visible: null,
      outputTotal,
      accounting: "unsplit",
      reasoningRelation: "unknown",
      explicitTotal,
      reasoning,
      preferredTotalWithInput: withInput
    };
  }
  void contentLen;
  return {
    visible: null,
    outputTotal: null,
    accounting: "unavailable",
    reasoningRelation: "unknown",
    explicitTotal,
    reasoning,
    preferredTotalWithInput: null
  };
}

export function looksLikeTruncatedJson(text: string): boolean {
  const s = String(text || "").trim();
  if (!s) return false;
  if (/^[\[{]/.test(s) && !/[\]}]$/.test(s)) return true;
  try {
    JSON.parse(s);
    return false;
  } catch (e) {
    const msg = String((e as Error).message || e);
    return /Unterminated|Unexpected end|end of JSON|Unexpected token/i.test(msg);
  }
}

export function classifyPlannerExecution(opts: {
  httpStatus?: number | null;
  transportError?: string | null;
  finishReason: string | null;
  content: string;
  reasoningTokens: number | null;
  parseStatus: PlannerParseStatus;
}): PlannerExecutionClass {
  const err = String(opts.transportError || "");
  if (/401|403|invalid_api_key|auth/i.test(err) || opts.httpStatus === 401 || opts.httpStatus === 403) {
    return "auth_fatal";
  }
  if (opts.httpStatus === 429 || /\b429\b|rate_limit|rpd_exhausted|tpm_exhausted/i.test(err)) {
    if (/rpd|tpd|tpm|rpm|quota/i.test(err)) return "quota_exhausted";
    return "http_429";
  }
  if (opts.httpStatus != null && opts.httpStatus >= 500) return "provider_outage";
  if (/timeout|UNAVAILABLE|502|503/i.test(err)) return "provider_outage";

  const finish = String(opts.finishReason || "").toLowerCase();
  const empty = !String(opts.content || "").trim();
  const reasoning = Number(opts.reasoningTokens || 0);

  if (finish === "length") {
    if (empty && reasoning > 0) return "reasoning_budget_exhaustion";
    if (empty) return "completion_budget_truncation";
    if (opts.parseStatus === "truncated_json" || looksLikeTruncatedJson(opts.content)) {
      return "completion_budget_truncation";
    }
    return "completion_budget_truncation";
  }

  if (empty) {
    return reasoning > 0 ? "reasoning_budget_exhaustion" : "empty_content_no_reasoning";
  }

  if (opts.parseStatus === "truncated_json") return "completion_budget_truncation";
  if (opts.parseStatus === "malformed_json") return "malformed_complete_json";
  if (opts.parseStatus === "schema_invalid") return "schema_invalid";

  if (STOP_FINISH.has(finish) || finish === "") {
    if (opts.parseStatus === "ok") return "planner_execution_ok";
  }

  if (opts.parseStatus === "ok" && !empty) return "planner_execution_ok";
  return "transport_ok_execution_failed";
}

export function isTruncationClass(klass: PlannerExecutionClass): boolean {
  return (
    klass === "completion_budget_truncation" || klass === "reasoning_budget_exhaustion"
  );
}

/** Truncation must never map to application_error / outage circuits. */
export function circuitClassForPlannerExecution(
  klass: PlannerExecutionClass
): "invalid_model_output" | "auth_fatal" | "unavailable" | "http_429" | "provider_timeout" | "none" {
  switch (klass) {
    case "completion_budget_truncation":
    case "reasoning_budget_exhaustion":
    case "empty_content_no_reasoning":
    case "malformed_complete_json":
    case "schema_invalid":
    case "transport_ok_execution_failed":
      return "invalid_model_output";
    case "auth_fatal":
      return "auth_fatal";
    case "provider_outage":
      return "unavailable";
    case "http_429":
    case "quota_exhausted":
      return "http_429";
    case "provider_timeout":
      return "provider_timeout";
    default:
      return "none";
  }
}

export function buildPlannerTelemetry(partial: Partial<PlannerExecutionTelemetry> & {
  finishReason: string | null;
  content: string;
  parseStatus: PlannerParseStatus;
  usage?: unknown;
  httpStatus?: number | null;
  transportError?: string | null;
  reasoningEffortConfigured?: string | null;
}): PlannerExecutionTelemetry {
  const content = String(partial.content || "");
  const contentEmpty = !content.trim();
  const reasoningTokens =
    partial.reasoningTokens !== undefined
      ? partial.reasoningTokens
      : extractReasoningTokens(partial.usage);
  const split = extractVisibleCompletionTokens(partial.usage, content.length);
  const finishReason = partial.finishReason;
  const executionClass =
    partial.executionClass ||
    classifyPlannerExecution({
      httpStatus: partial.httpStatus,
      transportError: partial.transportError,
      finishReason,
      content,
      reasoningTokens,
      parseStatus: partial.parseStatus
    });
  const contentTruncated =
    partial.contentTruncated ??
    (String(finishReason).toLowerCase() === "length" ||
      partial.parseStatus === "truncated_json" ||
      looksLikeTruncatedJson(content));
  const transportOk =
    partial.transportOk ??
    ((partial.httpStatus == null || (partial.httpStatus >= 200 && partial.httpStatus < 300)) &&
      !partial.transportError);
  const executionOk = partial.executionOk ?? executionClass === "planner_execution_ok";
  const inputFromUsage = (() => {
    if (!partial.usage || typeof partial.usage !== "object") return null;
    const u = partial.usage as Record<string, unknown>;
    if (typeof u.inputTokens === "number") return u.inputTokens;
    if (typeof u.promptTokens === "number") return u.promptTokens;
    if (typeof u.prompt_tokens === "number") return u.prompt_tokens;
    return null;
  })();
  const totalTokens =
    partial.totalTokens !== undefined
      ? partial.totalTokens
      : split.preferredTotalWithInput
        ? split.preferredTotalWithInput(inputFromUsage)
        : null;
  const providerReportedTotalTokens =
    (partial as { providerReportedTotalTokens?: number | null }).providerReportedTotalTokens !== undefined
      ? (partial as { providerReportedTotalTokens?: number | null }).providerReportedTotalTokens ?? null
      : split.explicitTotal;

  return {
    transportOk,
    executionOk,
    finishReason,
    reasoningTokens,
    visibleCompletionTokens: split.visible,
    outputTokens: split.outputTotal,
    totalTokens,
    providerReportedTotalTokens,
    tokenAccounting: split.accounting,
    reasoningRelation: split.reasoningRelation,
    contentEmpty,
    contentTruncated,
    parseStatus: partial.parseStatus,
    executionClass,
    reasoningEffortConfigured: partial.reasoningEffortConfigured ?? null,
    reasoningEffortHonored: partial.reasoningEffortHonored ?? null
  };
}
