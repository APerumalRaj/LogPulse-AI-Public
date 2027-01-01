/**
 * Small identical planner-schema probe across Gateway models.
 * Records provider/model, structured JSON success, latency — no silent offline.
 */
import { writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chatOnce, listGatewayModels } from "./gateway-routing.ts";
import { validateDecision, normalizePlannerObject } from "./v2/planner.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v2.2-model-bench.json");

const PROMPT = `You are a production-support planner. Reply with ONLY one JSON object:
{"action":"abstain","rationale":"insufficient evidence for verified root cause","missingInformation":["pool gauges","dependency latency"]}
No markdown.`;

const MODELS = [
  "openai/gpt-oss-20b",
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-120b",
  "auto",
  "gemini-3.5-flash-lite"
];

async function main() {
  const catalogue = await listGatewayModels();
  const rows = [];
  for (const model of MODELS) {
    if (!catalogue.includes(model) && model !== "auto") {
      rows.push({ model, status: "NOT_IN_CATALOGUE", catalogueHas: false });
      continue;
    }
    const t0 = Date.now();
    const probe = await chatOnce(
      model,
      [
        { role: "system", content: "Return only valid JSON matching the planner schema." },
        { role: "user", content: PROMPT }
      ],
      { maxTokens: 200, temperature: 0 }
    );
    const latencyMs = Date.now() - t0;
    let parsedOk = false;
    let action: string | null = null;
    let validateOk = false;
    if (probe.content) {
      try {
        const raw = JSON.parse(probe.content.replace(/^```json\s*|\s*```$/g, "").trim());
        const norm = normalizePlannerObject(raw);
        parsedOk = true;
        action = String(norm.value.action || "");
        validateOk = Boolean(validateDecision(raw));
      } catch {
        parsedOk = false;
        validateOk = false;
      }
    }
    rows.push({
      model,
      status: probe.status,
      provider: probe.providerHeader,
      modelUsed: probe.modelUsedHeader,
      latencyMs,
      rateLimited: probe.rateLimited,
      parsedOk,
      validateOk,
      action,
      preview: probe.preview
    });
  }

  const usable = rows.filter((r) => r.validateOk);
  const primary = usable.sort((a, b) => (a.latencyMs || 9e9) - (b.latencyMs || 9e9))[0]?.model || null;
  const fallback = usable.map((r) => r.model).filter((m) => m !== primary)[0] || null;

  const report = {
    provenAt: new Date().toISOString(),
    suite: "v2.2-model-bench",
    evaluatedCommit: process.env.LP_EVAL_COMMIT || "working-tree",
    catalogue,
    rows,
    selection: {
      primary,
      fallback,
      basis: "structured planner JSON validity first, then lower latency among valid rows"
    },
    note: "Prompt Guard / speech models excluded. No offline fallback."
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ primary, fallback, rows: rows.map((r) => `${r.model}:${r.status}:valid=${r.validateOk}`) }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
