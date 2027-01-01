import {
  EchoModelProvider,
  createProviderFromModel,
  type ModelProvider
} from "@future-agi/omega-core";
import { isOfflineQuarantineEnforced } from "./v4/offline-quarantine.ts";

/**
 * Map Spring/LogPulse + Future AGI Gateway env names into the vars Omega's
 * `createProviderFromModel` expects, without printing secret values.
 */
export function hydrateModelEnvFromAliases(): void {
  if (isOfflineQuarantineEnforced()) {
    // Do not rehydrate live credentials while quarantined.
    return;
  }
  const gemini =
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.LP_GEMINI_KEY ||
    "";
  if (gemini) {
    process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || gemini;
    process.env.GOOGLE_API_KEY = process.env.GOOGLE_API_KEY || gemini;
  }

  const openai = process.env.OPENAI_API_KEY || process.env.LP_OPENAI_KEY || "";
  if (openai) process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || openai;

  const anthropic = process.env.ANTHROPIC_API_KEY || process.env.LP_ANTHROPIC_KEY || "";
  if (anthropic) process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || anthropic;

  // Future AGI Gateway one-key (OpenAI-compatible). Same key family as dashboard Gateway → API Keys.
  const agentcc =
    process.env.AGENTCC_API_KEY ||
    process.env.FI_GATEWAY_API_KEY ||
    process.env.LP_AGENTCC_API_KEY ||
    "";
  if (agentcc) process.env.AGENTCC_API_KEY = process.env.AGENTCC_API_KEY || agentcc;

  if (process.env.AGENTCC_BASE_URL || process.env.LP_AGENTCC_BASE_URL) {
    process.env.AGENTCC_BASE_URL =
      process.env.AGENTCC_BASE_URL || process.env.LP_AGENTCC_BASE_URL;
  }
}

function hasGatewayKey(): boolean {
  return Boolean(String(process.env.AGENTCC_API_KEY || "").trim());
}

function hasVendorKey(): boolean {
  return Boolean(
    process.env.OPENAI_API_KEY ||
      process.env.GEMINI_API_KEY ||
      process.env.GOOGLE_API_KEY ||
      process.env.ANTHROPIC_API_KEY
  );
}

/**
 * Prefer a real vendor / Future AGI Gateway model when a key is present; otherwise echo (offline/CI).
 * Documented fallback — not sold as a production LLM.
 */
export function resolveProviders(): {
  providers: ModelProvider[];
  model: string;
  mode: "live-model" | "echo";
  source: string;
} {
  if (isOfflineQuarantineEnforced() || process.env.LP_MOCK === "1") {
    return {
      providers: [new EchoModelProvider()],
      model: "echo",
      mode: "echo",
      source: isOfflineQuarantineEnforced() ? "offline-quarantine" : "LP_MOCK"
    };
  }

  hydrateModelEnvFromAliases();

  const forced = process.env.LP_OMEGA_MODEL || "";
  if (forced === "echo") {
    return { providers: [new EchoModelProvider()], model: "echo", mode: "echo", source: "forced-echo" };
  }

  const candidates: Array<{ model: string; source: string }> = [];
  if (forced && forced !== "echo") {
    candidates.push({ model: forced, source: "LP_OMEGA_MODEL" });
  }
  // Future AGI Gateway one-key: catalogue authority is GET /v1/models.
  // Primary Gemini catalogue ids, then Groq fallback ids. Never silent echo here —
  // echo is only returned after every live candidate fails to construct.
  if (hasGatewayKey()) {
    // Catalogue ids (see GET /v1/models). PROVISIONAL V4 order — not a statistically
    // reliable ranking (V3.1 live compare was mostly infrastructure-blocked).
    // Omega one-key route: futureagi:<catalogue-id> sends the id as written.
    const gatewayModels = (
      process.env.LP_GATEWAY_MODEL_CANDIDATES ||
      process.env.LP_GATEWAY_MODEL ||
      [
        "futureagi:openai/gpt-oss-120b",
        "futureagi:qwen/qwen3.8-27b",
        "futureagi:openai/gpt-oss-20b",
        "futureagi:auto",
        "futureagi:gemini-3.5-flash-lite"
      ].join(",")
    )
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const model of gatewayModels) {
      candidates.push({ model, source: "AGENTCC_API_KEY" });
    }
  }
  if (process.env.OPENAI_API_KEY) {
    candidates.push({ model: "openai:gpt-4o-mini", source: "OPENAI_API_KEY" });
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    candidates.push({
      model: process.env.LP_GEMINI_MODEL || "google:gemini-2.0-flash",
      source: "GEMINI/GOOGLE_API_KEY"
    });
  }
  if (process.env.ANTHROPIC_API_KEY) {
    candidates.push({ model: "anthropic:claude-3-5-haiku-latest", source: "ANTHROPIC_API_KEY" });
  }

  for (const { model, source } of candidates) {
    try {
      return {
        providers: [createProviderFromModel(model)],
        model,
        mode: "live-model",
        source
      };
    } catch (err) {
      console.error(`[providers] live model failed (${source} / ${model}):`, (err as Error).message);
    }
  }

  return {
    providers: [new EchoModelProvider()],
    model: "echo",
    mode: "echo",
    source: hasVendorKey() || hasGatewayKey() ? "provider-init-failed" : "no-key"
  };
}
