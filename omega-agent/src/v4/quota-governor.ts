/**
 * Shared quota governor — coordinates concurrent investigations against one
 * provider/account/model scope using rolling request + token windows.
 *
 * Single-flight live lock is an interim safeguard. Limitations:
 * - File lock is per shared filesystem path (same machine / shared RUNTIME_ROOT).
 * - Does not coordinate external clients or other hosts without a shared lock path.
 * - Not a distributed lease service; future multi-node deploy needs a stronger coordinator.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { estimateInputTokensFromText, resolveQuotaProfile, type QuotaProfile } from "./quota-profiles.ts";

/** Best-effort liveness probe (signal 0). False → treat as crash for takeover. */
export function isHolderProcessAlive(pid: number | undefined | null): boolean {
  if (pid == null || !Number.isFinite(pid) || pid <= 0) return true; // unknown → do not steal on pid alone
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export type QuotaScope = {
  account: string;
  provider: string;
  model: string;
};

export type QuotaEvent = {
  id: string;
  atMs: number;
  kind: "request" | "tokens";
  tokens: number;
  reservationId?: string;
};

export type QuotaReservation = {
  id: string;
  scopeKey: string;
  atMs: number;
  estimatedInputTokens: number;
  reservedOutputTokens: number;
  totalReserved: number;
};

export type AdmissionDecision = {
  admit: boolean;
  waitMs: number;
  reason: string;
  reservation: QuotaReservation | null;
  rolling: {
    requestsLastMinute: number;
    tokensLastMinute: number;
    requestsLastDay: number;
    tokensLastDay: number;
    outstandingReservedTokens: number;
  };
};

/** Persisted live single-flight lease (holder TTL + fence). */
export type LiveSingleFlightLease = {
  holder: string;
  sinceMs: number;
  /** Absolute expiry — successors must compare against this, never against their own ttlMs. */
  untilMs: number;
  /** Original lease duration granted at acquire/renew. */
  ttlMs: number;
  /** Fencing token; release/renew require matching holder (+ optional fence). */
  fence: string;
  /** Holder process id — dead pid allows crash takeover before untilMs. */
  pid?: number;
};

type GovernorState = {
  version: 1;
  updatedAt: string;
  events: QuotaEvent[];
  reservations: QuotaReservation[];
  singleFlight: LiveSingleFlightLease | null;
};

function scopeKey(scope: QuotaScope): string {
  return `${scope.account}::${scope.provider}::${scope.model}`.toLowerCase();
}

function governorRoot(): string {
  if (process.env.LP_QUOTA_GOVERNOR_DIR) return process.env.LP_QUOTA_GOVERNOR_DIR;
  const root =
    process.env.LP_CHECKPOINT_DIR ||
    process.env.OMEGA_HOME ||
    join(process.cwd(), ".omega");
  return join(root, "quota-governor");
}

function statePath(key: string): string {
  // Windows-safe: no colons or other reserved characters in filenames.
  const safe = key.replace(/[^a-z0-9._-]+/gi, "_");
  return join(governorRoot(), `${safe}.json`);
}

function lockDirPath(file: string): string {
  return `${file}.lockdir`;
}

function lockOwnerPath(lockDir: string): string {
  return join(lockDir, "owner");
}

/** Grace for mkdir→owner-write so peers never steal an in-flight lock. */
const FILE_LOCK_INCOMPLETE_GRACE_MS = 2_000;

/**
 * Cross-process mutual exclusion via atomic exclusive `mkdir` of a sibling `.lockdir`.
 *
 * `mkdir`/`CREATE_NEW` is a genuine cross-process coordination primitive on Windows and POSIX.
 * Never unlink/rmdir based on missing owner alone without a grace window (that races the holder
 * between mkdir and owner write — SF-T3b last-write-wins). Stale break uses dead-PID detection
 * and atomic `rename` CAS so only one waiter can claim the name. Incomplete lockdirs older than
 * the grace window are reclaimable so a crash cannot leave an unrecoverable lock.
 */
function casRemoveLockDir(lockDir: string): boolean {
  const trash = `${lockDir}.stale.${process.pid}.${randomBytes(3).toString("hex")}`;
  try {
    renameSync(lockDir, trash);
  } catch {
    return false;
  }
  try {
    rmSync(trash, { recursive: true, force: true });
  } catch {
    /* best-effort; name already free */
  }
  return true;
}

function tryBreakStaleFileLock(lockDir: string): boolean {
  let raw = "";
  try {
    raw = readFileSync(lockOwnerPath(lockDir), "utf8").trim();
  } catch {
    // Owner not written yet (or lockdir mid-create): reclaim only after mtime grace.
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(lockDir).mtimeMs;
    } catch {
      return false;
    }
    if (Date.now() - mtimeMs < FILE_LOCK_INCOMPLETE_GRACE_MS) return false;
    return casRemoveLockDir(lockDir);
  }

  if (!raw || !raw.includes(":")) {
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(lockDir).mtimeMs;
    } catch {
      return false;
    }
    if (Date.now() - mtimeMs < FILE_LOCK_INCOMPLETE_GRACE_MS) return false;
    return casRemoveLockDir(lockDir);
  }

  const [pidStr, tsStr] = raw.split(":");
  const pid = Number(pidStr);
  const ts = Number(tsStr);
  if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(ts) || ts <= 0) {
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(lockDir).mtimeMs;
    } catch {
      return false;
    }
    if (Date.now() - mtimeMs < FILE_LOCK_INCOMPLETE_GRACE_MS) return false;
    return casRemoveLockDir(lockDir);
  }

  // Live holder owns the critical section — never steal.
  if (isHolderProcessAlive(pid)) return false;

  // Dead holder: atomic rename removes the name; only one waiter wins the rename.
  return casRemoveLockDir(lockDir);
}

function withFileLock<T>(file: string, fn: () => T): T {
  mkdirSync(dirname(file), { recursive: true });
  const lockDir = lockDirPath(file);
  const started = Date.now();
  let held = false;
  while (Date.now() - started < 5_000) {
    try {
      mkdirSync(lockDir);
      writeFileSync(lockOwnerPath(lockDir), `${process.pid}:${Date.now()}`);
      held = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      tryBreakStaleFileLock(lockDir);
      const waitUntil = Date.now() + 15;
      while (Date.now() < waitUntil) {
        /* spin */
      }
    }
  }
  if (!held) throw new Error(`quota governor lock timeout: ${lockDir}`);
  try {
    return fn();
  } finally {
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {
      /* ignore — may already be renamed by dead-pid recovery after crash */
    }
  }
}

function emptyState(): GovernorState {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    events: [],
    reservations: [],
    singleFlight: null
  };
}

function readState(file: string): GovernorState {
  if (!existsSync(file)) return emptyState();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as GovernorState;
    if (parsed?.version === 1) return parsed;
  } catch {
    /* corrupt */
  }
  return emptyState();
}

function writeState(file: string, state: GovernorState): void {
  state.updatedAt = new Date().toISOString();
  const body = JSON.stringify(state, null, 2);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, body);
  // Windows cannot rename over an existing file; under withFileLock, unlink+rename is safe.
  try {
    if (existsSync(file)) unlinkSync(file);
  } catch {
    /* ignore */
  }
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, body);
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

function prune(state: GovernorState, now: number): void {
  const dayMs = 86_400_000;
  state.events = state.events.filter((e) => now - e.atMs <= dayMs);
  state.reservations = state.reservations.filter((r) => now - r.atMs <= 120_000);
}

function sumEvents(state: GovernorState, now: number, windowMs: number, kind: "request" | "tokens"): number {
  return state.events
    .filter((e) => e.kind === kind && now - e.atMs <= windowMs)
    .reduce((acc, e) => acc + (kind === "request" ? 1 : e.tokens), 0);
}

function outstandingReserved(state: GovernorState, now: number): number {
  return state.reservations
    .filter((r) => now - r.atMs <= 120_000)
    .reduce((acc, r) => acc + r.totalReserved, 0);
}

export function computeAdmission(
  state: GovernorState,
  profile: QuotaProfile,
  needTokens: number,
  now = Date.now()
): { admit: boolean; waitMs: number; reason: string; rolling: AdmissionDecision["rolling"] } {
  prune(state, now);
  const requestsLastMinute = sumEvents(state, now, 60_000, "request");
  const tokensLastMinute = sumEvents(state, now, 60_000, "tokens");
  const requestsLastDay = sumEvents(state, now, 86_400_000, "request");
  const tokensLastDay = sumEvents(state, now, 86_400_000, "tokens");
  const outstanding = outstandingReserved(state, now);
  const rolling = {
    requestsLastMinute,
    tokensLastMinute,
    requestsLastDay,
    tokensLastDay,
    outstandingReservedTokens: outstanding
  };

  if (requestsLastDay >= profile.rpd) {
    return { admit: false, waitMs: 3_600_000, reason: "rpd_soft_cap", rolling };
  }
  if (tokensLastDay + outstanding + needTokens > profile.tpd) {
    return { admit: false, waitMs: 3_600_000, reason: "tpd_soft_cap", rolling };
  }
  if (requestsLastMinute >= profile.rpm) {
    const oldest = state.events
      .filter((e) => e.kind === "request" && now - e.atMs <= 60_000)
      .sort((a, b) => a.atMs - b.atMs)[0];
    const waitMs = oldest ? Math.max(1_000, 60_000 - (now - oldest.atMs) + 250) : 60_000;
    return { admit: false, waitMs, reason: "rpm_window", rolling };
  }
  const projected = tokensLastMinute + outstanding + needTokens;
  if (projected > profile.tpmSoftBudget) {
    const tokenEvents = state.events
      .filter((e) => e.kind === "tokens" && now - e.atMs <= 60_000)
      .sort((a, b) => a.atMs - b.atMs);
    const oldest = tokenEvents[0];
    const waitMs = oldest ? Math.max(1_000, 60_000 - (now - oldest.atMs) + 250) : 60_000;
    return { admit: false, waitMs, reason: "tpm_soft_budget", rolling };
  }
  if (projected > profile.tpm) {
    return { admit: false, waitMs: 60_000, reason: "tpm_hard_cap", rolling };
  }
  return { admit: true, waitMs: 0, reason: "ok", rolling };
}

export function reserveQuotaCapacity(opts: {
  scope: QuotaScope;
  estimatedInputTokens: number;
  reservedOutputTokens?: number;
  profile?: QuotaProfile;
  now?: number;
}): AdmissionDecision {
  const profile = opts.profile || resolveQuotaProfile();
  const now = opts.now ?? Date.now();
  const key = scopeKey(opts.scope);
  const file = statePath(key);
  const need =
    Math.max(0, opts.estimatedInputTokens) +
    Math.max(0, opts.reservedOutputTokens ?? profile.defaultReservedOutputTokens);

  return withFileLock(file, () => {
    const state = readState(file);
    const decision = computeAdmission(state, profile, need, now);
    if (!decision.admit) {
      writeState(file, state);
      return {
        admit: false,
        waitMs: decision.waitMs,
        reason: decision.reason,
        reservation: null,
        rolling: decision.rolling
      };
    }
    const reservation: QuotaReservation = {
      id: `rsv-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      scopeKey: key,
      atMs: now,
      estimatedInputTokens: Math.max(0, opts.estimatedInputTokens),
      reservedOutputTokens: Math.max(0, opts.reservedOutputTokens ?? profile.defaultReservedOutputTokens),
      totalReserved: need
    };
    state.reservations.push(reservation);
    writeState(file, state);
    return {
      admit: true,
      waitMs: 0,
      reason: "reserved",
      reservation,
      rolling: decision.rolling
    };
  });
}

export function reconcileQuotaUsage(opts: {
  scope: QuotaScope;
  reservationId?: string | null;
  actualInputTokens?: number | null;
  actualOutputTokens?: number | null;
  actualTotalTokens?: number | null;
  countedRequest?: boolean;
  now?: number;
}): void {
  const now = opts.now ?? Date.now();
  const key = scopeKey(opts.scope);
  const file = statePath(key);
  withFileLock(file, () => {
    const state = readState(file);
    let reserved = 0;
    if (opts.reservationId) {
      const idx = state.reservations.findIndex((r) => r.id === opts.reservationId);
      if (idx >= 0) {
        reserved = state.reservations[idx].totalReserved;
        state.reservations.splice(idx, 1);
      }
    }
    const actualTotal =
      opts.actualTotalTokens != null
        ? Number(opts.actualTotalTokens) || 0
        : (Number(opts.actualInputTokens) || 0) + (Number(opts.actualOutputTokens) || 0);
    const tokens = actualTotal > 0 ? actualTotal : reserved;
    if (opts.countedRequest !== false) {
      state.events.push({
        id: `req-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`,
        atMs: now,
        kind: "request",
        tokens: 0
      });
    }
    if (tokens > 0) {
      state.events.push({
        id: `tok-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`,
        atMs: now,
        kind: "tokens",
        tokens,
        reservationId: opts.reservationId || undefined
      });
    }
    prune(state, now);
    writeState(file, state);
  });
}

export function releaseReservation(scope: QuotaScope, reservationId: string): void {
  const file = statePath(scopeKey(scope));
  withFileLock(file, () => {
    const state = readState(file);
    state.reservations = state.reservations.filter((r) => r.id !== reservationId);
    writeState(file, state);
  });
}

export function rollingTokenBurnRatio(scope: QuotaScope, profile?: QuotaProfile, now = Date.now()): number {
  const p = profile || resolveQuotaProfile();
  const file = statePath(scopeKey(scope));
  return withFileLock(file, () => {
    const state = readState(file);
    prune(state, now);
    const tokens = sumEvents(state, now, 60_000, "tokens") + outstandingReserved(state, now);
    return p.tpmSoftBudget > 0 ? tokens / p.tpmSoftBudget : 0;
  });
}

const DEFAULT_LEGACY_TTL_MS = 60_000;

function singleFlightPath(): string {
  return join(governorRoot(), "_single_flight.json");
}

function legacyTtlMs(): number {
  const n = Number(process.env.LP_LIVE_SINGLE_FLIGHT_LEGACY_TTL_MS || DEFAULT_LEGACY_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LEGACY_TTL_MS;
}

/**
 * Normalize lock records: persist untilMs; map legacy {holder,sinceMs} and malformed rows conservatively.
 * Returns null when the record should be treated as absent (corrupt / unsafely unreadable).
 */
export function normalizeLiveSingleFlightLease(
  raw: unknown,
  now = Date.now()
): { lease: LiveSingleFlightLease | null; legacy: boolean; malformed: boolean } {
  if (raw == null) return { lease: null, legacy: false, malformed: false };
  if (typeof raw !== "object") return { lease: null, legacy: false, malformed: true };
  const o = raw as Record<string, unknown>;
  const holder = typeof o.holder === "string" ? o.holder.trim() : "";
  if (!holder) return { lease: null, legacy: false, malformed: true };
  const sinceMs = Number(o.sinceMs);
  if (!Number.isFinite(sinceMs) || sinceMs < 0) return { lease: null, legacy: false, malformed: true };

  let legacy = false;
  let untilMs = Number(o.untilMs);
  let ttlMs = Number(o.ttlMs);
  if (!Number.isFinite(untilMs)) {
    // Legacy ATLAS d826b3b record: sinceMs only — do not interpret successor TTL as holder lease.
    legacy = true;
    const inferredTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : legacyTtlMs();
    untilMs = sinceMs + inferredTtl;
    ttlMs = inferredTtl;
  } else if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    ttlMs = Math.max(1, untilMs - sinceMs);
  }

  const fence =
    typeof o.fence === "string" && o.fence.trim()
      ? o.fence.trim()
      : `legacy-${sinceMs.toString(36)}`;
  const pidRaw = Number(o.pid);
  const pid = Number.isFinite(pidRaw) && pidRaw > 0 ? Math.floor(pidRaw) : undefined;

  void now;
  return {
    lease: { holder, sinceMs, untilMs, ttlMs, fence, pid },
    legacy,
    malformed: false
  };
}

function inferLeasePid(lease: LiveSingleFlightLease): number | undefined {
  if (lease.pid != null && Number.isFinite(lease.pid) && lease.pid > 0) return lease.pid;
  // Legacy holders used `adaptive-<id>-<pid>`; recover pid for crash takeover.
  const m = /(?:^|-)(\d{2,7})$/.exec(lease.holder);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function leaseBlocksSuccessor(lease: LiveSingleFlightLease, holder: string, now: number): boolean {
  if (lease.holder === holder) return false; // re-entrant renew/acquire
  if (!isLeaseActive(lease, now)) return false;
  const pid = inferLeasePid(lease);
  if (pid != null && !isHolderProcessAlive(pid)) return false; // crash recovery
  return true;
}

function readSingleFlightFile(): { state: GovernorState; malformedFile: boolean } {
  const file = singleFlightPath();
  if (!existsSync(file)) return { state: emptyState(), malformedFile: false };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as GovernorState;
    if (parsed?.version !== 1) return { state: emptyState(), malformedFile: true };
    return { state: parsed, malformedFile: false };
  } catch {
    return { state: emptyState(), malformedFile: true };
  }
}

function isLeaseActive(lease: LiveSingleFlightLease, now: number): boolean {
  return now < lease.untilMs;
}

export type SingleFlightResult = {
  ok: boolean;
  detail: string;
  fence?: string;
  untilMs?: number;
  sweptStale?: boolean;
};

/**
 * Interim single-flight live lock (same shared governor directory only).
 * Expiry is always evaluated against the **holder's persisted untilMs**, never the caller's ttlMs.
 * Same holder may re-enter to renew; atomic via withFileLock.
 */
export function acquireLiveSingleFlight(
  holder: string,
  ttlMs = 900_000,
  opts?: { now?: number }
): SingleFlightResult {
  const id = String(holder || "").trim();
  if (!id) return { ok: false, detail: "holder_required" };
  const leaseTtl = Math.max(1, Number(ttlMs) || 900_000);
  const file = singleFlightPath();
  return withFileLock(file, () => {
    const now = opts?.now ?? Date.now();
    const { state, malformedFile } = readSingleFlightFile();
    let sweptStale = false;
    if (malformedFile) {
      // Corrupt file: clear conservatively so a successor can proceed under a new fence.
      state.singleFlight = null;
      sweptStale = true;
    } else {
      const norm = normalizeLiveSingleFlightLease(state.singleFlight, now);
      if (norm.malformed) {
        state.singleFlight = null;
        sweptStale = true;
      } else if (norm.lease && !leaseBlocksSuccessor(norm.lease, id, now)) {
        if (norm.lease.holder !== id) sweptStale = true; // expired or dead-pid takeover
        state.singleFlight = null;
      } else if (norm.lease && leaseBlocksSuccessor(norm.lease, id, now)) {
        return {
          ok: false,
          detail: `live_single_flight_held_by=${norm.lease.holder} ageMs=${now - norm.lease.sinceMs} untilMs=${norm.lease.untilMs} pid=${norm.lease.pid ?? "unknown"}`
        };
      }
    }

    const fence = randomBytes(8).toString("hex");
    const lease: LiveSingleFlightLease = {
      holder: id,
      sinceMs: now,
      untilMs: now + leaseTtl,
      ttlMs: leaseTtl,
      fence,
      pid: process.pid
    };
    state.singleFlight = lease;
    writeState(file, state);
    // Revalidate durable ownership inside the critical section (defense in depth; lock is authority).
    const verify = readSingleFlightFile();
    const got = verify.state.singleFlight;
    if (!got || got.holder !== id || got.fence !== fence) {
      return { ok: false, detail: "lost_race_after_write" };
    }
    return {
      ok: true,
      detail: `acquired holder=${id} untilMs=${lease.untilMs}${sweptStale ? " swept_stale=1" : ""}`,
      fence,
      untilMs: lease.untilMs,
      sweptStale
    };
  });
}

/** Extend an active lease owned by holder (long-running investigations). */
export function renewLiveSingleFlight(
  holder: string,
  ttlMs = 900_000,
  opts?: { now?: number; fence?: string }
): SingleFlightResult {
  const id = String(holder || "").trim();
  if (!id) return { ok: false, detail: "holder_required" };
  const leaseTtl = Math.max(1, Number(ttlMs) || 900_000);
  const file = singleFlightPath();
  return withFileLock(file, () => {
    const now = opts?.now ?? Date.now();
    const { state, malformedFile } = readSingleFlightFile();
    if (malformedFile) return { ok: false, detail: "malformed_lock" };
    const norm = normalizeLiveSingleFlightLease(state.singleFlight, now);
    if (norm.malformed || !norm.lease) return { ok: false, detail: "no_lease" };
    if (norm.lease.holder !== id) return { ok: false, detail: `held_by=${norm.lease.holder}` };
    if (opts?.fence && opts.fence !== norm.lease.fence) {
      return { ok: false, detail: "fence_mismatch" };
    }
    if (!isLeaseActive(norm.lease, now)) {
      return { ok: false, detail: "lease_expired" };
    }
    const fence = norm.lease.fence;
    const lease: LiveSingleFlightLease = {
      holder: id,
      sinceMs: norm.lease.sinceMs,
      untilMs: now + leaseTtl,
      ttlMs: leaseTtl,
      fence,
      pid: process.pid
    };
    state.singleFlight = lease;
    writeState(file, state);
    return { ok: true, detail: `renewed holder=${id} untilMs=${lease.untilMs}`, fence, untilMs: lease.untilMs };
  });
}

/**
 * Release only if caller still owns the lease (holder + optional fence).
 * Expired or superseded holders cannot clear a successor's lock.
 */
export function releaseLiveSingleFlight(
  holder: string,
  opts?: { fence?: string; now?: number }
): { released: boolean; detail: string } {
  const id = String(holder || "").trim();
  const file = singleFlightPath();
  return withFileLock(file, () => {
    const now = opts?.now ?? Date.now();
    const { state, malformedFile } = readSingleFlightFile();
    if (malformedFile || !existsSync(file)) {
      return { released: false, detail: "absent_or_malformed" };
    }
    const norm = normalizeLiveSingleFlightLease(state.singleFlight, now);
    if (norm.malformed) {
      state.singleFlight = null;
      writeState(file, state);
      return { released: false, detail: "cleared_malformed" };
    }
    if (!norm.lease) return { released: false, detail: "no_lease" };
    if (norm.lease.holder !== id) {
      return { released: false, detail: `not_owner held_by=${norm.lease.holder}` };
    }
    if (opts?.fence && opts.fence !== norm.lease.fence) {
      return { released: false, detail: "fence_mismatch" };
    }
    // Even if expired, owning holder may clear their own record (cleanup).
    // Superseded holders already failed the holder check above.
    state.singleFlight = null;
    writeState(file, state);
    return { released: true, detail: "released" };
  });
}

/** Sweep expired / malformed leases without granting ownership. */
export function sweepStaleLiveSingleFlight(opts?: { now?: number }): { swept: number; detail: string } {
  const file = singleFlightPath();
  return withFileLock(file, () => {
    const now = opts?.now ?? Date.now();
    if (!existsSync(file)) return { swept: 0, detail: "absent" };
    const { state, malformedFile } = readSingleFlightFile();
    if (malformedFile) {
      try {
        unlinkSync(file);
      } catch {
        state.singleFlight = null;
        writeState(file, state);
      }
      return { swept: 1, detail: "malformed_file" };
    }
    const norm = normalizeLiveSingleFlightLease(state.singleFlight, now);
    if (norm.malformed) {
      state.singleFlight = null;
      writeState(file, state);
      return { swept: 1, detail: "malformed_lease" };
    }
    if (norm.lease && !isLeaseActive(norm.lease, now)) {
      state.singleFlight = null;
      writeState(file, state);
      return { swept: 1, detail: `expired holder=${norm.lease.holder}` };
    }
    if (norm.lease && norm.lease.pid != null && !isHolderProcessAlive(norm.lease.pid)) {
      state.singleFlight = null;
      writeState(file, state);
      return { swept: 1, detail: `dead_pid holder=${norm.lease.holder} pid=${norm.lease.pid}` };
    }
    return { swept: 0, detail: "active_or_empty" };
  });
}

export function peekLiveSingleFlight(opts?: { now?: number }): LiveSingleFlightLease | null {
  const now = opts?.now ?? Date.now();
  const { state, malformedFile } = readSingleFlightFile();
  if (malformedFile) return null;
  const norm = normalizeLiveSingleFlightLease(state.singleFlight, now);
  if (norm.malformed || !norm.lease) return null;
  return norm.lease;
}

export function resetQuotaGovernorForTests(): void {
  if (process.env.LP_QUOTA_GOVERNOR_TEST_RESET !== "1") {
    throw new Error("quota governor reset requires LP_QUOTA_GOVERNOR_TEST_RESET=1");
  }
  const root = governorRoot();
  mkdirSync(root, { recursive: true });
  // Best-effort wipe of governor JSON files under test root only.
  try {
    for (const name of readdirSync(root)) {
      if (name.endsWith(".json") || name.endsWith(".lock")) {
        try {
          unlinkSync(join(root, name));
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

export function defaultQuotaScope(model: string): QuotaScope {
  return {
    account: process.env.LP_QUOTA_ACCOUNT || "default",
    provider: process.env.LP_QUOTA_PROVIDER || "gateway",
    model: String(model || "").replace(/^futureagi:/, "") || "unknown"
  };
}

export { estimateInputTokensFromText, scopeKey };
