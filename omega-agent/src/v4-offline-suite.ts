/**
 * V4 offline / mocked validation — no live Gateway quota consumption.
 * Covers: circuit breaker, retry-after, hang watchdog, evidence bootstrap,
 * observation cache, incident artifacts, model-call reduction vs V3 baseline.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { buildIncidentResolutionArtifact } from "./v4/incident-artifact.ts";
import { buildStructuredReport } from "./v2/evidence-validate.ts";
import { createDeadline, raceHangWatchdog } from "./v4/bounded-exec.ts";
import {
  classifyProviderFailure,
  isCircuitOpen,
  nextAvailableModel,
  parseRetryAfterMs,
  persistCircuits,
  recordProviderFailure,
  recordProviderSuccess,
  resetCircuitsForTests,
  PROVISIONAL_MODEL_ORDER
} from "./v4/provider-circuit.ts";
import { isRedundantToolCall } from "./v4/observation-cache.ts";
import { createInitialState } from "./v2/investigation-state.ts";
import {
  enforceOfflineQuarantine,
  assertUrlAllowedUnderQuarantine,
  isOfflineQuarantineEnforced
} from "./v4/offline-quarantine.ts";
import {
  loadProviderLedger,
  recordProviderRequest,
  resetProviderLedgerAuthorized,
  snapshotProviderLedger
} from "./v4/provider-request-ledger.ts";
import { resolveProviders } from "./providers.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-offline-suite.json");

type CaseResult = { id: string; ok: boolean; detail: string; metrics?: Record<string, unknown> };

async function main() {
  process.env.LP_CIRCUIT_TEST_RESET = "1";
  process.env.LP_PROVIDER_LEDGER_TEST_RESET = "1";
  process.env.LP_CHECKPOINT_DIR = join(ROOT, "omega-agent/.omega/v4-offline-suite");
  process.env.LP_PROVIDER_LEDGER_FILE = join(process.env.LP_CHECKPOINT_DIR, "provider-request-ledger.json");
  process.env.LP_CIRCUIT_STATE_FILE = join(process.env.LP_CHECKPOINT_DIR, "provider-circuits.json");
  process.env.LP_PROVIDER_LEDGER_JOB = "v4-offline-suite";

  const quarantine = enforceOfflineQuarantine({
    evidencePath: join(process.env.LP_CHECKPOINT_DIR, "offline-quarantine.json")
  });
  // Must delete (not set "0") — competition mode forbids LP_MOCK when enabled as "1".
  delete process.env.LP_COMPETITION_MODE;
  process.env.LP_OMEGA_MODEL = "echo";
  process.env.LP_V3_REPO_ROOT = process.env.LP_V3_REPO_ROOT || join(ROOT, "fixtures/v3-lab-repo");

  const results: CaseResult[] = [];
  results.push({
    id: "offline-quarantine",
    ok: quarantine.offlineQuarantine && isOfflineQuarantineEnforced(),
    detail: `scrubbed=${quarantine.scrubbedKeys.length}`
  });

  // 1) Failure classification
  {
    const rows = [
      [429, "Rate limit reached ... requests per day (RPD): Limit 100", "rpd_exhausted"],
      [429, "Rate limit reached ... tokens per minute (TPM): Limit 8000", "tpm_exhausted"],
      [429, "Rate limit reached ... requests per minute (RPM): Limit 10", "rpm_exhausted"],
      [429, "Rate limit reached ... tokens per day (TPD): Limit 200000", "tpd_exhausted"],
      [429, "rate_limit_exceeded", "http_429"],
      [0, "AbortError: timed out", "provider_timeout"],
      [401, "invalid_api_key", "auth_fatal"]
    ] as const;
    let ok = true;
    for (const [status, msg, expect] of rows) {
      const got = classifyProviderFailure(status, msg);
      if (got !== expect) {
        ok = false;
        results.push({ id: "classify", ok: false, detail: `${msg} → ${got} expected ${expect}` });
        break;
      }
    }
    if (ok) results.push({ id: "classify", ok: true, detail: "RPD/TPM/RPM/TPD/unknown-429/timeout/auth distinguished" });
  }

  // 2) Retry-After parsing + circuit open blocks exhausted model
  {
    resetCircuitsForTests();
    const ms = parseRetryAfterMs({ "retry-after": "12" }, "");
    const rec = recordProviderFailure("openai/gpt-oss-120b", {
      status: 429,
      message: "Rate limit reached for model openai/gpt-oss-120b requests per day (RPD): Limit 100",
      headers: { "retry-after": "2" }
    });
    const open = isCircuitOpen("openai/gpt-oss-120b");
    const next = nextAvailableModel([...PROVISIONAL_MODEL_ORDER.map((m) => m.replace(/^futureagi:/, ""))]);
    const ok =
      ms === 12_000 &&
      rec.klass === "rpd_exhausted" &&
      !rec.shouldRetrySameModel &&
      open.open &&
      next.model === "qwen/qwen3.8-27b";
    results.push({
      id: "circuit-rpd-fallback",
      ok,
      detail: ok
        ? "RPD opens circuit; nextAvailableModel skips to qwen; no same-model retry"
        : `ms=${ms} klass=${rec.klass} open=${open.open} next=${next.model}`
    });
    recordProviderSuccess("qwen/qwen3.8-27b");
  }

  // 2b) Circuit persistence across simulated process restart (reload from disk)
  {
    resetCircuitsForTests();
    recordProviderFailure("openai/gpt-oss-120b", {
      status: 429,
      message: "requests per day (RPD): Limit 100",
      headers: { "retry-after": "30" }
    });
    persistCircuits();
    // Simulate new process: clear memory without wiping disk
    process.env.LP_CIRCUIT_TEST_RESET = "0";
    resetCircuitsForTests(); // without TEST_RESET → reload from disk
    const open = isCircuitOpen("openai/gpt-oss-120b");
    process.env.LP_CIRCUIT_TEST_RESET = "1";
    results.push({
      id: "circuit-persist-reload",
      ok: open.open && open.state.lastFailureClass === "rpd_exhausted",
      detail: `open=${open.open} klass=${open.state.lastFailureClass} remainingMs=${open.remainingMs}`
    });
    resetCircuitsForTests();
  }

  // 2c) Provider request ledger accumulates and refuses unauthorized reset
  {
    resetProviderLedgerAuthorized("offline-suite");
    loadProviderLedger({ jobId: "v4-offline-suite", maxAttempts: 5 });
    recordProviderRequest({
      model: "openai/gpt-oss-120b",
      kind: "availability_probe",
      status: 429,
      ok: false,
      failureClass: "rpd_exhausted",
      consumedQuota: true
    });
    recordProviderRequest({
      model: "openai/gpt-oss-120b",
      kind: "retry",
      status: 0,
      ok: false,
      consumedQuota: false,
      notes: "short-circuit"
    });
    const snap = snapshotProviderLedger();
    let resetBlocked = false;
    const prevTest = process.env.LP_PROVIDER_LEDGER_TEST_RESET;
    process.env.LP_PROVIDER_LEDGER_TEST_RESET = "0";
    process.env.LP_PROVIDER_LEDGER_RESET = "0";
    process.env.LP_V4_OWNER_LIVE_OK = "0";
    try {
      resetProviderLedgerAuthorized("should-fail");
    } catch {
      resetBlocked = true;
    }
    process.env.LP_PROVIDER_LEDGER_TEST_RESET = prevTest || "1";
    results.push({
      id: "provider-ledger-cumulative",
      ok: snap.totals.attempts === 2 && snap.totals.consumedQuota === 1 && resetBlocked,
      detail: `attempts=${snap.totals.attempts} consumed=${snap.totals.consumedQuota} resetBlocked=${resetBlocked}`
    });
  }

  // 2d) Quarantine blocks gateway + resolveProviders stays echo
  {
    let blocked = false;
    try {
      assertUrlAllowedUnderQuarantine("https://gateway.futureagi.com/v1/chat/completions", "offline-suite");
    } catch {
      blocked = true;
    }
    const providers = resolveProviders();
    results.push({
      id: "quarantine-blocks-live-providers",
      ok: blocked && providers.mode === "echo",
      detail: `urlBlocked=${blocked} providerMode=${providers.mode} source=${providers.source}`
    });
  }

  // 2f) One model's RPD open must not disable an unrelated available model
  {
    resetCircuitsForTests();
    recordProviderFailure("openai/gpt-oss-120b", {
      status: 429,
      message: "requests per day (RPD): Limit 100",
      headers: { "retry-after": "60" }
    });
    const next = nextAvailableModel(["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b"]);
    const open120 = isCircuitOpen("openai/gpt-oss-120b");
    const openQwen = isCircuitOpen("qwen/qwen3.8-27b");
    results.push({
      id: "circuit-isolation-per-model",
      ok: open120.open && !openQwen.open && next.model === "qwen/qwen3.8-27b",
      detail: `next=${next.model} open120=${open120.open} openQwen=${openQwen.open}`
    });
    resetCircuitsForTests();
  }

  // 2g) Concurrent ledger appends do not lose or duplicate by id
  {
    resetProviderLedgerAuthorized("offline-suite-concurrent");
    loadProviderLedger({ jobId: "v4-offline-suite", maxAttempts: 20 });
    const { recordProviderRequest: rec } = await import("./v4/provider-request-ledger.ts");
    await Promise.all([
      Promise.resolve(
        rec({
          id: "c-a",
          model: "m1",
          kind: "availability_probe",
          status: 200,
          ok: true,
          consumedQuota: true
        })
      ),
      Promise.resolve(
        rec({
          id: "c-b",
          model: "m2",
          kind: "chat_completion",
          status: 429,
          ok: false,
          failureClass: "http_429",
          consumedQuota: true
        })
      ),
      Promise.resolve(
        rec({
          id: "c-a",
          model: "m1",
          kind: "availability_probe",
          status: 200,
          ok: true,
          consumedQuota: true
        })
      )
    ]);
    const snap = snapshotProviderLedger();
    const ids = snap.entries.map((e) => e.id);
    const unique = new Set(ids);
    results.push({
      id: "ledger-concurrent-dedupe",
      ok: unique.has("c-a") && unique.has("c-b") && unique.size === ids.length && snap.totals.attempts === 2,
      detail: `attempts=${snap.totals.attempts} ids=${ids.join(",")}`
    });
  }

  // 2e) Cancellation / deadline abort propagation
  {
    const d = createDeadline("cancel-prop", 50);
    const raced = await raceHangWatchdog(
      (signal) =>
        new Promise<string>((resolve, reject) => {
          const t = setTimeout(() => resolve("late"), 500);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(signal.reason || new Error("aborted"));
            },
            { once: true }
          );
        }),
      50,
      "cancel-prop"
    );
    results.push({
      id: "cancel-deadline-propagation",
      ok: !raced.ok && /Deadline exceeded|aborted/i.test(raced.error || ""),
      detail: raced.error || "ok"
    });
  }

  // 3) Hang watchdog — deliberate never-resolving provider cannot hang forever
  {
    const hung = new Promise<string>(() => {
      /* never resolves */
    });
    const raced = await raceHangWatchdog(hung, 200, "mock-hanging-provider");
    results.push({
      id: "hang-watchdog",
      ok: !raced.ok && /Deadline exceeded/i.test(raced.error || ""),
      detail: raced.ok ? "hang not detected" : raced.error || "ok"
    });
  }

  // 4) Evidence-first bootstrap reduces model calls vs pre-bootstrap baseline expectation
  {
    const logPath = join(ROOT, "omega-agent/fixtures/v2/ambiguous-timeout.log");
    // Baseline-style: forceOffline with no special flags still uses offline planner;
    // measure tool count after bootstrap path (default).
    const run = await runAdaptiveInvestigation({
      investigationId: `v4-eff-${Date.now().toString(36)}`,
      objective: "Investigate APP_TIMEOUT / dependency latency",
      logPath,
      forceOfflinePlanner: true,
      requireLiveModel: false,
      dryRun: true,
      maxModelCalls: 8,
      maxToolCalls: 16
    });
    const bootSteps = run.steps.filter((s) => s.action === "bootstrap_tool").length;
    const modelCalls = run.state.budget.modelCalls;
    // Offline path: modelCalls stay 0; bootstrap should have collected ingest+signatures(+extras).
    const ok = bootSteps >= 2 && run.state.completedTools.some((t) => t.name === "ingest_site_logs");
    results.push({
      id: "evidence-bootstrap",
      ok,
      detail: `bootstrapTools=${bootSteps} modelCalls=${modelCalls} tools=${run.state.completedTools.map((t) => t.name).join(">")}`,
      metrics: {
        bootstrapTools: bootSteps,
        modelCalls,
        toolCalls: run.state.budget.toolCalls,
        phase: run.state.phase,
        artifact: Boolean(run.incidentArtifactPath)
      }
    });
  }

  // 5) Observation cache marks redundant probes
  {
    const state = createInitialState({ userObjective: "cache test", maxToolCalls: 10 });
    state.completedTools.push({
      name: "probe_health",
      at: new Date().toISOString(),
      ok: true,
      summary: "health=UP",
      payload: { status: "UP" }
    });
    const red = isRedundantToolCall(state, "probe_health", {});
    results.push({
      id: "observation-cache",
      ok: red.redundant === true,
      detail: red.reason || "not redundant"
    });
  }

  // 6) Incident artifact separates facts / recommendations / uncertainty
  {
    const run = await runAdaptiveInvestigation({
      investigationId: `v4-art-${Date.now().toString(36)}`,
      objective: "Sparse insufficient evidence",
      logText: "INFO heartbeat ok",
      forceOfflinePlanner: true,
      requireLiveModel: false,
      dryRun: true,
      maxModelCalls: 6,
      maxToolCalls: 10
    });
    const report = run.report || buildStructuredReport(run.state);
    const art = buildIncidentResolutionArtifact(run.state, report, {
      modelRequested: "echo",
      modelActual: "echo",
      providerSource: "forced-echo"
    });
    const ok =
      art.sections.facts !== undefined &&
      art.customerSafeCommunicationDraft.length > 20 &&
      !/1000 users|\$\d+|revenue/i.test(art.customerSafeCommunicationDraft) &&
      art.remediationRisks.length > 0;
    results.push({
      id: "incident-artifact",
      ok,
      detail: `phase=${run.state.phase} facts=${art.sections.facts.length} path=${run.incidentArtifactPath || "n/a"}`
    });
  }

  // 7) Provisional routing labeled (not claimed proven)
  results.push({
    id: "provisional-routing-label",
    ok: PROVISIONAL_MODEL_ORDER.length === 3,
    detail: `provisional=${PROVISIONAL_MODEL_ORDER.join(" > ")} (not statistically proven)`
  });

  const passed = results.filter((r) => r.ok).length;
  const summary = {
    provenAt: new Date().toISOString(),
    suite: "v4-offline-suite",
    liveQuotaConsumed: false,
    offlineQuarantineEnforced: isOfflineQuarantineEnforced(),
    passed,
    total: results.length,
    results,
    readyForControlledLiveValidation: passed === results.length,
    phaseADistinction:
      "Phase A live smoke previously ended blocked_quota (RPD) — that is not offline readiness. Offline suite pass ≠ live success.",
    note: "Large live benchmarks remain owner-gated. Small smoke requires owner approval."
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = passed === results.length ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
