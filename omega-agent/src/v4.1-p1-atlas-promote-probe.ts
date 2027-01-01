/**
 * ATLAS-owned offline probe for P1 promote helpers (no live inference).
 * Full P1-T1…T12 matrix remains SENTINEL harness responsibility.
 */
import { writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promotePlannerFinishTelemetry, type MutableLlmBag } from "./v4/telemetry-promote.ts";
import {
  TRUNCATION_AND_INVALID_OUTPUT_MUST_NOT_OPEN_OUTAGE_CIRCUIT,
  classifyProviderFailure
} from "./v4/provider-circuit.ts";
import { circuitClassForPlannerExecution } from "./v4/planner-execution.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4.1-p1-atlas-promote-probe.json");

type Case = { id: string; ok: boolean; detail: string };

function runCases(): Case[] {
  const cases: Case[] = [];

  // P1-T1-ish: split success — visible only in gen_ai output; reasoning separate; no double-count
  {
    const llm: MutableLlmBag = { requestedModel: "futureagi:test" };
    const attrs: Record<string, unknown> = {};
    promotePlannerFinishTelemetry(llm, attrs, {
      usedLiveModel: true,
      attempts: 2,
      finishReason: "stop",
      transportOk: true,
      executionOk: true,
      inputTokens: 782,
      outputTokensTotal: 91,
      visibleCompletionTokens: 0,
      reasoningTokens: 1888,
      tokenAccounting: "split"
    });
    const ok =
      llm.inputTokens === 782 &&
      llm.outputTokens === 0 &&
      attrs["gen_ai.usage.output_tokens"] === 0 &&
      attrs["gen_ai.usage.reasoning_tokens"] === 1888 &&
      attrs["logpulse.llm.attempts"] === 2 &&
      attrs["gen_ai.response.finish_reasons"] === "stop" &&
      attrs["logpulse.transport_ok"] === true &&
      attrs["logpulse.execution_ok"] === true &&
      // reasoning not folded into output_tokens
      attrs["gen_ai.usage.output_tokens"] !== 1888;
    cases.push({ id: "ATLAS-P1-A1_split_no_double_count", ok, detail: JSON.stringify({ llm, attrs }) });
  }

  // P1-T6: missing usage — no fabricated zeros
  {
    const llm: MutableLlmBag = { requestedModel: "futureagi:test" };
    const attrs: Record<string, unknown> = {};
    promotePlannerFinishTelemetry(llm, attrs, {
      usedLiveModel: true,
      attempts: 1,
      finishReason: "stop",
      transportOk: true,
      executionOk: true,
      tokenAccounting: "unavailable"
    });
    const ok =
      llm.inputTokens == null &&
      llm.outputTokens == null &&
      attrs["gen_ai.usage.input_tokens"] === undefined &&
      attrs["gen_ai.usage.output_tokens"] === undefined &&
      attrs["logpulse.usage.token_accounting"] === "unavailable";
    cases.push({ id: "ATLAS-P1-A2_missing_usage_no_forged_zero", ok, detail: JSON.stringify({ llm, attrs }) });
  }

  // P1-T2-ish: transport fail attrs
  {
    const llm: MutableLlmBag = { requestedModel: "futureagi:test" };
    const attrs: Record<string, unknown> = {};
    promotePlannerFinishTelemetry(llm, attrs, {
      usedLiveModel: true,
      attempts: 2,
      finishReason: null,
      transportOk: false,
      executionOk: false,
      tokenAccounting: "unavailable"
    });
    const ok =
      attrs["logpulse.transport_ok"] === false &&
      attrs["logpulse.execution_ok"] === false &&
      attrs["logpulse.finish_reason"] === "unknown" &&
      attrs["logpulse.llm.attempts"] === 2;
    cases.push({ id: "ATLAS-P1-A3_transport_fail_attrs", ok, detail: JSON.stringify({ attrs }) });
  }

  // Offline finish reason
  {
    const llm: MutableLlmBag = { requestedModel: "echo" };
    const attrs: Record<string, unknown> = {};
    promotePlannerFinishTelemetry(llm, attrs, {
      usedLiveModel: false,
      attempts: 0,
      finishReason: "offline_chain",
      transportOk: true,
      executionOk: true,
      tokenAccounting: "unavailable"
    });
    cases.push({
      id: "ATLAS-P1-A4_offline_finish_reason",
      ok: attrs["logpulse.finish_reason"] === "offline_chain",
      detail: String(attrs["logpulse.finish_reason"])
    });
  }

  // D3: truncation must not classify as application_error / outage circuit
  {
    const klass = classifyProviderFailure(200, "completion_budget_truncation finish=length");
    const circuit = circuitClassForPlannerExecution("completion_budget_truncation");
    const ok =
      TRUNCATION_AND_INVALID_OUTPUT_MUST_NOT_OPEN_OUTAGE_CIRCUIT === true &&
      klass === "invalid_model_output" &&
      circuit === "invalid_model_output";
    cases.push({
      id: "ATLAS-P1-A5_truncation_not_outage",
      ok,
      detail: `klass=${klass} circuit=${circuit}`
    });
  }

  // Unsplit: output total used; no invented reasoning
  {
    const llm: MutableLlmBag = { requestedModel: "futureagi:test" };
    const attrs: Record<string, unknown> = {};
    promotePlannerFinishTelemetry(llm, attrs, {
      usedLiveModel: true,
      attempts: 1,
      finishReason: "stop",
      transportOk: true,
      executionOk: true,
      inputTokens: 100,
      outputTokensTotal: 40,
      tokenAccounting: "unsplit"
    });
    const ok =
      llm.outputTokens === 40 &&
      attrs["gen_ai.usage.reasoning_tokens"] === undefined &&
      attrs["logpulse.usage.token_accounting"] === "unsplit";
    cases.push({ id: "ATLAS-P1-A6_unsplit_no_invented_reasoning", ok, detail: JSON.stringify({ llm, attrs }) });
  }

  return cases;
}

async function main() {
  const cases = runCases();
  const passed = cases.filter((c) => c.ok).length;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4.1-p1-atlas-promote-probe",
    agent: "ATLAS",
    baseline: "119da7d4839fe7efa43913bef4b54ce6ef52bfbe",
    branch: "agent/atlas-p1-telemetry-fidelity",
    liveInference: 0,
    cases,
    passed,
    total: cases.length,
    outcome: passed === cases.length ? "PASS" : "FAIL",
    note: "ATLAS promote/circuit probe only; SENTINEL owns full P1-T1…T12 harness + trace.ts parentSpanId"
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ outcome: report.outcome, passed, total: cases.length, out: OUT }, null, 2));
  process.exit(report.outcome === "PASS" ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
