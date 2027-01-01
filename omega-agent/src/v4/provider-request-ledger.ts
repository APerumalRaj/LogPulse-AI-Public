/**
 * Cumulative provider request accounting across probes, retries, failures, and resumed jobs.
 * Totals do not reset unless an explicit authorized reset is requested.
 * Concurrent writers: exclusive lock file + reload-merge before each append.
 */
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  unlinkSync,
  openSync,
  closeSync,
  writeSync,
  renameSync
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export type ProviderRequestKind =
  | "availability_probe"
  | "chat_completion"
  | "catalogue_list"
  | "retry"
  | "circuit_short_circuit"
  | "planner_live"
  | "other";

export type ProviderRequestEntry = {
  id: string;
  at: string;
  model: string;
  kind: ProviderRequestKind;
  status: number;
  ok: boolean;
  failureClass?: string | null;
  notes?: string;
  consumedQuota: boolean;
  /** Estimated prompt tokens reserved before send. */
  estimatedInputTokens?: number | null;
  /** Reserved completion tokens before send. */
  reservedOutputTokens?: number | null;
  /** Provider-reported usage when present. */
  actualInputTokens?: number | null;
  actualOutputTokens?: number | null;
  actualTotalTokens?: number | null;
  latencyMs?: number | null;
  retryClassification?: string | null;
  providerId?: string | null;
  rateLimitMeta?: {
    retryAfterMs?: number | null;
    headers?: Record<string, string>;
    errorBodySlice?: string | null;
    inferredCooldownPolicy?: string | null;
    confirmedFailureClass?: string | null;
  } | null;
};

export type ProviderRequestLedger = {
  version: 1;
  jobId: string;
  startedAt: string;
  updatedAt: string;
  totals: {
    attempts: number;
    success: number;
    failure: number;
    consumedQuota: number;
    estimatedTokens: number;
    actualTokens: number;
    byModel: Record<string, number>;
    byKind: Record<string, number>;
  };
  /** Soft budget — never auto-increases; attempts cannot under-count below persisted totals. */
  maxAttempts: number | null;
  entries: ProviderRequestEntry[];
};

function sanitizeJobId(jobId: string): string {
  return String(jobId || "default").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "default";
}

function ledgerRoot(): string {
  return (
    process.env.LP_CHECKPOINT_DIR ||
    process.env.OMEGA_HOME ||
    join(process.cwd(), ".omega")
  );
}

/** Job-scoped path — never share one file across unrelated jobs. */
function defaultPathForJob(jobId: string): string {
  if (process.env.LP_PROVIDER_LEDGER_FILE) {
    const explicit = process.env.LP_PROVIDER_LEDGER_FILE;
    // If explicit file exists for a different job, redirect to a sibling rather than wiping.
    if (existsSync(explicit)) {
      try {
        const parsed = JSON.parse(readFileSync(explicit, "utf8")) as ProviderRequestLedger;
        if (parsed?.jobId && parsed.jobId !== jobId) {
          return join(dirname(explicit), `provider-request-ledger.${sanitizeJobId(jobId)}.json`);
        }
      } catch {
        /* use explicit */
      }
    }
    return explicit;
  }
  return join(ledgerRoot(), `provider-request-ledger.${sanitizeJobId(jobId)}.json`);
}

function legacyUnscopedPath(): string {
  return join(ledgerRoot(), "provider-request-ledger.json");
}

function defaultPath(): string {
  const jobId = process.env.LP_PROVIDER_LEDGER_JOB || memory?.jobId || "default";
  return defaultPathForJob(jobId);
}

function emptyLedger(jobId: string, maxAttempts: number | null): ProviderRequestLedger {
  const now = new Date().toISOString();
  return {
    version: 1,
    jobId,
    startedAt: now,
    updatedAt: now,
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
    maxAttempts,
    entries: []
  };
}

function recomputeTotals(ledger: ProviderRequestLedger): void {
  const totals = {
    attempts: 0,
    success: 0,
    failure: 0,
    consumedQuota: 0,
    estimatedTokens: 0,
    actualTokens: 0,
    byModel: {} as Record<string, number>,
    byKind: {} as Record<string, number>
  };
  for (const e of ledger.entries) {
    totals.attempts += 1;
    if (e.ok) totals.success += 1;
    else totals.failure += 1;
    if (e.consumedQuota) totals.consumedQuota += 1;
    totals.estimatedTokens +=
      (Number(e.estimatedInputTokens) || 0) + (Number(e.reservedOutputTokens) || 0);
    const actual =
      e.actualTotalTokens != null
        ? Number(e.actualTotalTokens) || 0
        : (Number(e.actualInputTokens) || 0) + (Number(e.actualOutputTokens) || 0);
    totals.actualTokens += actual;
    totals.byModel[e.model] = (totals.byModel[e.model] || 0) + 1;
    totals.byKind[e.kind] = (totals.byKind[e.kind] || 0) + 1;
  }
  ledger.totals = totals;
}

function mergeByEntryId(base: ProviderRequestLedger, incoming: ProviderRequestLedger): ProviderRequestLedger {
  const map = new Map<string, ProviderRequestEntry>();
  for (const e of base.entries) map.set(e.id, e);
  for (const e of incoming.entries) map.set(e.id, e);
  const merged: ProviderRequestLedger = {
    ...base,
    jobId: base.jobId || incoming.jobId,
    startedAt: base.startedAt <= incoming.startedAt ? base.startedAt : incoming.startedAt,
    maxAttempts: base.maxAttempts ?? incoming.maxAttempts,
    entries: [...map.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
  };
  recomputeTotals(merged);
  return merged;
}

let memory: ProviderRequestLedger | null = null;
let pathCache: string | null = null;

export function ledgerPath(): string {
  return pathCache || defaultPath();
}

function readLedgerFile(file: string): ProviderRequestLedger | null {
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as ProviderRequestLedger;
    if (parsed?.version === 1 && parsed.totals && Array.isArray(parsed.entries)) {
      // Backfill ids for legacy entries
      parsed.entries = parsed.entries.map((e, i) =>
        e.id ? e : { ...e, id: `legacy-${i}-${e.at || i}` }
      );
      recomputeTotals(parsed);
      return parsed;
    }
  } catch {
    /* corrupt */
  }
  return null;
}

function withLedgerLock<T>(file: string, fn: () => T): T {
  const lockPath = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true });
  const started = Date.now();
  let fd: number | null = null;
  while (Date.now() - started < 5_000) {
    try {
      fd = openSync(lockPath, "wx");
      writeSync(fd, `${process.pid}:${Date.now()}`);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      // Stale lock recovery (>30s)
      try {
        const age = Date.now() - Number(String(readFileSync(lockPath, "utf8")).split(":")[1] || 0);
        if (age > 30_000) unlinkSync(lockPath);
      } catch {
        /* retry */
      }
      const waitUntil = Date.now() + 15;
      while (Date.now() < waitUntil) {
        /* brief spin while lock held elsewhere */
      }
    }
  }
  if (fd == null) throw new Error(`Could not acquire provider ledger lock: ${lockPath}`);
  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
    try {
      unlinkSync(lockPath);
    } catch {
      /* ignore */
    }
  }
}

function atomicWriteJson(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, JSON.stringify(data, null, 2));
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Drop in-process ledger memory when switching jobs/paths so foreign accounting
 * cannot silently remain authoritative across harness pins.
 */
export function invalidateProviderLedgerMemory(_reason?: string): void {
  memory = null;
  pathCache = null;
}

export function loadProviderLedger(opts?: { jobId?: string; maxAttempts?: number | null }): ProviderRequestLedger {
  const jobId = opts?.jobId || process.env.LP_PROVIDER_LEDGER_JOB || "default";
  const maxAttempts =
    opts?.maxAttempts ??
    (process.env.LP_PROVIDER_MAX_ATTEMPTS ? Number(process.env.LP_PROVIDER_MAX_ATTEMPTS) : null);
  // DEF-LEDGER-PRIM: never keep foreign in-process memory across job switches.
  if (memory && memory.jobId !== jobId) {
    invalidateProviderLedgerMemory(`job-switch:${memory.jobId}->${jobId}`);
  }
  const file = defaultPathForJob(jobId);
  pathCache = file;

  return withLedgerLock(file, () => {
    let parsed = readLedgerFile(file);
    // Migrate legacy unscoped file when it belongs to this job (do not wipe foreign jobs).
    if (!parsed) {
      const legacy = legacyUnscopedPath();
      if (legacy !== file && existsSync(legacy)) {
        const leg = readLedgerFile(legacy);
        if (leg && leg.jobId === jobId) {
          parsed = leg;
          atomicWriteJson(file, parsed);
        }
      }
    }
    if (parsed && parsed.jobId === jobId) {
      memory = parsed;
      if (maxAttempts != null) memory.maxAttempts = maxAttempts;
      return memory;
    }
    // CRITICAL: never overwrite a non-empty foreign/corrupt ledger with an empty one.
    if (parsed && parsed.jobId !== jobId) {
      const sibling = join(dirname(file), `provider-request-ledger.${sanitizeJobId(jobId)}.json`);
      pathCache = sibling;
      const sib = readLedgerFile(sibling);
      if (sib && sib.jobId === jobId) {
        memory = sib;
        if (maxAttempts != null) memory.maxAttempts = maxAttempts;
        return memory;
      }
      memory = emptyLedger(jobId, maxAttempts);
      atomicWriteJson(sibling, memory);
      return memory;
    }
    // Corrupt / unreadable existing primary: fail closed (do not forge empty as authoritative).
    if (!parsed && existsSync(file)) {
      throw new Error(
        `Provider ledger corrupt or unreadable at ${file}; refusing empty replacement (fail-closed ownership)`
      );
    }
    memory = emptyLedger(jobId, maxAttempts);
    if (!existsSync(file)) {
      atomicWriteJson(file, memory);
    }
    return memory;
  });
}

/** Persist a durable ledger snapshot beside the investigation checkpoint. */
export function persistProviderLedgerToCheckpoint(checkpointDir: string): void {
  if (!memory || !checkpointDir) return;
  try {
    mkdirSync(checkpointDir, { recursive: true });
    const dest = join(checkpointDir, "provider-request-ledger.json");
    const expectedJob = process.env.LP_PROVIDER_LEDGER_JOB || memory.jobId;
    // DEF-LEDGER-PRIM: never stamp foreign in-memory job as this checkpoint's primary.
    if (memory.jobId !== expectedJob) {
      const sibling = join(checkpointDir, `provider-request-ledger.${sanitizeJobId(memory.jobId)}.json`);
      atomicWriteJson(sibling, memory);
      return;
    }
    if (existsSync(dest)) {
      const existing = readLedgerFile(dest);
      if (existing && existing.jobId && existing.jobId !== memory.jobId) {
        // Do not overwrite foreign primary — sidecar for current job only.
        const sibling = join(checkpointDir, `provider-request-ledger.${sanitizeJobId(memory.jobId)}.json`);
        atomicWriteJson(sibling, memory);
        return;
      }
    }
    atomicWriteJson(dest, memory);
  } catch {
    /* best-effort — never block investigation completion on ledger IO */
  }
}

/**
 * On resume after process restart: merge checkpoint ledger into the active job ledger
 * so consumed request/token budgets survive crash/restart without double-counting by id.
 *
 * Fail closed on foreign checkpoint identity: never merge another job's ledger into this job.
 * Same-job resume remains valid (snap.jobId === expected jobId).
 */
export function hydrateProviderLedgerFromCheckpoint(
  checkpointDir: string,
  opts?: { expectedJobId?: string; failClosedOnForeign?: boolean }
): ProviderRequestLedger | null {
  if (!checkpointDir) return null;
  const snapPath = join(checkpointDir, "provider-request-ledger.json");
  const snap = readLedgerFile(snapPath);
  if (!snap) return null;
  const jobId =
    opts?.expectedJobId ||
    process.env.LP_PROVIDER_LEDGER_JOB ||
    memory?.jobId ||
    snap.jobId ||
    "default";
  const failClosed = opts?.failClosedOnForeign !== false;
  if (snap.jobId && snap.jobId !== jobId) {
    if (failClosed) {
      throw new Error(
        `Checkpoint ledger identity mismatch: checkpointJob=${snap.jobId} expectedJob=${jobId} (foreign ledger rejected; not merged)`
      );
    }
    return null;
  }
  const maxAttempts =
    memory?.maxAttempts ??
    (process.env.LP_PROVIDER_MAX_ATTEMPTS ? Number(process.env.LP_PROVIDER_MAX_ATTEMPTS) : null);
  const file = defaultPathForJob(jobId);
  pathCache = file;
  return withLedgerLock(file, () => {
    const disk = readLedgerFile(file);
    const base = disk && disk.jobId === jobId ? disk : emptyLedger(jobId, maxAttempts);
    memory = mergeByEntryId(base, snap);
    if (maxAttempts != null) memory.maxAttempts = maxAttempts;
    memory.updatedAt = new Date().toISOString();
    atomicWriteJson(file, memory);
    return memory;
  });
}

export function getProviderLedger(): ProviderRequestLedger {
  return memory || loadProviderLedger();
}

export function persistProviderLedger(): void {
  if (!memory) return;
  const file = ledgerPath();
  const expectedJob = process.env.LP_PROVIDER_LEDGER_JOB || memory.jobId;
  if (memory.jobId !== expectedJob) {
    throw new Error(
      `Refuse persist: in-memory jobId=${memory.jobId} env=${expectedJob} (ownership uncertain; fail-closed)`
    );
  }
  withLedgerLock(file, () => {
    const disk = readLedgerFile(file);
    if (disk && disk.jobId && disk.jobId !== memory!.jobId) {
      throw new Error(
        `Refuse persist: disk jobId=${disk.jobId} memory=${memory!.jobId} (foreign primary; fail-closed)`
      );
    }
    if (disk) memory = mergeByEntryId(disk, memory!);
    memory!.updatedAt = new Date().toISOString();
    atomicWriteJson(file, memory);
  });
}

/**
 * Authorized reset only — requires owner live OK or explicit LP_PROVIDER_LEDGER_RESET=1
 * together with offline test harness flag LP_PROVIDER_LEDGER_TEST_RESET=1.
 */
export function resetProviderLedgerAuthorized(reason: string): ProviderRequestLedger {
  const owner = process.env.LP_V4_OWNER_LIVE_OK === "1";
  const testReset = process.env.LP_PROVIDER_LEDGER_TEST_RESET === "1";
  const explicit = process.env.LP_PROVIDER_LEDGER_RESET === "1";
  if (!((owner && explicit) || testReset)) {
    throw new Error(
      `Provider ledger reset refused (${reason}). Set LP_PROVIDER_LEDGER_TEST_RESET=1 for offline tests, or owner+LP_PROVIDER_LEDGER_RESET=1.`
    );
  }
  const file = ledgerPath();
  return withLedgerLock(file, () => {
    const jobId = process.env.LP_PROVIDER_LEDGER_JOB || memory?.jobId || "default";
    const maxAttempts = memory?.maxAttempts ?? null;
    memory = emptyLedger(jobId, maxAttempts);
    atomicWriteJson(file, memory);
    return memory;
  });
}

export function recordProviderRequest(entry: Omit<ProviderRequestEntry, "at" | "id"> & { at?: string; id?: string }): ProviderRequestLedger {
  const file = ledgerPath();
  const expectedJob = process.env.LP_PROVIDER_LEDGER_JOB || memory?.jobId || "default";
  return withLedgerLock(file, () => {
    const disk = readLedgerFile(file) || memory || emptyLedger(expectedJob, null);
    if (disk.jobId && disk.jobId !== expectedJob) {
      throw new Error(
        `Refuse record: ledger jobId=${disk.jobId} expected=${expectedJob} (foreign ownership; fail-closed)`
      );
    }
    memory = disk;
    if (memory.jobId !== expectedJob) {
      throw new Error(
        `Refuse record: in-memory jobId=${memory.jobId} expected=${expectedJob} (ownership uncertain; fail-closed)`
      );
    }
    if (memory.maxAttempts != null && memory.totals.attempts >= memory.maxAttempts) {
      throw new Error(
        `Provider request budget exhausted: attempts=${memory.totals.attempts} max=${memory.maxAttempts}`
      );
    }
    const maxTokens =
      process.env.LP_PROVIDER_MAX_TOKENS != null ? Number(process.env.LP_PROVIDER_MAX_TOKENS) : null;
    if (maxTokens != null && Number.isFinite(maxTokens) && maxTokens > 0) {
      const used =
        Number(memory.totals.actualTokens || 0) || Number(memory.totals.estimatedTokens || 0);
      if (used >= maxTokens) {
        throw new Error(
          `Provider token budget exhausted: tokens=${used} max=${maxTokens}`
        );
      }
    }
    const full: ProviderRequestEntry = {
      id: entry.id || `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
      at: entry.at || new Date().toISOString(),
      model: entry.model,
      kind: entry.kind,
      status: entry.status,
      ok: entry.ok,
      failureClass: entry.failureClass ?? null,
      notes: entry.notes,
      consumedQuota: entry.consumedQuota,
      estimatedInputTokens: entry.estimatedInputTokens ?? null,
      reservedOutputTokens: entry.reservedOutputTokens ?? null,
      actualInputTokens: entry.actualInputTokens ?? null,
      actualOutputTokens: entry.actualOutputTokens ?? null,
      actualTotalTokens: entry.actualTotalTokens ?? null,
      latencyMs: entry.latencyMs ?? null,
      retryClassification: entry.retryClassification ?? null,
      providerId: entry.providerId ?? null,
      rateLimitMeta: entry.rateLimitMeta ?? null
    };
    // Deduplicate identical id (retry after partial write)
    if (!memory.entries.some((e) => e.id === full.id)) {
      memory.entries.push(full);
      recomputeTotals(memory);
    }
    memory.updatedAt = new Date().toISOString();
    atomicWriteJson(file, memory);
    return memory;
  });
}

export function remainingProviderBudget(): number | null {
  const ledger = getProviderLedger();
  if (ledger.maxAttempts == null) return null;
  return Math.max(0, ledger.maxAttempts - ledger.totals.attempts);
}

export function snapshotProviderLedger(): ProviderRequestLedger {
  const ledger = getProviderLedger();
  return JSON.parse(JSON.stringify(ledger)) as ProviderRequestLedger;
}
