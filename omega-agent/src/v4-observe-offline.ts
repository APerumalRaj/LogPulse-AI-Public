/**
 * Offline observability regression — mocked providers, local JSONL capture.
 * Does not consume live Gateway quota or require FI cloud export.
 */
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { redactTelemetry, resetTracingForTests, type LocalSpanRec } from "./trace.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const TRACE_FILE = join(ROOT, "docs/proof/v4-observe-local-traces.jsonl");
const OUT = join(ROOT, "docs/proof/v4-observe-offline.json");
const EXAMPLE = join(ROOT, "docs/proof/v4-observe-example-payload.json");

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

async function main() {
  process.env.LP_TRACE_FORCE_LOCAL = "1";
  process.env.LP_TRACE_FILE = TRACE_FILE;
  process.env.LP_MOCK = "1";
  process.env.LP_COMPETITION_MODE = "0";
  process.env.LP_OMEGA_MODEL = "echo";
  process.env.LP_V3_REPO_ROOT = join(ROOT, "fixtures/v3-lab-repo");
  resetTracingForTests();
  try {
    await unlink(TRACE_FILE);
  } catch {
    /* ok */
  }

  const checks: Array<{ id: string; ok: boolean; detail: string }> = [];

  // Redaction unit checks
  {
    const dirty = {
      apiKey: "sk-secret-value",
      AGENTCC_API_KEY: "abc",
      logText: "x".repeat(5000),
      summary: "Bearer TOK123 pool=UP"
    };
    const clean = redactTelemetry(dirty) as Record<string, unknown>;
    const blob = JSON.stringify(clean);
    // Hardened allowlist drops secret keys; remaining strings are scrubbed.
    const ok =
      !("apiKey" in clean) &&
      !("AGENTCC_API_KEY" in clean) &&
      !blob.includes("sk-secret-value") &&
      !blob.includes("TOK123") &&
      String(clean.summary || "").includes("[REDACTED]");
    checks.push({
      id: "redaction",
      ok,
      detail: ok ? "allowlist drop + secret scrub" : blob.slice(0, 200)
    });
  }

  const run = await runAdaptiveInvestigation({
    investigationId: `v4-obs-${Date.now().toString(36)}`,
    objective: "Observe offline connection pool / timeout investigation",
    logPath: join(ROOT, "omega-agent/fixtures/v2/ambiguous-timeout.log"),
    forceOfflinePlanner: true,
    requireLiveModel: false,
    dryRun: true,
    maxModelCalls: 8,
    maxToolCalls: 16
  });

  const spans = await readSpans();
  const sessionIds = new Set(spans.map((s) => s.sessionId).filter(Boolean));
  const kinds = new Set(spans.map((s) => s.kind));
  const agent = spans.filter((s) => s.name === "logpulse.investigation");
  const llmOrOffline = spans.filter((s) => s.kind === "LLM" || s.name.includes("planner"));
  const tools = spans.filter((s) => s.kind === "TOOL" || s.kind === "RETRIEVER");
  const bootstrap = spans.filter((s) => s.name === "logpulse.evidence_bootstrap");
  const artifact = spans.filter((s) => s.name === "logpulse.incident_artifact");
  const statuses = spans.map((s) => s.statusCode);

  checks.push({
    id: "parent-agent-span",
    ok: agent.length >= 1 && agent.every((s) => s.kind === "AGENT"),
    detail: `agentSpans=${agent.length} kind=${agent[0]?.kind}`
  });
  checks.push({
    id: "session-identity",
    ok: sessionIds.size === 1 && sessionIds.has(run.state.investigationId),
    detail: `sessions=${[...sessionIds].join(",")} expected=${run.state.investigationId}`
  });
  checks.push({
    id: "semantic-kinds",
    ok: kinds.has("AGENT") && (kinds.has("TOOL") || kinds.has("RETRIEVER")) && kinds.has("CHAIN"),
    detail: `kinds=${[...kinds].join(",")}`
  });
  checks.push({
    id: "bootstrap-and-tools",
    ok: bootstrap.length >= 1 && tools.length >= 2,
    detail: `bootstrap=${bootstrap.length} tools=${tools.length}`
  });
  checks.push({
    id: "planner-span",
    ok: llmOrOffline.length >= 1,
    detail: `plannerSpans=${llmOrOffline.length}`
  });
  checks.push({
    id: "status-recorded",
    ok: statuses.every((s) => s === "OK" || s === "ERROR") && !statuses.includes("UNSET" as never),
    detail: `statuses=${[...new Set(statuses)].join(",")}`
  });
  checks.push({
    id: "artifact-span",
    ok: artifact.length >= 1 && Boolean(run.incidentArtifactPath),
    detail: `artifactSpans=${artifact.length} path=${run.incidentArtifactPath || "n/a"}`
  });
  checks.push({
    id: "no-unknown-kind-attr",
    ok: spans.every((s) => ["AGENT", "LLM", "TOOL", "CHAIN", "RETRIEVER", "GUARDRAIL", "EVALUATOR"].includes(s.kind)),
    detail: "all local kinds FI-recognized"
  });

  // Abstention should not be ERROR
  const sparse = await runAdaptiveInvestigation({
    investigationId: `v4-obs-sparse-${Date.now().toString(36)}`,
    objective: "Sparse",
    logText: "INFO heartbeat",
    forceOfflinePlanner: true,
    requireLiveModel: false,
    dryRun: true,
    maxModelCalls: 4,
    maxToolCalls: 8
  });
  const spans2 = await readSpans();
  const sparseAgent = [...spans2].reverse().find((s) => s.name === "logpulse.investigation" && s.investigationId === sparse.state.investigationId);
  checks.push({
    id: "abstention-not-infra-error",
    ok:
      sparse.state.phase === "abstained" &&
      sparseAgent?.outcome === "investigation_abstention" &&
      sparseAgent.statusCode === "OK",
    detail: `phase=${sparse.state.phase} outcome=${sparseAgent?.outcome} status=${sparseAgent?.statusCode}`
  });

  const example = {
    expectedDashboardStructure: {
      sessions: "Sessions view groups by session.id (= investigationId)",
      rootSpan: "logpulse.investigation (AGENT) with input/output summaries",
      children: [
        "logpulse.evidence_bootstrap (CHAIN)",
        "tool.* (TOOL/RETRIEVER)",
        "logpulse.planner.offline|llm (LLM)",
        "logpulse.root_cause_verification (CHAIN)",
        "logpulse.incident_artifact (CHAIN)",
        "logpulse.checkpoint_persist (CHAIN)"
      ],
      note: "Owner confirms cloud UI after next authorized live smoke — not claimed here"
    },
    sampleSpans: spans.filter((s) => s.investigationId === run.state.investigationId).slice(0, 12),
    redactionExample: redactTelemetry({
      apiKey: "sk-test",
      logText: "secret customer log body",
      tool: "probe_pool_signals"
    })
  };

  const passed = checks.filter((c) => c.ok).length;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-observe-offline",
    liveQuotaConsumed: false,
    cloudDashboardClaimed: false,
    passed,
    total: checks.length,
    checks,
    investigationId: run.state.investigationId,
    spanCount: spans.length,
    kinds: [...kinds],
    localTraceFile: "docs/proof/v4-observe-local-traces.jsonl",
    ownerDashboardSteps: [
      "After an authorized live smoke with FI keys: open Observe → LogPulse-AI-Omega",
      "Confirm Sessions shows session.id = investigationId",
      "Open a root AGENT span and verify nested TOOL/LLM/CHAIN children",
      "Confirm span types are not Unknown; status is OK/ERROR appropriately",
      "Confirm input.value/output.value are populated and contain no secrets"
    ]
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  await writeFile(EXAMPLE, JSON.stringify(example, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = passed === checks.length ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
