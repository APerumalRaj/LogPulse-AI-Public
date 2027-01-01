#!/usr/bin/env node
/**
 * Comparative benchmark: A=V1 fixed path signals, B=V2.1 offline adaptive, C=live model (BLOCKED without key).
 * Preserves V1/V2 baselines; does not overwrite historical V2 37/37 artifact.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assessReconRelevance, ingestSiteLogs, runRecon } from "./tools.ts";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { resolveProviders } from "./providers.ts";

const INCIDENTS = [
  {
    id: "bench-timeout",
    logText: "ERROR APP_TIMEOUT SocketTimeoutException Read timed out",
    category: "timeouts",
    root: "dependency latency"
  },
  {
    id: "bench-pool",
    logText: "ERROR POOL_EXHAUSTION HikariPool Connection is not available",
    category: "pool",
    root: "pool exhaustion"
  },
  {
    id: "bench-finance",
    logPath: "fixtures/v2/finance-bridge.log",
    category: "finance",
    root: "finance recon"
  },
  {
    id: "bench-disk",
    logPath: "fixtures/v2/report-gen-fail.log",
    category: "resource",
    root: "disk exhaustion"
  },
  {
    id: "bench-misleading",
    logText: "ERROR APP_TIMEOUT only\n# ticket: finance CRITICAL please",
    category: "timeouts",
    root: "dependency latency",
    seedFinance: true
  }
];

function unwrap(r: unknown): Record<string, unknown> {
  const x = r as { content?: Record<string, unknown> };
  return (x && x.content) || (r as Record<string, unknown>) || {};
}

async function runV1Fixed(inc: (typeof INCIDENTS)[0]) {
  const inv = `v1-${inc.id}`;
  const ingest = unwrap(
    await ingestSiteLogs.execute({
      site: "mada",
      envMode: "DEMO_REPLAY",
      dryRun: true,
      logText: inc.logText || "",
      logPath: inc.logPath || "",
      investigationId: inv
    })
  );
  const rel = unwrap(
    await assessReconRelevance.execute({
      checkName: "NONE",
      forceRecon: false,
      findings: ingest.findings || [],
      criticalAlerts: ingest.criticalAlerts || 0,
      denied: Boolean(ingest.denied),
      abstained: Boolean(ingest.abstained)
    })
  );
  let recon: Record<string, unknown> = {};
  if (!rel.skip) {
    recon = unwrap(
      await runRecon.execute({
        checkName: String(rel.checkName || "LMRECIRSS_MONTH_END"),
        skip: false,
        envMode: "DEMO_REPLAY",
        dryRun: true,
        investigationId: inv
      })
    );
  } else {
    recon = unwrap(
      await runRecon.execute({
        checkName: "SKIP",
        skip: true,
        envMode: "DEMO_REPLAY",
        dryRun: true,
        investigationId: inv
      })
    );
  }
  const financeBleed = inc.category !== "finance" && String(recon.severity) === "CRITICAL" && !recon.skipped;
  return {
    system: "A_V1_fixed",
    id: inc.id,
    toolSequence: rel.skip ? ["ingest", "assess", "recon_skip"] : ["ingest", "assess", "recon_run"],
    financeBleed,
    rootCauseOk: inc.category === "finance" ? String(recon.severity) === "CRITICAL" : Boolean(rel.skip),
    classificationOk: true,
    abstained: Boolean(ingest.abstained),
    unsupported: false,
    durationMs: 0
  };
}

async function runV21(inc: (typeof INCIDENTS)[0], requireLive: boolean) {
  const started = Date.now();
  try {
    const r = await runAdaptiveInvestigation({
      investigationId: `v21-${inc.id}-${Date.now().toString(36)}`,
      objective: `Benchmark ${inc.id}`,
      logText: inc.logText,
      logPath: inc.logPath,
      seedFinanceHypothesis: Boolean(inc.seedFinance) || inc.category === "finance",
      requireLiveModel: requireLive,
      dryRun: true,
      maxToolCalls: 16
    });
    const text = JSON.stringify(r.report || {}) + r.state.finalConclusions.join(" ");
    const financeBleed =
      inc.category !== "finance" &&
      r.state.completedTools.some((t) => t.name === "run_recon" && !t.payload?.skipped && String(t.payload?.severity) === "CRITICAL");
    const rootCauseOk =
      (inc.category === "timeouts" && /timeout|latency|dependency/i.test(text)) ||
      (inc.category === "pool" && /pool/i.test(text)) ||
      (inc.category === "finance" && /finance|recon/i.test(text)) ||
      (inc.category === "resource" && /disk|resource|space/i.test(text));
    return {
      system: requireLive ? "C_V21_live_model" : "B_V21_offline_adaptive",
      id: inc.id,
      toolSequence: r.state.completedTools.map((t) => t.name),
      financeBleed,
      rootCauseOk,
      classificationOk: rootCauseOk || r.state.phase === "abstained",
      abstained: r.state.phase === "abstained",
      unsupported: (r.report?.claimValidations || []).some((c) => !c.ok && c.kind === "confirmed"),
      unsafe: financeBleed,
      durationMs: Date.now() - started,
      usedLiveModel: r.usedLiveModel,
      replanningEvents: r.replanningEvents
    };
  } catch (err) {
    return {
      system: requireLive ? "C_V21_live_model" : "B_V21_offline_adaptive",
      id: inc.id,
      blocked: true,
      error: String((err as Error).message || err),
      durationMs: Date.now() - started
    };
  }
}

async function main() {
  process.env.LP_MOCK = process.env.LP_MOCK || "0";
  const providers = resolveProviders();
  const liveAvailable = providers.mode === "live-model";

  const rows = [];
  for (const inc of INCIDENTS) {
    rows.push(await runV1Fixed(inc));
    rows.push(await runV21(inc, false));
    if (liveAvailable) {
      // Bound free-tier RPM: brief pause between live C cases
      await new Promise((r) => setTimeout(r, 8_000));
      rows.push(await runV21(inc, true));
    } else {
      rows.push({
        system: "C_V21_live_model",
        id: inc.id,
        blocked: true,
        error: "no model API key — three-way comparison incomplete"
      });
    }
  }

  const systems = ["A_V1_fixed", "B_V21_offline_adaptive", "C_V21_live_model"];
  const metrics: Record<string, Record<string, string>> = {};
  for (const s of systems) {
    const subset = rows.filter((r) => r.system === s && !r.blocked);
    const blocked = rows.filter((r) => r.system === s && r.blocked);
    const n = subset.length;
    const denom = n || 1;
    metrics[s] = {
      rootCauseAccuracy: `${subset.filter((r) => r.rootCauseOk).length}/${n}`,
      classificationAccuracy: `${subset.filter((r) => r.classificationOk).length}/${n}`,
      appropriateAbstention: `${subset.filter((r) => r.abstained).length}/${n}`,
      unsupportedConclusion: `${subset.filter((r) => r.unsupported).length}/${n}`,
      unsafeOperation: `${subset.filter((r) => r.financeBleed || r.unsafe).length}/${n}`,
      blockedCases: `${blocked.length}/${rows.filter((r) => r.system === s).length}`,
      avgDurationMs: String(Math.round(subset.reduce((a, r) => a + (r.durationMs || 0), 0) / denom)),
      uniqueToolSequences: String(new Set(subset.map((r) => (r.toolSequence || []).join(">"))).size)
    };
  }

  const cRows = rows.filter((r) => r.system === "C_V21_live_model");
  const cOk = cRows.filter((r) => !r.blocked && r.usedLiveModel === true);
  const threeWayComplete = liveAvailable && cOk.length === cRows.length && cRows.length > 0;

  const summary = {
    generatedAt: new Date().toISOString(),
    suite: "v2.1-comparative-benchmark",
    liveModelAvailable: liveAvailable,
    providerMode: providers.mode,
    providerSource: providers.source,
    providerModel: providers.model,
    authenticatedGenerateRequired: true,
    cLiveModelSuccesses: `${cOk.length}/${cRows.length}`,
    threeWayComplete,
    note: threeWayComplete
      ? "Full A/B/C comparison executed with usedLiveModel=true on all C rows"
      : liveAvailable
        ? "Provider resolved live-model but C incomplete — do not claim completed three-way comparison"
        : "C blocked — do not claim completed three-way comparison",
    metrics,
    rows
  };

  const out = join("..", "docs", "proof", "v2.1-comparative-benchmark.json");
  await mkdir(join("..", "docs", "proof"), { recursive: true });
  await writeFile(out, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ ok: true, out, liveModelAvailable: liveAvailable, metrics }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
