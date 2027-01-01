/**
 * Resumable bounded benchmark harness (mock/offline by default).
 * Persists partial results; resumes without re-running completed cases.
 * Demonstrates that a hanging provider cannot hang the job indefinitely.
 *
 * LIVE MODE: refused unless LP_V4_LIVE_BENCH=1 AND LP_V4_OWNER_LIVE_OK=1.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { classifyTerminalFromError, raceHangWatchdog } from "./v4/bounded-exec.ts";
import { resetCircuitsForTests } from "./v4/provider-circuit.ts";
import { enforceOfflineQuarantine } from "./v4/offline-quarantine.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const STATE_PATH = join(ROOT, "docs/proof/v4-benchmark-state.json");
const OUT_PATH = join(ROOT, "docs/proof/v4-resumable-benchmark.json");

type CaseSpec = { id: string; logPath?: string; logText?: string; objective: string };

const DEFAULT_CASES: CaseSpec[] = [
  {
    id: "timeout",
    logPath: "fixtures/v2/ambiguous-timeout.log",
    objective: "Investigate APP_TIMEOUT"
  },
  {
    id: "finance",
    logPath: "fixtures/v2/finance-bridge.log",
    objective: "Investigate finance month-end"
  },
  {
    id: "sparse",
    logText: "INFO noop",
    objective: "Insufficient evidence case"
  },
  {
    id: "hang-injection",
    logText: "ERROR simulated hang case",
    objective: "Hang injection case (mock)"
  }
];

type CaseRow = {
  id: string;
  status: string;
  modelCalls?: number;
  toolCalls?: number;
  bootstrapTools?: number;
  durationMs?: number;
  error?: string;
  completedAt?: string;
};

type BenchState = {
  suite: string;
  mode: "mock-offline" | "live";
  cases: CaseSpec[];
  rows: CaseRow[];
  updatedAt: string;
};

async function loadState(): Promise<BenchState> {
  try {
    return JSON.parse(await readFile(STATE_PATH, "utf8")) as BenchState;
  } catch {
    return {
      suite: "v4-resumable-benchmark",
      mode: "mock-offline",
      cases: DEFAULT_CASES,
      rows: [],
      updatedAt: new Date().toISOString()
    };
  }
}

async function saveState(state: BenchState): Promise<void> {
  state.updatedAt = new Date().toISOString();
  await mkdir(dirname(STATE_PATH), { recursive: true });
  await writeFile(STATE_PATH, JSON.stringify(state, null, 2));
}

async function main() {
  const liveRequested = process.env.LP_V4_LIVE_BENCH === "1";
  const ownerOk = process.env.LP_V4_OWNER_LIVE_OK === "1";
  if (liveRequested && !ownerOk) {
    const blocked = {
      provenAt: new Date().toISOString(),
      status: "BLOCKED",
      detail: "Live benchmark refused — set LP_V4_OWNER_LIVE_OK=1 only after owner authorization"
    };
    await mkdir(dirname(OUT_PATH), { recursive: true });
    await writeFile(OUT_PATH, JSON.stringify(blocked, null, 2));
    console.log(JSON.stringify(blocked, null, 2));
    process.exit(2);
  }

  process.env.LP_MOCK = liveRequested ? "0" : "1";
  process.env.LP_COMPETITION_MODE = liveRequested ? "1" : "0";
  if (!liveRequested) {
    enforceOfflineQuarantine({
      evidencePath: join(ROOT, "omega-agent/.omega/v4-bench/offline-quarantine.json")
    });
    process.env.LP_OMEGA_MODEL = "echo";
    process.env.LP_CIRCUIT_TEST_RESET = "1";
  }
  process.env.LP_V3_REPO_ROOT = process.env.LP_V3_REPO_ROOT || join(ROOT, "fixtures/v3-lab-repo");

  resetCircuitsForTests();
  const state = await loadState();
  state.mode = liveRequested ? "live" : "mock-offline";
  const caseBudgetMs = Number(process.env.LP_V4_CASE_BUDGET_MS || 45_000);
  const jobBudgetMs = Number(process.env.LP_V4_JOB_BUDGET_MS || 180_000);
  const jobDeadline = Date.now() + jobBudgetMs;
  const jobAbort = new AbortController();
  // Keep ref so job deadline cannot be skipped by early process exit.
  const jobTimer = setTimeout(() => jobAbort.abort(new Error("job deadline exceeded")), jobBudgetMs);

  for (const spec of state.cases) {
    if (Date.now() > jobDeadline || jobAbort.signal.aborted) {
      state.rows.push({
        id: spec.id,
        status: "blocked_timeout",
        error: "job deadline exceeded — remaining cases deferred for resume"
      });
      await saveState(state);
      break;
    }
    const prior = state.rows.find((r) => r.id === spec.id && (r.status === "completed" || r.status === "abstained"));
    if (prior) continue;

    // Remove incomplete prior attempt for this id
    state.rows = state.rows.filter((r) => r.id !== spec.id);
    await saveState(state);

    if (spec.id === "hang-injection" && !liveRequested) {
      const raced = await raceHangWatchdog(
        new Promise<never>(() => {
          /* deliberate hang */
        }),
        Math.min(500, caseBudgetMs),
        "benchmark-hang-case"
      );
      state.rows.push({
        id: spec.id,
        status: raced.ok ? "failed" : "blocked_timeout",
        error: raced.ok ? "hang was not bounded" : raced.error,
        completedAt: new Date().toISOString(),
        durationMs: Math.min(500, caseBudgetMs)
      });
      await saveState(state);
      continue;
    }

    const t0 = Date.now();
    try {
      const work = runAdaptiveInvestigation({
        investigationId: `v4-bench-${spec.id}-${Date.now().toString(36)}`,
        objective: spec.objective,
        logPath: spec.logPath,
        logText: spec.logText,
        forceOfflinePlanner: !liveRequested,
        requireLiveModel: liveRequested,
        dryRun: true,
        maxModelCalls: 8,
        maxToolCalls: 16,
        maxWallMs: caseBudgetMs
      });
      const raced = await raceHangWatchdog(work, caseBudgetMs, `case:${spec.id}`, jobAbort.signal);
      if (!raced.ok) {
        state.rows.push({
          id: spec.id,
          status: classifyTerminalFromError(raced.error || ""),
          error: raced.error,
          durationMs: Date.now() - t0,
          completedAt: new Date().toISOString()
        });
      } else {
        const run = raced.value;
        state.rows.push({
          id: spec.id,
          status: run.state.phase,
          modelCalls: run.state.budget.modelCalls,
          toolCalls: run.state.budget.toolCalls,
          bootstrapTools: run.steps.filter((s) => s.action === "bootstrap_tool").length,
          durationMs: Date.now() - t0,
          completedAt: new Date().toISOString()
        });
      }
    } catch (e) {
      const msg = String((e as Error)?.message || e);
      state.rows.push({
        id: spec.id,
        status: classifyTerminalFromError(msg),
        error: msg.slice(0, 400),
        durationMs: Date.now() - t0,
        completedAt: new Date().toISOString()
      });
    }
    await saveState(state);
  }

  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-resumable-benchmark",
    mode: state.mode,
    statePath: STATE_PATH,
    caseBudgetMs,
    jobBudgetMs,
    rows: state.rows,
    resumeNote: "Re-run this script to continue incomplete rows without repeating completed ones",
    hangInjectionBounded: state.rows.some((r) => r.id === "hang-injection" && r.status === "blocked_timeout")
  };
  clearTimeout(jobTimer);
  await writeFile(OUT_PATH, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
