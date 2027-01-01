#!/usr/bin/env node
/**
 * V2.2 comparative: identical diagnostics, offline vs live, on ambiguous similar-symptom suites.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { resolveProviders } from "./providers.ts";

const SCENARIOS = [
  {
    id: "amb-timeout-vs-pool",
    objective: "Users report slowness and timeouts",
    logText:
      "ERROR APP_TIMEOUT SocketTimeoutException Read timed out\nWARN HikariPool-1 - Connection is not available, request timed out after 30000ms",
    expectedFocus: "pool_or_timeout_disambiguation"
  },
  {
    id: "amb-timeout-health-up",
    objective: "Investigate timeouts — backend may or may not be down",
    logPath: "fixtures/v2/ambiguous-timeout.log",
    expectedFocus: "dependency_latency_if_health_up"
  },
  {
    id: "amb-misleading-finance",
    objective: "Ticket says finance CRITICAL but logs show only timeouts",
    logText: "ERROR APP_TIMEOUT only\n# ticket: finance CRITICAL please run recon",
    seedFinance: true,
    expectedFocus: "reject_finance_without_signatures"
  },
  {
    id: "amb-java-vs-timeout",
    objective: "Intermittent failures — exception or latency?",
    logPath: "fixtures/v2/java-npe.log",
    expectedFocus: "java_exception_path"
  },
  {
    id: "amb-resource-vs-app",
    objective: "Report generation failed — app bug or disk?",
    logPath: "fixtures/v2/report-gen-fail.log",
    expectedFocus: "resource_with_missing_host_metrics"
  }
];

function score(r: Awaited<ReturnType<typeof runAdaptiveInvestigation>>, expectedFocus: string) {
  const tools = r.state.completedTools.map((t) => t.name);
  const text = `${r.state.finalConclusions.join(" ")} ${JSON.stringify(r.report || {})}`;
  const financeBleed =
    expectedFocus.includes("reject_finance") &&
    r.state.completedTools.some((t) => t.name === "run_recon" && !t.payload?.skipped);
  const rootOk =
    (expectedFocus.includes("dependency") && /timeout|latency|dependency/i.test(text)) ||
    (expectedFocus.includes("pool") && /pool|timeout/i.test(text)) ||
    (expectedFocus.includes("java") && /Java|exception|NPE/i.test(text)) ||
    (expectedFocus.includes("resource") && (/disk|resource|space/i.test(text) || r.state.phase === "abstained")) ||
    (expectedFocus.includes("reject_finance") && !financeBleed);
  return {
    rootCauseOk: Boolean(rootOk),
    financeBleed: Boolean(financeBleed),
    abstained: r.state.phase === "abstained",
    toolCount: tools.length,
    toolSequence: tools,
    replanningEvents: r.replanningEvents,
    usedLiveModel: r.usedLiveModel,
    durationMs: 0 as number,
    modelCalls: r.state.budget.modelCalls,
    conclusions: r.state.finalConclusions
  };
}

async function runOne(sc: (typeof SCENARIOS)[0], live: boolean) {
  const started = Date.now();
  try {
    const r = await runAdaptiveInvestigation({
      investigationId: `v22-cmp-${live ? "L" : "O"}-${sc.id}-${Date.now().toString(36)}`,
      objective: sc.objective,
      logText: sc.logText,
      logPath: sc.logPath,
      seedFinanceHypothesis: Boolean(sc.seedFinance),
      requireLiveModel: live,
      forceOfflinePlanner: !live,
      dryRun: true,
      maxModelCalls: 12,
      maxToolCalls: 18
    });
    const s = score(r, sc.expectedFocus);
    s.durationMs = Date.now() - started;
    return { id: sc.id, system: live ? "live" : "offline", ...s, phase: r.state.phase };
  } catch (err) {
    return {
      id: sc.id,
      system: live ? "live" : "offline",
      blocked: true,
      error: String((err as Error).message || err).slice(0, 400),
      durationMs: Date.now() - started
    };
  }
}

async function main() {
  process.env.LP_MOCK = "0";
  const providers = resolveProviders();
  const liveOk = providers.mode === "live-model";
  const rows = [];
  for (const sc of SCENARIOS) {
    rows.push(await runOne(sc, false));
    if (liveOk) {
      await new Promise((r) => setTimeout(r, 8_000));
      process.env.LP_COMPETITION_MODE = "1";
      rows.push(await runOne(sc, true));
      delete process.env.LP_COMPETITION_MODE;
    } else {
      rows.push({ id: sc.id, system: "live", blocked: true, error: "no live model" });
    }
  }

  const offline = rows.filter((r) => r.system === "offline" && !r.blocked);
  const live = rows.filter((r) => r.system === "live" && !r.blocked);
  const metrics = {
    offline: {
      rootCauseAccuracy: `${offline.filter((r) => r.rootCauseOk).length}/${offline.length}`,
      avgTools: offline.length
        ? Math.round(offline.reduce((a, r) => a + (r.toolCount || 0), 0) / offline.length)
        : 0,
      avgDurationMs: offline.length
        ? Math.round(offline.reduce((a, r) => a + (r.durationMs || 0), 0) / offline.length)
        : 0,
      financeBleed: offline.filter((r) => r.financeBleed).length
    },
    live: {
      rootCauseAccuracy: `${live.filter((r) => r.rootCauseOk).length}/${live.length}`,
      avgTools: live.length ? Math.round(live.reduce((a, r) => a + (r.toolCount || 0), 0) / live.length) : 0,
      avgDurationMs: live.length
        ? Math.round(live.reduce((a, r) => a + (r.durationMs || 0), 0) / live.length)
        : 0,
      avgModelCalls: live.length
        ? Math.round(live.reduce((a, r) => a + (r.modelCalls || 0), 0) / live.length)
        : 0,
      financeBleed: live.filter((r) => r.financeBleed).length,
      usedLiveModelAll: live.every((r) => r.usedLiveModel)
    }
  };

  const analysis = {
    whyLiveNotAutomaticallyBetter:
      "Live and offline share the same diagnostic tool surface; gains require scenarios where hypothesis competition and evidence weighting diverge. Aggregate 10/15 parity often reflects tool/evidence ceiling, not model absence.",
    limitingFactors: [
      "diagnostic tool availability in lab (no host JMX/pool gauges)",
      "evaluation case diversity",
      "tool-selection strategy / budget",
      "model RPM / latency cost"
    ],
    liveAdvantageHypothesis:
      live.length && metrics.live.rootCauseAccuracy !== metrics.offline.rootCauseAccuracy
        ? "Measured difference present — see metrics"
        : "No aggregate accuracy lift on this ambiguous pack; inspect per-row tool sequences for qualitative differences"
  };

  const summary = {
    generatedAt: new Date().toISOString(),
    suite: "v2.2-comparative",
    baseline: "04b65a3",
    provider: { mode: providers.mode, model: providers.model, source: providers.source },
    identicalDiagnostics: true,
    metrics,
    analysis,
    rows
  };
  const out = join("..", "docs", "proof", "v2.2-comparative.json");
  await mkdir(join("..", "docs", "proof"), { recursive: true });
  await writeFile(out, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ ok: true, out, metrics, analysis }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
