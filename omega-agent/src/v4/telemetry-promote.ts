/**
 * P1 telemetry fidelity — ATLAS finish-time promotion helpers.
 * Mutates the shared span `llm` / `attributes` bags so current SENTINEL `trace.ts`
 * appendLocal + applyCloudAttributes observe actual usage (not start-time attempts:0).
 * Does not edit SENTINEL-owned files.
 */

export type MutableLlmBag = {
  requestedModel?: string;
  actualModel?: string | null;
  provider?: string | null;
  /** Set only when known; never fabricate 0 for unknown. */
  inputTokens?: number | null;
  /**
   * Mapped to gen_ai.usage.output_tokens by trace.ts.
   * When tokenAccounting=split: visible completion only (reasoning excluded).
   * When unsplit: provider output total. When unavailable: leave undefined/null (omit).
   */
  outputTokens?: number | null;
  attempts?: number;
};

export type PlannerFinishTelemetry = {
  usedLiveModel?: boolean;
  actualModel?: string | null;
  provider?: string | null;
  attempts?: number | null;
  finishReason?: string | null;
  transportOk?: boolean | null;
  executionOk?: boolean | null;
  executionClass?: string | null;
  parseStatus?: string | null;
  reasoningTokens?: number | null;
  visibleCompletionTokens?: number | null;
  /** Provider completion/output total when known (may include reasoning). */
  outputTokensTotal?: number | null;
  inputTokens?: number | null;
  /** Normalized total (exclusive → input+provider_output); omit when unknown. */
  totalTokens?: number | null;
  /** Raw provider total_tokens when present (may include exclusive reasoning). */
  providerReportedTotalTokens?: number | null;
  reasoningRelation?: string | null;
  tokenAccounting?: string | null;
  contentEmpty?: boolean | null;
  contentTruncated?: boolean | null;
};

/**
 * Promote finish-time planner telemetry into mutable span bags.
 * - Unknown usage → omit numeric token fields (do not write 0).
 * - Split accounting → gen_ai output_tokens = visible only; reasoning via logpulse/gen_ai attr keys.
 * - Genuine zero visible with reasoning>0 → write 0 visible + reasoning + tokenAccounting=split.
 */
export function promotePlannerFinishTelemetry(
  llm: MutableLlmBag,
  attributes: Record<string, unknown>,
  telem: PlannerFinishTelemetry
): void {
  if (telem.actualModel != null && telem.actualModel !== "") {
    llm.actualModel = telem.actualModel;
  }
  if (telem.provider != null && telem.provider !== "") {
    llm.provider = telem.provider;
  }
  if (typeof telem.attempts === "number" && Number.isFinite(telem.attempts) && telem.attempts >= 0) {
    llm.attempts = telem.attempts;
    attributes["logpulse.llm.attempts"] = telem.attempts;
  }

  const accounting = String(telem.tokenAccounting || "").toLowerCase() || null;

  if (typeof telem.inputTokens === "number" && Number.isFinite(telem.inputTokens)) {
    llm.inputTokens = telem.inputTokens;
    attributes["gen_ai.usage.input_tokens"] = telem.inputTokens;
  } else {
    // Unknown — omit (do not set 0)
    delete (llm as { inputTokens?: number | null }).inputTokens;
  }

  if (accounting === "unavailable" || accounting == null && telem.inputTokens == null && telem.outputTokensTotal == null) {
    delete (llm as { outputTokens?: number | null }).outputTokens;
    attributes["logpulse.usage.token_accounting"] = accounting || "unavailable";
  } else if (accounting === "split") {
    // Visible only for gen_ai.usage.output_tokens — never fold reasoning in.
    // Exclusive: visible equals provider completion (not zeroed when reasoning > output).
    if (typeof telem.visibleCompletionTokens === "number" && Number.isFinite(telem.visibleCompletionTokens)) {
      llm.outputTokens = telem.visibleCompletionTokens;
      attributes["gen_ai.usage.output_tokens"] = telem.visibleCompletionTokens;
    } else {
      delete (llm as { outputTokens?: number | null }).outputTokens;
    }
    if (typeof telem.reasoningTokens === "number" && Number.isFinite(telem.reasoningTokens)) {
      attributes["gen_ai.usage.reasoning_tokens"] = telem.reasoningTokens;
      attributes["logpulse.usage.reasoning_tokens"] = telem.reasoningTokens;
    }
    attributes["logpulse.usage.token_accounting"] = "split";
    if (typeof telem.outputTokensTotal === "number" && Number.isFinite(telem.outputTokensTotal)) {
      attributes["logpulse.usage.output_tokens_total"] = telem.outputTokensTotal;
    }
    if (telem.reasoningRelation) {
      attributes["logpulse.usage.reasoning_relation"] = telem.reasoningRelation;
    }
    if (
      typeof telem.providerReportedTotalTokens === "number" &&
      Number.isFinite(telem.providerReportedTotalTokens)
    ) {
      attributes["logpulse.usage.provider_reported_total_tokens"] = telem.providerReportedTotalTokens;
    }
    const total =
      typeof telem.totalTokens === "number" && Number.isFinite(telem.totalTokens)
        ? telem.totalTokens
        : typeof telem.inputTokens === "number" &&
            typeof telem.outputTokensTotal === "number" &&
            Number.isFinite(telem.inputTokens) &&
            Number.isFinite(telem.outputTokensTotal)
          ? telem.inputTokens + telem.outputTokensTotal
          : null;
    if (total != null) {
      attributes["gen_ai.usage.total_tokens"] = total;
      attributes["logpulse.usage.total_tokens"] = total;
    }
  } else if (accounting === "unsplit") {
    if (typeof telem.outputTokensTotal === "number" && Number.isFinite(telem.outputTokensTotal)) {
      llm.outputTokens = telem.outputTokensTotal;
      attributes["gen_ai.usage.output_tokens"] = telem.outputTokensTotal;
    } else {
      delete (llm as { outputTokens?: number | null }).outputTokens;
    }
    attributes["logpulse.usage.token_accounting"] = "unsplit";
    // Do not invent reasoning under unsplit.
  } else {
    // Fallback: only set known fields; never forge zeros for missing.
    if (typeof telem.visibleCompletionTokens === "number" && Number.isFinite(telem.visibleCompletionTokens)) {
      llm.outputTokens = telem.visibleCompletionTokens;
      attributes["gen_ai.usage.output_tokens"] = telem.visibleCompletionTokens;
    } else if (typeof telem.outputTokensTotal === "number" && Number.isFinite(telem.outputTokensTotal)) {
      llm.outputTokens = telem.outputTokensTotal;
      attributes["gen_ai.usage.output_tokens"] = telem.outputTokensTotal;
    } else {
      delete (llm as { outputTokens?: number | null }).outputTokens;
    }
    if (typeof telem.reasoningTokens === "number" && Number.isFinite(telem.reasoningTokens)) {
      attributes["gen_ai.usage.reasoning_tokens"] = telem.reasoningTokens;
      attributes["logpulse.usage.reasoning_tokens"] = telem.reasoningTokens;
    }
    if (accounting) attributes["logpulse.usage.token_accounting"] = accounting;
  }

  if (telem.finishReason != null && String(telem.finishReason).length > 0) {
    attributes["gen_ai.response.finish_reasons"] = String(telem.finishReason);
    attributes["logpulse.finish_reason"] = String(telem.finishReason);
  } else if (telem.usedLiveModel) {
    attributes["logpulse.finish_reason"] = "unknown";
  } else {
    attributes["logpulse.finish_reason"] = "offline_chain";
  }

  if (typeof telem.transportOk === "boolean") {
    attributes["logpulse.transport_ok"] = telem.transportOk;
  }
  if (typeof telem.executionOk === "boolean") {
    attributes["logpulse.execution_ok"] = telem.executionOk;
  }
  if (telem.executionClass) attributes["logpulse.execution_class"] = telem.executionClass;
  if (telem.parseStatus) attributes["logpulse.parse_status"] = telem.parseStatus;
  if (typeof telem.contentEmpty === "boolean") attributes["logpulse.content_empty"] = telem.contentEmpty;
  if (typeof telem.contentTruncated === "boolean") {
    attributes["logpulse.content_truncated"] = telem.contentTruncated;
  }
}
