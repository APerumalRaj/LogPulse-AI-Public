/**
 * Sanitize provider rate-limit metadata for durable ledger persistence.
 * Never persist credentials or unrestricted payloads.
 */

const HEADER_ALLOWLIST = new Set([
  "retry-after",
  "x-ratelimit-limit-requests",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-reset-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-tokens",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-agentcc-provider",
  "x-agentcc-model-used"
]);

const SECRET_PATTERNS =
  /api[_-]?key|authorization|bearer\s+[a-z0-9._-]+|password|secret|credential/gi;

export type SanitizedRateLimitMeta = {
  retryAfterMs: number | null;
  headers: Record<string, string>;
  errorBodySlice: string | null;
  inferredCooldownPolicy: string | null;
  confirmedFailureClass: string | null;
};

export function sanitizeRateLimitHeaders(
  headers: Headers | Record<string, string> | null | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const get = (k: string): string | null => {
    if (headers instanceof Headers) return headers.get(k);
    const found = Object.entries(headers).find(([hk]) => hk.toLowerCase() === k.toLowerCase());
    return found ? String(found[1]) : null;
  };
  for (const key of HEADER_ALLOWLIST) {
    const v = get(key);
    if (v != null && v !== "") out[key] = String(v).slice(0, 120);
  }
  return out;
}

export function sanitizeErrorBodySlice(bodyOrMessage: string, maxLen = 500): string {
  return String(bodyOrMessage || "")
    .replace(SECRET_PATTERNS, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function buildSanitizedRateLimitMeta(opts: {
  headers?: Headers | Record<string, string> | null;
  bodyOrMessage?: string;
  retryAfterMs?: number | null;
  inferredCooldownPolicy?: string | null;
  confirmedFailureClass?: string | null;
}): SanitizedRateLimitMeta {
  return {
    retryAfterMs: opts.retryAfterMs ?? null,
    headers: sanitizeRateLimitHeaders(opts.headers),
    errorBodySlice: opts.bodyOrMessage ? sanitizeErrorBodySlice(opts.bodyOrMessage) : null,
    inferredCooldownPolicy: opts.inferredCooldownPolicy ?? null,
    confirmedFailureClass: opts.confirmedFailureClass ?? null
  };
}
