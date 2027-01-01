/**
 * Harness-only regression for P0 observe kill-readiness + RUNTIME_ROOT.
 * Does not modify product resume logic. Offline / LP_MOCK only.
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SENTINEL_RUNTIME,
  isKillReadyMarker,
  resolveSentinelRuntimeRoot
} from "./v4-sentinel-runtime.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const RUNTIME_ROOT = resolveSentinelRuntimeRoot({ repoRoot: ROOT });
const EVIDENCE = join(RUNTIME_ROOT, "evidence", "sentinel");
const OUT = join(ROOT, "docs/proof/v4-observe-kill-harness-regression.json");
const COLD_RUNS = Math.max(5, Number(process.env.LP_OBSERVE_KILL_COLD_RUNS || 5));

type Check = { id: string; ok: boolean; detail: string };

function runAcceptanceAudit(cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const tsxCli = join(cwd, "node_modules", "tsx", "dist", "cli.mjs");
    const entry = join(cwd, "src", "v4-observe-acceptance-audit.ts");
    const child = spawn(process.execPath, [tsxCli, entry], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    child.stdout?.on("data", (b) => {
      out += String(b);
    });
    child.stderr?.on("data", (b) => {
      out += String(b);
    });
    child.on("error", (err) => resolve({ code: 1, out: String(err) }));
    child.on("exit", (code) => resolve({ code: code ?? 1, out }));
  });
}

async function pathIsolationChecks(): Promise<Check[]> {
  const checks: Check[] = [];
  const nestedAudit = join(DEFAULT_SENTINEL_RUNTIME, "aegis", "audit-1ff96cc");
  const standardWt = join(dirname(DEFAULT_SENTINEL_RUNTIME), "Future-AGI-Hacks-worktrees", "sentinel");
  const nestedWrong = join(DEFAULT_SENTINEL_RUNTIME, "Future-AGI-Hacks-runtime");

  const fromEnv = resolveSentinelRuntimeRoot({
    repoRoot: nestedAudit,
    env: { LP_SENTINEL_RUNTIME: DEFAULT_SENTINEL_RUNTIME }
  });
  checks.push({
    id: "runtime-from-env",
    ok: fromEnv === DEFAULT_SENTINEL_RUNTIME,
    detail: fromEnv
  });

  const fromDefault = resolveSentinelRuntimeRoot({
    repoRoot: nestedAudit,
    env: {},
    exists: (p) => p === DEFAULT_SENTINEL_RUNTIME || p === nestedWrong
  });
  checks.push({
    id: "runtime-nested-prefers-canonical-default",
    ok: fromDefault === DEFAULT_SENTINEL_RUNTIME,
    detail: fromDefault
  });

  // Synthetic layout: nested audit under a runtime tree; DEFAULT early-return disabled.
  const synthRoot = join("C:\\synth", "Future-AGI-Hacks-runtime");
  const synthNestedAudit = join(synthRoot, "aegis", "audit-x");
  const synthNestedWrong = join(synthRoot, "Future-AGI-Hacks-runtime");
  const walkSkipNested = resolveSentinelRuntimeRoot({
    repoRoot: synthNestedAudit,
    env: {},
    exists: (p) => {
      const n = p.replace(/\//g, "\\").toLowerCase();
      if (n === DEFAULT_SENTINEL_RUNTIME.replace(/\//g, "\\").toLowerCase()) return false;
      if (n === synthNestedWrong.replace(/\//g, "\\").toLowerCase()) return true;
      if (n === synthRoot.replace(/\//g, "\\").toLowerCase()) return true;
      return false;
    }
  });
  checks.push({
    id: "runtime-walk-skips-nested-wrong",
    ok: walkSkipNested.replace(/\//g, "\\").toLowerCase() === synthRoot.replace(/\//g, "\\").toLowerCase(),
    detail: walkSkipNested
  });

  const fromStandard = resolveSentinelRuntimeRoot({
    repoRoot: standardWt,
    env: {},
    exists: (p) => p === DEFAULT_SENTINEL_RUNTIME
  });
  checks.push({
    id: "runtime-standard-worktree",
    ok: fromStandard === DEFAULT_SENTINEL_RUNTIME,
    detail: fromStandard
  });

  checks.push({
    id: "resolved-runtime-not-nested-wrong",
    ok: RUNTIME_ROOT.replace(/\\/g, "/").toLowerCase() !== nestedWrong.replace(/\\/g, "/").toLowerCase(),
    detail: RUNTIME_ROOT
  });

  checks.push({
    id: "kill-ready-marker-contract",
    ok: isKillReadyMarker("ready-for-kill") && isKillReadyMarker("alive-mid-run") && !isKillReadyMarker("starting"),
    detail: "ready-for-kill|alive-mid-run accepted; starting rejected"
  });

  return checks;
}

async function negativeControlMissingDurableState(): Promise<Check> {
  await mkdir(EVIDENCE, { recursive: true });
  const invId = `neg-kill-${Date.now().toString(36)}`;
  const marker = join(EVIDENCE, `${invId}.marker`);
  const worker = join(EVIDENCE, `${invId}-worker.mjs`);
  const workerSrc = `
import { writeFileSync } from "node:fs";
const marker = ${JSON.stringify(marker)};
writeFileSync(marker, "starting");
await new Promise((r) => setTimeout(r, 800));
writeFileSync(marker, "running");
// Intentionally never write ready-for-kill or a checkpoint.
await new Promise((r) => setTimeout(r, 2500));
writeFileSync(marker, "completed-without-kill");
`;
  await writeFile(worker, workerSrc);

  const STARTUP_READY_DEADLINE_MS = 3_000;
  const POLL_MS = 100;
  const tsxCli = join(ROOT, "omega-agent", "node_modules", "tsx", "dist", "cli.mjs");
  const child = spawn(process.execPath, [tsxCli, worker], {
    cwd: join(ROOT, "omega-agent"),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LP_MOCK: "1", LP_TRACE_FORCE_LOCAL: "1" }
  });

  let markerVal = "";
  let armed = false;
  const readyDeadline = Date.now() + STARTUP_READY_DEADLINE_MS;
  while (Date.now() < readyDeadline) {
    try {
      markerVal = (await readFile(marker, "utf8")).trim();
    } catch {
      markerVal = "";
    }
    if (isKillReadyMarker(markerVal)) {
      armed = true;
      break;
    }
    if (child.exitCode != null) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }

  if (child.exitCode == null && child.pid) {
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/F", "/PID", String(child.pid), "/T"], { stdio: "ignore" });
      } else {
        process.kill(child.pid, "SIGKILL");
      }
    } catch {
      /* */
    }
  }
  await new Promise<void>((resolve) => {
    child.on("exit", () => resolve());
    setTimeout(resolve, 2000);
  });

  const failedAsRequired = !armed;
  return {
    id: "negative-control-missing-durable-readiness",
    ok: failedAsRequired,
    detail: failedAsRequired
      ? `correctly refused kill arming; marker=${markerVal || "(none)"}`
      : `UNEXPECTED readiness armed; marker=${markerVal}`
  };
}

async function coldStartRecoveryRuns(): Promise<{ checks: Check[]; runs: Array<Record<string, unknown>> }> {
  const omega = join(ROOT, "omega-agent");
  const runs: Array<Record<string, unknown>> = [];
  const checks: Check[] = [];

  for (let i = 1; i <= COLD_RUNS; i++) {
    const t0 = Date.now();
    const { code, out } = await runAcceptanceAudit(omega, {
      LP_MOCK: "1",
      LP_V4_OWNER_LIVE_OK: "0",
      LP_TRACE_FORCE_LOCAL: "1",
      LP_SENTINEL_RUNTIME: RUNTIME_ROOT,
      AGENTCC_API_KEY: "",
      FI_API_KEY: "",
      FI_SECRET_KEY: "",
      OPENAI_API_KEY: ""
    });
    let matrix: { summary?: Record<string, number>; details?: { r4?: Record<string, unknown> } } = {};
    try {
      matrix = JSON.parse(await readFile(join(ROOT, "docs/proof/v4-observe-acceptance-matrix.json"), "utf8"));
    } catch {
      /* */
    }
    const r4 = matrix.details?.r4 || {};
    const pass = code === 0 && matrix.summary?.FAIL === 0 && r4.killed === true;
    runs.push({
      run: i,
      code,
      ms: Date.now() - t0,
      summary: matrix.summary,
      r4: {
        killed: r4.killed,
        sameSession: r4.sameSession,
        dupTools: r4.dupTools,
        readinessArmed: r4.readinessArmed,
        markerAtReady: r4.markerAtReady,
        runtimeRoot: r4.runtimeRoot,
        artifact: Boolean(r4.artifact),
        error: r4.error
      },
      tail: out.slice(-400)
    });
    checks.push({
      id: `cold-start-recovery-${i}`,
      ok: pass,
      detail: pass
        ? `PASS killed=${r4.killed} session=${r4.sameSession} ready=${r4.markerAtReady}`
        : `FAIL code=${code} r4=${JSON.stringify(r4).slice(0, 300)}`
    });
  }

  return { checks, runs };
}

async function main(): Promise<void> {
  process.env.LP_MOCK = "1";
  process.env.LP_V4_OWNER_LIVE_OK = "0";
  process.env.LP_TRACE_FORCE_LOCAL = "1";
  process.env.LP_SENTINEL_RUNTIME = process.env.LP_SENTINEL_RUNTIME || RUNTIME_ROOT;

  const pathChecks = await pathIsolationChecks();
  const negative = await negativeControlMissingDurableState();
  const { checks: coldChecks, runs } = await coldStartRecoveryRuns();

  const all = [...pathChecks, negative, ...coldChecks];
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-observe-kill-harness-regression",
    agent: "ATLAS",
    liveQuotaConsumed: false,
    frozenBase: "1ff96cc",
    correctiveBranch: "agent/atlas-v41-p0-observe-kill-harness",
    runtimeRoot: RUNTIME_ROOT,
    productCodeModified: false,
    coldStartRunsRequested: COLD_RUNS,
    checks: all,
    coldStartRuns: runs,
    passed: all.filter((c) => c.ok).length,
    total: all.length,
    status: all.every((c) => c.ok) ? "PASS" : "FAIL",
    preservedEvidence: {
      aegisFailMatrix: "docs/proof/v4-aegis-observe-acceptance-matrix-1ff96cc-FAIL.json",
      sentinelPassNote: "docs/SENTINEL_ACCEPTANCE_MATRIX.md (historical 6/6 at freeze layout)"
    }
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
