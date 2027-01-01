#!/usr/bin/env node
/**
 * Verify Observe cloud delivery beyond SDK init: emit spans, forceFlush, record export attempt.
 * Never prints API keys.
 */
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { initTracing, flushTracing, spanTool, resolveTraceFile } from "./trace.ts";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { resolveProviders } from "./providers.ts";

async function main() {
  process.env.LP_MOCK = "0";
  process.env.FI_PROJECT_NAME = process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega";
  const creds = {
    FI_API_KEY: Boolean(String(process.env.FI_API_KEY || "").trim()),
    FI_SECRET_KEY: Boolean(String(process.env.FI_SECRET_KEY || "").trim())
  };
  const observe = await initTracing();
  const providers = resolveProviders();

  const localBefore = resolveTraceFile();
  let localLinesBefore = 0;
  try {
    localLinesBefore = (await readFile(localBefore, "utf8")).split("\n").filter(Boolean).length;
  } catch {
    localLinesBefore = 0;
  }

  // Prefer a short live investigation for richer spans; fall back offline if Gateway RPD/RPM blocks.
  let live = providers.mode === "live-model";
  let investigation;
  let liveBlocked: string | null = null;
  try {
    if (live) process.env.LP_COMPETITION_MODE = "1";
    investigation = await spanTool(
      "v22-observe-investigation",
      { project: process.env.FI_PROJECT_NAME },
      async () => {
        await spanTool("v22-observe-planning", { live }, async () => ({ ok: true }));
        const r = await runAdaptiveInvestigation({
          investigationId: `v22-observe-${Date.now().toString(36)}`,
          objective: "Observe connectivity proof — ambiguous timeout",
          logPath: "fixtures/v2/ambiguous-timeout.log",
          requireLiveModel: live,
          forceOfflinePlanner: !live,
          dryRun: true,
          maxModelCalls: 6,
          maxToolCalls: 10
        });
        await spanTool(
          "v22-observe-evidence-validate",
          { evidence: r.state.evidence.length },
          async () => ({ count: r.state.evidence.length })
        );
        return r;
      },
      "CHAIN"
    );
  } catch (err) {
    liveBlocked = String((err as Error).message || err).slice(0, 300);
    live = false;
    delete process.env.LP_COMPETITION_MODE;
    investigation = await spanTool(
      "v22-observe-investigation-offline-fallback",
      { project: process.env.FI_PROJECT_NAME, liveBlocked: true },
      async () =>
        runAdaptiveInvestigation({
          investigationId: `v22-observe-off-${Date.now().toString(36)}`,
          objective: "Observe connectivity proof — ambiguous timeout",
          logPath: "fixtures/v2/ambiguous-timeout.log",
          requireLiveModel: false,
          forceOfflinePlanner: true,
          dryRun: true,
          maxModelCalls: 6,
          maxToolCalls: 10
        }),
      "CHAIN"
    );
  }

  let exportError: string | null = null;
  const priorErr = console.error;
  const errBuf: string[] = [];
  console.error = (...args: unknown[]) => {
    errBuf.push(args.map(String).join(" "));
    priorErr(...args);
  };
  const flush = await flushTracing();
  // Allow exporter async failures to surface briefly
  await new Promise((r) => setTimeout(r, 1500));
  console.error = priorErr;
  if (errBuf.some((l) => /Unauthorized|authentication failed|401/i.test(l))) {
    exportError = errBuf.find((l) => /Unauthorized|authentication failed|401/i.test(l)) || "OTLP 401";
  }

  let localLinesAfter = 0;
  try {
    localLinesAfter = (await readFile(localBefore, "utf8")).split("\n").filter(Boolean).length;
  } catch {
    localLinesAfter = 0;
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    suite: "v2.2-observe-verify",
    baseline: "04b65a3",
    project: process.env.FI_PROJECT_NAME,
    credentialsPresent: creds,
    initMode: observe.mode,
    cloudInitOk: observe.mode === "futureagi",
    forceFlush: flush,
    localJsonl: {
      file: localBefore,
      linesBefore: localLinesBefore,
      linesAfter: localLinesAfter,
      delta: localLinesAfter - localLinesBefore
    },
    investigation: {
      id: investigation.state.investigationId,
      phase: investigation.state.phase,
      usedLiveModel: investigation.usedLiveModel,
      toolCount: investigation.state.completedTools.length,
      evidenceCount: investigation.state.evidence.length,
      liveBlocked
    },
    cloudDeliveryProof: {
      status: exportError
        ? "EXPORT_REJECTED"
        : observe.mode === "futureagi" && flush.ok
          ? "EXPORT_ATTEMPTED"
          : observe.mode === "futureagi"
            ? "INIT_ONLY"
            : "LOCAL_ONLY",
      exportError,
      note:
        "SDK init ≠ cloud delivery. OTLP Unauthorized means exporter ran but credentials/project were rejected — fix Build→Keys pairing or FI_BASE_URL. Dashboard confirm still required after 401 is cleared."
    },
    evaluations: {
      status: "MANUAL_OR_SDK_LIMITED",
      note: "Automated FI eval pack pull is not exposed in this agent SDK path; preserve dashboard eval screenshots separately if required."
    }
  };

  const out = join("..", "docs", "proof", "v2.2-observe-verify.json");
  await mkdir(join("..", "docs", "proof"), { recursive: true });
  await writeFile(out, JSON.stringify(summary, null, 2));
  const ok = observe.mode === "futureagi";
  console.log(JSON.stringify({ ok, out, ...summary }, null, 2));
  // Exit 0 on init success even if OTLP 401 — that failure is recorded as EXPORT_REJECTED evidence.
  process.exitCode = ok ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
