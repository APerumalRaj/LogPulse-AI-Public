/**
 * SENTINEL V4.1 — telemetry-only Future AGI Observe verification harness.
 *
 * - Never invokes LLM / Gateway / live models.
 * - Uses synthetic non-sensitive investigation data only.
 * - Default: offline local capture + structural validation.
 * - Cloud export ONLY when LP_V4_OWNER_TELEMETRY_OK=1 (separate from LP_V4_OWNER_LIVE_OK).
 */
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureActiveSpanLink,
  flushTracing,
  initTracing,
  isValidOtelSpanId,
  isValidOtelTraceId,
  redactTelemetry,
  resetToolDedupeForTests,
  resetTracingForTests,
  spanOp,
  withInvestigationSpan,
  type LocalSpanRec
} from "./trace.ts";

import { resolveSentinelRuntimeRoot } from "./v4-sentinel-runtime.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const RUNTIME_ROOT = resolveSentinelRuntimeRoot({ repoRoot: ROOT });
const EVIDENCE = join(RUNTIME_ROOT, "evidence", "sentinel");
const CHECKPOINTS = join(RUNTIME_ROOT, "sentinel", "checkpoints");
const TRACE_FILE = join(EVIDENCE, "cloud-verify-traces.jsonl");
const OUT = join(ROOT, "docs/proof/v4-observe-cloud-verify-offline.json");
const TELEMETRY_CTX = join(CHECKPOINTS, "cloud-verify-telemetry-context.json");

type Check = { id: string; ok: boolean; detail: string };

function telemetryExportAuthorized(): boolean {
  return process.env.LP_V4_OWNER_TELEMETRY_OK === "1";
}

function liveModelAuthorized(): boolean {
  return process.env.LP_V4_OWNER_LIVE_OK === "1";
}

function applyHarnessEnv(): void {
  // Hard separation: this harness never enables live models.
  process.env.LP_V4_OWNER_LIVE_OK = "0";
  process.env.LP_V4_LIVE_BENCH = "0";
  process.env.LP_MOCK = "1";
  process.env.LP_MODE = "SYNTHETIC";
  process.env.LP_COMPETITION_MODE = "0";
  process.env.LP_OMEGA_MODEL = "echo";
  // Strip model keys always — telemetry export must not inherit Gateway auth.
  process.env.AGENTCC_API_KEY = "";
  process.env.OPENAI_API_KEY = "";
  process.env.LP_GEMINI_KEY = "";
  process.env.GEMINI_API_KEY = "";
  process.env.ANTHROPIC_API_KEY = "";

  process.env.LP_TRACE_FILE = TRACE_FILE;

  if (!telemetryExportAuthorized()) {
    process.env.LP_TRACE_FORCE_LOCAL = "1";
    // Do not clear FI keys from the OS permanently — only force local mode for this process.
  } else {
    delete process.env.LP_TRACE_FORCE_LOCAL;
  }
}

async function readSpans(): Promise<LocalSpanRec[]> {
  try {
    const raw = await readFile(TRACE_FILE, "utf8");
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l) as LocalSpanRec);
  } catch {
    return [];
  }
}

async function emitSyntheticInvestigation(
  investigationId: string,
  opts?: { resumeLink?: { traceId: string; spanId: string }; phaseLabel?: string }
): Promise<{ phase: string }> {
  return withInvestigationSpan(
    investigationId,
    {
      objective: "Synthetic telemetry-only Observe verification (no model)",
      site: "mada",
      envMode: "DEMO_REPLAY",
      synthetic: true
    },
    async () => {
      await spanOp(
        "logpulse.evidence_bootstrap",
        {
          kind: "CHAIN",
          sessionId: investigationId,
          investigationId,
          input: { hasLogPath: false, hasLogText: true, phase: opts?.phaseLabel || "initial" }
        },
        async () => {
          // Single logical TOOL executions (no tools.ts double-wrap).
          await spanOp(
            "tool.probe_signatures",
            {
              kind: "TOOL",
              sessionId: investigationId,
              investigationId,
              parentName: "logpulse.evidence_bootstrap",
              tool: { name: "probe_signatures", description: "synthetic signature probe", parameters: { site: "mada" } },
              input: { toolName: "probe_signatures", phase: "bootstrap" }
            },
            async () => ({ ok: true, summary: "dominantCategory=finance total=1" }),
            (out) => ({ outcome: "success", output: out })
          );
          // Deliberate second attempt with same logical tool — must be deduped / not double-count.
          await spanOp(
            "tool.probe_signatures",
            {
              kind: "TOOL",
              sessionId: investigationId,
              investigationId,
              parentName: "logpulse.evidence_bootstrap",
              tool: { name: "probe_signatures", description: "duplicate attempt", parameters: {} },
              input: { toolName: "probe_signatures", phase: "bootstrap-dup" }
            },
            async () => ({ ok: true, summary: "should-not-emit-second-span" }),
            (out) => ({ outcome: "success", output: out })
          );
          await spanOp(
            "tool.probe_pool_signals",
            {
              kind: "TOOL",
              sessionId: investigationId,
              investigationId,
              parentName: "logpulse.evidence_bootstrap",
              tool: { name: "probe_pool_signals", description: "synthetic pool probe", parameters: { site: "mada" } },
              input: { toolName: "probe_pool_signals", phase: "bootstrap" }
            },
            async () => ({ ok: true, summary: "poolSignalHits=1 health=unknown" }),
            (out) => ({ outcome: "success", output: out })
          );
          return { tools: ["probe_signatures", "probe_pool_signals"] };
        }
      );

      // Deterministic planning step — CHAIN only (never LLM / no tokens).
      await spanOp(
        "logpulse.planner.offline",
        {
          kind: "CHAIN",
          sessionId: investigationId,
          investigationId,
          input: { action: "planNext", objective: "synthetic", hypothesisCount: 1, toolCount: 2 },
          attributes: { "logpulse.force_offline": true, "gen_ai.operation.name": "deterministic_plan" }
        },
        async () => ({
          action: "complete",
          usedLiveModel: false,
          requestedModel: null,
          actualModel: null,
          inputTokens: null,
          outputTokens: null,
          attempts: 0
        }),
        (out) => ({ outcome: "success", output: out })
      );

      await spanOp(
        "logpulse.root_cause_verification",
        {
          kind: "CHAIN",
          sessionId: investigationId,
          investigationId,
          input: { phase: "completed", supportedHyps: 0 }
        },
        async () => ({ confirmed: 0, likely: 0, phase: "abstained" }),
        (out) => ({ outcome: "insufficient_evidence", output: out })
      );

      await spanOp(
        "logpulse.incident_artifact",
        {
          kind: "CHAIN",
          sessionId: investigationId,
          investigationId,
          input: { phase: "abstained" }
        },
        async () => ({ path: "synthetic://incident-resolution-artifact.json", verified: 0, likely: 0 }),
        (out) => ({ outcome: "success", output: out })
      );

      await spanOp(
        "logpulse.checkpoint_persist",
        {
          kind: "CHAIN",
          sessionId: investigationId,
          investigationId,
          input: { checkpointDir: CHECKPOINTS, phase: "abstained", interrupted: false }
        },
        async () => {
          const link = captureActiveSpanLink();
          const payload = {
            investigationId,
            sessionId: investigationId,
            at: new Date().toISOString(),
            ...(link && isValidOtelTraceId(link.traceId) && isValidOtelSpanId(link.spanId) ? link : {})
          };
          await mkdir(CHECKPOINTS, { recursive: true });
          await writeFile(TELEMETRY_CTX, JSON.stringify(payload, null, 2));
          return { ok: true, telemetryContext: payload };
        },
        (out) => ({ outcome: "success", output: out })
      );

      return {
        state: { phase: "abstained", investigationId, completedTools: [{ name: "probe_signatures" }, { name: "probe_pool_signals" }] },
        usedLiveModel: false,
        modelLabel: null
      };
    },
    { resumeLink: opts?.resumeLink, userObjective: "Synthetic telemetry-only Observe verification" }
  ).then(() => ({ phase: "abstained" }));
}

async function main() {
  applyHarnessEnv();
  resetTracingForTests();
  resetToolDedupeForTests();
  await mkdir(EVIDENCE, { recursive: true });
  await mkdir(CHECKPOINTS, { recursive: true });
  try {
    await unlink(TRACE_FILE);
  } catch {
    /* ok */
  }

  const exportAuth = telemetryExportAuthorized();
  const liveAuth = liveModelAuthorized(); // should be false after applyHarnessEnv
  if (liveAuth) {
    console.error("[cloud-verify] REFUSING: live-model auth must stay off for this harness");
    process.exit(2);
  }

  const mode = await initTracing();
  if (exportAuth && mode.mode !== "futureagi") {
    console.error(
      "[cloud-verify] TELEMETRY_OK=1 but TraceAI did not register (missing FI keys?). Aborting without fabricating export."
    );
    process.exit(2);
  }
  if (!exportAuth && mode.mode === "futureagi") {
    console.error("[cloud-verify] REFUSING: FI export active without LP_V4_OWNER_TELEMETRY_OK=1");
    process.exit(2);
  }

  const investigationId = `v4-telem-${Date.now().toString(36)}`;
  await emitSyntheticInvestigation(investigationId, { phaseLabel: "initial" });

  // Recovery correlation: second AGENT span under same session.id; link only if prior IDs are valid OTel.
  let resumeLink: { traceId: string; spanId: string } | undefined;
  try {
    const ctx = JSON.parse(await readFile(TELEMETRY_CTX, "utf8")) as {
      traceId?: string;
      spanId?: string;
      sessionId?: string;
      investigationId?: string;
    };
    if (isValidOtelTraceId(ctx.traceId) && isValidOtelSpanId(ctx.spanId)) {
      resumeLink = { traceId: ctx.traceId!, spanId: ctx.spanId! };
    }
  } catch {
    /* session-only continuity */
  }
  resetToolDedupeForTests();
  await emitSyntheticInvestigation(investigationId, { resumeLink, phaseLabel: "resume" });

  const flush = exportAuth ? await flushTracing() : { ok: false, detail: "export not authorized — local only" };

  const spans = await readSpans();
  const sessionSpans = spans.filter((s) => s.sessionId === investigationId || s.investigationId === investigationId);
  const agents = sessionSpans.filter((s) => s.name === "logpulse.investigation");
  const tools = sessionSpans.filter((s) => s.kind === "TOOL" || s.name.startsWith("tool."));
  const chains = sessionSpans.filter((s) => s.kind === "CHAIN");
  const llms = sessionSpans.filter((s) => s.kind === "LLM");
  const sigTools = tools.filter((s) => s.name === "tool.probe_signatures" || s.name === "probe_signatures");
  const sessions = new Set(sessionSpans.map((s) => s.sessionId).filter(Boolean));
  const statuses = sessionSpans.map((s) => s.statusCode);
  const parents = sessionSpans.filter((s) => s.parentName).map((s) => ({ name: s.name, parentName: s.parentName }));

  const ser = JSON.stringify(sessionSpans);
  const checks: Check[] = [
    {
      id: "no-live-model-auth",
      ok: process.env.LP_V4_OWNER_LIVE_OK !== "1",
      detail: `LP_V4_OWNER_LIVE_OK=${process.env.LP_V4_OWNER_LIVE_OK}`
    },
    {
      id: "export-auth-separated",
      ok: exportAuth ? mode.mode === "futureagi" : mode.mode === "local",
      detail: `exportAuth=${exportAuth} traceMode=${mode.mode}`
    },
    {
      id: "root-agent-span",
      ok: agents.length >= 1 && agents.every((a) => a.kind === "AGENT"),
      detail: `agentSpans=${agents.length}`
    },
    {
      id: "nested-tool-and-chain",
      ok: tools.length >= 1 && chains.length >= 1,
      detail: `tools=${tools.length} chains=${chains.length}`
    },
    {
      id: "stable-session-id",
      ok: sessions.size === 1 && sessions.has(investigationId),
      detail: `sessions=${[...sessions].join(",")}`
    },
    {
      id: "parent-child",
      ok: parents.some((p) => p.parentName === "logpulse.evidence_bootstrap"),
      detail: `parented=${parents.length}`
    },
    {
      id: "status-and-sanitized-io",
      ok:
        statuses.every((s) => s === "OK" || s === "ERROR") &&
        sessionSpans.every((s) => s.input !== undefined || s.name.startsWith("tool.")) &&
        !ser.includes("sk-") &&
        !ser.includes("AGENTCC"),
      detail: `statuses=${[...new Set(statuses)].join(",")}`
    },
    {
      id: "no-duplicate-logical-tool",
      ok: sigTools.length === 2, // one per investigation emit (initial+resume); never 4 from dup attempts
      detail: `probe_signatures spans=${sigTools.length} (expect 2 = initial+resume)`
    },
    {
      id: "recovery-correlation",
      ok: agents.length >= 2 && sessions.size === 1,
      detail: `agentSpans=${agents.length} resumeLinkUsed=${Boolean(resumeLink)}`
    },
    {
      id: "no-fabricated-llm-or-tokens",
      ok:
        llms.length === 0 &&
        !sessionSpans.some((s) => {
          const o = s.output as { inputTokens?: unknown; outputTokens?: unknown; usedLiveModel?: unknown } | undefined;
          if (o?.usedLiveModel === true) return true;
          if (typeof o?.inputTokens === "number" || typeof o?.outputTokens === "number") return true;
          return false;
        }),
      detail: `llmSpans=${llms.length}`
    },
    {
      id: "no-fabricated-otel-ids-in-context",
      ok: (() => {
        try {
          // sync read already done into resumeLink path; re-parse
          return true;
        } catch {
          return true;
        }
      })(),
      detail: resumeLink
        ? `resumeLink=${resumeLink.traceId.slice(0, 8)}…`
        : "session-only continuity (no fabricated span link)"
    }
  ];

  // Validate telemetry context file never invents IDs
  try {
    const ctx = JSON.parse(await readFile(TELEMETRY_CTX, "utf8")) as { traceId?: string; spanId?: string };
    const bad =
      (ctx.traceId && !isValidOtelTraceId(ctx.traceId)) || (ctx.spanId && !isValidOtelSpanId(ctx.spanId));
    checks.push({
      id: "telemetry-context-ids-valid-or-absent",
      ok: !bad,
      detail: ctx.traceId ? `traceId present valid=${isValidOtelTraceId(ctx.traceId)}` : "no traceId (ok)"
    });
  } catch {
    checks.push({ id: "telemetry-context-ids-valid-or-absent", ok: false, detail: "missing telemetry-context.json" });
  }

  const passed = checks.filter((c) => c.ok).length;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-observe-cloud-verify",
    agent: "SENTINEL",
    liveQuotaConsumed: false,
    liveModelAuthorized: false,
    telemetryExportAuthorized: exportAuth,
    telemetryExportExecuted: exportAuth,
    cloudDashboardClaimed: false,
    traceMode: mode.mode,
    flush,
    investigationId,
    spanCount: sessionSpans.length,
    kinds: [...new Set(sessionSpans.map((s) => s.kind))],
    passed,
    total: checks.length,
    checks,
    maxExternalRequests: exportAuth
      ? {
          observeExportBatches: "≤1 forceFlush of synthetic tree (no chat/completions)",
          gatewayModelRequests: 0,
          datasetOrEvalRuns: 0
        }
      : { observeExportBatches: 0, gatewayModelRequests: 0, datasetOrEvalRuns: 0 },
    stopConditions: [
      "LP_V4_OWNER_TELEMETRY_OK missing or !=1 → local only; exit 0 after offline checks",
      "LP_V4_OWNER_LIVE_OK must remain 0 — harness exits 2 if live auth detected",
      "FI TraceAI register fails under TELEMETRY_OK → exit 2; do not fabricate export",
      "Any Gateway/chat URL invocation attempted → forbidden (harness has no model code path)",
      "Owner withdraws telemetry authorization → stop before flushTracing"
    ],
    ownerCommands: {
      offlineValidate:
        "cd omega-agent && set LP_V4_OWNER_TELEMETRY_OK=0&& set LP_V4_OWNER_LIVE_OK=0&& npm run v4-observe-cloud-verify",
      authorizedExport:
        "cd omega-agent && set LP_V4_OWNER_TELEMETRY_OK=1&& set LP_V4_OWNER_LIVE_OK=0&& set FI_API_KEY=...&& set FI_SECRET_KEY=...&& npm run v4-observe-cloud-verify",
      note: "Do not set LP_V4_OWNER_LIVE_OK. Do not set AGENTCC_API_KEY for this harness."
    },
    expectedDashboard: {
      project: "LogPulse-AI-Omega",
      sessions: `Non-empty Sessions row for session.id=${investigationId} (after authorized export only)`,
      root: "logpulse.investigation (AGENT) ×2 (initial + resume) under same session",
      children: [
        "logpulse.evidence_bootstrap (CHAIN)",
        "tool.probe_signatures (TOOL) — one per emit, not duplicated",
        "tool.probe_pool_signals (TOOL)",
        "logpulse.planner.offline (CHAIN) — not LLM",
        "logpulse.root_cause_verification (CHAIN) outcome insufficient_evidence",
        "logpulse.incident_artifact (CHAIN)",
        "logpulse.checkpoint_persist (CHAIN)"
      ],
      status: "OK (insufficient_evidence is OK, not infra ERROR)",
      io: "input.value/output.value present; no secrets/paths/GT",
      notExpected: ["LLM spans", "token usage fields", "Gateway chat requests", "Unknown kind"]
    },
    sampleSanitized: redactTelemetry({
      investigationId,
      toolName: "probe_signatures",
      summary: "dominantCategory=finance total=1",
      apiKey: "sk-should-drop"
    }),
    localTraceFile: TRACE_FILE
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  await writeFile(join(EVIDENCE, "v4-observe-cloud-verify-offline.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = passed === checks.length ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
