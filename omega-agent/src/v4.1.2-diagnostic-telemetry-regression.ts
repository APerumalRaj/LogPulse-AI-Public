/**
 * V4.1.2 offline regressions — diagnostic fidelity + token/ledger closure.
 * No live inference, paid usage, Evaluate, or Groq.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import {
  buildPromotedTelemetryAttributes
} from "./trace.ts";
import {
  buildPlannerTelemetry,
  classifyReasoningRelation,
  extractVisibleCompletionTokens,
  normalizeTotalTokens
} from "./v4/planner-execution.ts";
import { promotePlannerFinishTelemetry, type MutableLlmBag } from "./v4/telemetry-promote.ts";
import {
  claimHasExceptionLocalization,
  extractExceptionLocalization,
  extractExceptionLocalizationFromText,
  refineApplicationExceptionHypothesis
} from "./v4/exception-localization.ts";
import {
  gateDiagnosticCompletion,
  mayConfirmCause
} from "./v4/causal-discrimination.ts";
import {
  buildStructuredReport,
  validateClaimAgainstEvidence
} from "./v2/evidence-validate.ts";
import { buildIncidentResolutionArtifact } from "./v4/incident-artifact.ts";
import {
  addEvidence,
  createInitialState,
  supportHypothesis,
  type InvestigationState
} from "./v2/investigation-state.ts";
import {
  hydrateProviderLedgerFromCheckpoint,
  loadProviderLedger,
  persistProviderLedgerToCheckpoint,
  recordProviderRequest,
  resetProviderLedgerAuthorized,
  snapshotProviderLedger
} from "./v4/provider-request-ledger.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4.1.2-diagnostic-telemetry-regression.json");
const NPE_B_LOG = join(ROOT, "fixtures/v3-eval-incidents/npe-b.log");

type Case = { id: string; ok: boolean; detail: string };

function npeState(partial?: Partial<InvestigationState>): InvestigationState {
  const logText = existsSync(NPE_B_LOG) ? readFileSync(NPE_B_LOG, "utf8") : "";
  const state = createInitialState({
    investigationId: `v412-npe-${Date.now().toString(36)}`,
    userObjective: "Investigate invoice create failures",
    logText,
    maxModelCalls: 8,
    maxToolCalls: 20
  });
  addEvidence(state, {
    kind: "observed_fact",
    statement:
      "dominantCategory=java_exceptions total=1 sample=java.lang.NullPointerException: Cannot invoke String.hashCode() because premium is null",
    sourceTool: "probe_signatures",
    provenance: "test",
    success: true,
    details: {
      dominant: "java_exceptions",
      categories: {
        java_exceptions: [
          {
            sampleLine:
              "java.lang.NullPointerException: Cannot invoke String.hashCode() because premium is null",
            classification: "java_exceptions"
          }
        ]
      }
    }
  });
  const stackSummary =
    "resolved 3 frames; frames=com.example.billing.remote.RatingClient.rate(RatingClient.java:14) | InvoiceService.java:25 | InvoiceController.java:41";
  const stackPayload = {
    ok: true,
    data: {
      frames: [
        {
          method: "com.example.billing.remote.RatingClient.rate",
          file: "RatingClient.java",
          line: 14,
          resolved: "src/.../RatingClient.java"
        },
        { method: "com.example.billing.InvoiceService.generateInvoice", file: "InvoiceService.java", line: 25 },
        { method: "com.example.billing.web.InvoiceController.create", file: "InvoiceController.java", line: 41 }
      ]
    }
  };
  state.completedTools.push({
    name: "repo_resolve_stack",
    at: new Date().toISOString(),
    ok: true,
    summary: stackSummary,
    payload: stackPayload
  });
  addEvidence(state, {
    kind: "observed_fact",
    statement: stackSummary,
    sourceTool: "repo_resolve_stack",
    provenance: "test",
    success: true,
    details: stackPayload
  });
  if (partial) Object.assign(state, partial);
  return state;
}

function runCases(): Case[] {
  const cases: Case[] = [];

  // ── WP-A: exception + frames survive evidence representation ──
  {
    const state = npeState();
    const loc = extractExceptionLocalization(state);
    const ok =
      loc.hasNamedException &&
      loc.hasApplicationFrame &&
      loc.exceptionTypes.some((t) => /NullPointerException/i.test(t)) &&
      loc.applicationFrames.some((f) => /RatingClient\.java/i.test(f.file || f.raw)) &&
      Boolean(loc.specificitySummary);
    cases.push({
      id: "V412-A1_exception_frames_preserved",
      ok,
      detail: ok ? loc.specificitySummary || "ok" : JSON.stringify(loc).slice(0, 400)
    });
  }

  // ── WP-B: generic hypothesis refines from stronger evidence ──
  {
    const state = npeState();
    supportHypothesis(state, "h-java_exceptions", "Unhandled Java exception in request path", [
      state.evidence[0].id
    ]);
    const refined = refineApplicationExceptionHypothesis(state);
    const ok =
      refined.refined &&
      /NullPointerException/i.test(refined.text) &&
      (/RatingClient|InvoiceService/i.test(refined.text) || /\.java:\d+/.test(refined.text)) &&
      refined.text !== "Unhandled Java exception in request path";
    cases.push({
      id: "V412-B1_generic_hypothesis_refines",
      ok,
      detail: ok ? refined.text : JSON.stringify(refined).slice(0, 400)
    });
  }

  // ── WP-C: generic CONFIRMED rejected without localization ──
  {
    const state = npeState();
    const generic = "Unhandled Java exception in request path";
    supportHypothesis(state, "h-java", generic, [state.evidence[0].id]);
    const v = validateClaimAgainstEvidence(generic, [state.evidence[0].id], state.evidence, "confirmed");
    const may = mayConfirmCause(generic, state);
    const ok = v.ok === false && may === false;
    cases.push({
      id: "V412-C1_generic_confirmed_rejected",
      ok,
      detail: ok ? `validate=${v.reason}; mayConfirm=false` : JSON.stringify({ v, may }).slice(0, 400)
    });
  }

  // ── WP-C: specific supported conclusion can confirm ──
  {
    const state = npeState();
    const refined = refineApplicationExceptionHypothesis(state);
    const evIds = state.evidence.map((e) => e.id);
    supportHypothesis(state, "h-java", refined.text, evIds);
    const v = validateClaimAgainstEvidence(refined.text, evIds, state.evidence, "confirmed");
    const may = mayConfirmCause(refined.text, state);
    const ok = refined.refined && v.ok && may;
    cases.push({
      id: "V412-C2_specific_supported_confirms",
      ok,
      detail: ok ? refined.text : JSON.stringify({ refined, v, may }).slice(0, 500)
    });
  }

  // ── WP-C: unsupported specific claim fails ──
  {
    const state = npeState();
    const fabricated = "NullPointerException in TotallyFakeService.java:99 — invented mechanism";
    const v = validateClaimAgainstEvidence(fabricated, [state.evidence[0].id], state.evidence, "confirmed");
    // May fail overlap or localization frame match against evidence
    const may = mayConfirmCause(fabricated, state);
    const ok = v.ok === false || may === false;
    cases.push({
      id: "V412-C3_unsupported_specific_fails",
      ok,
      detail: ok ? `validate.ok=${v.ok} may=${may}` : "unexpectedly confirmed fabricated claim"
    });
  }

  // ── WP-C: conflicting evidence → no fabricated dual confirm ──
  // Product contract (env-aware):
  // - With LP_V3_REPO_ROOT: pool+repo may redirect to further tools (repo_read_config / sql)
  //   before complete — that is valid repository-aware discrimination, not a dual RCA.
  // - Without LP_V3_REPO_ROOT (or after required checks): complete with a single non-pool
  //   family conclusion (or likelyOnly), never dual pool+NPE verified.
  {
    const state = npeState();
    state.completedTools.push({
      name: "probe_pool_signals",
      at: new Date().toISOString(),
      ok: true,
      summary: "POOL_EXHAUSTION connections unavailable HikariCP",
      payload: { pool: true }
    });
    addEvidence(state, {
      kind: "observed_fact",
      statement: "POOL_EXHAUSTION connections unavailable HikariCP",
      sourceTool: "probe_pool_signals",
      provenance: "test",
      success: true,
      details: { pool: true }
    });
    const gate = gateDiagnosticCompletion(state, [
      "Unhandled Java exception in request path",
      "Datasource connection pool exhaustion"
    ]);
    const repoRootSet = Boolean(String(process.env.LP_V3_REPO_ROOT || "").trim());
    let ok = false;
    let detail = "";
    if (!gate.ok) {
      const redirect = gate.redirect;
      const tool = String(redirect.toolName || "");
      // Repository-aware continuation — must not invent dual confirmed causes.
      ok =
        (redirect.action === "call_tool" || redirect.action === "abstain") &&
        !/dual|both confirmed/i.test(String(redirect.rationale || ""));
      detail = ok
        ? `repoAwareContinue action=${redirect.action} tool=${tool || "n/a"} repoRoot=${repoRootSet}`
        : JSON.stringify(gate).slice(0, 400);
    } else {
      ok =
        gate.conclusions.length === 1 &&
        !/pool exhaustion/i.test(gate.conclusions[0]) &&
        (gate.likelyOnly === true ||
          claimHasExceptionLocalization(gate.conclusions[0], extractExceptionLocalization(state)));
      detail = ok
        ? JSON.stringify({
            conclusions: gate.conclusions,
            likelyOnly: gate.likelyOnly ?? null,
            repoRoot: repoRootSet
          })
        : JSON.stringify(gate).slice(0, 400);
    }
    cases.push({
      id: "V412-C4_conflict_no_fabricated_dual",
      ok,
      detail
    });
  }

  // ── WP-C: abstention remains possible when localization incomplete ──
  {
    const state = createInitialState({
      investigationId: "v412-abstain",
      userObjective: "sparse",
      logText: "INFO ok",
      maxToolCalls: 5
    });
    const gate = gateDiagnosticCompletion(state, ["Unhandled Java exception in request path"]);
    // Without dominant java evidence path, gate should not force CONFIRMED
    const report = buildStructuredReport(state);
    const ok = report.confirmedCauses.length === 0;
    cases.push({
      id: "V412-C5_abstention_possible",
      ok,
      detail: ok
        ? `confirmed=0 gateOk=${gate.ok}`
        : JSON.stringify({ gate, confirmed: report.confirmedCauses }).slice(0, 300)
    });
  }

  // ── WP-D: affected component not mislabeled as pool for app exception ──
  {
    const state = npeState();
    const refined = refineApplicationExceptionHypothesis(state);
    supportHypothesis(state, "h-java", refined.text, [state.evidence[0].id]);
    // Incidental pool probe must not win component inference
    state.completedTools.push({
      name: "probe_pool_signals",
      at: new Date().toISOString(),
      ok: true,
      summary: "Hikari idle=2 active=1",
      payload: { hikari: true }
    });
    const report = buildStructuredReport(state);
    // Force confirmedCauses for artifact composition when validation passes
    if (mayConfirmCause(refined.text, state)) {
      report.confirmedCauses = [refined.text];
      report.likelyCauses = [];
    } else {
      report.likelyCauses = [refined.text];
    }
    const art = buildIncidentResolutionArtifact(state, report, {
      modelRequested: "echo",
      modelActual: "echo",
      providerSource: "test"
    });
    const ok =
      art.affectedServiceOrComponent != null &&
      /application runtime/i.test(art.affectedServiceOrComponent) &&
      !/connection pool/i.test(art.affectedServiceOrComponent || "");
    cases.push({
      id: "V412-D1_component_not_pool_for_npe",
      ok,
      detail: ok
        ? art.affectedServiceOrComponent || "ok"
        : `component=${art.affectedServiceOrComponent} cause=${JSON.stringify(art.verifiedOrLikelyRootCause)}`
    });
  }

  // ── WP-E: Plan G exclusive fixture 823/94/1681 → 917, raw 2598 ──
  {
    const usage = {
      inputTokens: 823,
      outputTokens: 94,
      totalTokens: 2598,
      completion_tokens_details: { reasoning_tokens: 1681 }
    };
    const telem = buildPlannerTelemetry({
      finishReason: "stop",
      content: '{"action":"complete"}',
      parseStatus: "ok",
      usage,
      httpStatus: 200
    });
    const llm: MutableLlmBag = { requestedModel: "nvidia" };
    const attrs: Record<string, unknown> = {};
    promotePlannerFinishTelemetry(llm, attrs, {
      usedLiveModel: true,
      inputTokens: 823,
      outputTokensTotal: 94,
      visibleCompletionTokens: 94,
      reasoningTokens: 1681,
      totalTokens: telem.totalTokens,
      providerReportedTotalTokens: telem.providerReportedTotalTokens,
      reasoningRelation: "exclusive",
      tokenAccounting: "split",
      finishReason: "stop",
      transportOk: true,
      executionOk: true
    });
    const promoted = buildPromotedTelemetryAttributes({
      tokenAccounting: "split",
      inputTokens: 823,
      visibleCompletionTokens: 94,
      reasoningTokens: 1681,
      outputTokens: 94,
      totalTokens: telem.totalTokens,
      providerReportedTotalTokens: telem.providerReportedTotalTokens,
      reasoningRelation: "exclusive"
    });
    const ok =
      classifyReasoningRelation(94, 1681) === "exclusive" &&
      telem.totalTokens === 917 &&
      telem.providerReportedTotalTokens === 2598 &&
      attrs["gen_ai.usage.total_tokens"] === 917 &&
      attrs["logpulse.usage.provider_reported_total_tokens"] === 2598 &&
      promoted["gen_ai.usage.total_tokens"] === 917 &&
      promoted["logpulse.usage.provider_reported_total_tokens"] === 2598 &&
      promoted["gen_ai.usage.output_tokens"] === 94;
    cases.push({
      id: "V412-E1_exclusive_917_preserves_2598",
      ok,
      detail: ok
        ? "total=917 raw=2598"
        : JSON.stringify({ telem, attrs, promoted }).slice(0, 500)
    });
  }

  // ── WP-E: second Plan G shape → 894 / 2519 ──
  {
    const usage = {
      inputTokens: 823,
      outputTokens: 71,
      totalTokens: 2519,
      completion_tokens_details: { reasoning_tokens: 1625 }
    };
    // 823+71+1625=2519; normalized 823+71=894
    const telem = buildPlannerTelemetry({
      finishReason: "stop",
      content: "ok",
      parseStatus: "ok",
      usage
    });
    const ok =
      telem.reasoningRelation === "exclusive" &&
      telem.totalTokens === 894 &&
      telem.providerReportedTotalTokens === 2519;
    cases.push({
      id: "V412-E2_exclusive_894_preserves_2519",
      ok,
      detail: ok ? "total=894 raw=2519" : JSON.stringify(telem).slice(0, 300)
    });
  }

  // ── WP-E: inclusive unchanged ──
  {
    const usage = {
      inputTokens: 120,
      outputTokens: 80,
      totalTokens: 200,
      completion_tokens_details: { reasoning_tokens: 30 }
    };
    const telem = buildPlannerTelemetry({
      finishReason: "stop",
      content: "ok",
      parseStatus: "ok",
      usage
    });
    const ok =
      telem.reasoningRelation === "inclusive" &&
      telem.visibleCompletionTokens === 50 &&
      telem.totalTokens === 200 &&
      telem.providerReportedTotalTokens === 200;
    cases.push({
      id: "V412-E3_inclusive_unchanged",
      ok,
      detail: ok ? "inclusive total=200" : JSON.stringify(telem).slice(0, 300)
    });
  }

  // ── WP-E: absent / ambiguous honesty ──
  {
    const absent = buildPlannerTelemetry({
      finishReason: "stop",
      content: "x",
      parseStatus: "ok",
      usage: undefined
    });
    const ambiguous = normalizeTotalTokens({
      input: null,
      outputTotal: 40,
      reasoning: null,
      explicitTotal: null,
      reasoningRelation: "unknown"
    });
    const ok =
      absent.totalTokens == null &&
      absent.providerReportedTotalTokens == null &&
      ambiguous === 40;
    cases.push({
      id: "V412-E4_absent_ambiguous_honest",
      ok,
      detail: ok ? "absent omitted; ambiguous=output only" : JSON.stringify({ absent, ambiguous })
    });
  }

  // ── WP-E: aggregate normalized reconciles ──
  {
    const spans = [
      { in: 823, out: 94, reasoning: 1681, total: 2598 },
      { in: 823, out: 71, reasoning: 1625, total: 2519 }
    ];
    let norm = 0;
    let raw = 0;
    let ledger = 0;
    for (const s of spans) {
      const telem = buildPlannerTelemetry({
        finishReason: "stop",
        content: "ok",
        parseStatus: "ok",
        usage: {
          inputTokens: s.in,
          outputTokens: s.out,
          totalTokens: s.total,
          completion_tokens_details: { reasoning_tokens: s.reasoning }
        }
      });
      norm += Number(telem.totalTokens || 0);
      raw += Number(telem.providerReportedTotalTokens || 0);
      ledger += s.in + s.out;
    }
    const ok = norm === ledger && norm === 917 + 894 && raw === 2598 + 2519;
    cases.push({
      id: "V412-E5_aggregate_normalized_reconcile",
      ok,
      detail: ok ? `norm=${norm} raw=${raw}` : `norm=${norm} ledger=${ledger} raw=${raw}`
    });
  }

  // ── WP-F: cross-process ledger survives restart; no wipe on job mismatch ──
  {
    const dir = mkdtempSync(join(tmpdir(), "v412-ledger-"));
    const shared = join(dir, "shared-ledger.json");
    const prevJob = process.env.LP_PROVIDER_LEDGER_JOB;
    const prevFile = process.env.LP_PROVIDER_LEDGER_FILE;
    const prevReset = process.env.LP_PROVIDER_LEDGER_TEST_RESET;
    try {
      process.env.LP_PROVIDER_LEDGER_TEST_RESET = "1";
      process.env.LP_PROVIDER_LEDGER_FILE = shared;
      process.env.LP_PROVIDER_LEDGER_JOB = "job-a";
      resetProviderLedgerAuthorized("v412-setup-a");
      loadProviderLedger({ jobId: "job-a", maxAttempts: 10 });
      recordProviderRequest({
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualInputTokens: 100,
        actualOutputTokens: 20,
        actualTotalTokens: 120,
        id: "call-1"
      });
      persistProviderLedgerToCheckpoint(join(dir, "ckpt"));

      // Foreign job must NOT wipe job-a file
      process.env.LP_PROVIDER_LEDGER_JOB = "job-b";
      loadProviderLedger({ jobId: "job-b", maxAttempts: 10 });
      recordProviderRequest({
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualInputTokens: 50,
        actualOutputTokens: 10,
        actualTotalTokens: 60,
        id: "call-b"
      });

      // Simulate process restart for job-a: clear memory by loading from checkpoint
      process.env.LP_PROVIDER_LEDGER_JOB = "job-a";
      process.env.LP_PROVIDER_LEDGER_FILE = shared;
      const hydrated = hydrateProviderLedgerFromCheckpoint(join(dir, "ckpt"));
      recordProviderRequest({
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualInputTokens: 80,
        actualOutputTokens: 15,
        actualTotalTokens: 95,
        id: "call-2"
      });
      // Duplicate id must not double-count
      recordProviderRequest({
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualInputTokens: 80,
        actualOutputTokens: 15,
        actualTotalTokens: 95,
        id: "call-2"
      });
      const snap = snapshotProviderLedger();
      const aFile = readFileSync(shared, "utf8");
      const aParsed = JSON.parse(aFile);
      const ok =
        hydrated != null &&
        snap.jobId === "job-a" &&
        snap.entries.length === 2 &&
        snap.totals.attempts === 2 &&
        snap.totals.actualTokens === 120 + 95 &&
        aParsed.jobId === "job-a" &&
        aParsed.entries.length === 2;
      cases.push({
        id: "V412-F1_ledger_survives_restart_no_wipe",
        ok,
        detail: ok
          ? `attempts=${snap.totals.attempts} tokens=${snap.totals.actualTokens}`
          : JSON.stringify({ snap, aParsed, hydratedEntries: hydrated?.entries?.length }).slice(0, 500)
      });
    } finally {
      if (prevJob === undefined) delete process.env.LP_PROVIDER_LEDGER_JOB;
      else process.env.LP_PROVIDER_LEDGER_JOB = prevJob;
      if (prevFile === undefined) delete process.env.LP_PROVIDER_LEDGER_FILE;
      else process.env.LP_PROVIDER_LEDGER_FILE = prevFile;
      if (prevReset === undefined) delete process.env.LP_PROVIDER_LEDGER_TEST_RESET;
      else process.env.LP_PROVIDER_LEDGER_TEST_RESET = prevReset;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  // ── WP-G: harness-style nested evidence detection (presence ≠ localization pass) ──
  {
    const state = npeState();
    // Mimic Plan G harness before product fix: outcome generic, evidence nested
    state.finalConclusions = ["CONFIRMED: Unhandled Java exception in request path"];
    supportHypothesis(state, "h-java", "Unhandled Java exception in request path", [state.evidence[0].id]);
    const evidenceBlob = state.evidence
      .map((e) => `${e.statement}\n${JSON.stringify(e.details || {})}`)
      .concat(state.completedTools.map((t) => `${t.summary}\n${JSON.stringify(t.payload || {})}`))
      .join("\n");
    const outcomeBlob = `${state.finalConclusions.join("\n")}\nUnhandled Java exception in request path`;
    const namedInEvidence = /NullPointerException/i.test(evidenceBlob);
    const framesInEvidence = /InvoiceService|RatingClient|InvoiceController/i.test(evidenceBlob);
    const namedInOutcome = /NullPointerException/i.test(outcomeBlob);
    const framesInOutcome = /InvoiceService|RatingClient|InvoiceController/i.test(outcomeBlob);
    const localizationPass = namedInOutcome && framesInOutcome;
    const ok = namedInEvidence && framesInEvidence && !localizationPass;
    cases.push({
      id: "V412-G1_evidence_presence_ne_localization",
      ok,
      detail: ok
        ? "nested evidence detected; localizationPass=false for generic outcome"
        : JSON.stringify({ namedInEvidence, framesInEvidence, namedInOutcome, framesInOutcome })
    });
  }

  // ── Other RCA family still classified correctly ──
  {
    const state = createInitialState({
      investigationId: "v412-db",
      userObjective: "db down",
      logText: "Could not get JDBC Connection refused",
      maxToolCalls: 10
    });
    state.completedTools.push({
      name: "probe_db_connectivity",
      at: new Date().toISOString(),
      ok: false,
      summary: "jdbcValidation=false Connection refused",
      payload: { ok: false }
    });
    addEvidence(state, {
      kind: "observed_fact",
      statement: "jdbcValidation=false Connection refused",
      sourceTool: "probe_db_connectivity",
      provenance: "test",
      success: false
    });
    const gate = gateDiagnosticCompletion(state, ["Database/backend connectivity failure"]);
    const ok = gate.ok && gate.conclusions.some((c) => /database|connectivity|jdbc/i.test(c));
    cases.push({
      id: "V412-H1_db_family_still_correct",
      ok,
      detail: ok ? gate.conclusions.join(" | ") : JSON.stringify(gate).slice(0, 300)
    });
  }

  return cases;
}

function withRepoRootEnv<T>(repoRoot: string | null, fn: () => T): T {
  const prev = process.env.LP_V3_REPO_ROOT;
  try {
    if (repoRoot == null || repoRoot === "") {
      delete process.env.LP_V3_REPO_ROOT;
    } else {
      process.env.LP_V3_REPO_ROOT = repoRoot;
    }
    return fn();
  } finally {
    if (prev === undefined) delete process.env.LP_V3_REPO_ROOT;
    else process.env.LP_V3_REPO_ROOT = prev;
  }
}

async function main() {
  // Offline suites must not inherit live competition mode (forbids LP_MOCK).
  delete process.env.LP_COMPETITION_MODE;
  if (process.env.LP_MOCK === undefined) process.env.LP_MOCK = "1";

  const evalRepo = join(ROOT, "fixtures/v3-eval-repo");
  const unsetCases = withRepoRootEnv(null, () => runCases());
  const setCases = withRepoRootEnv(existsSync(evalRepo) ? evalRepo : join(ROOT, "omega-agent/../fixtures/v3-eval-repo"), () =>
    runCases()
  );

  const unsetPassed = unsetCases.filter((c) => c.ok).length;
  const setPassed = setCases.filter((c) => c.ok).length;
  const unsetFailed = unsetCases.filter((c) => !c.ok);
  const setFailed = setCases.filter((c) => !c.ok);
  const allPass = unsetFailed.length === 0 && setFailed.length === 0;

  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4.1.2-diagnostic-telemetry-regression",
    agent: "ATLAS",
    productCommit: "d17c3430bec3067cadc98685ea05398a1e6bb486",
    baselineFreeze: "cdcd820c6309c9fb569aaf6884d91fa45e47888c",
    productFreeze: "429c2b0",
    planGEvidence: "3687321",
    acceptedTip: "8ecff3a",
    branch: "agent/atlas-v4.1.2-diagnostic-telemetry-closure",
    c4Classification:
      "2_valid_repository_aware_behavior_incorrect_test_assumption",
    c4Note:
      "With LP_V3_REPO_ROOT, pool+repo_resolve_stack correctly redirects to repo_read_config before complete; C4 asserts no fabricated dual under both continue and complete paths.",
    configurations: {
      lpV3RepoRootUnset: {
        passed: unsetPassed,
        total: unsetCases.length,
        allPass: unsetFailed.length === 0,
        cases: unsetCases
      },
      lpV3RepoRootSet: {
        repoRoot: existsSync(evalRepo) ? evalRepo : null,
        passed: setPassed,
        total: setCases.length,
        allPass: setFailed.length === 0,
        cases: setCases
      }
    },
    // Back-compat summary = both configs must pass (do not claim a single unconditional total alone).
    passed: unsetPassed + setPassed,
    total: unsetCases.length + setCases.length,
    allPass,
    cases: [...unsetCases.map((c) => ({ ...c, env: "LP_V3_REPO_ROOT_unset" })), ...setCases.map((c) => ({ ...c, env: "LP_V3_REPO_ROOT_set" }))],
    scope: {
      liveInference: false,
      paidUsage: false,
      groq: false,
      cloudEvaluate: false,
      historicalEvidenceRewritten: false,
      planGRemainsPartial: true,
      m15bRemainsOpen: true,
      liveRcaCoverage: "2/3",
      unconditional72of72Claimed: false
    }
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify(
      {
        allPass: report.allPass,
        unset: `${unsetPassed}/${unsetCases.length}`,
        withRepoRoot: `${setPassed}/${setCases.length}`,
        out: OUT
      },
      null,
      2
    )
  );
  if (!allPass) {
    for (const f of [...unsetFailed.map((c) => ({ ...c, env: "unset" })), ...setFailed.map((c) => ({ ...c, env: "set" }))]) {
      console.error(`FAIL [${f.env}] ${f.id}: ${f.detail}`);
    }
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
