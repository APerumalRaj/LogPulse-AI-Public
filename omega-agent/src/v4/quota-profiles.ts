/**
 * Configurable provider quota profiles (org limits are owner-confirmed; not claimed as universal).
 * Groq catalogue defaults used as the V4.1 P0 test profile.
 */

export type QuotaProfile = {
  id: string;
  rpm: number;
  rpd: number;
  tpm: number;
  tpd: number;
  /** Soft stop before hard TPM — default experiment uses 6000 under 8000 TPM. */
  tpmSoftBudget: number;
  /** Default reserved completion tokens when provider usage is unknown. */
  defaultReservedOutputTokens: number;
  /** Planner JSON max completion tokens (model-appropriate cap). */
  plannerMaxOutputTokens: number;
};

const GROQ_CATALOGUE_DEFAULT: QuotaProfile = {
  id: "groq-catalogue-v41",
  rpm: 10,
  rpd: 100,
  tpm: 8_000,
  tpd: 200_000,
  tpmSoftBudget: 6_000,
  defaultReservedOutputTokens: 512,
  plannerMaxOutputTokens: 512
};

function num(env: string | undefined, fallback: number): number {
  const n = Number(env);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Resolve profile from env; defaults match owner-confirmed Groq org limits. */
export function resolveQuotaProfile(overrides?: Partial<QuotaProfile>): QuotaProfile {
  const base: QuotaProfile = {
    id: process.env.LP_QUOTA_PROFILE_ID || GROQ_CATALOGUE_DEFAULT.id,
    rpm: num(process.env.LP_QUOTA_RPM, GROQ_CATALOGUE_DEFAULT.rpm),
    rpd: num(process.env.LP_QUOTA_RPD, GROQ_CATALOGUE_DEFAULT.rpd),
    tpm: num(process.env.LP_QUOTA_TPM, GROQ_CATALOGUE_DEFAULT.tpm),
    tpd: num(process.env.LP_QUOTA_TPD, GROQ_CATALOGUE_DEFAULT.tpd),
    tpmSoftBudget: num(process.env.LP_V4_TPM_SOFT_LIMIT, GROQ_CATALOGUE_DEFAULT.tpmSoftBudget),
    defaultReservedOutputTokens: num(
      process.env.LP_QUOTA_DEFAULT_RESERVED_OUTPUT,
      GROQ_CATALOGUE_DEFAULT.defaultReservedOutputTokens
    ),
    plannerMaxOutputTokens: num(
      process.env.LP_PLANNER_MAX_OUTPUT_TOKENS,
      GROQ_CATALOGUE_DEFAULT.plannerMaxOutputTokens
    )
  };
  return { ...base, ...overrides };
}

export function estimateInputTokensFromText(text: string): number {
  const s = String(text || "");
  // Conservative heuristic (~4 chars/token) with floor for empty prompts.
  return Math.max(16, Math.ceil(s.length / 4));
}

export { GROQ_CATALOGUE_DEFAULT };
