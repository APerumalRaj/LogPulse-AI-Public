/**
 * Hard offline quarantine for worker / offline ATLAS processes.
 * Env lock files alone are insufficient — callers must invoke enforceOfflineQuarantine()
 * and live entrypoints must call assertLiveProviderAllowed().
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const LIVE_KEY_NAMES = [
  "AGENTCC_API_KEY",
  "FI_GATEWAY_API_KEY",
  "LP_AGENTCC_API_KEY",
  "OPENAI_API_KEY",
  "LP_OPENAI_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "LP_GEMINI_KEY",
  "ANTHROPIC_API_KEY",
  "LP_ANTHROPIC_KEY",
  "FI_API_KEY",
  "FI_SECRET_KEY"
] as const;

const BLOCKED_HOST_FRAGMENTS = [
  "gateway.futureagi.com",
  "api.futureagi.com",
  "api.openai.com",
  "generativelanguage.googleapis.com",
  "api.anthropic.com"
];

export type QuarantineReport = {
  enforcedAt: string;
  offlineQuarantine: boolean;
  scrubbedKeys: string[];
  remainingLiveKeyNames: string[];
  liveFlagsCleared: string[];
  note: string;
};

let enforced = false;
let sealed = false;

export function isOfflineQuarantineEnforced(): boolean {
  return process.env.LP_OFFLINE_QUARANTINE === "1" || enforced;
}

export function scrubLiveCredentialsFromEnv(): string[] {
  const scrubbed: string[] = [];
  for (const name of LIVE_KEY_NAMES) {
    if (process.env[name]) {
      delete process.env[name];
      scrubbed.push(name);
    }
  }
  return scrubbed;
}

/**
 * Enforce offline mode for workers / offline suites.
 * Scrubs live credentials from process.env so inherited Process/User keys cannot be used.
 */
export function enforceOfflineQuarantine(opts?: { evidencePath?: string }): QuarantineReport {
  process.env.LP_OFFLINE_QUARANTINE = "1";
  process.env.LP_MOCK = "1";
  process.env.LP_MODE = process.env.LP_MODE || "SYNTHETIC";
  process.env.LP_TRACE_FORCE_LOCAL = "1";
  process.env.LP_OMEGA_MODEL = process.env.LP_OMEGA_MODEL || "echo";

  const liveFlagsCleared: string[] = [];
  for (const flag of ["LP_V4_OWNER_LIVE_OK", "LP_V4_LIVE_BENCH", "LP_V4_PHASE_B_LIVE"] as const) {
    if (process.env[flag] && process.env[flag] !== "0") {
      process.env[flag] = "0";
      liveFlagsCleared.push(flag);
    } else {
      process.env[flag] = "0";
    }
  }

  const scrubbedKeys = scrubLiveCredentialsFromEnv();
  enforced = true;
  sealed = true;

  const remainingLiveKeyNames = LIVE_KEY_NAMES.filter((n) => Boolean(process.env[n]));
  const report: QuarantineReport = {
    enforcedAt: new Date().toISOString(),
    offlineQuarantine: true,
    scrubbedKeys,
    remainingLiveKeyNames,
    liveFlagsCleared,
    note: "Live Gateway/vendor/FI cloud credentials scrubbed from process.env; fetch guards active"
  };

  if (opts?.evidencePath) {
    try {
      mkdirSync(dirname(opts.evidencePath), { recursive: true });
      writeFileSync(opts.evidencePath, JSON.stringify(report, null, 2));
    } catch {
      /* non-fatal */
    }
  }
  return report;
}

export function assertOfflineQuarantine(context: string): void {
  if (!isOfflineQuarantineEnforced()) {
    throw new Error(
      `Offline quarantine not enforced (${context}). Call enforceOfflineQuarantine() or set LP_OFFLINE_QUARANTINE=1 after scrubbing keys.`
    );
  }
  if (sealed) {
    // Re-scrub in case a library re-injected aliases.
    scrubLiveCredentialsFromEnv();
  }
}

/** Owner-gated live paths only. */
export function assertLiveProviderAllowed(context: string): void {
  if (isOfflineQuarantineEnforced()) {
    throw new Error(`Live provider blocked by offline quarantine (${context})`);
  }
  if (process.env.LP_MOCK === "1" && process.env.LP_V4_OWNER_LIVE_OK !== "1") {
    throw new Error(`Live provider blocked: LP_MOCK=1 (${context})`);
  }
  if (process.env.LP_V4_OWNER_LIVE_OK !== "1") {
    throw new Error(`Live provider refused: LP_V4_OWNER_LIVE_OK=1 required (${context})`);
  }
}

export function assertUrlAllowedUnderQuarantine(url: string, context: string): void {
  if (!isOfflineQuarantineEnforced()) return;
  const lower = String(url || "").toLowerCase();
  for (const frag of BLOCKED_HOST_FRAGMENTS) {
    if (lower.includes(frag)) {
      throw new Error(`Quarantine blocked external URL (${context}): host matches ${frag}`);
    }
  }
  if (/\/chat\/completions|\/model-hub\/|\/eval/i.test(lower)) {
    throw new Error(`Quarantine blocked external API path (${context})`);
  }
}

export function defaultQuarantineEvidencePath(): string {
  const root =
    process.env.LP_PROOF_OUT ||
    process.env.LP_CHECKPOINT_DIR ||
    join(process.cwd(), ".omega");
  return join(root, "offline-quarantine.json");
}
