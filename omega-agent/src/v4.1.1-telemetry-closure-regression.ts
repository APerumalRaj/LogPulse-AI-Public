/**
 * V4.1.1 targeted closure regressions (offline only).
 * Covers: exclusive/inclusive token accounting, absent fields, recovery classification,
 * failed-attempt span emission shape (unit).
 * No live inference, paid usage, Evaluate, or Groq.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPromotedTelemetryAttributes,
  redactTelemetry
} from "./trace.ts";
import {
  buildPlannerTelemetry,
  classifyReasoningRelation,
  extractVisibleCompletionTokens
} from "./v4/planner-execution.ts";
import { promotePlannerFinishTelemetry, type MutableLlmBag } from "./v4/telemetry-promote.ts";
import { classifyResumeInterruptSource } from "./v2/adaptive-runner.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4.1.1-telemetry-closure-regression.json");

type Case = { id: string; ok: boolean; detail: string };

function runCases(): Case[] {
  const cases: Case[] = [];

  // ── WP-B: exclusive reasoning (SENTINEL L1 shape: in=911 out=108 reasoning=1505) ──
  {
    const usage = {
      inputTokens: 911,
      outputTokens: 108,
      completion_tokens_details: { reasoning_tokens: 1505 }
    };
    const split = extractVisibleCompletionTokens(usage, 200);
    const telem = buildPlannerTelemetry({
      finishReason: "stop",
      content: '{"action":"complete"}',
      parseStatus: "ok",
      usage,
      httpStatus: 200,
      executionClass: "planner_execution_ok",
      executionOk: true,
      transportOk: true
    });
    const promoted = buildPromotedTelemetryAttributes({
      tokenAccounting: telem.tokenAccounting,
      inputTokens: 911,
      visibleCompletionTokens: telem.visibleCompletionTokens,
      reasoningTokens: telem.reasoningTokens,
      outputTokens: telem.outputTokens,
      totalTokens: telem.totalTokens,
      reasoningRelation: telem.reasoningRelation,
      finishReason: "stop",
      transportOk: true,
      executionOk: true
    });
    const ok =
      classifyReasoningRelation(108, 1505) === "exclusive" &&
      split.reasoningRelation === "exclusive" &&
      split.visible === 108 &&
      telem.visibleCompletionTokens === 108 &&
      telem.totalTokens === 1019 &&
      promoted["gen_ai.usage.output_tokens"] === 108 &&
      promoted["gen_ai.usage.total_tokens"] === 1019 &&
      promoted["gen_ai.usage.reasoning_tokens"] === 1505 &&
      promoted["logpulse.usage.provider_output_tokens"] === 108 &&
      // Must not recreate 2416 = input + reasoning
      promoted["gen_ai.usage.total_tokens"] !== 911 + 1505;
    cases.push({
      id: "V411-B1_exclusive_nvidia_shape",
      ok,
      detail: ok
        ? `visible=108 total=1019 relation=exclusive`
        : JSON.stringify({ split, telem, promoted }).slice(0, 500)
    });
  }

  // ── WP-B: inclusive split (output contains reasoning) ──
  {
    const usage = {
      inputTokens: 120,
      outputTokens: 80,
      completion_tokens_details: { reasoning_tokens: 30 }
    };
    const telem = buildPlannerTelemetry({
      finishReason: "stop",
      content: "ok",
      parseStatus: "ok",
      usage,
      httpStatus: 200
    });
    const promoted = buildPromotedTelemetryAttributes({
      tokenAccounting: "split",
      inputTokens: 120,
      visibleCompletionTokens: telem.visibleCompletionTokens,
      reasoningTokens: 30,
      outputTokens: 80,
      totalTokens: telem.totalTokens,
      reasoningRelation: telem.reasoningRelation
    });
    const ok =
      telem.reasoningRelation === "inclusive" &&
      telem.visibleCompletionTokens === 50 &&
      telem.totalTokens === 200 &&
      promoted["gen_ai.usage.output_tokens"] === 50 &&
      promoted["gen_ai.usage.total_tokens"] === 200 &&
      promoted["gen_ai.usage.output_tokens"] !== 50 + 30;
    cases.push({
      id: "V411-B2_inclusive_split",
      ok,
      detail: ok ? "visible=50 total=200" : JSON.stringify({ telem, promoted }).slice(0, 400)
    });
  }

  // ── WP-B: genuine zero visible when inclusive output==reasoning ──
  {
    const usage = {
      inputTokens: 10,
      outputTokens: 44,
      completion_tokens_details: { reasoning_tokens: 44 }
    };
    const telem = buildPlannerTelemetry({
      finishReason: "length",
      content: "",
      parseStatus: "empty",
      usage,
      httpStatus: 200
    });
    const promoted = buildPromotedTelemetryAttributes({
      tokenAccounting: "split",
      inputTokens: 10,
      visibleCompletionTokens: telem.visibleCompletionTokens,
      reasoningTokens: 44,
      outputTokens: 44,
      totalTokens: telem.totalTokens,
      reasoningRelation: telem.reasoningRelation
    });
    const ok =
      telem.reasoningRelation === "inclusive" &&
      telem.visibleCompletionTokens === 0 &&
      promoted["gen_ai.usage.output_tokens"] === 0 &&
      promoted["gen_ai.usage.total_tokens"] === 54;
    cases.push({
      id: "V411-B3_inclusive_zero_visible",
      ok,
      detail: ok ? "visible=0 total=54" : JSON.stringify({ telem, promoted }).slice(0, 400)
    });
  }

  // ── WP-B: absent / unavailable — no forged zeros ──
  {
    const telem = buildPlannerTelemetry({
      finishReason: "stop",
      content: "x",
      parseStatus: "ok",
      usage: undefined,
      httpStatus: 200
    });
    const promoted = buildPromotedTelemetryAttributes({
      tokenAccounting: "unavailable",
      finishReason: "stop",
      transportOk: true,
      executionOk: true
    });
    const ok =
      telem.tokenAccounting === "unavailable" &&
      telem.totalTokens == null &&
      !("gen_ai.usage.input_tokens" in promoted) &&
      !("gen_ai.usage.output_tokens" in promoted) &&
      !("gen_ai.usage.total_tokens" in promoted);
    cases.push({
      id: "V411-B4_absent_usage_no_forge",
      ok,
      detail: ok ? "usage omitted" : JSON.stringify({ telem, promoted }).slice(0, 400)
    });
  }

  // ── WP-B: provider-reported total preferred ──
  {
    const usage = {
      inputTokens: 100,
      outputTokens: 40,
      totalTokens: 137,
      completion_tokens_details: { reasoning_tokens: 10 }
    };
    const telem = buildPlannerTelemetry({
      finishReason: "stop",
      content: "ok",
      parseStatus: "ok",
      usage
    });
    const ok = telem.totalTokens === 137 && telem.visibleCompletionTokens === 30;
    cases.push({
      id: "V411-B5_provider_total_preferred",
      ok,
      detail: ok ? "total=137" : JSON.stringify(telem).slice(0, 300)
    });
  }

  // ── WP-B: promote exclusive total on attrs ──
  {
    const llm: MutableLlmBag = { requestedModel: "nvidia-test" };
    const attrs: Record<string, unknown> = {};
    promotePlannerFinishTelemetry(llm, attrs, {
      usedLiveModel: true,
      attempts: 1,
      finishReason: "stop",
      transportOk: true,
      executionOk: true,
      inputTokens: 911,
      outputTokensTotal: 108,
      visibleCompletionTokens: 108,
      reasoningTokens: 1505,
      totalTokens: 1019,
      reasoningRelation: "exclusive",
      tokenAccounting: "split"
    });
    const ok =
      attrs["gen_ai.usage.output_tokens"] === 108 &&
      attrs["gen_ai.usage.total_tokens"] === 1019 &&
      attrs["logpulse.usage.reasoning_relation"] === "exclusive" &&
      attrs["gen_ai.usage.total_tokens"] !== 2416;
    cases.push({
      id: "V411-B6_promote_exclusive_total",
      ok,
      detail: ok ? "promote total=1019" : JSON.stringify(attrs).slice(0, 400)
    });
  }

  // ── WP-B: aggregate ledger reconciliation shape ──
  {
    const spans = [
      { in: 911, out: 108, reasoning: 1505 },
      { in: 800, out: 50, reasoning: 900 },
      { in: 700, out: 40, reasoning: 800 }
    ];
    let spanTotalSum = 0;
    let ledgerSum = 0;
    for (const s of spans) {
      const telem = buildPlannerTelemetry({
        finishReason: "stop",
        content: "ok",
        parseStatus: "ok",
        usage: {
          inputTokens: s.in,
          outputTokens: s.out,
          completion_tokens_details: { reasoning_tokens: s.reasoning }
        }
      });
      const p = buildPromotedTelemetryAttributes({
        tokenAccounting: "split",
        inputTokens: s.in,
        visibleCompletionTokens: telem.visibleCompletionTokens,
        reasoningTokens: s.reasoning,
        outputTokens: s.out,
        totalTokens: telem.totalTokens,
        reasoningRelation: telem.reasoningRelation
      });
      spanTotalSum += Number(p["gen_ai.usage.total_tokens"] || 0);
      ledgerSum += s.in + s.out;
    }
    const ok = spanTotalSum === ledgerSum && spanTotalSum === 911 + 108 + 800 + 50 + 700 + 40;
    cases.push({
      id: "V411-B7_aggregate_ledger_reconcile",
      ok,
      detail: ok ? `Σtotal=${spanTotalSum}==ledger` : `span=${spanTotalSum} ledger=${ledgerSum}`
    });
  }

  // ── WP-C: recovery classification ──
  {
    const controlled = classifyResumeInterruptSource({
      lastInterruptSource: "controlled_interrupt",
      phase: "planning",
      interrupted: false,
      pendingTools: ["probe_db_connectivity"]
    });
    const controlledFromReason = classifyResumeInterruptSource({
      phase: "planning",
      interrupted: false,
      interruptReason: "stage=during_tool_execution",
      pendingTools: ["x"]
    });
    const abrupt = classifyResumeInterruptSource({
      phase: "tooling",
      interrupted: false,
      pendingTools: ["probe_db_connectivity"]
    });
    const abruptPendingOnly = classifyResumeInterruptSource({
      phase: "planning",
      interrupted: false,
      pendingTools: ["x"]
    });
    const unknownResume = classifyResumeInterruptSource({
      phase: "planning",
      interrupted: false,
      pendingTools: []
    });
    const ok =
      controlled === "controlled_interrupt" &&
      controlledFromReason === "controlled_interrupt" &&
      abrupt === "abrupt_process_exit" &&
      abruptPendingOnly === "abrupt_process_exit" &&
      unknownResume === "resume";
    cases.push({
      id: "V411-C1_recovery_classification",
      ok,
      detail: ok
        ? "controlled/abrupt/resume distinguished"
        : JSON.stringify({ controlled, controlledFromReason, abrupt, abruptPendingOnly, unknownResume })
    });
  }

  // ── WP-C: harness wipe of ephemeral flags still preserves durable source ──
  {
    const afterHarnessNormalize = classifyResumeInterruptSource({
      lastInterruptSource: "controlled_interrupt",
      phase: "planning",
      interrupted: false,
      interruptReason: undefined,
      pendingTools: ["compose_investigation_report"]
    });
    const ok = afterHarnessNormalize === "controlled_interrupt";
    cases.push({
      id: "V411-C2_durable_source_survives_wipe",
      ok,
      detail: ok ? "lastInterruptSource wins over pendingTools heuristic" : afterHarnessNormalize
    });
  }

  // ── WP-D: failed-attempt attrs must not invent usage; redaction holds ──
  {
    const dirty = {
      "logpulse.provider_request.phase": "admission_denied",
      "logpulse.blocked": true,
      "logpulse.provider_called": false,
      "http.status_code": 429,
      "logpulse.failure_class": "tpm_exhausted",
      apiKey: "sk-should-strip",
      "gen_ai.usage.output_tokens": undefined
    };
    const clean = redactTelemetry(dirty) as Record<string, unknown>;
    const ok =
      !("apiKey" in clean) &&
      clean["logpulse.blocked"] === true &&
      clean["logpulse.provider_called"] === false &&
      !("gen_ai.usage.input_tokens" in clean) &&
      clean["http.status_code"] === 429;
    cases.push({
      id: "V411-D1_failed_attempt_no_usage_forge",
      ok,
      detail: ok ? "blocked attrs sanitized; no usage forge" : JSON.stringify(clean).slice(0, 300)
    });
  }

  return cases;
}

async function main() {
  const cases = runCases();
  const passed = cases.filter((c) => c.ok).length;
  const failed = cases.filter((c) => !c.ok);
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4.1.1-telemetry-closure-regression",
    agent: "ATLAS",
    baselineFreeze: "cdcd820c6309c9fb569aaf6884d91fa45e47888c",
    evidenceBaseline: "17f0ab449244a111e0a6b80088217a5c936e9784",
    branch: "agent/atlas-v4.1.1-telemetry-closure",
    passed,
    total: cases.length,
    allPass: failed.length === 0,
    cases,
    scope: {
      liveInference: false,
      paidUsage: false,
      groq: false,
      cloudEvaluate: false,
      historicalEvidenceRewritten: false
    }
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ allPass: report.allPass, passed, total: cases.length, out: OUT }, null, 2));
  if (failed.length) {
    for (const f of failed) console.error(`FAIL ${f.id}: ${f.detail}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
