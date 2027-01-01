/**
 * Discover Gateway catalogue + probe Gemini/Groq candidates. Never prints secrets.
 * Records provider/model for each attempt; does not fall back to offline.
 */
import { writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { candidateModels, chatOnce, listGatewayModels } from "./gateway-routing.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v2.2-gateway-discovery-live.json");

async function main() {
  const catalogue = await listGatewayModels();
  const candidates = candidateModels(catalogue);
  const probes = [];
  for (const model of candidates.slice(0, 8)) {
    const p = await chatOnce(model, [{ role: "user", content: 'Reply with exactly: {"action":"abstain","rationale":"probe"}' }], {
      maxTokens: 64,
      temperature: 0
    });
    probes.push({
      model: p.model,
      status: p.status,
      rateLimited: p.rateLimited,
      unavailable: p.unavailable,
      providerHeader: p.providerHeader,
      modelUsedHeader: p.modelUsedHeader,
      preview: p.preview
    });
    // Avoid burning quota: stop after first non-429 success or after recording 429s on gemini family
    if (p.status >= 200 && p.status < 300) break;
  }

  const report = {
    provenAt: new Date().toISOString(),
    suite: "v2.2-gateway-discovery-live",
    evaluatedCommit: process.env.LP_EVAL_COMMIT || "working-tree",
    catalogue,
    candidates,
    probes,
    automaticFallbackObserved: false,
    note: "Automatic Gemini→Groq fallback requires Groq chat models enabled for the Gateway key"
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ catalogueCount: catalogue.length, probes: probes.map((p) => `${p.model}:${p.status}`) }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
