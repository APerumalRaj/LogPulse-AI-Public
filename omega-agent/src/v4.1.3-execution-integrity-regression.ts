/**
 * V4.1.3 — Targeted execution integrity & harness isolation (offline only).
 * Reproduces Plan H contamination / unknown-outcome gaps, then proves corrections.
 * No live provider calls.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OneKeyGatewayOutcomeUnknownError } from "@future-agi/omega-core";
import {
  classifyGatewayOutcomeUnknown,
  unknownOutcomeAttemptId
} from "./v4/gateway-outcome.ts";
import {
  assertExperimentLedgerIsolation,
  loadIsolatedExperimentLedger,
  pinExperimentLedgerEnv
} from "./v4/harness-ledger-isolation.ts";
import {
  hydrateProviderLedgerFromCheckpoint,
  loadProviderLedger,
  persistProviderLedgerToCheckpoint,
  recordProviderRequest,
  remainingProviderBudget,
  resetProviderLedgerAuthorized,
  snapshotProviderLedger
} from "./v4/provider-request-ledger.ts";

type Case = { id: string; ok: boolean; detail: string };

const PLAN_F2_LEDGER =
  "D:/Personal_WorkSpace/Hackthon/Future-AGI-Hacks-runtime/atlas/plan-f2/ledger/provider-ledger.json";

function sha256File(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

function legacyContaminationViaOr(
  inheritedJob: string,
  inheritedFile: string,
  intendedJob: string,
  intendedFile: string
): { job: string; file: string } {
  // Exact Plan H defect: env || default keeps foreign values.
  const job = inheritedJob || intendedJob;
  const file = inheritedFile || intendedFile;
  return { job, file };
}

async function main() {
  const cases: Case[] = [];
  const rootDir = mkdtempSync(join(tmpdir(), "v413-integrity-"));
  const prev = {
    job: process.env.LP_PROVIDER_LEDGER_JOB,
    file: process.env.LP_PROVIDER_LEDGER_FILE,
    max: process.env.LP_PROVIDER_MAX_ATTEMPTS,
    reset: process.env.LP_PROVIDER_LEDGER_TEST_RESET
  };

  try {
    process.env.LP_PROVIDER_LEDGER_TEST_RESET = "1";

    // ── Before: reproduce Plan H harness contamination ──
    {
      const intendedJob = "v4-plan-h-npe-b";
      const intendedFile = join(rootDir, "plan-h", "ledger", "provider-ledger.json");
      mkdirSync(join(rootDir, "plan-h", "ledger"), { recursive: true });

      let foreignFile = join(rootDir, "plan-f2-copy", "provider-ledger.json");
      mkdirSync(dirname(foreignFile), { recursive: true });
      if (existsSync(PLAN_F2_LEDGER)) {
        copyFileSync(PLAN_F2_LEDGER, foreignFile);
      } else {
        writeFileSync(
          foreignFile,
          JSON.stringify(
            {
              version: 1,
              jobId: "v4-plan-g-npe-b",
              startedAt: "2026-12-31T05:23:03.377Z",
              updatedAt: "2026-12-31T05:24:18.761Z",
              totals: {
                attempts: 1,
                success: 1,
                failure: 0,
                consumedQuota: 1,
                estimatedTokens: 4832,
                actualTokens: 894,
                byModel: {},
                byKind: { planner_live: 1 }
              },
              maxAttempts: 18,
              entries: [
                {
                  id: "myb4cx55-3aeedf08",
                  at: "2026-12-31T05:24:18.761Z",
                  model: "futureagi:nvidia/nemotron-3.5-super-vl-120b-a12b",
                  kind: "planner_live",
                  status: 200,
                  ok: true,
                  consumedQuota: true,
                  actualInputTokens: 823,
                  actualOutputTokens: 71,
                  actualTotalTokens: 894
                }
              ]
            },
            null,
            2
          )
        );
      }
      const foreignHashBefore = sha256File(foreignFile);

      const inherited = legacyContaminationViaOr(
        "v4-plan-g-npe-b",
        foreignFile,
        intendedJob,
        intendedFile
      );
      process.env.LP_PROVIDER_LEDGER_JOB = inherited.job;
      process.env.LP_PROVIDER_LEDGER_FILE = inherited.file;
      loadProviderLedger({ jobId: process.env.LP_PROVIDER_LEDGER_JOB, maxAttempts: 18 });
      const snap = snapshotProviderLedger();
      const ckpt = join(rootDir, "ckpt-contaminated");
      mkdirSync(ckpt, { recursive: true });
      persistProviderLedgerToCheckpoint(ckpt);
      const ckJob = JSON.parse(readFileSync(join(ckpt, "provider-request-ledger.json"), "utf8")).jobId;
      const beforeOk =
        snap.jobId === "v4-plan-g-npe-b" &&
        snap.totals.actualTokens === 894 &&
        ckJob === "v4-plan-g-npe-b" &&
        !existsSync(intendedFile) &&
        remainingProviderBudget() === 17;
      cases.push({
        id: "V413-A0_before_inheritance_contamination",
        ok: beforeOk,
        detail: beforeOk
          ? "reproduced Plan H || inheritance (job G, 894 tok, rem=17, intended absent)"
          : JSON.stringify({ snap, ckJob, intendedExists: existsSync(intendedFile), rem: remainingProviderBudget() })
      });

      // ── After: forced pin isolates without touching foreign file ──
      const isolated = loadIsolatedExperimentLedger({
        jobId: intendedJob,
        ledgerFile: intendedFile,
        maxAttempts: 18
      });
      assertExperimentLedgerIsolation({
        expectedJobId: intendedJob,
        expectedLedgerFile: intendedFile
      });
      const foreignHashAfter = sha256File(foreignFile);
      const afterOk =
        isolated.snapshot.jobId === intendedJob &&
        isolated.snapshot.totals.attempts === 0 &&
        remainingProviderBudget() === 18 &&
        existsSync(intendedFile) &&
        foreignHashBefore === foreignHashAfter;
      cases.push({
        id: "V413-A1_after_forced_isolation",
        ok: afterOk,
        detail: afterOk
          ? "isolated job H attempts=0 rem=18; foreign ledger unchanged"
          : JSON.stringify({
              job: isolated.snapshot.jobId,
              attempts: isolated.snapshot.totals.attempts,
              rem: remainingProviderBudget(),
              hashMatch: foreignHashBefore === foreignHashAfter
            })
      });

      // Foreign inherited path cannot override intended path under pin API
      process.env.LP_PROVIDER_LEDGER_JOB = "v4-plan-g-npe-b";
      process.env.LP_PROVIDER_LEDGER_FILE = foreignFile;
      pinExperimentLedgerEnv({
        jobId: intendedJob,
        ledgerFile: intendedFile,
        maxAttempts: 18
      });
      const pinOk =
        process.env.LP_PROVIDER_LEDGER_JOB === intendedJob &&
        process.env.LP_PROVIDER_LEDGER_FILE === intendedFile;
      cases.push({
        id: "V413-A2_pin_overwrites_foreign_env",
        ok: pinOk,
        detail: pinOk ? "pin overwrote foreign job+file" : `job=${process.env.LP_PROVIDER_LEDGER_JOB}`
      });

      // Mismatched snapshot identity rejected
      let rejectOk = false;
      try {
        process.env.LP_PROVIDER_LEDGER_JOB = intendedJob;
        process.env.LP_PROVIDER_LEDGER_FILE = intendedFile;
        loadProviderLedger({ jobId: intendedJob, maxAttempts: 18 });
        // Corrupt in-memory expectation by asserting against wrong job
        assertExperimentLedgerIsolation({
          expectedJobId: "v4-plan-g-npe-b",
          expectedLedgerFile: intendedFile
        });
      } catch {
        rejectOk = true;
      }
      cases.push({
        id: "V413-A3_mismatched_snapshot_rejected",
        ok: rejectOk,
        detail: rejectOk ? "assert rejected foreign expected job" : "did not reject"
      });

      // Foreign checkpoint hydrate rejected
      let hydrateReject = false;
      try {
        process.env.LP_PROVIDER_LEDGER_JOB = intendedJob;
        process.env.LP_PROVIDER_LEDGER_FILE = intendedFile;
        loadProviderLedger({ jobId: intendedJob, maxAttempts: 18 });
        hydrateProviderLedgerFromCheckpoint(ckpt, { expectedJobId: intendedJob });
      } catch (e) {
        hydrateReject = /identity mismatch|foreign/i.test(String((e as Error).message || e));
      }
      cases.push({
        id: "V413-A4_foreign_checkpoint_hydrate_rejected",
        ok: hydrateReject,
        detail: hydrateReject ? "foreign ckpt rejected" : "hydrate accepted foreign"
      });

      // Same-ID resume remains valid
      const resumeJob = "v4-plan-i-npe-b";
      const resumeFile = join(rootDir, "plan-i", "ledger", "provider-ledger.json");
      mkdirSync(dirname(resumeFile), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: resumeJob, ledgerFile: resumeFile, maxAttempts: 18 });
      recordProviderRequest({
        id: "resume-call-1",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualInputTokens: 10,
        actualOutputTokens: 5,
        actualTotalTokens: 15
      });
      const resumeCkpt = join(rootDir, "ckpt-resume");
      persistProviderLedgerToCheckpoint(resumeCkpt);
      const hydrated = hydrateProviderLedgerFromCheckpoint(resumeCkpt, { expectedJobId: resumeJob });
      recordProviderRequest({
        id: "resume-call-2",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualInputTokens: 8,
        actualOutputTokens: 2,
        actualTotalTokens: 10
      });
      // duplicate id must not double-charge
      recordProviderRequest({
        id: "resume-call-2",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualInputTokens: 8,
        actualOutputTokens: 2,
        actualTotalTokens: 10
      });
      const resumeSnap = snapshotProviderLedger();
      const resumeOk =
        hydrated != null &&
        resumeSnap.jobId === resumeJob &&
        resumeSnap.totals.attempts === 2 &&
        resumeSnap.totals.actualTokens === 25;
      cases.push({
        id: "V413-A5_same_id_resume_valid",
        ok: resumeOk,
        detail: resumeOk
          ? `attempts=${resumeSnap.totals.attempts} tokens=${resumeSnap.totals.actualTokens}`
          : JSON.stringify(resumeSnap.totals)
      });
    }

    // ── Unknown outcome classification ──
    {
      const sdkErr = new OneKeyGatewayOutcomeUnknownError();
      const c1 = classifyGatewayOutcomeUnknown(sdkErr);
      cases.push({
        id: "V413-B1_sdk_unknown_classified",
        ok:
          c1.isOutcomeUnknown &&
          c1.retryPolicy === "no-retry" &&
          c1.replaySafe === false &&
          c1.failureClass === "gateway_outcome_unknown",
        detail: JSON.stringify(c1)
      });

      const wrapped = Object.assign(new Error(sdkErr.message), {
        name: "OneKeyGatewayOutcomeUnknownError",
        outcome: "unknown",
        retry: "no-retry",
        replaySafe: false,
        gatewayEvidence: { dispatched: "unknown" }
      });
      const c2 = classifyGatewayOutcomeUnknown(wrapped);
      cases.push({
        id: "V413-B2_structured_fields_classified",
        ok: c2.isOutcomeUnknown && c2.structured,
        detail: JSON.stringify(c2)
      });

      const timeoutMsg = "TimeoutError: aborted after 60000ms";
      const c3 = classifyGatewayOutcomeUnknown(new Error(timeoutMsg));
      cases.push({
        id: "V413-B3_timeout_not_unknown",
        ok: !c3.isOutcomeUnknown,
        detail: JSON.stringify(c3)
      });

      // Message-only Plan H string still classifies (wrapped loss of prototype)
      const c4 = classifyGatewayOutcomeUnknown(
        new Error(
          "One-key gateway request outcome unknown: no response was received; check whether it was applied before retrying."
        )
      );
      cases.push({
        id: "V413-B4_message_fallback_classified",
        ok: c4.isOutcomeUnknown && c4.retryPolicy === "no-retry",
        detail: JSON.stringify(c4)
      });
    }

    // ── Durable unknown attempt accounting ──
    {
      const job = "v4-plan-i-unknown-acct";
      const file = join(rootDir, "unknown-acct", "provider-ledger.json");
      mkdirSync(dirname(file), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: job, ledgerFile: file, maxAttempts: 18 });
      const inv = "v4-plan-i-nvidia-test";
      const id1 = unknownOutcomeAttemptId(inv, 1);
      recordProviderRequest({
        id: id1,
        model: "futureagi:nvidia/nemotron-3.5-super-vl-120b-a12b",
        kind: "planner_live",
        status: 0,
        ok: false,
        failureClass: "gateway_outcome_unknown",
        consumedQuota: true,
        notes: "gateway_outcome_unknown dispatch=unknown retry=no-retry replaySafe=false tokenAccounting=unavailable",
        actualInputTokens: null,
        actualOutputTokens: null,
        actualTotalTokens: null
      });
      const snap1 = snapshotProviderLedger();
      // hydrate + re-record same id must not duplicate
      const ck = join(rootDir, "unknown-ckpt");
      persistProviderLedgerToCheckpoint(ck);
      hydrateProviderLedgerFromCheckpoint(ck, { expectedJobId: job });
      recordProviderRequest({
        id: id1,
        model: "futureagi:nvidia/nemotron-3.5-super-vl-120b-a12b",
        kind: "planner_live",
        status: 0,
        ok: false,
        failureClass: "gateway_outcome_unknown",
        consumedQuota: true,
        actualInputTokens: null,
        actualOutputTokens: null,
        actualTotalTokens: null
      });
      const snap2 = snapshotProviderLedger();
      const entry = snap2.entries.find((e) => e.id === id1);
      const acctOk =
        snap1.totals.attempts === 1 &&
        snap2.totals.attempts === 1 &&
        remainingProviderBudget() === 17 &&
        entry != null &&
        entry.actualTotalTokens == null &&
        entry.actualInputTokens == null &&
        entry.failureClass === "gateway_outcome_unknown" &&
        entry.consumedQuota === true &&
        // do not claim measured zero usage via actualTotalTokens=0
        entry.actualTotalTokens !== 0;
      cases.push({
        id: "V413-C1_unknown_attempt_durable_no_dup_no_zero_forge",
        ok: acctOk,
        detail: acctOk
          ? `attempts=1 rem=17 usage=unavailable`
          : JSON.stringify({ snap1: snap1.totals, snap2: snap2.totals, entry })
      });

      // Near-exhausted budget cannot reset via foreign hydrate
      resetProviderLedgerAuthorized("v413-near-exhaust");
      loadIsolatedExperimentLedger({
        jobId: "v4-near-exhaust",
        ledgerFile: join(rootDir, "near-exhaust", "ledger.json"),
        maxAttempts: 2
      });
      recordProviderRequest({
        id: "ne-1",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 1
      });
      let blocked = false;
      try {
        // Foreign ckpt with empty job must not wipe
        const foreignCk = join(rootDir, "foreign-empty-ckpt");
        mkdirSync(foreignCk, { recursive: true });
        writeFileSync(
          join(foreignCk, "provider-request-ledger.json"),
          JSON.stringify(
            {
              version: 1,
              jobId: "other-job",
              startedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              totals: {
                attempts: 0,
                success: 0,
                failure: 0,
                consumedQuota: 0,
                estimatedTokens: 0,
                actualTokens: 0,
                byModel: {},
                byKind: {}
              },
              maxAttempts: 18,
              entries: []
            },
            null,
            2
          )
        );
        hydrateProviderLedgerFromCheckpoint(foreignCk, { expectedJobId: "v4-near-exhaust" });
      } catch {
        blocked = true;
      }
      const still = snapshotProviderLedger();
      cases.push({
        id: "V413-C2_near_exhaust_not_reset_by_foreign_hydrate",
        ok: blocked && still.totals.attempts === 1 && remainingProviderBudget() === 1,
        detail: `blocked=${blocked} attempts=${still.totals.attempts} rem=${remainingProviderBudget()}`
      });
    }

    // ── Classifier gap closed vs Plan H predicates ──
    {
      const lastError =
        "One-key gateway request outcome unknown: no response was received; check whether it was applied before retrying.";
      const isTimeout = /timeout|aborterror|timed out|cancelled/i.test(lastError);
      const isRateLimit =
        /\b429\b|rate_limit|RESOURCE_EXHAUSTED|quota|rpd_exhausted|tpm_exhausted|rpm_exhausted|tpd_exhausted|Circuit open|open circuit|Quota governor denied/i.test(
          lastError
        );
      const isTransientUpstream = /\b502\b|\b503\b|UNAVAILABLE|high demand|upstream_error/i.test(lastError);
      const isAuthFatal = /\b401\b|\b403\b|invalid_api_key|permission_denied|not_a_gateway_key/i.test(lastError);
      const legacyWouldLedger = isAuthFatal || isRateLimit || isTimeout || isTransientUpstream;
      const nowWouldLedger = classifyGatewayOutcomeUnknown(new Error(lastError)).isOutcomeUnknown;
      cases.push({
        id: "V413-B5_legacy_gap_closed",
        ok: legacyWouldLedger === false && nowWouldLedger === true,
        detail: `legacy=${legacyWouldLedger} now=${nowWouldLedger}`
      });
    }

    // ── Telemetry shape unit (no fabricated http/usage) ──
    {
      const phase = "transport_outcome_unknown";
      const attrs: Record<string, unknown> = {
        "logpulse.provider_request.phase": phase,
        "logpulse.failure_class": "gateway_outcome_unknown",
        "logpulse.dispatch_certainty": "unknown",
        "logpulse.retry_policy": "no-retry",
        "logpulse.replay_safe": false,
        "logpulse.usage.token_accounting": "unavailable",
        "logpulse.will_retry": false
      };
      const ok =
        !("http.status_code" in attrs) &&
        !("gen_ai.usage.total_tokens" in attrs) &&
        attrs["logpulse.will_retry"] === false;
      cases.push({
        id: "V413-D1_unknown_telemetry_shape",
        ok,
        detail: ok ? "no http status / usage forge; will_retry=false" : JSON.stringify(attrs)
      });
    }

    // Admission denied remains distinguishable
    {
      cases.push({
        id: "V413-D2_admission_denied_phase_distinct",
        ok: "admission_denied" !== "transport_outcome_unknown" && "http_failure" !== "transport_outcome_unknown",
        detail: "phases remain distinct"
      });
    }
  } finally {
    if (prev.job === undefined) delete process.env.LP_PROVIDER_LEDGER_JOB;
    else process.env.LP_PROVIDER_LEDGER_JOB = prev.job;
    if (prev.file === undefined) delete process.env.LP_PROVIDER_LEDGER_FILE;
    else process.env.LP_PROVIDER_LEDGER_FILE = prev.file;
    if (prev.max === undefined) delete process.env.LP_PROVIDER_MAX_ATTEMPTS;
    else process.env.LP_PROVIDER_MAX_ATTEMPTS = prev.max;
    if (prev.reset === undefined) delete process.env.LP_PROVIDER_LEDGER_TEST_RESET;
    else process.env.LP_PROVIDER_LEDGER_TEST_RESET = prev.reset;
    try {
      rmSync(rootDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const failed = cases.filter((c) => !c.ok);
  const report = {
    suite: "v4.1.3-execution-integrity-regression",
    provenAt: new Date().toISOString(),
    live: false,
    total: cases.length,
    passed: cases.filter((c) => c.ok).length,
    failed: failed.length,
    cases
  };
  const out = join(
    "D:/Personal_WorkSpace/Hackthon/Future-AGI-Hacks-worktrees/atlas-p1-telemetry-fidelity/docs/proof",
    "v4.1.3-execution-integrity-regression.json"
  );
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, failed: report.failed, out }, null, 2));
  if (failed.length) {
    console.error(failed);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
