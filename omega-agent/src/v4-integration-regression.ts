/**
 * ATLAS integration regression checklist (offline).
 * Runs lead-owned offline gates; does not merge worker branches or consume live quota.
 */
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { enforceOfflineQuarantine } from "./v4/offline-quarantine.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const AGENT = join(ROOT, "omega-agent");
const OUT = join(ROOT, "docs/proof/v4-integration-regression.json");

function runNpm(script: string): Promise<{ ok: boolean; code: number | null; detail: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LP_OFFLINE_QUARANTINE: "1",
      LP_MOCK: "1",
      LP_V4_OWNER_LIVE_OK: "0",
      LP_V4_LIVE_BENCH: "0",
      LP_CIRCUIT_TEST_RESET: "1",
      LP_PROVIDER_LEDGER_TEST_RESET: "1",
      AGENTCC_API_KEY: "",
      FI_API_KEY: "",
      FI_SECRET_KEY: "",
      OPENAI_API_KEY: ""
    };
    // Inherited live competition forbids LP_MOCK=1 — scrub for offline child processes.
    delete env.LP_COMPETITION_MODE;
    // Windows: shell required for npm.cmd; avoid spawn EINVAL.
    const child = spawn("npm", ["run", script], {
      cwd: AGENT,
      env,
      shell: true
    });
    let out = "";
    child.stdout.on("data", (d) => {
      out += String(d);
    });
    child.stderr.on("data", (d) => {
      out += String(d);
    });
    child.on("error", (err) => {
      resolve({ ok: false, code: null, detail: String(err.message || err) });
    });
    child.on("close", (code) => {
      resolve({
        ok: code === 0,
        code,
        detail: out.slice(-800)
      });
    });
  });
}

async function main() {
  const quarantine = enforceOfflineQuarantine({
    evidencePath: join(ROOT, "omega-agent/.omega/integration/offline-quarantine.json")
  });

  const scripts = [
    "v4-offline-suite",
    "v4-quota-governor-suite",
    "v4-sf-cross-process-atomicity",
    "v4-runtime-isolation-audit",
    "v4-phase-b-prepare",
    "v4-synthetic-telemetry-verify",
    "v4-observe-offline",
    "v4-observe-hardening",
    "v4-observe-acceptance-audit",
    "v4-observe-kill-harness-regression",
    "v2.1-safety",
    "v3-evaluator-regression",
    "v4-resumable-benchmark"
  ];

  const results: Array<{ script: string; ok: boolean; code: number | null; detail: string }> = [];
  for (const script of scripts) {
    results.push({ script, ...(await runNpm(script)) });
  }

  const matrixPath = join(ROOT, "docs/V4_ACCEPTANCE_MATRIX.md");
  let matrixPresent = false;
  try {
    await readFile(matrixPath, "utf8");
    matrixPresent = true;
  } catch {
    matrixPresent = false;
  }

  const passed = results.filter((r) => r.ok).length;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-integration-regression",
    liveQuotaConsumed: false,
    workerBranchesMerged: false,
    note: "Worker branches are integrated only after handoff + dependency review; this gate is ATLAS offline pre-merge.",
    quarantine,
    acceptanceMatrixPresent: matrixPresent,
    passed,
    total: results.length,
    results,
    status: passed === results.length && matrixPresent ? "PASS" : "GAPS"
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.status === "PASS" ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
