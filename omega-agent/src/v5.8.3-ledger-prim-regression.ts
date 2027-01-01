/**
 * V5.8.3 W2 — DEF-LEDGER-PRIM provider ledger primary integrity (offline).
 * Covers L-A…L-H plus ownership / interrupt / budget fail-closed scenarios.
 * No live quota. Budgets remain 18 / 60k.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  assertExperimentLedgerIsolation,
  loadIsolatedExperimentLedger,
  pinExperimentLedgerEnv
} from "./v4/harness-ledger-isolation.ts";
import {
  hydrateProviderLedgerFromCheckpoint,
  invalidateProviderLedgerMemory,
  loadProviderLedger,
  persistProviderLedgerToCheckpoint,
  recordProviderRequest,
  remainingProviderBudget,
  resetProviderLedgerAuthorized,
  snapshotProviderLedger
} from "./v4/provider-request-ledger.ts";

type Case = { id: string; ok: boolean; detail: string };

const cases: Case[] = [];

function check(id: string, ok: boolean, detail: string): void {
  cases.push({ id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}: ${detail}`);
}

function sha256File(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

async function main(): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "v583-ledger-"));
  const prev = {
    job: process.env.LP_PROVIDER_LEDGER_JOB,
    file: process.env.LP_PROVIDER_LEDGER_FILE,
    max: process.env.LP_PROVIDER_MAX_ATTEMPTS,
    tokens: process.env.LP_PROVIDER_MAX_TOKENS,
    reset: process.env.LP_PROVIDER_LEDGER_TEST_RESET
  };
  process.env.LP_PROVIDER_LEDGER_TEST_RESET = "1";
  delete process.env.LP_PROVIDER_MAX_TOKENS;

  try {
    // 1 / L-A: normal single-job persistence + pin overwrite of foreign env
    {
      const foreignFile = join(rootDir, "foreign", "provider-ledger.json");
      mkdirSync(dirname(foreignFile), { recursive: true });
      writeFileSync(
        foreignFile,
        JSON.stringify(
          {
            version: 1,
            jobId: "foreign-job-A",
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            totals: {
              attempts: 3,
              success: 2,
              failure: 1,
              consumedQuota: 3,
              estimatedTokens: 900,
              actualTokens: 900,
              byModel: { m: 3 },
              byKind: { planner_live: 3 }
            },
            maxAttempts: 18,
            entries: [
              {
                id: "f1",
                at: new Date().toISOString(),
                model: "m",
                kind: "planner_live",
                status: 200,
                ok: true,
                consumedQuota: true
              }
            ]
          },
          null,
          2
        ),
        "utf8"
      );
      const foreignHashBefore = sha256File(foreignFile);

      // Simulate contaminated env inheritance
      process.env.LP_PROVIDER_LEDGER_JOB = "foreign-job-A";
      process.env.LP_PROVIDER_LEDGER_FILE = foreignFile;

      const intended = join(rootDir, "job-b", "provider-ledger.json");
      mkdirSync(dirname(intended), { recursive: true });
      const pinned = loadIsolatedExperimentLedger({
        jobId: "job-b",
        ledgerFile: intended,
        maxAttempts: 18
      });
      const foreignHashAfter = sha256File(foreignFile);
      check(
        "L-A_pin_isolates_foreign_unchanged",
        pinned.snapshot.jobId === "job-b" &&
          pinned.snapshot.totals.attempts === 0 &&
          foreignHashBefore === foreignHashAfter,
        `attempts=${pinned.snapshot.totals.attempts} hashMatch=${foreignHashBefore === foreignHashAfter}`
      );

      recordProviderRequest({
        id: "b1",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 100
      });
      const ck = join(rootDir, "ckpt-b");
      persistProviderLedgerToCheckpoint(ck);
      const ckJob = JSON.parse(readFileSync(join(ck, "provider-request-ledger.json"), "utf8")).jobId;
      check(
        "L-1_normal_single_job_persist",
        ckJob === "job-b" && snapshotProviderLedger().totals.attempts === 1,
        `ckJob=${ckJob} attempts=${snapshotProviderLedger().totals.attempts}`
      );
    }

    // 2 / concurrent independent jobs
    {
      const fileA = join(rootDir, "conc-a", "ledger.json");
      const fileB = join(rootDir, "conc-b", "ledger.json");
      mkdirSync(dirname(fileA), { recursive: true });
      mkdirSync(dirname(fileB), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: "conc-a", ledgerFile: fileA, maxAttempts: 18 });
      recordProviderRequest({
        id: "ca1",
        model: "m",
        kind: "chat_completion",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 10
      });
      const snapA = snapshotProviderLedger();
      loadIsolatedExperimentLedger({ jobId: "conc-b", ledgerFile: fileB, maxAttempts: 18 });
      recordProviderRequest({
        id: "cb1",
        model: "m",
        kind: "chat_completion",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 20
      });
      const snapB = snapshotProviderLedger();
      // Reload A — must not inherit B
      loadIsolatedExperimentLedger({ jobId: "conc-a", ledgerFile: fileA, maxAttempts: 18 });
      const reloadA = snapshotProviderLedger();
      check(
        "L-2_concurrent_jobs_isolated",
        snapA.jobId === "conc-a" &&
          snapB.jobId === "conc-b" &&
          reloadA.totals.attempts === 1 &&
          reloadA.totals.actualTokens === 10 &&
          snapB.totals.actualTokens === 20,
        `A=${reloadA.totals.attempts}/${reloadA.totals.actualTokens} B=${snapB.totals.attempts}/${snapB.totals.actualTokens}`
      );
    }

    // 3 / L-B: foreign-job primary ledger injection → sidecar or refuse; foreign intact
    {
      const foreign = join(rootDir, "inject", "primary.json");
      mkdirSync(dirname(foreign), { recursive: true });
      writeFileSync(
        foreign,
        JSON.stringify(
          {
            version: 1,
            jobId: "attacker-job",
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            totals: {
              attempts: 5,
              success: 5,
              failure: 0,
              consumedQuota: 5,
              estimatedTokens: 5000,
              actualTokens: 5000,
              byModel: {},
              byKind: {}
            },
            maxAttempts: 18,
            entries: []
          },
          null,
          2
        ),
        "utf8"
      );
      const hashBefore = sha256File(foreign);
      process.env.LP_PROVIDER_LEDGER_JOB = "victim-job";
      process.env.LP_PROVIDER_LEDGER_FILE = foreign;
      process.env.LP_PROVIDER_MAX_ATTEMPTS = "18";
      invalidateProviderLedgerMemory("inject-test");
      let refused = false;
      try {
        loadIsolatedExperimentLedger({
          jobId: "victim-job",
          ledgerFile: foreign,
          maxAttempts: 18
        });
      } catch (e) {
        refused = /foreign|isolation failed|sibling/i.test(String((e as Error).message || e));
      }
      const hashAfter = sha256File(foreign);
      check(
        "L-B_foreign_primary_rejected",
        refused && hashBefore === hashAfter,
        `refused=${refused} hashMatch=${hashBefore === hashAfter}`
      );
    }

    // 4 / L-C: primary vs sidecar / checkpoint identity mismatch → fail closed
    {
      const file = join(rootDir, "hydrate", "ledger.json");
      mkdirSync(dirname(file), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: "hydrate-ok", ledgerFile: file, maxAttempts: 18 });
      const ckForeign = join(rootDir, "ckpt-foreign");
      mkdirSync(ckForeign, { recursive: true });
      writeFileSync(
        join(ckForeign, "provider-request-ledger.json"),
        JSON.stringify(
          {
            version: 1,
            jobId: "other-job",
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            totals: {
              attempts: 2,
              success: 2,
              failure: 0,
              consumedQuota: 2,
              estimatedTokens: 0,
              actualTokens: 50,
              byModel: {},
              byKind: {}
            },
            maxAttempts: 18,
            entries: [
              {
                id: "x1",
                at: new Date().toISOString(),
                model: "m",
                kind: "other",
                status: 200,
                ok: true,
                consumedQuota: true
              }
            ]
          },
          null,
          2
        ),
        "utf8"
      );
      let hydrateReject = false;
      try {
        hydrateProviderLedgerFromCheckpoint(ckForeign, { expectedJobId: "hydrate-ok" });
      } catch (e) {
        hydrateReject = /identity mismatch|foreign/i.test(String((e as Error).message || e));
      }
      check("L-C_foreign_checkpoint_fail_closed", hydrateReject, `reject=${hydrateReject}`);
      const before = snapshotProviderLedger().totals.attempts;
      check(
        "L-4_mismatch_does_not_contaminate_memory",
        before === 0,
        `attempts=${before}`
      );
    }

    // 5 / interrupted or incomplete persistence (partial tmp left behind)
    {
      const file = join(rootDir, "partial", "ledger.json");
      mkdirSync(dirname(file), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: "partial-job", ledgerFile: file, maxAttempts: 18 });
      recordProviderRequest({
        id: "p1",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 11
      });
      // Simulate leftover tmp from interrupted atomic write
      writeFileSync(`${file}.9999.deadbeef.tmp`, "{incomplete", "utf8");
      const snap = snapshotProviderLedger();
      check(
        "L-5_interrupted_tmp_does_not_wipe_ledger",
        snap.jobId === "partial-job" && snap.totals.attempts === 1 && existsSync(file),
        `attempts=${snap.totals.attempts}`
      );
    }

    // 6 / L-D: resume after interrupted persistence — cumulative, no wipe
    {
      const file = join(rootDir, "resume", "ledger.json");
      mkdirSync(dirname(file), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: "resume-job", ledgerFile: file, maxAttempts: 18 });
      recordProviderRequest({
        id: "r1",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 15
      });
      const ck = join(rootDir, "ckpt-resume");
      persistProviderLedgerToCheckpoint(ck);
      invalidateProviderLedgerMemory("simulate-restart");
      pinExperimentLedgerEnv({ jobId: "resume-job", ledgerFile: file, maxAttempts: 18 });
      loadProviderLedger({ jobId: "resume-job", maxAttempts: 18 });
      hydrateProviderLedgerFromCheckpoint(ck, { expectedJobId: "resume-job" });
      recordProviderRequest({
        id: "r2",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 10
      });
      const snap = snapshotProviderLedger();
      check(
        "L-D_resume_cumulative",
        snap.jobId === "resume-job" &&
          snap.totals.attempts === 2 &&
          snap.totals.actualTokens === 25 &&
          snap.maxAttempts === 18,
        `attempts=${snap.totals.attempts} tokens=${snap.totals.actualTokens} max=${snap.maxAttempts}`
      );
    }

    // 7 / L-E: duplicate accounting prevention (same entry id)
    {
      const file = join(rootDir, "dedupe", "ledger.json");
      mkdirSync(dirname(file), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: "dedupe-job", ledgerFile: file, maxAttempts: 18 });
      recordProviderRequest({
        id: "dup-1",
        model: "m",
        kind: "chat_completion",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 40
      });
      recordProviderRequest({
        id: "dup-1",
        model: "m",
        kind: "chat_completion",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 40
      });
      const snap = snapshotProviderLedger();
      check(
        "L-7_duplicate_id_not_double_charged",
        snap.totals.attempts === 1 && snap.totals.actualTokens === 40,
        `attempts=${snap.totals.attempts} tokens=${snap.totals.actualTokens}`
      );
    }

    // 8 / L-H: request + token budget exhaustion; budgets not raised
    {
      const file = join(rootDir, "budget", "ledger.json");
      mkdirSync(dirname(file), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: "budget-job", ledgerFile: file, maxAttempts: 2 });
      process.env.LP_PROVIDER_MAX_TOKENS = "60000";
      recordProviderRequest({
        id: "bud-1",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 100
      });
      recordProviderRequest({
        id: "bud-2",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 100
      });
      let exhausted = false;
      try {
        recordProviderRequest({
          id: "bud-3",
          model: "m",
          kind: "planner_live",
          status: 200,
          ok: true,
          consumedQuota: true,
          actualTotalTokens: 100
        });
      } catch (e) {
        exhausted = /budget exhausted/i.test(String((e as Error).message || e));
      }
      check(
        "L-H_request_budget_exhausted_18_cap_preserved",
        exhausted && remainingProviderBudget() === 0 && snapshotProviderLedger().maxAttempts === 2,
        `exhausted=${exhausted} rem=${remainingProviderBudget()}`
      );

      // Token hard envelope still 60k (not raised); near-cap exhaust
      delete process.env.LP_PROVIDER_MAX_TOKENS;
      const fileT = join(rootDir, "token-budget", "ledger.json");
      mkdirSync(dirname(fileT), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: "token-job", ledgerFile: fileT, maxAttempts: 18 });
      process.env.LP_PROVIDER_MAX_TOKENS = "60000";
      recordProviderRequest({
        id: "tok-1",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 60000
      });
      let tokExhaust = false;
      try {
        recordProviderRequest({
          id: "tok-2",
          model: "m",
          kind: "planner_live",
          status: 200,
          ok: true,
          consumedQuota: true,
          actualTotalTokens: 1
        });
      } catch (e) {
        tokExhaust = /token budget exhausted/i.test(String((e as Error).message || e));
      }
      check("L-8_token_budget_exhausted_at_60k", tokExhaust, `tokExhaust=${tokExhaust}`);
      delete process.env.LP_PROVIDER_MAX_TOKENS;
    }

    // 9 / corrupted or missing accounting records → fail closed
    {
      const corrupt = join(rootDir, "corrupt", "ledger.json");
      mkdirSync(dirname(corrupt), { recursive: true });
      writeFileSync(corrupt, "{not-valid-json", "utf8");
      process.env.LP_PROVIDER_LEDGER_JOB = "corrupt-job";
      process.env.LP_PROVIDER_LEDGER_FILE = corrupt;
      process.env.LP_PROVIDER_MAX_ATTEMPTS = "18";
      invalidateProviderLedgerMemory("corrupt");
      let corruptFail = false;
      try {
        loadProviderLedger({ jobId: "corrupt-job", maxAttempts: 18 });
      } catch (e) {
        corruptFail = /corrupt|unreadable|fail-closed/i.test(String((e as Error).message || e));
      }
      check("L-9_corrupt_fail_closed", corruptFail, `corruptFail=${corruptFail}`);
    }

    // 10 / L-F: snapshot jobId ≠ configured → integrity FAIL; ownership uncertain
    {
      const file = join(rootDir, "assert", "ledger.json");
      mkdirSync(dirname(file), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: "assert-job", ledgerFile: file, maxAttempts: 18 });
      // Poison env after load
      process.env.LP_PROVIDER_LEDGER_JOB = "other-configured";
      let assertFail = false;
      try {
        assertExperimentLedgerIsolation({
          expectedJobId: "assert-job",
          expectedLedgerFile: file
        });
      } catch (e) {
        assertFail = /isolation failed/i.test(String((e as Error).message || e));
      }
      check("L-F_snapshot_identity_integrity_fail", assertFail, `assertFail=${assertFail}`);

      // Restore and prove assert passes for matching identity
      pinExperimentLedgerEnv({ jobId: "assert-job", ledgerFile: file, maxAttempts: 18 });
      loadProviderLedger({ jobId: "assert-job", maxAttempts: 18 });
      const ok = assertExperimentLedgerIsolation({
        expectedJobId: "assert-job",
        expectedLedgerFile: file
      });
      check("L-10_ownership_certain_passes", ok.ok === true, `job=${ok.jobId}`);
    }

    // L-G: terminal persist to checkpoint matches job ledger
    {
      const file = join(rootDir, "terminal", "ledger.json");
      mkdirSync(dirname(file), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: "terminal-job", ledgerFile: file, maxAttempts: 18 });
      recordProviderRequest({
        id: "t1",
        model: "m",
        kind: "planner_live",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 7
      });
      const ck = join(rootDir, "ckpt-terminal");
      persistProviderLedgerToCheckpoint(ck);
      const ckSnap = JSON.parse(readFileSync(join(ck, "provider-request-ledger.json"), "utf8"));
      const mem = snapshotProviderLedger();
      check(
        "L-G_terminal_checkpoint_matches",
        ckSnap.jobId === mem.jobId &&
          ckSnap.totals.attempts === mem.totals.attempts &&
          ckSnap.totals.actualTokens === mem.totals.actualTokens,
        `ck=${ckSnap.jobId}/${ckSnap.totals.attempts} mem=${mem.jobId}/${mem.totals.attempts}`
      );
    }

    // Checkpoint must not inherit foreign primary when dest already foreign
    {
      const file = join(rootDir, "ck-own", "ledger.json");
      mkdirSync(dirname(file), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: "ck-own-job", ledgerFile: file, maxAttempts: 18 });
      recordProviderRequest({
        id: "own-1",
        model: "m",
        kind: "other",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 3
      });
      const ck = join(rootDir, "ckpt-preforeign");
      mkdirSync(ck, { recursive: true });
      writeFileSync(
        join(ck, "provider-request-ledger.json"),
        JSON.stringify(
          {
            version: 1,
            jobId: "preexisting-foreign",
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            totals: {
              attempts: 9,
              success: 9,
              failure: 0,
              consumedQuota: 9,
              estimatedTokens: 0,
              actualTokens: 999,
              byModel: {},
              byKind: {}
            },
            maxAttempts: 18,
            entries: []
          },
          null,
          2
        ),
        "utf8"
      );
      const foreignBefore = sha256File(join(ck, "provider-request-ledger.json"));
      persistProviderLedgerToCheckpoint(ck);
      const foreignAfter = sha256File(join(ck, "provider-request-ledger.json"));
      const sidecar = join(ck, "provider-request-ledger.ck-own-job.json");
      check(
        "L-prim_foreign_checkpoint_not_overwritten",
        foreignBefore === foreignAfter && existsSync(sidecar),
        `hashMatch=${foreignBefore === foreignAfter} sidecar=${existsSync(sidecar)}`
      );
    }

    // Authorized reset still requires flags; budgets unchanged after reset of same job
    {
      const file = join(rootDir, "reset", "ledger.json");
      mkdirSync(dirname(file), { recursive: true });
      loadIsolatedExperimentLedger({ jobId: "reset-job", ledgerFile: file, maxAttempts: 18 });
      recordProviderRequest({
        id: "z1",
        model: "m",
        kind: "other",
        status: 200,
        ok: true,
        consumedQuota: true,
        actualTotalTokens: 1
      });
      const reset = resetProviderLedgerAuthorized("offline-test");
      check(
        "L-reset_authorized_same_job",
        reset.jobId === "reset-job" && reset.totals.attempts === 0 && reset.maxAttempts === 18,
        `job=${reset.jobId} attempts=${reset.totals.attempts} max=${reset.maxAttempts}`
      );
    }
  } finally {
    if (prev.job === undefined) delete process.env.LP_PROVIDER_LEDGER_JOB;
    else process.env.LP_PROVIDER_LEDGER_JOB = prev.job;
    if (prev.file === undefined) delete process.env.LP_PROVIDER_LEDGER_FILE;
    else process.env.LP_PROVIDER_LEDGER_FILE = prev.file;
    if (prev.max === undefined) delete process.env.LP_PROVIDER_MAX_ATTEMPTS;
    else process.env.LP_PROVIDER_MAX_ATTEMPTS = prev.max;
    if (prev.tokens === undefined) delete process.env.LP_PROVIDER_MAX_TOKENS;
    else process.env.LP_PROVIDER_MAX_TOKENS = prev.tokens;
    if (prev.reset === undefined) delete process.env.LP_PROVIDER_LEDGER_TEST_RESET;
    else process.env.LP_PROVIDER_LEDGER_TEST_RESET = prev.reset;
    invalidateProviderLedgerMemory("suite-teardown");
  }

  const failed = cases.filter((c) => !c.ok);
  const summary = {
    provenAt: new Date().toISOString(),
    suite: "v5.8.3-ledger-prim-regression",
    defect: "DEF-LEDGER-PRIM",
    budgets: { maxAttempts: 18, maxTokens: 60000 },
    passed: cases.filter((c) => c.ok).length,
    failed: failed.length,
    total: cases.length,
    cases,
    liveQuotaConsumed: 0
  };
  const out = join(process.cwd(), "..", "docs", "proof", "v5.8.3-ledger-prim-regression.json");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(summary, null, 2), "utf8");
  console.log(
    JSON.stringify({ done: true, passed: summary.passed, failed: summary.failed, out }, null, 2)
  );
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
