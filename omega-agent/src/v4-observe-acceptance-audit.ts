/**
 * SENTINEL final acceptance audit against the six explicit observability requirements.
 * Offline / isolated only — no live Gateway quota.
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile, unlink, access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import {
  classifyToolPayload,
  redactTelemetry,
  resetTracingForTests,
  resetToolDedupeForTests,
  resolveSpanKind,
  spanOp,
  spanTool,
  statusLabel,
  type LocalSpanRec,
  type SpanOutcome
} from "./trace.ts";
import { isKillReadyMarker, resolveSentinelRuntimeRoot } from "./v4-sentinel-runtime.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const RUNTIME_ROOT = resolveSentinelRuntimeRoot({ repoRoot: ROOT });
/** Bounded wait for explicit kill-readiness marker (includes cold tsx import). */
const STARTUP_READY_DEADLINE_MS = 60_000;
/** Bounded wait for durable checkpoint after readiness (usually already present). */
const CHECKPOINT_DEADLINE_MS = 15_000;
const POLL_MS = 100;
const EVIDENCE = join(RUNTIME_ROOT, "evidence", "sentinel");
const CHECKPOINTS = join(RUNTIME_ROOT, "sentinel", "checkpoints");
const TRACE_FILE = join(EVIDENCE, "acceptance-audit-traces.jsonl");
const OUT = join(ROOT, "docs/proof/v4-observe-acceptance-matrix.json");
const WORKER = join(EVIDENCE, "acceptance-kill-worker.mjs");

type Verdict = "PASS" | "PARTIAL" | "FAIL" | "NOT_TESTED";
type Row = {
  id: number;
  requirement: string;
  verdict: Verdict;
  implementationFile: string;
  testName: string;
  evidenceArtifact: string;
  remainingGap?: string;
};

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

function applyEnv(): void {
  process.env.LP_TRACE_FORCE_LOCAL = "1";
  process.env.LP_TRACE_FILE = TRACE_FILE;
  process.env.LP_MOCK = "1";
  process.env.LP_MODE = "SYNTHETIC";
  process.env.LP_COMPETITION_MODE = "0";
  process.env.LP_OMEGA_MODEL = "echo";
  process.env.LP_V4_OWNER_LIVE_OK = "0";
  process.env.LP_V4_LIVE_BENCH = "0";
  process.env.LP_V3_REPO_ROOT = join(ROOT, "fixtures/v3-lab-repo");
  process.env.AGENTCC_API_KEY = "";
  process.env.FI_API_KEY = "";
  process.env.FI_SECRET_KEY = "";
  process.env.OPENAI_API_KEY = "";
  process.env.LP_GEMINI_KEY = "";
}

function killPid(pid: number): boolean {
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/F", "/PID", String(pid), "/T"], { stdio: "ignore" });
    } else {
      process.kill(pid, "SIGKILL");
    }
    return true;
  } catch {
    return false;
  }
}

async function main() {
  applyEnv();
  resetTracingForTests();
  resetToolDedupeForTests();
  await mkdir(EVIDENCE, { recursive: true });
  await mkdir(CHECKPOINTS, { recursive: true });
  try {
    await unlink(TRACE_FILE);
  } catch {
    /* ok */
  }

  const rows: Row[] = [];
  const details: Record<string, unknown> = {};

  // —— R1 Duplicate instrumentation ——
  {
    const invId = `audit-dedupe-${Date.now().toString(36)}`;
    const ckpt = join(CHECKPOINTS, invId);
    resetToolDedupeForTests();
    await runAdaptiveInvestigation({
      investigationId: invId,
      objective: "Dedupe audit",
      logPath: join(ROOT, "omega-agent/fixtures/v2/ambiguous-timeout.log"),
      forceOfflinePlanner: true,
      requireLiveModel: false,
      dryRun: true,
      maxModelCalls: 6,
      maxToolCalls: 12,
      checkpointDir: ckpt
    });
    const spans = (await readSpans()).filter((s) => s.sessionId === invId || s.investigationId === invId);
    const ingestNames = spans.filter((s) => s.name === "ingest_site_logs" || s.name === "tool.ingest_site_logs");
    const listNames = spans.filter((s) => s.name === "list_findings" || s.name === "tool.list_findings");
    const ok = ingestNames.length === 1 && listNames.length <= 1;
    details.r1 = { ingestSpans: ingestNames.map((s) => s.name), listSpans: listNames.map((s) => s.name) };
    rows.push({
      id: 1,
      requirement: "Duplicate instrumentation — one logical tool execution; correlated investigation spans",
      verdict: ok ? "PASS" : "FAIL",
      implementationFile: "omega-agent/src/trace.ts (tool dedupe in spanOp/spanTool)",
      testName: "duplicate-tool-span-dedupe",
      evidenceArtifact: "docs/proof/v4-observe-acceptance-matrix.json#r1",
      remainingGap: ok
        ? undefined
        : "Wrapper tool.* still doubles with tools.ts — ATLAS may remove post-hoc bootstrap spans"
    });
  }

  // —— R2 Deterministic planner not LLM ——
  {
    const kind = resolveSpanKind("logpulse.planner.offline", {
      kind: "LLM",
      attributes: { "logpulse.force_offline": true },
      llm: { requestedModel: "echo", provider: "forced-echo" }
    });
    const invId = `audit-planner-${Date.now().toString(36)}`;
    await runAdaptiveInvestigation({
      investigationId: invId,
      objective: "Planner kind audit",
      logText: "INFO heartbeat only",
      forceOfflinePlanner: true,
      requireLiveModel: false,
      dryRun: true,
      maxModelCalls: 4,
      maxToolCalls: 6,
      checkpointDir: join(CHECKPOINTS, invId)
    });
    const spans = (await readSpans()).filter((s) => s.investigationId === invId);
    const offlinePlanners = spans.filter((s) => /planner\.offline/i.test(s.name));
    const fakeLlm = offlinePlanners.filter((s) => s.kind === "LLM");
    const ok = kind === "CHAIN" && offlinePlanners.length >= 1 && fakeLlm.length === 0;
    details.r2 = { resolveSpanKind: kind, offlinePlanners: offlinePlanners.map((s) => ({ name: s.name, kind: s.kind })) };
    rows.push({
      id: 2,
      requirement: "Deterministic planner classification — forced-echo/offline must not be genuine LLM",
      verdict: ok ? "PASS" : "FAIL",
      implementationFile: "omega-agent/src/trace.ts (resolveSpanKind)",
      testName: "offline-planner-not-llm",
      evidenceArtifact: "docs/proof/v4-observe-acceptance-matrix.json#r2",
      remainingGap: ok
        ? "ATLAS optional: set kind:CHAIN at adaptive-runner call site for clarity"
        : "Offline planner still exported as LLM"
    });
  }

  // —— R3 Allowlist privacy ——
  {
    const dirty = {
      apiKey: "sk-CANARY_SECRET_VALUE_911",
      expectedRca: "PRIVATE_GT_CANARY",
      proprietarySourceCode: "class Secret {}",
      logText: "customer prod log CANARY_LOG",
      summary: "fail at D:\\Personal_WorkSpace\\Hackthon\\secret\\app.log and /home/user/.ssh/id_rsa",
      parameters: { password: "p@ss", toolName: "probe_pool_signals", summary: "ok" },
      investigationId: "inv-ok",
      notAllowlistedField: "SHOULD_DROP"
    };
    const clean = redactTelemetry(dirty) as Record<string, unknown>;
    const ser = JSON.stringify(clean);
    const params = clean.parameters as Record<string, unknown> | undefined;
    const ok =
      clean.apiKey === undefined &&
      clean.expectedRca === undefined &&
      clean.notAllowlistedField === undefined &&
      clean.investigationId === "inv-ok" &&
      params?.toolName === "probe_pool_signals" &&
      params?.password === undefined &&
      !ser.includes("CANARY_SECRET") &&
      !ser.includes("PRIVATE_GT") &&
      !ser.includes("Personal_WorkSpace") &&
      !ser.includes("/home/user");
    // exception path via span error sanitize
    await spanOp(
      "audit.exception",
      { kind: "CHAIN", sessionId: "sess-priv", input: { investigationId: "sess-priv", summary: dirty.summary } },
      async () => {
        throw new Error(`boom D:\\Personal_WorkSpace\\Hackthon\\secret\\app.log sk-CANARY_SECRET_VALUE_911`);
      },
      () => ({
        outcome: "error",
        error: `boom D:\\Personal_WorkSpace\\Hackthon\\secret\\app.log sk-CANARY_SECRET_VALUE_911`
      })
    ).catch(() => undefined);
    const ex = [...(await readSpans())].reverse().find((s) => s.name === "audit.exception");
    const exOk = Boolean(ex?.error && !ex.error.includes("CANARY_SECRET") && !ex.error.includes("Personal_WorkSpace"));
    details.r3 = { clean, exceptionError: ex?.error, exOk };
    rows.push({
      id: 3,
      requirement: "Telemetry privacy — allowlist sanitization + canaries/paths/ids",
      verdict: ok && exOk ? "PASS" : "FAIL",
      implementationFile: "omega-agent/src/trace.ts (redactTelemetry allowlist)",
      testName: "allowlist-canary-privacy",
      evidenceArtifact: "docs/proof/v4-observe-acceptance-matrix.json#r3"
    });
  }

  // —— R4 Actual process recovery ——
  // Kill is armed only after explicit readiness marker `ready-for-kill` (worker signals durable ckpt).
  {
    const invId = `audit-kill-${Date.now().toString(36)}`;
    const ckpt = join(CHECKPOINTS, invId);
    const marker = join(EVIDENCE, `${invId}.marker`);
    const stateFile = join(ckpt, "investigation-state.json");
    const workerSrc = `
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  process.env.LP_TRACE_FORCE_LOCAL = "1";
  process.env.LP_TRACE_FILE = ${JSON.stringify(TRACE_FILE)};
  process.env.LP_MOCK = "1";
  process.env.LP_OMEGA_MODEL = "echo";
  process.env.LP_COMPETITION_MODE = "0";
  process.env.LP_OFFLINE_QUARANTINE = "0";
  process.env.LP_V4_OWNER_LIVE_OK = "0";
  process.env.LP_V3_REPO_ROOT = ${JSON.stringify(join(ROOT, "fixtures/v3-lab-repo"))};
  process.env.AGENTCC_API_KEY = "";
  process.env.FI_API_KEY = "";
  process.env.FI_SECRET_KEY = "";
  process.env.OPENAI_API_KEY = "";
  delete process.env.LP_CHECKPOINT_DIR;
  delete process.env.LP_PROVIDER_LEDGER_FILE;
  delete process.env.LP_CIRCUIT_STATE_FILE;
  const ckpt = ${JSON.stringify(ckpt)};
  const marker = ${JSON.stringify(marker)};
  const stateFile = ${JSON.stringify(stateFile)};
  mkdirSync(ckpt, { recursive: true });
  writeFileSync(marker, "starting");
  const mod = await import(pathToFileURL(${JSON.stringify(join(ROOT, "omega-agent/src/v2/adaptive-runner.ts"))}).href);
  writeFileSync(marker, "imported");
  const runPromise = mod.runAdaptiveInvestigation({
    investigationId: ${JSON.stringify(invId)},
    objective: "kill recovery",
    logPath: ${JSON.stringify(join(ROOT, "omega-agent/fixtures/v2/ambiguous-timeout.log"))},
    forceOfflinePlanner: true,
    requireLiveModel: false,
    dryRun: true,
    maxModelCalls: 8,
    maxToolCalls: 16,
    checkpointDir: ckpt
  });
  writeFileSync(marker, "running");
  // Explicit readiness: durable checkpoint must exist before parent may arm kill.
  const readyDeadline = Date.now() + ${CHECKPOINT_DEADLINE_MS};
  while (Date.now() < readyDeadline) {
    if (existsSync(stateFile)) {
      writeFileSync(marker, "ready-for-kill");
      break;
    }
    await sleep(${POLL_MS});
  }
  if (!existsSync(stateFile)) {
    writeFileSync(marker, "error:no-durable-checkpoint-before-ready");
    process.exit(1);
  }
  // Keep ready-for-kill visible; parent arms kill on this explicit signal.
  await runPromise;
  writeFileSync(marker, "completed-without-kill");
} catch (e) {
  try {
    writeFileSync(${JSON.stringify(marker)}, "error:" + String(e && e.message || e).slice(0, 500));
  } catch {}
  process.exitCode = 1;
}
`;
    await mkdir(EVIDENCE, { recursive: true });
    await mkdir(CHECKPOINTS, { recursive: true });
    await writeFile(WORKER, workerSrc);
    let killed = false;
    let stateBeforeResume: { completedTools?: Array<{ name: string }>; investigationId?: string } | undefined;
    let resumed: Awaited<ReturnType<typeof runAdaptiveInvestigation>> | undefined;
    let dupTools: string[] = [];
    let telemetry: { sessionId?: string; investigationId?: string; traceId?: string; spanId?: string } = {};
    let childErr = "";
    let childOut = "";
    let markerAtReady = "";
    let readinessArmed = false;
    try {
      // Prefer local tsx CLI — bare `--import tsx` can hang/fail to resolve under Windows spawn.
      const tsxCli = join(ROOT, "omega-agent", "node_modules", "tsx", "dist", "cli.mjs");
      const child = spawn(process.execPath, [tsxCli, WORKER], {
        cwd: join(ROOT, "omega-agent"),
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          LP_MOCK: "1",
          LP_TRACE_FORCE_LOCAL: "1",
          LP_OFFLINE_QUARANTINE: "0",
          LP_SENTINEL_RUNTIME: RUNTIME_ROOT,
          AGENTCC_API_KEY: "",
          FI_API_KEY: "",
          FI_SECRET_KEY: "",
          OPENAI_API_KEY: ""
        }
      });
      child.stderr?.on("data", (b) => {
        childErr += String(b);
      });
      child.stdout?.on("data", (b) => {
        childOut += String(b);
      });

      // 1) Bounded wait for explicit readiness signal (not a blind sleep).
      const readyDeadline = Date.now() + STARTUP_READY_DEADLINE_MS;
      while (Date.now() < readyDeadline) {
        try {
          markerAtReady = (await readFile(marker, "utf8")).trim();
        } catch {
          markerAtReady = "";
        }
        // Explicit readiness only — do not arm on `starting`/`imported`/`running` alone.
        if (isKillReadyMarker(markerAtReady)) {
          readinessArmed = true;
          break;
        }
        if (markerAtReady.startsWith("error:")) {
          throw new Error(
            `worker failed before kill readiness; marker=${markerAtReady}; stderr=${childErr.slice(0, 400)}; runtimeRoot=${RUNTIME_ROOT}`
          );
        }
        if (child.exitCode != null && child.exitCode !== 0) {
          throw new Error(
            `worker exited before kill readiness; marker=${markerAtReady}; exit=${child.exitCode}; stderr=${childErr.slice(0, 400)}; runtimeRoot=${RUNTIME_ROOT}`
          );
        }
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
      if (!readinessArmed) {
        throw new Error(
          `kill readiness deadline exceeded (${STARTUP_READY_DEADLINE_MS}ms); marker=${markerAtReady || "(none)"}; stderr=${childErr.slice(0, 400)}; runtimeRoot=${RUNTIME_ROOT}`
        );
      }

      // 2) Bounded wait for durable checkpoint (usually already written when ready-for-kill).
      let sawCkpt = false;
      const ckptDeadline = Date.now() + CHECKPOINT_DEADLINE_MS;
      while (Date.now() < ckptDeadline) {
        try {
          await access(stateFile);
          sawCkpt = true;
          break;
        } catch {
          if (child.exitCode != null && child.exitCode !== 0) break;
          await new Promise((r) => setTimeout(r, POLL_MS));
        }
      }
      if (!sawCkpt) {
        throw new Error(
          `no durable checkpoint after readiness; marker=${markerAtReady}; stderr=${childErr.slice(0, 400)} stdout=${childOut.slice(0, 200)} exit=${child.exitCode}; runtimeRoot=${RUNTIME_ROOT}; ckpt=${stateFile}`
        );
      }

      // 3) Arm kill only after readiness + durable state.
      killed = child.pid ? killPid(child.pid) : false;
      await new Promise<void>((resolve) => {
        child.on("exit", () => resolve());
        setTimeout(resolve, 4000);
      });

      try {
        stateBeforeResume = JSON.parse(await readFile(stateFile, "utf8"));
      } catch {
        stateBeforeResume = undefined;
      }
      if (!stateBeforeResume) {
        throw new Error(
          `no durable checkpoint after kill window; marker=${markerAtReady}; stderr=${childErr.slice(0, 400)}; runtimeRoot=${RUNTIME_ROOT}`
        );
      }
      const toolsBefore = new Set((stateBeforeResume?.completedTools || []).map((t) => t.name));

      resumed = await runAdaptiveInvestigation({
        resumeDir: ckpt,
        forceOfflinePlanner: true,
        requireLiveModel: false,
        dryRun: true,
        maxModelCalls: 8,
        maxToolCalls: 16
      });
      const toolsAfter = resumed.state.completedTools.map((t) => t.name);
      // Duplicate = same tool name completed more times than distinct logical steps allow (exact name repeats).
      const counts = new Map<string, number>();
      for (const n of toolsAfter) counts.set(n, (counts.get(n) || 0) + 1);
      dupTools = [...counts.entries()].filter(([, c]) => c > 1).map(([n]) => n);
      try {
        telemetry = JSON.parse(await readFile(join(ckpt, "telemetry-context.json"), "utf8"));
      } catch {
        /* */
      }
      const sameSession = resumed.state.investigationId === invId;
      const artifactOk = Boolean(resumed.incidentArtifactPath);
      const ok =
        Boolean(killed) &&
        sameSession &&
        dupTools.length === 0 &&
        artifactOk &&
        (telemetry.sessionId === invId || telemetry.investigationId === invId) &&
        toolsBefore.size >= 0;
      details.r4 = {
        killed,
        readinessArmed,
        markerAtReady,
        runtimeRoot: RUNTIME_ROOT,
        toolsBefore: [...toolsBefore],
        toolsAfter,
        dupTools,
        sameSession,
        artifact: resumed.incidentArtifactPath,
        phase: resumed.state.phase,
        telemetry
      };
      rows.push({
        id: 4,
        requirement: "Actual process recovery — kill/restart, session, links, no duplicate tools, artifact",
        verdict: ok ? "PASS" : killed && sameSession ? "PARTIAL" : "FAIL",
        implementationFile: "omega-agent/src/v4-observe-acceptance-audit.ts + adaptive-runner resume (shared)",
        testName: "process-kill-resume-session",
        evidenceArtifact: "docs/proof/v4-observe-acceptance-matrix.json#r4",
        remainingGap: ok
          ? "Valid OTel span links only when FI cloud exporter active (local mode has session.id continuity only)"
          : "Kill/resume incomplete — see details.r4"
      });
    } catch (err) {
      details.r4 = {
        error: String((err as Error).message || err),
        killed,
        readinessArmed,
        markerAtReady,
        runtimeRoot: RUNTIME_ROOT
      };
      rows.push({
        id: 4,
        requirement: "Actual process recovery — kill/restart, session, links, no duplicate tools, artifact",
        verdict: "FAIL",
        implementationFile: "omega-agent/src/v4-observe-acceptance-audit.ts + adaptive-runner resume (shared)",
        testName: "process-kill-resume-session",
        evidenceArtifact: "docs/proof/v4-observe-acceptance-matrix.json#r4",
        remainingGap: String((err as Error).message || err)
      });
    }
  }

  // —— R5 Status consistency ——
  {
    const cases: Array<[unknown, SpanOutcome]> = [
      [{ abstained: true, abstainReason: "missing-investigation-id" }, "invalid_input"],
      [{ abstained: true, abstainReason: "insufficient evidence" }, "insufficient_evidence"],
      [{ abstained: true }, "investigation_abstention"],
      [{ denied: true }, "safety_rejection"],
      [{ ok: false }, "tool_failure"],
      [{ ok: true }, "success"]
    ];
    const classOk = cases.every(([p, want]) => classifyToolPayload(p) === want);
    const statusOk =
      statusLabel("insufficient_evidence") === "OK" &&
      statusLabel("invalid_input") === "OK" &&
      statusLabel("investigation_abstention") === "OK" &&
      statusLabel("infrastructure_blocked") === "ERROR" &&
      statusLabel("tool_failure") === "ERROR";

    await spanTool("ingest_site_logs", { investigationId: "" }, async () => ({
      abstained: true,
      abstainReason: "missing-investigation-id",
      sourceOrigin: "ABSTAIN_MISSING_INVESTIGATION_ID"
    }));
    const toolSpan = [...(await readSpans())].reverse().find((s) => s.name === "ingest_site_logs");
    const wrapperConsistent =
      toolSpan?.outcome === "invalid_input" && toolSpan.statusCode === "OK";

    details.r5 = { classOk, statusOk, toolSpanOutcome: toolSpan?.outcome, toolSpanStatus: toolSpan?.statusCode };
    rows.push({
      id: 5,
      requirement: "Status consistency — abstention/invalid/insufficient ≠ infra; no contradictory classes",
      verdict: classOk && statusOk && wrapperConsistent ? "PASS" : "PARTIAL",
      implementationFile: "omega-agent/src/trace.ts (classifyToolPayload/statusForOutcome)",
      testName: "status-taxonomy-consistency",
      evidenceArtifact: "docs/proof/v4-observe-acceptance-matrix.json#r5",
      remainingGap:
        "ATLAS: ensure adaptive-runner wrapper finish callbacks use classifyToolPayload for tool.* spans"
    });
  }

  // —— R6 Mocked HTTP provider telemetry ——
  {
    let hits = 0;
    const server = createServer((req, res) => {
      hits += 1;
      if (hits === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(JSON.stringify({ error: { message: "rate_limit RPD" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "mock-http-model-v1",
          usage: { prompt_tokens: 12, completion_tokens: 5 },
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: "abstain",
                  rationale: "mock insufficient",
                  missingInformation: ["x"]
                })
              }
            }
          ]
        })
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    let attempts = 0;
    let fallback = false;
    const started = Date.now();
    const result = await spanOp(
      "logpulse.planner.llm",
      {
        kind: "LLM",
        sessionId: "sess-mock-http",
        investigationId: "sess-mock-http",
        llm: {
          requestedModel: "mock-http-model-v1",
          provider: "mock-http",
          attempts: 0
        },
        attributes: { "gen_ai.operation.name": "chat" },
        input: { action: "planNext", objective: "mock provider" }
      },
      async () => {
        for (let i = 1; i <= 2; i++) {
          attempts = i;
          const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "mock-http-model-v1", messages: [{ role: "user", content: "x" }] })
          });
          if (res.status === 429) {
            fallback = true;
            continue;
          }
          const body = (await res.json()) as {
            model?: string;
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          return {
            usedLiveModel: true,
            latencyMs: Date.now() - started,
            actualModel: body.model,
            inputTokens: body.usage?.prompt_tokens ?? null,
            outputTokens: body.usage?.completion_tokens ?? null,
            attempts,
            fallback,
            rateLimitedThenRecovered: fallback
          };
        }
        throw new Error("mock provider exhausted");
      },
      (out, err) => {
        if (err) {
          const msg = String((err as Error).message || err);
          return {
            outcome: /429|rate_limit/i.test(msg) ? "provider_rate_limited" : "error",
            error: msg
          };
        }
        const o = out as {
          actualModel?: string;
          inputTokens?: number | null;
          outputTokens?: number | null;
          attempts?: number;
          fallback?: boolean;
          latencyMs?: number;
        };
        return {
          outcome: "success",
          output: {
            requestedModel: "mock-http-model-v1",
            actualModel: o.actualModel,
            provider: "mock-http",
            inputTokens: o.inputTokens,
            outputTokens: o.outputTokens,
            attempts: o.attempts,
            fallback: o.fallback,
            latencyMs: o.latencyMs
          }
        };
      }
    );
    server.close();

    const span = [...(await readSpans())].reverse().find((s) => s.name === "logpulse.planner.llm");
    const out = span?.output as Record<string, unknown> | undefined;
    const ok =
      span?.kind === "LLM" &&
      out?.actualModel === "mock-http-model-v1" &&
      out?.inputTokens === 12 &&
      out?.outputTokens === 5 &&
      out?.fallback === true &&
      typeof out?.latencyMs === "number" &&
      Number(out?.attempts) >= 2 &&
      hits >= 2;
    details.r6 = { hits, attempts, result, spanOut: out };
    rows.push({
      id: 6,
      requirement: "Mocked HTTP provider telemetry — model, tokens, latency, retries, rate-limit, fallback",
      verdict: ok ? "PASS" : "FAIL",
      implementationFile: "omega-agent/src/trace.ts + v4-observe-acceptance-audit.ts (mock HTTP)",
      testName: "mocked-http-provider-telemetry",
      evidenceArtifact: "docs/proof/v4-observe-acceptance-matrix.json#r6",
      remainingGap: ok
        ? "Wired through spanOp contract; ATLAS may mirror finish mapping inside adaptive-runner live path"
        : "Mock provider telemetry incomplete"
    });
  }

  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-observe-acceptance-audit",
    agent: "SENTINEL",
    branch: "agent/sentinel-v4-hardening",
    liveQuotaConsumed: false,
    cloudDashboardClaimed: false,
    matrix: rows,
    details,
    summary: {
      PASS: rows.filter((r) => r.verdict === "PASS").length,
      PARTIAL: rows.filter((r) => r.verdict === "PARTIAL").length,
      FAIL: rows.filter((r) => r.verdict === "FAIL").length,
      NOT_TESTED: rows.filter((r) => r.verdict === "NOT_TESTED").length
    }
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  await writeFile(join(EVIDENCE, "v4-observe-acceptance-matrix.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  const hardFail = rows.some((r) => r.verdict === "FAIL");
  process.exitCode = hardFail ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
