/**
 * Identical scenarios across Gateway models — no silent offline.
 * V4: owner-gated live; bounded child timeout; durable partial results; skips open circuits.
 */
import { writeFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { isCircuitOpen, PROVISIONAL_MODEL_ORDER } from "./v4/provider-circuit.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v3.1-model-compare.json");
const PARTIAL = join(ROOT, "docs/proof/v3.1-model-compare-partial.json");
const MODELS = (
  process.env.LP_V31_COMPARE_MODELS || PROVISIONAL_MODEL_ORDER.join(",")
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const DEFAULT_CASES =
  process.env.LP_V3_EVAL_CASES || "conn-leak,db-down,dep-latency,npe-rating,abstain-sparse";

const CHILD_BUDGET_MS = Number(process.env.LP_V31_COMPARE_CHILD_MS || 600_000);

function runEval(model: string, outPath: string): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn("npx", ["tsx", "src/v3-eval.ts"], {
      cwd: join(ROOT, "omega-agent"),
      env: {
        ...process.env,
        LP_V3_EVAL_LIVE: "1",
        LP_OMEGA_MODEL: model,
        LP_GATEWAY_MODEL: model,
        LP_V3_EVAL_OUT: outPath,
        LP_V3_EVAL_CASES: DEFAULT_CASES,
        LP_COMPETITION_MODE: "1"
      },
      shell: true
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === "win32" && child.pid) {
          spawn("taskkill", ["/F", "/PID", String(child.pid), "/T"], { stdio: "ignore" });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        /* ignore */
      }
    }, CHILD_BUDGET_MS);
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : code ?? 1, stdout, stderr, timedOut });
    });
  });
}

async function main() {
  if (process.env.LP_V4_OWNER_LIVE_OK !== "1") {
    const blocked = {
      provenAt: new Date().toISOString(),
      suite: "v3.1-model-compare",
      status: "BLOCKED",
      detail: "Live model-compare refused until owner sets LP_V4_OWNER_LIVE_OK=1 (V4 quota gate)",
      provisionalRouting: PROVISIONAL_MODEL_ORDER,
      note: "Selection remains provisional — prior compare was force-stopped / quota-blocked"
    };
    await mkdir(dirname(OUT), { recursive: true });
    await writeFile(OUT.replace("v3.1-model-compare.json", "v4-model-compare-gate.json"), JSON.stringify(blocked, null, 2));
    console.log(JSON.stringify(blocked, null, 2));
    process.exit(2);
  }

  const rows = [];
  for (const model of MODELS) {
    const open = isCircuitOpen(model);
    if (open.open) {
      rows.push({
        model,
        elapsedMs: 0,
        exitCode: 429,
        skippedCircuit: true,
        failureClass: open.state.lastFailureClass,
        retryInMs: open.remainingMs,
        summary: null
      });
      await writeFile(PARTIAL, JSON.stringify({ provenAt: new Date().toISOString(), rows }, null, 2));
      continue;
    }
    const outPath = join(ROOT, "docs/proof", `v3.1-eval-${model.replace(/[/:]/g, "_")}.json`);
    const t0 = Date.now();
    const res = await runEval(model, outPath);
    let summary = null;
    let evaluatedCommitFull = null;
    try {
      const j = JSON.parse(await readFile(outPath, "utf8"));
      summary = j.summary;
      evaluatedCommitFull = j.evaluatedCommitFull;
    } catch {
      /* missing */
    }
    rows.push({
      model,
      elapsedMs: Date.now() - t0,
      exitCode: res.code,
      timedOut: res.timedOut,
      summary,
      evaluatedCommitFull,
      stdoutPreview: res.stdout.slice(-500),
      stderrPreview: res.stderr.replace(/[A-Za-z0-9_\-]{24,}/g, "[REDACTED]").slice(-400)
    });
    await writeFile(PARTIAL, JSON.stringify({ provenAt: new Date().toISOString(), rows }, null, 2));
  }

  const scored = rows
    .filter((r) => r.summary)
    .map((r) => {
      const s = r.summary as Record<string, number>;
      const good = (s.verified_root_cause || 0) + (s.supported_likely_cause || 0) + (s.appropriate_abstention || 0);
      const bad = (s.incorrect_diagnosis || 0) + (s.unsupported_claim || 0) + (s.avoidable_abstention || 0);
      return {
        model: r.model,
        good,
        bad,
        verified: s.verified_root_cause || 0,
        blocked: s.infrastructure_blocked || 0,
        elapsedMs: r.elapsedMs
      };
    })
    .sort((a, b) => b.verified - a.verified || b.good - a.good || a.bad - b.bad || a.elapsedMs - b.elapsedMs);

  const report = {
    provenAt: new Date().toISOString(),
    suite: "v3.1-model-compare",
    identicalBudgets: true,
    identicalCases: DEFAULT_CASES.split(","),
    childBudgetMs: CHILD_BUDGET_MS,
    selectionProvisional: true,
    rows,
    ranking: scored,
    selection: {
      primary: "futureagi:openai/gpt-oss-120b",
      fallback: "futureagi:qwen/qwen3.8-27b",
      reserve: "futureagi:openai/gpt-oss-20b",
      provisional: true,
      basis: "Owner-retained provisional order until sufficient comparable live results exist"
    }
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ selection: report.selection, ranking: scored }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
