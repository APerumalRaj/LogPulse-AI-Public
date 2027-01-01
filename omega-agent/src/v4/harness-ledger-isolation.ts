/**
 * Live-harness ledger environment isolation.
 * Always overwrite experiment job ID and ledger path — never inherit via `env || default`.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  getProviderLedger,
  invalidateProviderLedgerMemory,
  ledgerPath,
  loadProviderLedger,
  snapshotProviderLedger,
  type ProviderRequestLedger
} from "./provider-request-ledger.ts";

export type PinExperimentLedgerOpts = {
  jobId: string;
  ledgerFile: string;
  maxAttempts: number;
};

export type LedgerIsolationAssertOpts = {
  expectedJobId: string;
  expectedLedgerFile: string;
  /** When resuming, checkpoint job must equal expectedJobId. */
  checkpointLedgerPath?: string | null;
  /** Reject non-empty foreign job snapshots (default true). */
  rejectForeignSnapshot?: boolean;
};

export type LedgerIsolationResult = {
  ok: true;
  jobId: string;
  ledgerFile: string;
  resolvedPath: string;
  snapshot: ProviderRequestLedger;
  foreignFileUnchangedProof?: { path: string; sha256?: string; jobId?: string };
};

/**
 * Force experiment-specific ledger env. Inherited LP_PROVIDER_* values are overwritten.
 */
export function pinExperimentLedgerEnv(opts: PinExperimentLedgerOpts): {
  jobId: string;
  ledgerFile: string;
  maxAttempts: number;
} {
  const jobId = String(opts.jobId || "").trim();
  const ledgerFile = resolve(String(opts.ledgerFile || "").trim());
  if (!jobId) throw new Error("pinExperimentLedgerEnv: jobId required");
  if (!ledgerFile) throw new Error("pinExperimentLedgerEnv: ledgerFile required");
  if (!(opts.maxAttempts > 0)) throw new Error("pinExperimentLedgerEnv: maxAttempts must be > 0");

  // Always overwrite — never `env || default` inheritance of foreign job/file.
  process.env.LP_PROVIDER_LEDGER_JOB = jobId;
  process.env.LP_PROVIDER_LEDGER_FILE = ledgerFile;
  process.env.LP_PROVIDER_MAX_ATTEMPTS = String(opts.maxAttempts);
  // Drop stale in-process foreign accounting before the next load.
  invalidateProviderLedgerMemory(`pin:${jobId}`);
  return { jobId, ledgerFile, maxAttempts: opts.maxAttempts };
}

function readJobIdIfPresent(file: string): string | null {
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { jobId?: string };
    return parsed?.jobId ? String(parsed.jobId) : null;
  } catch {
    return null;
  }
}

/**
 * Load ledger under pinned env and fail closed if identity does not match the experiment.
 * Does not wipe or rewrite a foreign ledger file that happens to sit at another path.
 */
export function loadIsolatedExperimentLedger(opts: PinExperimentLedgerOpts): LedgerIsolationResult {
  const pinned = pinExperimentLedgerEnv(opts);
  const ledger = loadProviderLedger({ jobId: pinned.jobId, maxAttempts: pinned.maxAttempts });
  const resolved = resolve(ledgerPath());
  const expected = resolve(pinned.ledgerFile);

  if (ledger.jobId !== pinned.jobId) {
    throw new Error(
      `Ledger isolation failed: loaded jobId=${ledger.jobId} expected=${pinned.jobId} path=${resolved}`
    );
  }

  // Intended path must be the active path (or a same-job sibling only if intended file held a foreign job — fail closed instead).
  if (resolved !== expected) {
    const intendedJob = readJobIdIfPresent(expected);
    if (intendedJob && intendedJob !== pinned.jobId) {
      throw new Error(
        `Ledger isolation failed: intended file ${expected} belongs to foreign job ${intendedJob}; refusing to adopt sibling ${resolved}`
      );
    }
    // Empty intended path should have been created at expected; sibling redirect means contamination risk.
    throw new Error(
      `Ledger isolation failed: resolved path ${resolved} !== intended ${expected}`
    );
  }

  return {
    ok: true,
    jobId: pinned.jobId,
    ledgerFile: pinned.ledgerFile,
    resolvedPath: resolved,
    snapshot: snapshotProviderLedger()
  };
}

/**
 * Validate in-memory / checkpoint identity before live generation.
 * Legitimate same-job resume: checkpoint jobId === expectedJobId.
 */
export function assertExperimentLedgerIsolation(opts: LedgerIsolationAssertOpts): LedgerIsolationResult {
  const expectedJobId = String(opts.expectedJobId || "").trim();
  const expectedLedgerFile = resolve(String(opts.expectedLedgerFile || "").trim());
  if (!expectedJobId) throw new Error("assertExperimentLedgerIsolation: expectedJobId required");

  const envJob = process.env.LP_PROVIDER_LEDGER_JOB;
  const envFile = process.env.LP_PROVIDER_LEDGER_FILE
    ? resolve(process.env.LP_PROVIDER_LEDGER_FILE)
    : "";
  if (envJob !== expectedJobId) {
    throw new Error(
      `Ledger isolation failed: env LP_PROVIDER_LEDGER_JOB=${envJob} expected=${expectedJobId}`
    );
  }
  if (envFile !== expectedLedgerFile) {
    throw new Error(
      `Ledger isolation failed: env LP_PROVIDER_LEDGER_FILE=${envFile} expected=${expectedLedgerFile}`
    );
  }

  const snap = getProviderLedger();
  if (opts.rejectForeignSnapshot !== false && snap.jobId !== expectedJobId) {
    throw new Error(
      `Ledger isolation failed: snapshot jobId=${snap.jobId} expected=${expectedJobId}`
    );
  }

  const resolved = resolve(ledgerPath());
  if (resolved !== expectedLedgerFile) {
    throw new Error(
      `Ledger isolation failed: active ledger path ${resolved} expected ${expectedLedgerFile}`
    );
  }

  if (opts.checkpointLedgerPath) {
    const ckJob = readJobIdIfPresent(opts.checkpointLedgerPath);
    if (ckJob && ckJob !== expectedJobId) {
      throw new Error(
        `Ledger isolation failed: checkpoint jobId=${ckJob} expected=${expectedJobId} (foreign checkpoint rejected)`
      );
    }
  }

  return {
    ok: true,
    jobId: expectedJobId,
    ledgerFile: expectedLedgerFile,
    resolvedPath: resolved,
    snapshot: snapshotProviderLedger()
  };
}
