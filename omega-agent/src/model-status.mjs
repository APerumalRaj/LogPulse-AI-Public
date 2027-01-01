#!/usr/bin/env node
/** Prove Omega is on a live vendor/gateway model (not echo) when keys are set. */
import { resolveProviders } from './providers.ts';

const info = resolveProviders();
const payload = {
  ok: info.mode === 'live-model',
  mode: info.mode,
  model: info.model,
  source: info.source,
  hint:
    info.mode === 'live-model'
      ? 'Agent Design live-model path active.'
      : 'Set AGENTCC_API_KEY (Future AGI Gateway → API Keys) or OPENAI_API_KEY / GEMINI_API_KEY / LP_GEMINI_KEY, then re-run.',
  provenAt: new Date().toISOString()
};
console.log(JSON.stringify(payload, null, 2));
if (!payload.ok) process.exit(2);
