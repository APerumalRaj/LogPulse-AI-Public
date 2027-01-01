/**
 * Provider-aware quota / circuit-breaking for Gateway models.
 * Never silently falls back to offline. Distinguishes RPD vs TPM vs generic 429.
 * Circuit state persists to disk so process restarts cannot accidentally clear RPD opens.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type FailureClass =
  | "ok"
  | "rpd_exhausted"
  | "tpm_exhausted"
  | "rpm_exhausted"
  | "tpd_exhausted"
  | "http_429"
  | "provider_timeout"
  | "invalid_model_output"
  | "auth_fatal"
  | "unavailable"
  | "application_error";

/** Cooldown policy is recorded separately from confirmed FailureClass (opaque 429 ≠ confirmed TPM). */
export type InferredCooldownPolicy =
  | "rpd_day_window"
  | "tpm_minute_window"
  | "rpm_minute_window"
  | "tpd_day_window"
  | "opaque_429_short"
  | "opaque_429_tpm_preferring"
  | "provider_default";

export type CircuitState = {
  model: string;
  openUntilMs: number;
  consecutive429: number;
  lastFailureClass: FailureClass | null;
  lastError: string | null;
  requestedModel: string;
  actualModel: string | null;
};

const circuits = new Map<string, CircuitState>();
let persistEnabled = true;
let hydrated = false;

function keyOf(model: string): string {
  return String(model || "").replace(/^futureagi:/, "").trim() || "unknown";
}

export function circuitStatePath(): string {
  if (process.env.LP_CIRCUIT_STATE_FILE) return process.env.LP_CIRCUIT_STATE_FILE;
  const root =
    process.env.LP_CHECKPOINT_DIR ||
    process.env.OMEGA_HOME ||
    join(process.cwd(), ".omega");
  return join(root, "provider-circuits.json");
}

export function persistCircuits(): void {
  if (!persistEnabled) return;
  const file = circuitStatePath();
  try {
    mkdirSync(dirname(file), { recursive: true });
    const payload = {
      version: 1 as const,
      updatedAt: new Date().toISOString(),
      circuits: [...circuits.values()]
    };
    writeFileSync(file, JSON.stringify(payload, null, 2));
  } catch {
    /* non-fatal */
  }
}

/** Load durable circuits (esp. RPD) so restarts cannot reset open cooldowns. */
export function loadCircuitsFromDisk(): { loaded: number; path: string } {
  const file = circuitStatePath();
  hydrated = true;
  if (!existsSync(file)) return { loaded: 0, path: file };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      circuits?: CircuitState[];
    };
    let loaded = 0;
    for (const c of parsed.circuits || []) {
      if (!c?.model) continue;
      circuits.set(keyOf(c.model), {
        model: keyOf(c.model),
        openUntilMs: Number(c.openUntilMs) || 0,
        consecutive429: Number(c.consecutive429) || 0,
        lastFailureClass: c.lastFailureClass ?? null,
        lastError: c.lastError ?? null,
        requestedModel: c.requestedModel || keyOf(c.model),
        actualModel: c.actualModel ?? null
      });
      loaded += 1;
    }
    return { loaded, path: file };
  } catch {
    return { loaded: 0, path: file };
  }
}

function ensureHydrated(): void {
  if (!hydrated && persistEnabled) loadCircuitsFromDisk();
}

/**
 * P1 D3 — Truncation / invalid planner output must remain `invalid_model_output`.
 * Never widen these to `application_error` / day-window outage circuits (C5 preserved).
 */
export const TRUNCATION_AND_INVALID_OUTPUT_MUST_NOT_OPEN_OUTAGE_CIRCUIT = true as const;

export function classifyProviderFailure(status: number, bodyOrMessage: string): FailureClass {
  const text = String(bodyOrMessage || "");
  if (status === 401 || status === 403 || /invalid_api_key|permission_denied|not_a_gateway_key/i.test(text)) {
    return "auth_fatal";
  }
  if (status === 404 || /was not found|no provider/i.test(text)) return "unavailable";
  if (/timeout|aborterror|timed out/i.test(text)) return "provider_timeout";
  if (status === 429 || /\brate_limit\b|RESOURCE_EXHAUSTED|quota/i.test(text)) {
    // Order: day windows before minute; never treat bare "token" as confirmed TPM.
    if (/requests per day|RPD|per day \(RPD\)/i.test(text)) return "rpd_exhausted";
    if (/tokens per day|TPD|per day \(TPD\)/i.test(text)) return "tpd_exhausted";
    if (/requests per minute|RPM|per minute \(RPM\)/i.test(text)) return "rpm_exhausted";
    if (/tokens per minute|TPM|per minute \(TPM\)/i.test(text)) return "tpm_exhausted";
    // Opaque rate_limit_exceeded → unknown http_429 (NOT confirmed tpm_exhausted).
    return "http_429";
  }
  if (
    /invalid json|schema|parse|completion_budget_truncation|reasoning_budget_exhaustion|empty content|truncated_json|malformed_complete_json/i.test(
      text
    )
  ) {
    return "invalid_model_output";
  }
  if (status >= 500) return "application_error";
  // HTTP 200 execution failures must not default to application_error when message is model-output shaped.
  if (status >= 200 && status < 300) return "invalid_model_output";
  return "application_error";
}

/**
 * Infer cooldown policy without upgrading opaque 429 to a confirmed TPM class.
 * `recentTokenBurnRatio` = rolling tokens / soft TPM budget (0..∞).
 */
export function inferCooldownPolicy(
  klass: FailureClass,
  opts?: { recentTokenBurnRatio?: number; retryAfterMs?: number }
): { policy: InferredCooldownPolicy; waitMs: number } {
  const retryAfterMs = Math.max(0, opts?.retryAfterMs || 0);
  if (retryAfterMs > 0) {
    const policy =
      klass === "rpd_exhausted" || klass === "tpd_exhausted"
        ? klass === "rpd_exhausted"
          ? "rpd_day_window"
          : "tpd_day_window"
        : klass === "tpm_exhausted"
          ? "tpm_minute_window"
          : klass === "rpm_exhausted"
            ? "rpm_minute_window"
            : "opaque_429_short";
    return { policy, waitMs: Math.min(3_600_000, retryAfterMs) };
  }
  switch (klass) {
    case "rpd_exhausted":
      return {
        policy: "rpd_day_window",
        waitMs: Number(process.env.LP_RPD_COOLDOWN_MS || 3_600_000)
      };
    case "tpd_exhausted":
      return {
        policy: "tpd_day_window",
        waitMs: Number(process.env.LP_TPD_COOLDOWN_MS || 3_600_000)
      };
    case "tpm_exhausted":
      return {
        policy: "tpm_minute_window",
        waitMs: Number(process.env.LP_TPM_COOLDOWN_MS || 60_000)
      };
    case "rpm_exhausted":
      return {
        policy: "rpm_minute_window",
        waitMs: Number(process.env.LP_RPM_COOLDOWN_MS || 60_000)
      };
    case "http_429": {
      const burn = opts?.recentTokenBurnRatio ?? 0;
      // Prefer longer wait when recent burn is high — still labeled inferred, not confirmed TPM.
      if (burn >= 0.7) {
        return {
          policy: "opaque_429_tpm_preferring",
          waitMs: Number(process.env.LP_TPM_COOLDOWN_MS || 60_000)
        };
      }
      return {
        policy: "opaque_429_short",
        waitMs: Number(process.env.LP_429_COOLDOWN_MS || 15_000)
      };
    }
    default:
      return {
        policy: "provider_default",
        waitMs: Number(process.env.LP_PROVIDER_COOLDOWN_MS || 5_000)
      };
  }
}

/** Parse Retry-After header (seconds or HTTP-date) or "retry in Xs" from body. */
export function parseRetryAfterMs(headers: Headers | Record<string, string> | null, bodyOrMessage: string): number {
  let headerVal: string | null = null;
  if (headers instanceof Headers) headerVal = headers.get("retry-after");
  else if (headers && typeof headers === "object") {
    headerVal = (headers["retry-after"] || headers["Retry-After"] || null) as string | null;
  }
  if (headerVal) {
    const asNum = Number(headerVal);
    if (Number.isFinite(asNum) && asNum >= 0) return Math.min(3_600_000, Math.ceil(asNum * 1000));
    const when = Date.parse(headerVal);
    if (Number.isFinite(when)) return Math.min(3_600_000, Math.max(0, when - Date.now()));
  }
  const waitMatch = String(bodyOrMessage || "").match(/retry in\s+([0-9]+(?:\.[0-9]+)?)\s*s/i);
  if (waitMatch) return Math.min(3_600_000, Math.ceil(Number(waitMatch[1]) * 1000));
  return 0;
}

export function getCircuit(model: string): CircuitState {
  ensureHydrated();
  const k = keyOf(model);
  let c = circuits.get(k);
  if (!c) {
    c = {
      model: k,
      openUntilMs: 0,
      consecutive429: 0,
      lastFailureClass: null,
      lastError: null,
      requestedModel: k,
      actualModel: null
    };
    circuits.set(k, c);
  }
  return c;
}

export function isCircuitOpen(model: string, now = Date.now()): { open: boolean; remainingMs: number; state: CircuitState } {
  const state = getCircuit(model);
  const remainingMs = Math.max(0, state.openUntilMs - now);
  return { open: remainingMs > 0, remainingMs, state };
}

export function recordProviderSuccess(model: string, actualModel?: string | null): void {
  const state = getCircuit(model);
  state.consecutive429 = 0;
  state.openUntilMs = 0;
  state.lastFailureClass = "ok";
  state.lastError = null;
  state.actualModel = actualModel || state.actualModel;
  persistCircuits();
}

export function recordProviderFailure(
  model: string,
  opts: {
    status?: number;
    message: string;
    headers?: Headers | Record<string, string> | null;
    actualModel?: string | null;
    recentTokenBurnRatio?: number;
  }
): {
  klass: FailureClass;
  openUntilMs: number;
  shouldRetrySameModel: boolean;
  inferredCooldownPolicy: InferredCooldownPolicy;
  cooldownWaitMs: number;
} {
  const state = getCircuit(model);
  const klass = classifyProviderFailure(opts.status ?? 0, opts.message);
  const retryAfterMs = parseRetryAfterMs(opts.headers || null, opts.message);
  const inferred = inferCooldownPolicy(klass, {
    retryAfterMs,
    recentTokenBurnRatio: opts.recentTokenBurnRatio
  });
  const cooldown = inferred.waitMs;
  state.lastFailureClass = klass;
  state.lastError = opts.message.slice(0, 500);
  state.actualModel = opts.actualModel ?? state.actualModel;

  if (
    klass === "rpd_exhausted" ||
    klass === "tpm_exhausted" ||
    klass === "rpm_exhausted" ||
    klass === "tpd_exhausted" ||
    klass === "http_429"
  ) {
    state.consecutive429 += 1;
    state.openUntilMs = Date.now() + cooldown;
    // Day windows: never retry same model until cooldown; minute/opaque: at most 1 retry after wait.
    const dayWindow = klass === "rpd_exhausted" || klass === "tpd_exhausted";
    const shouldRetrySameModel = !dayWindow && state.consecutive429 <= 1;
    persistCircuits();
    return {
      klass,
      openUntilMs: state.openUntilMs,
      shouldRetrySameModel,
      inferredCooldownPolicy: inferred.policy,
      cooldownWaitMs: cooldown
    };
  }

  if (klass === "auth_fatal" || klass === "unavailable") {
    state.openUntilMs = Date.now() + Math.max(cooldown, 60_000);
    persistCircuits();
    return {
      klass,
      openUntilMs: state.openUntilMs,
      shouldRetrySameModel: false,
      inferredCooldownPolicy: inferred.policy,
      cooldownWaitMs: Math.max(cooldown, 60_000)
    };
  }

  state.openUntilMs = Date.now() + Math.min(cooldown, 10_000);
  persistCircuits();
  return {
    klass,
    openUntilMs: state.openUntilMs,
    shouldRetrySameModel: klass === "provider_timeout",
    inferredCooldownPolicy: inferred.policy,
    cooldownWaitMs: Math.min(cooldown, 10_000)
  };
}

/** Provisional routing order — not a statistically proven ranking (V3.1 compare was quota-blocked). */
export const PROVISIONAL_MODEL_ORDER = [
  "futureagi:openai/gpt-oss-120b",
  "futureagi:qwen/qwen3.8-27b",
  "futureagi:openai/gpt-oss-20b"
] as const;

export function nextAvailableModel(
  candidates: string[],
  now = Date.now()
): { model: string | null; skipped: Array<{ model: string; remainingMs: number; klass: FailureClass | null }> } {
  const skipped: Array<{ model: string; remainingMs: number; klass: FailureClass | null }> = [];
  for (const model of candidates) {
    const { open, remainingMs, state } = isCircuitOpen(model, now);
    if (open) {
      skipped.push({ model, remainingMs, klass: state.lastFailureClass });
      continue;
    }
    return { model, skipped };
  }
  return { model: null, skipped };
}

/**
 * Clear in-memory circuits.
 * - With `LP_CIRCUIT_TEST_RESET=1`: wipe memory + durable file (offline unit tests only).
 * - Otherwise: reload durable state so accidental calls cannot reset RPD across restarts.
 */
export function resetCircuitsForTests(): void {
  circuits.clear();
  if (process.env.LP_CIRCUIT_TEST_RESET === "1") {
    hydrated = true;
    persistCircuits();
    return;
  }
  hydrated = false;
  loadCircuitsFromDisk();
}

export function snapshotCircuits(): CircuitState[] {
  ensureHydrated();
  return [...circuits.values()].map((c) => ({ ...c }));
}

/** Disable disk I/O briefly for pure unit checks (caller re-enables). */
export function setCircuitPersistEnabled(enabled: boolean): void {
  persistEnabled = enabled;
}
