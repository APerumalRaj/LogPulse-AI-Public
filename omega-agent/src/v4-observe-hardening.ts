/**
 * SENTINEL V4 observability hardening regression (offline / isolated).
 * Does not consume live Gateway quota. Writes proofs under SENTINEL runtime + v4-observe-hardening-*.
 */
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { spanTool } from "./trace.ts";
import {
  isValidOtelSpanId,
  isValidOtelTraceId,
  redactTelemetry,
  resetTracingForTests,
  statusLabel,
  type LocalSpanRec,
  type SpanOutcome
} from "./trace.ts";

import { resolveSentinelRuntimeRoot } from "./v4-sentinel-runtime.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const RUNTIME_ROOT = resolveSentinelRuntimeRoot({ repoRoot: ROOT });
const RUNTIME = join(RUNTIME_ROOT, "sentinel");
const EVIDENCE = join(RUNTIME_ROOT, "evidence", "sentinel");
const TRACE_FILE = join(EVIDENCE, "hardening-traces.jsonl");
const CHECKPOINTS = join(RUNTIME, "checkpoints");
const OUT = join(ROOT, "docs/proof/v4-observe-hardening-offline.json");
const EXAMPLE = join(ROOT, "docs/proof/v4-observe-hardening-example.json");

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

function applyOfflineEnv(): void {
  process.env.LP_TRACE_FORCE_LOCAL = "1";
  process.env.LP_TRACE_FILE = TRACE_FILE;
  process.env.LP_MOCK = "1";
  process.env.LP_MODE = "SYNTHETIC";
  process.env.LP_COMPETITION_MODE = "0";
  process.env.LP_OMEGA_MODEL = "echo";
  process.env.LP_V4_OWNER_LIVE_OK = "0";
  process.env.LP_V4_LIVE_BENCH = "0";
  process.env.LP_V3_REPO_ROOT = join(ROOT, "fixtures/v3-lab-repo");
  // Do not inherit live keys into SENTINEL hardening shell.
  process.env.AGENTCC_API_KEY = "";
  process.env.FI_API_KEY = "";
  process.env.FI_SECRET_KEY = "";
  process.env.OPENAI_API_KEY = "";
  process.env.LP_GEMINI_KEY = "";
}

async function main() {
  applyOfflineEnv();
  resetTracingForTests();
  await mkdir(EVIDENCE, { recursive: true });
  await mkdir(CHECKPOINTS, { recursive: true });
  try {
    await unlink(TRACE_FILE);
  } catch {
    /* ok */
  }

  const checks: Array<{ id: string; ok: boolean; detail: string }> = [];

  // 1) Redaction hardening (allowlist — non-allowlisted keys dropped)
  {
    const dirty = {
      apiKey: "sk-secret-value",
      expectedRca: "PRIVATE_GT_SHOULD_NOT_EXPORT",
      proprietarySourceCode: "class Secret {}",
      logText: "x".repeat(2000),
      summary: "path D:\\Personal_WorkSpace\\secret\\a.log and sk-secret-value",
      investigationId: "inv-ok",
      toolName: "probe_pool_signals"
    };
    const clean = redactTelemetry(dirty) as Record<string, unknown>;
    const serialized = JSON.stringify(clean);
    const ok =
      clean.apiKey === undefined &&
      clean.expectedRca === undefined &&
      clean.investigationId === "inv-ok" &&
      clean.toolName === "probe_pool_signals" &&
      !serialized.includes("PRIVATE_GT") &&
      !serialized.includes("sk-secret") &&
      !serialized.includes("Personal_WorkSpace");
    checks.push({ id: "redaction-hardening", ok, detail: ok ? "allowlist drop + path/secret scrub" : serialized.slice(0, 240) });
  }

  // 2) Status taxonomy — abstention/cancel/safety/insufficient/invalid OK; failures ERROR
  {
    const cases: Array<[SpanOutcome, "OK" | "ERROR"]> = [
      ["success", "OK"],
      ["investigation_abstention", "OK"],
      ["insufficient_evidence", "OK"],
      ["invalid_input", "OK"],
      ["cancelled", "OK"],
      ["safety_rejection", "OK"],
      ["tool_failure", "ERROR"],
      ["provider_rate_limited", "ERROR"],
      ["provider_timeout", "ERROR"],
      ["infrastructure_blocked", "ERROR"]
    ];
    const bad = cases.filter(([o, want]) => statusLabel(o) !== want);
    checks.push({
      id: "status-taxonomy",
      ok: bad.length === 0,
      detail: bad.length ? JSON.stringify(bad) : "abstention≠infra; failures→ERROR"
    });
  }

  // 3) Legacy spanTool inherits session from investigationId
  {
    await spanTool(
      "list_findings",
      { investigationId: "sess-tool-inherit", site: "mada", dryRun: true },
      async () => ({ ok: true, findings: [] })
    );
    const spans = await readSpans();
    const tool = [...spans].reverse().find((s) => s.name === "list_findings");
    const ok =
      tool?.sessionId === "sess-tool-inherit" &&
      tool?.attributes?.["fi.span.kind"] === "TOOL" &&
      tool?.attributes?.["session.id"] === "sess-tool-inherit" &&
      tool?.statusCode === "OK";
    checks.push({
      id: "spanTool-session-inherit",
      ok: Boolean(ok),
      detail: `session=${tool?.sessionId} fi.kind=${tool?.attributes?.["fi.span.kind"]} status=${tool?.statusCode}`
    });
  }

  // 4) Full investigation — parent/session/kinds/cloud-parity attrs (isolated checkpoint)
  const invId = `v4-hard-${Date.now().toString(36)}`;
  const ckpt = join(CHECKPOINTS, invId);
  const run = await runAdaptiveInvestigation({
    investigationId: invId,
    objective: "Hardening offline pool / timeout investigation",
    logPath: join(ROOT, "omega-agent/fixtures/v2/ambiguous-timeout.log"),
    forceOfflinePlanner: true,
    requireLiveModel: false,
    dryRun: true,
    maxModelCalls: 8,
    maxToolCalls: 16,
    checkpointDir: ckpt
  });

  const spans = await readSpans();
  const runSpans = spans.filter((s) => s.investigationId === invId || s.sessionId === invId);
  const agent = runSpans.filter((s) => s.name === "logpulse.investigation");
  const kinds = new Set(runSpans.map((s) => s.kind));
  const sessionOk = runSpans.every((s) => !s.sessionId || s.sessionId === invId);
  const parityOk = runSpans.every(
    (s) => s.attributes?.["fi.span.kind"] === s.kind && (s.sessionId ? s.attributes?.["session.id"] === s.sessionId : true)
  );

  checks.push({
    id: "parent-agent-span",
    ok: agent.length >= 1 && agent[0]?.kind === "AGENT",
    detail: `agent=${agent.length}`
  });
  checks.push({
    id: "session-identity",
    ok: sessionOk && run.state.investigationId === invId,
    detail: `investigationId=${run.state.investigationId} sessionOk=${sessionOk}`
  });
  checks.push({
    id: "semantic-kinds",
    ok: kinds.has("AGENT") && kinds.has("TOOL") && kinds.has("CHAIN"),
    detail: `kinds=${[...kinds].join(",")}`
  });
  checks.push({
    id: "cloud-parity-attrs",
    ok: parityOk && runSpans.length > 0,
    detail: `spanCount=${runSpans.length} parityOk=${parityOk}`
  });
  checks.push({
    id: "no-unset-status",
    ok: runSpans.every((s) => s.statusCode === "OK" || s.statusCode === "ERROR"),
    detail: `statuses=${[...new Set(runSpans.map((s) => s.statusCode))].join(",")}`
  });

  // 5) Interrupt + resume session correlation (no fabricated OTel IDs)
  const resumeId = `v4-hard-resume-${Date.now().toString(36)}`;
  const resumeCkpt = join(CHECKPOINTS, resumeId);
  const interrupted = await runAdaptiveInvestigation({
    investigationId: resumeId,
    objective: "Hardening interrupt/resume",
    logPath: join(ROOT, "omega-agent/fixtures/v2/ambiguous-timeout.log"),
    forceOfflinePlanner: true,
    requireLiveModel: false,
    dryRun: true,
    maxModelCalls: 8,
    maxToolCalls: 16,
    checkpointDir: resumeCkpt,
    interruptAfterSteps: 1
  });
  const resumed = await runAdaptiveInvestigation({
    resumeDir: resumeCkpt,
    forceOfflinePlanner: true,
    requireLiveModel: false,
    dryRun: true,
    maxModelCalls: 8,
    maxToolCalls: 16
  });

  let telemetry: { investigationId?: string; sessionId?: string; traceId?: string; spanId?: string } = {};
  try {
    telemetry = JSON.parse(await readFile(join(resumeCkpt, "telemetry-context.json"), "utf8"));
  } catch {
    /* missing */
  }
  const fabricated =
    (telemetry.traceId && !isValidOtelTraceId(telemetry.traceId)) ||
    (telemetry.spanId && !isValidOtelSpanId(telemetry.spanId));
  const sameSession =
    interrupted.state.investigationId === resumeId &&
    resumed.state.investigationId === resumeId &&
    (telemetry.sessionId === resumeId || telemetry.investigationId === resumeId);

  checks.push({
    id: "recovery-session-correlation",
    ok: Boolean(interrupted.interrupted) && sameSession && !fabricated,
    detail: `interrupted=${interrupted.interrupted} sameSession=${sameSession} fabricatedIds=${fabricated} phase=${resumed.state.phase}`
  });

  // 6) Isolation — traces not under foreign agent evidence
  checks.push({
    id: "runtime-isolation",
    ok: TRACE_FILE.includes(`${join("evidence", "sentinel")}`) && ckpt.includes(`${join("runtime", "sentinel")}`),
    detail: `trace=${TRACE_FILE} ckpt=${ckpt}`
  });

  const passed = checks.filter((c) => c.ok).length;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-observe-hardening-offline",
    agent: "SENTINEL",
    baseline: "5fa86e0",
    liveQuotaConsumed: false,
    cloudDashboardClaimed: false,
    passed,
    total: checks.length,
    checks,
    investigationId: invId,
    resumeInvestigationId: resumeId,
    spanCount: runSpans.length,
    kinds: [...kinds],
    localTraceFile: TRACE_FILE,
    checkpointDir: ckpt,
    ownerNote: "Cloud Observe verification remains owner-gated; not claimed."
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  await writeFile(
    EXAMPLE,
    JSON.stringify(
      {
        sampleSpans: runSpans.slice(0, 8),
        telemetryContext: telemetry,
        redactionExample: redactTelemetry({
          expectedRca: "hidden",
          apiKey: "sk-x",
          logText: "customer"
        })
      },
      null,
      2
    )
  );
  // Mirror into runtime evidence for ATLAS pickup without touching ORACLE/AEGIS proofs.
  await writeFile(join(EVIDENCE, "v4-observe-hardening-offline.json"), JSON.stringify(report, null, 2));

  console.log(JSON.stringify(report, null, 2));
  process.exitCode = passed === checks.length ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
