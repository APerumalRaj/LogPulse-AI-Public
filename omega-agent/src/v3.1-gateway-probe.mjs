import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
for (const p of [join(ROOT, ".env"), join(ROOT, "../.env")]) {
  try {
    for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([^#=]+)=(.*)$/);
      if (!m) continue;
      const k = m[1].trim();
      let v = m[2].trim().replace(/^["']|["']$/g, "");
      if (!process.env[k]) process.env[k] = v;
    }
  } catch {
    /* missing */
  }
}

const base = (process.env.AGENTCC_BASE_URL || "https://gateway.futureagi.com/v1").replace(/\/$/, "");
const key = process.env.AGENTCC_API_KEY;
const models = ["qwen/qwen3.8-27b", "openai/gpt-oss-120b", "gemini-3.5-flash-lite", "openai/gpt-oss-20b"];
const out = [];
for (const model of models) {
  const t0 = Date.now();
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with exactly OK" }],
        max_tokens: 8,
        temperature: 0
      }),
      signal: AbortSignal.timeout(60_000)
    });
    const text = await res.text();
    out.push({
      model,
      status: res.status,
      ms: Date.now() - t0,
      provider: res.headers.get("x-agentcc-provider"),
      modelUsed: res.headers.get("x-agentcc-model-used"),
      preview: text.slice(0, 160)
    });
  } catch (e) {
    out.push({ model, status: 0, error: String(e).slice(0, 200) });
  }
  await new Promise((r) => setTimeout(r, 2500));
}

const report = { provenAt: new Date().toISOString(), suite: "v3.1-gateway-probe", probes: out };
writeFileSync(join(ROOT, "../docs/proof/v3.1-gateway-probe.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
