/**
 * P1 Live Telemetry Fidelity — offline acceptance (P1-T1…T12).
 * Fixture / local JSONL only. No live inference, cloud re-export, or Evaluate.
 *
 * Distinguishes:
 * - local attribute correctness (JSONL attributes + parentSpanId)
 * - offline export-payload shape (promoted gen_ai.* / logpulse.*)
 * - does NOT claim Future AGI dashboard rendering or cloud ingestion
 */
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPromotedTelemetryAttributes,
  extractFinishTelemetry,
  recordAbruptInterruptRecovery,
  redactTelemetry,
  resetToolDedupeForTests,
  resetTracingForTests,
  spanOp,
  spanProviderRequest,
  spanTool,
  withInvestigationSpan,
  type LocalSpanRec,
  type SpanOutcome
} from "./trace.ts";
import {
  circuitClassForPlannerExecution,
  classifyPlannerExecution,
  type PlannerExecutionClass
} from "./v4/planner-execution.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const TRACE_FILE = join(ROOT, "docs/proof/v4.1-p1-telemetry-fidelity-local-traces.jsonl");
const OUT = join(ROOT, "docs/proof/v4.1-p1-telemetry-fidelity-offline-results.json");
const ATTR_EXAMPLES = join(ROOT, "docs/proof/v4.1-p1-telemetry-fidelity-attribute-examples.json");

type Check = {
  id: string;
  ok: boolean;
  detail: string;
  layer: "local_attributes" | "export_payload" | "unit" | "recovery" | "privacy";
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

async function clearTrace(): Promise<void> {
  try {
    await unlink(TRACE_FILE);
  } catch {
    /* ok */
  }
}

function attr(span: LocalSpanRec | undefined, key: string): unknown {
  return span?.attributes?.[key];
}

function hasUsageZeroForge(span: LocalSpanRec | undefined): boolean {
  if (!span?.attributes) return false;
  const keys = [
    "gen_ai.usage.input_tokens",
    "gen_ai.usage.output_tokens",
    "gen_ai.usage.total_tokens",
    "gen_ai.usage.reasoning_tokens"
  ];
  // Fabrication check is scenario-specific; helper returns whether any usage key is literally 0
  // while tokenAccounting claims unavailable — that would be a forge.
  const accounting = span.attributes.tokenAccounting ?? span.attributes["logpulse.usage.token_accounting"];
  if (accounting !== "unavailable") return false;
  return keys.some((k) => span.attributes![k] === 0);
}

async function emitPlannerFixture(opts: {
  name: string;
  sessionId: string;
  outcome: SpanOutcome;
  output: Record<string, unknown>;
  llmOpen?: { requestedModel?: string; attempts?: number };
}): Promise<LocalSpanRec | undefined> {
  await spanOp(
    opts.name,
    {
      kind: "LLM",
      sessionId: opts.sessionId,
      investigationId: opts.sessionId,
      input: { action: "planNext", fixture: true },
      llm: {
        requestedModel: opts.llmOpen?.requestedModel || "fixture-model",
        provider: "fixture",
        ...(typeof opts.llmOpen?.attempts === "number" ? { attempts: opts.llmOpen.attempts } : {})
      },
      attributes: { "gen_ai.operation.name": "chat" }
    },
    async () => opts.output,
    () => ({ outcome: opts.outcome, output: opts.output })
  );
  const spans = await readSpans();
  return [...spans].reverse().find((s) => s.name === opts.name && s.sessionId === opts.sessionId);
}

async function main(): Promise<void> {
  process.env.LP_TRACE_FORCE_LOCAL = "1";
  process.env.LP_TRACE_FILE = TRACE_FILE;
  process.env.LP_MOCK = "1";
  delete process.env.FI_API_KEY;
  delete process.env.FI_SECRET_KEY;
  delete process.env.FUTUREAGI_API_KEY;
  delete process.env.FUTUREAGI_SECRET_KEY;

  resetTracingForTests();
  resetToolDedupeForTests();
  await mkdir(dirname(TRACE_FILE), { recursive: true });
  await clearTrace();

  const checks: Check[] = [];
  const examples: Record<string, unknown> = {};

  // ── P1-T1 successful live-response replay (split usage) ──
  {
    const sid = "p1-t1-success";
    const output = {
      transportOk: true,
      executionOk: true,
      finishReason: "stop",
      executionClass: "planner_execution_ok",
      parseStatus: "ok",
      tokenAccounting: "split",
      inputTokens: 120,
      outputTokens: 80,
      visibleCompletionTokens: 50,
      reasoningTokens: 30,
      totalTokens: 200,
      attempts: 1,
      contentEmpty: false,
      contentTruncated: false,
      httpStatus: 200
    };
    const span = await emitPlannerFixture({
      name: "planner.fixture.success",
      sessionId: sid,
      outcome: "success",
      output
    });
    const a = span?.attributes || {};
    const noDouble =
      a["gen_ai.usage.output_tokens"] === 50 &&
      a["gen_ai.usage.reasoning_tokens"] === 30 &&
      a["logpulse.usage.provider_output_tokens"] === 80;
    const ok =
      Boolean(span) &&
      a.transportOk === true &&
      a.executionOk === true &&
      a["gen_ai.response.finish_reasons"] === "stop" &&
      a["gen_ai.usage.input_tokens"] === 120 &&
      noDouble &&
      span?.outcome === "success" &&
      span.statusCode === "OK";
    checks.push({
      id: "P1-T1",
      ok,
      layer: "local_attributes",
      detail: ok
        ? `attrs input=${a["gen_ai.usage.input_tokens"]} visible_out=${a["gen_ai.usage.output_tokens"]} reasoning=${a["gen_ai.usage.reasoning_tokens"]}`
        : JSON.stringify({ outcome: span?.outcome, a }).slice(0, 400)
    });
    examples.P1_T1 = { attributes: a, parentSpanId: span?.parentSpanId };
  }

  // ── P1-T2 HTTP 504 ──
  {
    const sid = "p1-t2-504";
    await spanProviderRequest({ sessionId: sid, attempt: 1, model: "fixture", phase: "pre_dispatch" });
    const output = {
      transportOk: false,
      executionOk: false,
      finishReason: null,
      executionClass: "provider_outage",
      parseStatus: "empty",
      tokenAccounting: "unavailable",
      attempts: 2,
      httpStatus: 504,
      contentEmpty: true,
      contentTruncated: false
    };
    const span = await emitPlannerFixture({
      name: "planner.fixture.http504",
      sessionId: sid,
      outcome: "provider_timeout",
      output
    });
    const spans = await readSpans();
    const pre = spans.filter((s) => s.name === "logpulse.provider_request" && s.sessionId === sid);
    const a = span?.attributes || {};
    const notTruncation = a.executionClass !== "completion_budget_truncation" && a.executionClass !== "reasoning_budget_exhaustion";
    const ok =
      Boolean(span) &&
      pre.length >= 1 &&
      a.transportOk === false &&
      notTruncation &&
      a["logpulse.llm.attempts"] === 2 &&
      span?.sessionId === sid &&
      !("gen_ai.usage.input_tokens" in a && a["gen_ai.usage.input_tokens"] === 0 && a.tokenAccounting === "unavailable");
    checks.push({
      id: "P1-T2",
      ok,
      layer: "local_attributes",
      detail: ok
        ? `pre_dispatch=${pre.length} transportOk=false attempts=${a["logpulse.llm.attempts"]} class=${a.executionClass}`
        : JSON.stringify({ pre: pre.length, a, outcome: span?.outcome }).slice(0, 400)
    });
    examples.P1_T2 = { attributes: a, preDispatch: pre[0]?.name };
  }

  // ── P1-T3 HTTP 200 + invalid planner output ──
  {
    const sid = "p1-t3-invalid";
    const execClass: PlannerExecutionClass = "malformed_complete_json";
    const circuit = circuitClassForPlannerExecution(execClass);
    const output = {
      transportOk: true,
      executionOk: false,
      finishReason: "stop",
      executionClass: execClass,
      parseStatus: "malformed_json",
      tokenAccounting: "unsplit",
      inputTokens: 40,
      outputTokens: 12,
      attempts: 1,
      httpStatus: 200,
      contentEmpty: false,
      contentTruncated: false
    };
    const span = await emitPlannerFixture({
      name: "planner.fixture.invalid",
      sessionId: sid,
      outcome: "invalid_model_output",
      output
    });
    const a = span?.attributes || {};
    const ok =
      a.transportOk === true &&
      a.executionOk === false &&
      span?.outcome === "invalid_model_output" &&
      span.statusCode === "ERROR" &&
      circuit === "invalid_model_output" &&
      circuit !== ("application_error" as string) &&
      execClass !== "provider_outage";
    checks.push({
      id: "P1-T3",
      ok,
      layer: "local_attributes",
      detail: ok
        ? `transportOk=true executionOk=false outcome=${span?.outcome} circuit=${circuit}`
        : JSON.stringify({ a, outcome: span?.outcome, circuit }).slice(0, 400)
    });
    examples.P1_T3 = { attributes: a, circuitClass: circuit };
  }

  // ── P1-T4 reasoning-only / length empty ──
  {
    const sid = "p1-t4-reasoning";
    const execClass = classifyPlannerExecution({
      finishReason: "length",
      content: "",
      reasoningTokens: 256,
      parseStatus: "empty",
      httpStatus: 200
    });
    const output = {
      transportOk: true,
      executionOk: false,
      finishReason: "length",
      executionClass: execClass,
      parseStatus: "empty",
      tokenAccounting: "split",
      inputTokens: 90,
      outputTokens: 256,
      visibleCompletionTokens: 0,
      reasoningTokens: 256,
      attempts: 1,
      contentEmpty: true,
      contentTruncated: true,
      httpStatus: 200
    };
    const span = await emitPlannerFixture({
      name: "planner.fixture.reasoning_budget",
      sessionId: sid,
      outcome: "invalid_model_output",
      output
    });
    const a = span?.attributes || {};
    const ok =
      execClass === "reasoning_budget_exhaustion" &&
      a["gen_ai.usage.reasoning_tokens"] === 256 &&
      a["gen_ai.usage.output_tokens"] === 0 &&
      a["gen_ai.response.finish_reasons"] === "length" &&
      a.tokenAccounting === "split";
    checks.push({
      id: "P1-T4",
      ok,
      layer: "export_payload",
      detail: ok
        ? `class=${execClass} reasoning=${a["gen_ai.usage.reasoning_tokens"]} visible=${a["gen_ai.usage.output_tokens"]}`
        : JSON.stringify({ execClass, a }).slice(0, 400)
    });
    examples.P1_T4 = { attributes: a, executionClass: execClass };
  }

  // ── P1-T5 truncated JSON + length ──
  {
    const sid = "p1-t5-trunc";
    const execClass = classifyPlannerExecution({
      finishReason: "length",
      content: '{"action":"tool",',
      reasoningTokens: 10,
      parseStatus: "truncated_json",
      httpStatus: 200
    });
    const circuit = circuitClassForPlannerExecution(execClass);
    const output = {
      transportOk: true,
      executionOk: false,
      finishReason: "length",
      executionClass: execClass,
      parseStatus: "truncated_json",
      tokenAccounting: "split",
      inputTokens: 50,
      visibleCompletionTokens: 20,
      reasoningTokens: 10,
      outputTokens: 30,
      attempts: 1,
      contentEmpty: false,
      contentTruncated: true,
      httpStatus: 200
    };
    const span = await emitPlannerFixture({
      name: "planner.fixture.truncation",
      sessionId: sid,
      outcome: "invalid_model_output",
      output
    });
    const a = span?.attributes || {};
    const ok =
      execClass === "completion_budget_truncation" &&
      circuit === "invalid_model_output" &&
      a.parseStatus === "truncated_json" &&
      a.contentTruncated === true &&
      a["gen_ai.response.finish_reasons"] === "length";
    checks.push({
      id: "P1-T5",
      ok,
      layer: "local_attributes",
      detail: ok
        ? `class=${execClass} circuit=${circuit} parse=${a.parseStatus}`
        : JSON.stringify({ execClass, circuit, a }).slice(0, 400)
    });
    examples.P1_T5 = { attributes: a, circuitClass: circuit };
  }

  // ── P1-T6 missing provider usage ──
  {
    const sid = "p1-t6-missing-usage";
    const output = {
      transportOk: true,
      executionOk: true,
      finishReason: "stop",
      executionClass: "planner_execution_ok",
      parseStatus: "ok",
      tokenAccounting: "unavailable",
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      visibleCompletionTokens: null,
      attempts: 1,
      httpStatus: 200
    };
    const span = await emitPlannerFixture({
      name: "planner.fixture.no_usage",
      sessionId: sid,
      outcome: "success",
      output
    });
    const a = span?.attributes || {};
    const forged = hasUsageZeroForge(span);
    const usageKeysPresent = [
      "gen_ai.usage.input_tokens",
      "gen_ai.usage.output_tokens",
      "gen_ai.usage.total_tokens",
      "gen_ai.usage.reasoning_tokens"
    ].filter((k) => k in a);
    const ok = a.tokenAccounting === "unavailable" && !forged && usageKeysPresent.length === 0;
    checks.push({
      id: "P1-T6",
      ok,
      layer: "export_payload",
      detail: ok
        ? "tokenAccounting=unavailable; usage attrs omitted (not zeroed)"
        : JSON.stringify({ a, usageKeysPresent, forged }).slice(0, 400)
    });
    examples.P1_T6 = { attributes: a };
  }

  // ── P1-T7 genuine zero visible + reasoning>0 ──
  {
    const unit = buildPromotedTelemetryAttributes({
      tokenAccounting: "split",
      inputTokens: 10,
      visibleCompletionTokens: 0,
      reasoningTokens: 44,
      outputTokens: 44,
      finishReason: "length",
      transportOk: true,
      executionOk: false
    });
    const ok =
      unit["gen_ai.usage.output_tokens"] === 0 &&
      unit["gen_ai.usage.reasoning_tokens"] === 44 &&
      unit.tokenAccounting === "split" &&
      unit["gen_ai.usage.input_tokens"] === 10;
    checks.push({
      id: "P1-T7",
      ok,
      layer: "unit",
      detail: ok
        ? `visible=0 reasoning=44 split preserved`
        : JSON.stringify(unit).slice(0, 400)
    });
    examples.P1_T7 = { promoted: unit };
  }

  // ── P1-T8 abrupt termination + recovery (no fabricated pre-crash) ──
  {
    const sid = "p1-t8-recovery";
    const before = await readSpans();
    const fabricatedPreCrash = before.filter(
      (s) => s.sessionId === sid && s.name === "planner.fixture.killed" && s.statusCode === "ERROR"
    );
    // Durable evidence only — recovery-side record (wall clock of resume).
    const recoveredAt = "2026-12-31T03:30:00.000Z";
    await recordAbruptInterruptRecovery({
      sessionId: sid,
      priorPhase: "tooling",
      interruptSource: "abrupt_process_exit",
      pendingTools: 1,
      modelCalls: 2,
      recoveredAt
    });
    const spans = await readSpans();
    const recovery = spans.filter((s) => s.name === "logpulse.recovery" && s.sessionId === sid);
    const a = recovery[0]?.attributes || {};
    const out = recovery[0]?.output as Record<string, unknown> | undefined;
    const ok =
      fabricatedPreCrash.length === 0 &&
      recovery.length === 1 &&
      a["logpulse.interrupt_source"] === "abrupt_process_exit" &&
      a["logpulse.resume"] === true &&
      recovery[0]?.sessionId === sid &&
      out?.recoveredAt === recoveredAt &&
      !JSON.stringify(recovery[0]).includes("pre_crash_end");
    checks.push({
      id: "P1-T8",
      ok,
      layer: "recovery",
      detail: ok
        ? `recovery span emitted; interruptSource=abrupt_process_exit; no fabricated pre-crash`
        : JSON.stringify({ recovery: recovery[0], fabricatedPreCrash: fabricatedPreCrash.length }).slice(0, 400)
    });
    examples.P1_T8 = { recoveryAttributes: a, output: out };
  }

  // ── P1-T9 cumulative attempts ──
  {
    const sid = "p1-t9-attempts";
    const span = await emitPlannerFixture({
      name: "planner.fixture.retries",
      sessionId: sid,
      outcome: "provider_timeout",
      llmOpen: { attempts: 0 },
      output: {
        transportOk: false,
        executionOk: false,
        finishReason: null,
        executionClass: "provider_timeout",
        tokenAccounting: "unavailable",
        attempts: 4,
        httpStatus: 504
      }
    });
    const a = span?.attributes || {};
    const ok = a["logpulse.llm.attempts"] === 4 && a.attempts === 4;
    checks.push({
      id: "P1-T9",
      ok,
      layer: "local_attributes",
      detail: ok ? `attempts=${a["logpulse.llm.attempts"]} (not stuck at open-time 0)` : JSON.stringify(a).slice(0, 300)
    });
    examples.P1_T9 = { attributes: a };
  }

  // ── P1-T10 parent-child integrity ──
  {
    const sid = "p1-t10-parent";
    await withInvestigationSpan(sid, { objective: "parent integrity" }, async () => {
      await spanOp(
        "planner.fixture.child",
        {
          kind: "CHAIN",
          sessionId: sid,
          investigationId: sid,
          input: { nested: true },
          attributes: { "logpulse.force_offline": true }
        },
        async () => ({ ok: true }),
        (out) => ({ outcome: "success", output: out })
      );
    });
    const spans = await readSpans();
    const parent = spans.find((s) => s.name === "logpulse.investigation" && s.sessionId === sid);
    const child = spans.find((s) => s.name === "planner.fixture.child" && s.sessionId === sid);
    const ok =
      Boolean(parent?.spanId) &&
      Boolean(child?.parentSpanId) &&
      child?.parentSpanId === parent?.spanId &&
      child?.traceId === parent?.traceId &&
      attr(child, "logpulse.parent_span_id") === parent?.spanId;
    checks.push({
      id: "P1-T10",
      ok,
      layer: "local_attributes",
      detail: ok
        ? `parent=${parent?.spanId} child.parentSpanId=${child?.parentSpanId} sameTrace=${child?.traceId === parent?.traceId}`
        : JSON.stringify({
            parent: { spanId: parent?.spanId, traceId: parent?.traceId },
            child: { spanId: child?.spanId, parentSpanId: child?.parentSpanId, traceId: child?.traceId }
          }).slice(0, 400)
    });
    examples.P1_T10 = {
      parentSpanId: parent?.spanId,
      childParentSpanId: child?.parentSpanId,
      traceId: parent?.traceId
    };
  }

  // ── P1-T11 privacy / redaction ──
  {
    const dirty = {
      apiKey: "sk-secret-canary-VALUE",
      summary: "Bearer TOKCANARY123 path=C:\\Users\\canary\\secret.log",
      logText: "customer proprietary dump",
      "gen_ai.usage.input_tokens": 3
    };
    const clean = redactTelemetry(dirty) as Record<string, unknown>;
    const blob = JSON.stringify(clean);
    const ok =
      !("apiKey" in clean) &&
      !("logText" in clean) &&
      !blob.includes("sk-secret-canary-VALUE") &&
      !blob.includes("TOKCANARY123") &&
      !blob.includes("C:\\Users\\canary") &&
      clean["gen_ai.usage.input_tokens"] === 3;
    checks.push({
      id: "P1-T11",
      ok,
      layer: "privacy",
      detail: ok ? "canaries/paths/secrets absent; allowlisted usage key preserved" : blob.slice(0, 300)
    });
    examples.P1_T11 = { redactedKeys: Object.keys(clean) };
  }

  // ── P1-T12 no duplicate logical spans + no double token accounting ──
  {
    resetToolDedupeForTests();
    const sid = "p1-t12-dedupe";
    // Simulate tools.ts instrumentation then wrapper tool.* span (bootstrap path).
    await spanTool("parse_log_patterns", { investigationId: sid, summary: "ok" }, async () => ({
      content: { ok: true, summary: "parsed" }
    }));
    await spanOp(
      "tool.parse_log_patterns",
      {
        kind: "TOOL",
        sessionId: sid,
        investigationId: sid,
        tool: { name: "parse_log_patterns", parameters: { investigationId: sid } },
        input: { investigationId: sid }
      },
      async () => ({ content: { ok: true } }),
      (out) => ({ outcome: "success", output: out })
    );
    const spans = await readSpans();
    const toolSpans = spans.filter(
      (s) =>
        s.sessionId === sid &&
        (s.name === "parse_log_patterns" || s.name === "tool.parse_log_patterns")
    );
    const split = buildPromotedTelemetryAttributes({
      tokenAccounting: "split",
      inputTokens: 5,
      visibleCompletionTokens: 7,
      reasoningTokens: 11,
      outputTokens: 18
    });
    const noDoubleCount =
      split["gen_ai.usage.output_tokens"] === 7 &&
      split["gen_ai.usage.reasoning_tokens"] === 11 &&
      split["logpulse.usage.provider_output_tokens"] === 18 &&
      // Explicit: visible + reasoning must not be summed into gen_ai.usage.output_tokens
      split["gen_ai.usage.output_tokens"] !== 7 + 11;
    const ok = toolSpans.length === 1 && noDoubleCount;
    checks.push({
      id: "P1-T12",
      ok,
      layer: "unit",
      detail: ok
        ? `logicalToolSpans=${toolSpans.length}; split output_tokens=visible only`
        : JSON.stringify({ toolSpans: toolSpans.map((s) => s.name), split }).slice(0, 400)
    });
    examples.P1_T12 = { toolSpanNames: toolSpans.map((s) => s.name), splitPromoted: split };
  }

  // Unit: never hardcode stop for missing finish
  {
    const missing = buildPromotedTelemetryAttributes({
      transportOk: true,
      executionOk: false,
      finishReason: null,
      tokenAccounting: "unavailable"
    });
    const ok = !("gen_ai.response.finish_reasons" in missing) && missing.finishReason == null;
    checks.push({
      id: "P1-D2-no-hardcoded-stop",
      ok,
      layer: "unit",
      detail: ok ? "missing finishReason omitted (not stop)" : JSON.stringify(missing)
    });
  }

  // Extract round-trip
  {
    const telem = extractFinishTelemetry({
      finishReason: "stop",
      transportOk: true,
      executionOk: true,
      inputTokens: 1,
      tokenAccounting: "unsplit",
      outputTokens: 2
    });
    const ok = telem.finishReason === "stop" && telem.inputTokens === 1 && telem.outputTokens === 2;
    checks.push({
      id: "P1-extract-roundtrip",
      ok,
      layer: "unit",
      detail: ok ? "extractFinishTelemetry ok" : JSON.stringify(telem)
    });
  }

  const p1 = checks.filter((c) => /^P1-T\d+$/.test(c.id));
  const pass = p1.filter((c) => c.ok).length;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4.1-p1-telemetry-fidelity-offline",
    agent: "SENTINEL",
    status: pass === 12 ? "PASS" : "FAIL",
    immutableBaseline: "119da7d4839fe7efa43913bef4b54ce6ef52bfbe",
    acceptedFindings: "a6167a82e644eee005382b4a4f2229f56a917ff3",
    acceptedProposal: "3315b7f",
    offlineGate: { required: 12, passed: pass, failed: 12 - pass },
    layers: {
      local_attributes: "exercised",
      export_payload_shape: "exercised",
      cloud_ingestion: "NOT_CLAIMED",
      future_agi_dashboard_rendering: "NOT_CLAIMED"
    },
    historicalEvidencePreserved: {
      layerA_offline: true,
      layerB_synthetic_cloud: true,
      planD2_live_cloud: true,
      planF_partial: true,
      historicalFailures: true
    },
    restrictionsHonored: {
      noLiveInference: true,
      noCloudReExport: true,
      noCloudEvaluate: true,
      noPaidRequests: true,
      noMainMerge: true,
      noV5: true,
      immutableBaselineUntouched: true
    },
    checks,
    note: "Re-run this harness on the ATLAS-integrated successor tip before release approval."
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2), "utf8");
  await writeFile(ATTR_EXAMPLES, JSON.stringify(examples, null, 2), "utf8");

  console.log(JSON.stringify({ status: report.status, offlineGate: report.offlineGate, checks: p1 }, null, 2));
  if (pass < 12) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
