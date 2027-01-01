/**
 * Structured classification for one-key / gateway transport outcomes.
 * Prefer SDK fields (name, outcome, retry, replaySafe, gatewayEvidence) over message text.
 */

export type GatewayDispatchCertainty = "unknown" | "confirmed" | "not_dispatched";

export type GatewayOutcomeUnknownClassification = {
  isOutcomeUnknown: boolean;
  failureClass: "gateway_outcome_unknown" | null;
  /** SDK retry class when known — never invent permission to resend. */
  retryPolicy: "no-retry" | null;
  replaySafe: false | null;
  dispatchCertainty: GatewayDispatchCertainty | null;
  /** True when structured SDK signals are present (not message-only). */
  structured: boolean;
};

function asRecord(err: unknown): Record<string, unknown> | null {
  if (!err || typeof err !== "object") return null;
  return err as Record<string, unknown>;
}

/**
 * Detect OneKeyGatewayOutcomeUnknownError (and structurally equivalent SDK errors).
 * Message fallback is last resort for wrapped errors that lost the prototype.
 */
export function classifyGatewayOutcomeUnknown(err: unknown): GatewayOutcomeUnknownClassification {
  const rec = asRecord(err);
  const name = String(rec?.name || "");
  const msg = String((rec?.message as string | undefined) || (err as Error)?.message || err || "");
  const outcome = rec?.outcome;
  const retry = rec?.retry;
  const replaySafe = rec?.replaySafe;
  const evidence = rec?.gatewayEvidence as { dispatched?: string } | undefined;

  const structured =
    name === "OneKeyGatewayOutcomeUnknownError" ||
    (outcome === "unknown" && retry === "no-retry" && replaySafe === false);

  const messageFallback =
    /OneKeyGatewayOutcomeUnknownError/i.test(name) ||
    (/One-key gateway request outcome unknown/i.test(msg) && /no response was received/i.test(msg));

  if (!structured && !messageFallback) {
    return {
      isOutcomeUnknown: false,
      failureClass: null,
      retryPolicy: null,
      replaySafe: null,
      dispatchCertainty: null,
      structured: false
    };
  }

  const dispatched = evidence?.dispatched;
  const dispatchCertainty: GatewayDispatchCertainty =
    dispatched === "unknown" || dispatched == null ? "unknown" : "unknown";

  return {
    isOutcomeUnknown: true,
    failureClass: "gateway_outcome_unknown",
    retryPolicy: "no-retry",
    replaySafe: false,
    dispatchCertainty,
    structured: Boolean(structured)
  };
}

/** Stable attempt identity for durable ledger / hydration dedupe. */
export function unknownOutcomeAttemptId(investigationId: string, attempt: number): string {
  const inv = String(investigationId || "unknown").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80);
  return `${inv}:planner-attempt-${attempt}:gateway_outcome_unknown`;
}
