/**
 * Bounded multi-provider Gateway routing with circuit breaking and Retry-After respect.
 * Never silently switches to offline/echo — callers must handle exhaustion explicitly.
 * Provisional order (V4): 120b → qwen → 20b — not a statistically proven ranking.
 */
import { hydrateModelEnvFromAliases } from "./providers.ts";
import {
  isCircuitOpen,
  loadCircuitsFromDisk,
  nextAvailableModel,
  parseRetryAfterMs,
  recordProviderFailure,
  recordProviderSuccess
} from "./v4/provider-circuit.ts";
import {
  assertLiveProviderAllowed,
  assertUrlAllowedUnderQuarantine,
  isOfflineQuarantineEnforced
} from "./v4/offline-quarantine.ts";
import { loadProviderLedger, recordProviderRequest } from "./v4/provider-request-ledger.ts";
import { buildSanitizedRateLimitMeta } from "./v4/rate-limit-sanitize.ts";
import {
  defaultQuotaScope,
  reconcileQuotaUsage,
  releaseReservation,
  reserveQuotaCapacity,
  rollingTokenBurnRatio
} from "./v4/quota-governor.ts";
import { estimateInputTokensFromText, resolveQuotaProfile } from "./v4/quota-profiles.ts";

export type GatewayModelProbe = {
  model: string;
  status: number;
  providerHeader: string | null;
  modelUsedHeader: string | null;
  rateLimited: boolean;
  unavailable: boolean;
  preview: string;
  failureClass?: string;
  retryAfterMs?: number;
};

export type RoutedCallResult = {
  ok: boolean;
  model: string;
  requestedModel: string;
  provider: string | null;
  modelUsed: string | null;
  status: number;
  attempts: Array<{
    model: string;
    status: number;
    rateLimited: boolean;
    failureClass?: string;
    skippedCircuit?: boolean;
  }>;
  content: string | null;
  error: string | null;
  exhausted: boolean;
};

/** Provisional routing — revisit when comparable live results exist. */
const DEFAULT_PRIMARY = ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"];
const DEFAULT_FALLBACK = ["openai/gpt-oss-20b", "auto", "gemini-3.5-flash-lite"];

function gatewayBase(): string {
  return (process.env.AGENTCC_BASE_URL || process.env.LP_AGENTCC_BASE_URL || "https://gateway.futureagi.com/v1").replace(
    /\/$/,
    ""
  );
}

function gatewayKey(): string {
  hydrateModelEnvFromAliases();
  return String(process.env.AGENTCC_API_KEY || "").trim();
}

export async function listGatewayModels(): Promise<string[]> {
  loadCircuitsFromDisk();
  loadProviderLedger();
  if (isOfflineQuarantineEnforced()) {
    assertUrlAllowedUnderQuarantine(`${gatewayBase()}/models`, "listGatewayModels");
  }
  assertLiveProviderAllowed("listGatewayModels");
  const key = gatewayKey();
  if (!key) throw new Error("AGENTCC_API_KEY missing");
  const url = `${gatewayBase()}/models`;
  assertUrlAllowedUnderQuarantine(url, "listGatewayModels");
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20_000)
  });
  recordProviderRequest({
    model: "catalogue",
    kind: "catalogue_list",
    status: res.status,
    ok: res.ok,
    consumedQuota: true,
    notes: "GET /models"
  });
  if (!res.ok) throw new Error(`GET /models -> ${res.status}`);
  const body = (await res.json()) as { data?: Array<{ id?: string }> };
  return (body.data || []).map((d) => String(d.id || "")).filter(Boolean);
}

export function candidateModels(catalogue: string[]): string[] {
  const primary = (process.env.LP_GATEWAY_PRIMARY || DEFAULT_PRIMARY.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const fallback = (process.env.LP_GATEWAY_FALLBACK || DEFAULT_FALLBACK.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const preferred = [...primary, ...fallback];
  const inCatalogue = preferred.filter((m) => catalogue.includes(m) || m === "auto");
  const extras = preferred.filter((m) => !inCatalogue.includes(m));
  return [...inCatalogue, ...extras];
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

export async function chatOnce(
  model: string,
  messages: Array<{ role: string; content: string }>,
  opts?: { maxTokens?: number; temperature?: number; signal?: AbortSignal; kind?: "availability_probe" | "chat_completion" | "retry" }
): Promise<GatewayModelProbe & { content: string | null }> {
  loadCircuitsFromDisk();
  loadProviderLedger();
  if (isOfflineQuarantineEnforced()) {
    assertUrlAllowedUnderQuarantine(`${gatewayBase()}/chat/completions`, "chatOnce");
  }
  assertLiveProviderAllowed("chatOnce");
  if (opts?.signal?.aborted) {
    throw new Error(`AbortError: chatOnce cancelled (${opts.signal.reason || "aborted"})`);
  }
  const key = gatewayKey();
  if (!key) throw new Error("AGENTCC_API_KEY missing");
  const open = isCircuitOpen(model);
  if (open.open) {
    recordProviderRequest({
      model,
      kind: "circuit_short_circuit",
      status: 429,
      ok: false,
      failureClass: open.state.lastFailureClass,
      consumedQuota: false,
      notes: `circuit_open retry_in_ms=${open.remainingMs}`
    });
    return {
      model,
      status: 429,
      providerHeader: null,
      modelUsedHeader: null,
      rateLimited: true,
      unavailable: false,
      preview: `circuit_open:${open.state.lastFailureClass};retry_in_ms=${open.remainingMs}`,
      content: null,
      failureClass: open.state.lastFailureClass || "http_429",
      retryAfterMs: open.remainingMs
    };
  }

  const url = `${gatewayBase()}/chat/completions`;
  assertUrlAllowedUnderQuarantine(url, "chatOnce");
  const kind = opts?.kind || "chat_completion";
  const profile = resolveQuotaProfile();
  const scope = defaultQuotaScope(model);
  const promptText = messages.map((m) => m.content).join("\n");
  const estIn = estimateInputTokensFromText(promptText);
  const reservedOut = opts?.maxTokens ?? 256;
  const t0 = Date.now();
  let reservationId: string | null = null;
  {
    const admission = reserveQuotaCapacity({
      scope,
      estimatedInputTokens: estIn,
      reservedOutputTokens: reservedOut,
      profile
    });
    if (!admission.admit) {
      if (admission.waitMs > 0 && admission.waitMs <= 120_000) {
        await sleep(admission.waitMs);
      }
      const again = reserveQuotaCapacity({
        scope,
        estimatedInputTokens: estIn,
        reservedOutputTokens: reservedOut,
        profile
      });
      if (!again.admit || !again.reservation) {
        return {
          model,
          status: 429,
          providerHeader: null,
          modelUsedHeader: null,
          rateLimited: true,
          unavailable: false,
          preview: `quota_governor_denied:${admission.reason}`,
          content: null,
          failureClass: "http_429",
          retryAfterMs: admission.waitMs
        };
      }
      reservationId = again.reservation.id;
    } else if (admission.reservation) {
      reservationId = admission.reservation.id;
    }
  }

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: reservedOut,
        temperature: opts?.temperature ?? 0
      }),
      signal: opts?.signal || AbortSignal.timeout(60_000)
    });
    const providerHeader = res.headers.get("x-agentcc-provider");
    const modelUsedHeader = res.headers.get("x-agentcc-model-used");
    const text = await res.text();
    let content: string | null = null;
    let preview = text.replace(/\s+/g, " ").trim().slice(0, 180);
    let usageIn: number | null = null;
    let usageOut: number | null = null;
    try {
      const parsed = JSON.parse(text) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      content = parsed.choices?.[0]?.message?.content ?? null;
      if (content) preview = content.slice(0, 80);
      usageIn = parsed.usage?.prompt_tokens ?? null;
      usageOut = parsed.usage?.completion_tokens ?? null;
    } catch {
      /* keep preview */
    }

    if (res.status >= 200 && res.status < 300 && content != null) {
      reconcileQuotaUsage({
        scope,
        reservationId,
        actualInputTokens: usageIn,
        actualOutputTokens: usageOut,
        countedRequest: true
      });
      reservationId = null;
      recordProviderSuccess(model, modelUsedHeader);
      recordProviderRequest({
        model,
        kind,
        status: res.status,
        ok: true,
        consumedQuota: true,
        estimatedInputTokens: estIn,
        reservedOutputTokens: reservedOut,
        actualInputTokens: usageIn,
        actualOutputTokens: usageOut,
        actualTotalTokens:
          usageIn != null || usageOut != null ? (Number(usageIn) || 0) + (Number(usageOut) || 0) : null,
        latencyMs: Date.now() - t0,
        providerId: providerHeader
      });
    } else {
      if (reservationId) {
        releaseReservation(scope, reservationId);
        reservationId = null;
      }
      const burn = rollingTokenBurnRatio(scope, profile);
      const recorded = recordProviderFailure(model, {
        status: res.status,
        message: text,
        headers: res.headers,
        actualModel: modelUsedHeader,
        recentTokenBurnRatio: burn
      });
      recordProviderRequest({
        model,
        kind,
        status: res.status,
        ok: false,
        failureClass: recorded.klass,
        consumedQuota: true,
        notes: preview.slice(0, 120),
        estimatedInputTokens: estIn,
        reservedOutputTokens: reservedOut,
        latencyMs: Date.now() - t0,
        providerId: providerHeader,
        rateLimitMeta: buildSanitizedRateLimitMeta({
          headers: res.headers,
          bodyOrMessage: text,
          retryAfterMs: parseRetryAfterMs(res.headers, text) || recorded.cooldownWaitMs,
          inferredCooldownPolicy: recorded.inferredCooldownPolicy,
          confirmedFailureClass: recorded.klass
        })
      });
      return {
        model,
        status: res.status,
        providerHeader,
        modelUsedHeader,
        rateLimited: res.status === 429,
        unavailable: res.status === 403 || res.status === 404,
        preview,
        content,
        failureClass: recorded.klass,
        retryAfterMs: Math.max(0, recorded.openUntilMs - Date.now())
      };
    }

    return {
      model,
      status: res.status,
      providerHeader,
      modelUsedHeader,
      rateLimited: false,
      unavailable: false,
      preview,
      content
    };
  } finally {
    if (reservationId) {
      try {
        releaseReservation(scope, reservationId);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Try provisional primary then fallbacks. Skips models with open circuits (esp. RPD).
 * Does not fall back to echo/offline.
 */
export async function routedChatCompletion(
  messages: Array<{ role: string; content: string }>,
  opts?: { maxTokens?: number; temperature?: number; signal?: AbortSignal; pinModel?: string }
): Promise<RoutedCallResult> {
  const catalogue = await listGatewayModels().catch(() => [] as string[]);
  const models = opts?.pinModel ? [opts.pinModel] : candidateModels(catalogue);
  const attempts: RoutedCallResult["attempts"] = [];
  const maxRetriesPerModel = Number(process.env.LP_GATEWAY_RETRY || 1);

  let remaining = [...models];
  while (remaining.length) {
    const pick = nextAvailableModel(remaining);
    for (const s of pick.skipped) {
      attempts.push({
        model: s.model,
        status: 429,
        rateLimited: true,
        failureClass: s.klass || "http_429",
        skippedCircuit: true
      });
      remaining = remaining.filter((m) => m !== s.model);
    }
    if (!pick.model) break;
    const model = pick.model;
    remaining = remaining.filter((m) => m !== model);

    for (let retry = 0; retry <= maxRetriesPerModel; retry++) {
      const probe = await chatOnce(model, messages, {
        ...opts,
        kind: retry > 0 ? "retry" : "chat_completion"
      });
      attempts.push({
        model,
        status: probe.status,
        rateLimited: probe.rateLimited,
        failureClass: probe.failureClass
      });
      if (probe.status >= 200 && probe.status < 300 && probe.content != null) {
        return {
          ok: true,
          model,
          requestedModel: model,
          provider: probe.providerHeader,
          modelUsed: probe.modelUsedHeader,
          status: probe.status,
          attempts,
          content: probe.content,
          error: null,
          exhausted: false
        };
      }
      // RPD: do not retry same model — move on.
      if (probe.failureClass === "rpd_exhausted") break;
      if (probe.rateLimited && retry < maxRetriesPerModel && probe.failureClass !== "rpd_exhausted") {
        const wait = Math.min(30_000, probe.retryAfterMs || 1000 * 2 ** retry);
        await sleep(wait);
        // If circuit still open after wait (RPD), stop retrying this model.
        if (isCircuitOpen(model).open && probe.failureClass === "rpd_exhausted") break;
        continue;
      }
      break;
    }
  }

  return {
    ok: false,
    model: models[0] || "none",
    requestedModel: models[0] || "none",
    provider: null,
    modelUsed: null,
    status: attempts.at(-1)?.status || 0,
    attempts,
    content: null,
    error: "all_gateway_candidates_exhausted",
    exhausted: true
  };
}
