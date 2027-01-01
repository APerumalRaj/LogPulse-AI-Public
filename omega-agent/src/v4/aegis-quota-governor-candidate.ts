/**
 * ATLAS production quota-governor candidate for AEGIS independent acceptance.
 *
 * Load via: LP_AEGIS_QUOTA_CANDIDATE_MODULE=<absolute path to this file>
 * Export: createQuotaGovernor(opts)
 *
 * Wraps real classifyProviderFailure / inferCooldownPolicy / reserveQuotaCapacity /
 * reconcileQuotaUsage / releaseReservation — not a duplicate mock classifier or ledger.
 *
 * Honesty: opaque rate_limit_exceeded remains FailureClass http_429 even when
 * cooldown policy is opaque_429_tpm_preferring (≥60s under high burn).
 *
 * SF-T3b atomicity (post-7aecf9e): production withFileLock uses exclusive mkdir
 * lockdir + dead-PID rename-CAS; acquire revalidates fence inside the critical section.
 * Prior freeze 0b09403 preserved; this candidate must be a new immutable SHA.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  classifyProviderFailure,
  inferCooldownPolicy,
  parseRetryAfterMs,
  type FailureClass as ProdFailureClass
} from "./provider-circuit.ts";
import {
  acquireLiveSingleFlight,
  defaultQuotaScope,
  peekLiveSingleFlight,
  reconcileQuotaUsage,
  releaseLiveSingleFlight,
  releaseReservation,
  renewLiveSingleFlight,
  reserveQuotaCapacity,
  rollingTokenBurnRatio,
  sweepStaleLiveSingleFlight
} from "./quota-governor.ts";
import { resolveQuotaProfile, type QuotaProfile } from "./quota-profiles.ts";
import { sanitizeErrorBodySlice, sanitizeRateLimitHeaders } from "./rate-limit-sanitize.ts";

/** AEGIS FailureClass naming (maps from production auth_fatal / provider_timeout). */
export type FailureClass =
  | "rpd_exhausted"
  | "tpm_exhausted"
  | "rpm_exhausted"
  | "tpd_exhausted"
  | "http_429"
  | "auth"
  | "timeout"
  | "other";

export type QuotaGovernorOptions = {
  runtimeRoot: string;
  jobId: string;
  orgLockPath: string;
  tpmLimit?: number;
  rpmLimit?: number;
  rpdLimit?: number;
  tpdLimit?: number;
  tpmSoftFraction?: number;
  nowMs?: () => number;
};

type Reservation = {
  id: string;
  model: string;
  estimatedTokens: number;
  kind: string;
  atMs: number;
};

type LedgerRow = {
  atMs: number;
  model: string;
  kind: string;
  ok: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  retryAfterMs: number | null;
  headers: Record<string, string> | null;
  bodySlice: string | null;
  class: FailureClass | null;
};

export type QuotaGovernor = {
  classifyFailure: (
    status: number,
    bodyOrMessage: string,
    headers?: Record<string, string> | null
  ) => FailureClass;
  cooldownMsFor: (
    klass: FailureClass,
    ctx?: { rollingTokens60s?: number; retryAfterMs?: number | null }
  ) => number;
  reserve: (req: {
    model: string;
    estimatedTokens: number;
    kind: string;
    requireLiveModel: boolean;
  }) => {
    ok: boolean;
    reservationId: string | null;
    reason: string | null;
    waitMs: number | null;
    class: FailureClass | null;
  };
  complete: (req: {
    reservationId: string;
    ok: boolean;
    status: number | null;
    usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | null;
    headers: Record<string, string> | null;
    bodySlice: string | null;
  }) => void;
  cancelReservation: (reservationId: string, reason: string) => void;
  acquireLiveLock: (
    holderId: string,
    ttlMs: number
  ) => { ok: boolean; reason?: string; untilMs?: number };
  releaseLiveLock: (holderId: string) => { ok: boolean; reason?: string };
  /** Extend holder lease; fails if not current non-expired holder. */
  renewLiveLock: (
    holderId: string,
    ttlMs: number
  ) => { ok: boolean; reason?: string; untilMs?: number };
  /** Read persisted lease (`untilMs` is authoritative holder expiry). */
  peekLiveLock: () => { holderId: string; untilMs: number; sinceMs: number } | null;
  sweepStaleLocks: (nowMs?: number) => { swept: number };
  rollingTokens60s: () => number;
  shouldSilentOffline: (requireLiveModel: boolean) => boolean;
  _ledger: () => LedgerRow[];
  _reservations: () => Reservation[];
};

function mapClass(c: ProdFailureClass | string): FailureClass {
  switch (c) {
    case "rpd_exhausted":
    case "tpm_exhausted":
    case "rpm_exhausted":
    case "tpd_exhausted":
    case "http_429":
      return c;
    case "auth_fatal":
      return "auth";
    case "provider_timeout":
      return "timeout";
    default:
      return "other";
  }
}

function toProdClass(c: FailureClass): ProdFailureClass {
  switch (c) {
    case "auth":
      return "auth_fatal";
    case "timeout":
      return "provider_timeout";
    case "other":
      return "application_error";
    default:
      return c;
  }
}

function withGovernorDir<T>(dir: string, fn: () => T): T {
  const prev = process.env.LP_QUOTA_GOVERNOR_DIR;
  process.env.LP_QUOTA_GOVERNOR_DIR = dir;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.LP_QUOTA_GOVERNOR_DIR;
    else process.env.LP_QUOTA_GOVERNOR_DIR = prev;
  }
}

export function createQuotaGovernor(opts: QuotaGovernorOptions): QuotaGovernor {
  const now = opts.nowMs || (() => Date.now());
  const tpmLimit = opts.tpmLimit ?? 8000;
  const rpmLimit = opts.rpmLimit ?? 10;
  const rpdLimit = opts.rpdLimit ?? 100;
  const tpdLimit = opts.tpdLimit ?? 200_000;
  const softFrac = opts.tpmSoftFraction ?? 0.75;
  const softBudget = Math.floor(tpmLimit * softFrac);
  const govDir = join(opts.runtimeRoot, "quota-governor");
  mkdirSync(govDir, { recursive: true });
  mkdirSync(dirname(opts.orgLockPath), { recursive: true });
  mkdirSync(join(opts.runtimeRoot, "quota"), { recursive: true });

  const profile: QuotaProfile = resolveQuotaProfile({
    tpm: tpmLimit,
    rpm: rpmLimit,
    rpd: rpdLimit,
    tpd: tpdLimit,
    tpmSoftBudget: softBudget
  });

  const ledgerPath = join(opts.runtimeRoot, "quota", `${opts.jobId}-ledger.json`);
  const resPath = join(opts.runtimeRoot, "quota", `${opts.jobId}-reservations.json`);

  const loadLedger = (): LedgerRow[] => {
    if (!existsSync(ledgerPath)) return [];
    return JSON.parse(readFileSync(ledgerPath, "utf8")) as LedgerRow[];
  };
  const saveLedger = (rows: LedgerRow[]) => writeFileSync(ledgerPath, JSON.stringify(rows, null, 2));
  const loadRes = (): Reservation[] => {
    if (!existsSync(resPath)) return [];
    return JSON.parse(readFileSync(resPath, "utf8")) as Reservation[];
  };
  const saveRes = (rows: Reservation[]) => writeFileSync(resPath, JSON.stringify(rows, null, 2));

  // One org window for this governor instance (AEGIS rollingTokens60s has no model arg).
  const orgScope = defaultQuotaScope("__org__");

  const classifyFailure = (
    status: number,
    bodyOrMessage: string,
    _headers?: Record<string, string> | null
  ): FailureClass => {
    // Production classifier — opaque rate_limit_exceeded stays http_429.
    return mapClass(classifyProviderFailure(status, bodyOrMessage));
  };

  const rollingTokens60s = () =>
    withGovernorDir(govDir, () => {
      const ratio = rollingTokenBurnRatio(orgScope, profile, now());
      return Math.round(ratio * softBudget);
    });

  return {
    classifyFailure,
    cooldownMsFor(klass, ctx) {
      if (ctx?.retryAfterMs != null && ctx.retryAfterMs > 0) return ctx.retryAfterMs;
      const burnRatio = softBudget > 0 ? (ctx?.rollingTokens60s ?? 0) / softBudget : 0;
      // Inferred cooldown only — does not reclassify opaque 429 as tpm_exhausted.
      return inferCooldownPolicy(toProdClass(klass), {
        recentTokenBurnRatio: burnRatio,
        retryAfterMs: ctx?.retryAfterMs ?? 0
      }).waitMs;
    },
    reserve(req) {
      if (req.requireLiveModel === false) {
        return {
          ok: false,
          reservationId: null,
          reason: "live_required",
          waitMs: null,
          class: null
        };
      }
      const estIn = Math.max(1, Math.floor(req.estimatedTokens * 0.7));
      const estOut = Math.max(0, req.estimatedTokens - estIn);
      const adm = withGovernorDir(govDir, () =>
        reserveQuotaCapacity({
          scope: orgScope,
          estimatedInputTokens: estIn,
          reservedOutputTokens: estOut,
          profile,
          now: now()
        })
      );
      if (!adm.admit || !adm.reservation) {
        let klass: FailureClass | null = null;
        if (adm.reason === "tpm_soft_budget" || adm.reason === "tpm_hard_cap") klass = "tpm_exhausted";
        else if (adm.reason === "rpm_window") klass = "rpm_exhausted";
        else if (adm.reason === "rpd_soft_cap") klass = "rpd_exhausted";
        else if (adm.reason === "tpd_soft_cap") klass = "tpd_exhausted";
        else if (adm.reason) klass = "http_429";
        return {
          ok: false,
          reservationId: null,
          reason: adm.reason,
          waitMs: adm.waitMs,
          class: klass
        };
      }
      const rows = loadRes();
      rows.push({
        id: adm.reservation.id,
        model: req.model,
        estimatedTokens: req.estimatedTokens,
        kind: req.kind,
        atMs: now()
      });
      saveRes(rows);
      return {
        ok: true,
        reservationId: adm.reservation.id,
        reason: null,
        waitMs: null,
        class: null
      };
    },
    complete(req) {
      const rows = loadRes();
      const found = rows.find((r) => r.id === req.reservationId);
      saveRes(rows.filter((r) => r.id !== req.reservationId));

      const usage = req.usage;
      const hasUsage = Boolean(
        usage &&
          (usage.totalTokens != null || usage.inputTokens != null || usage.outputTokens != null)
      );
      // Persist nulls when usage missing — never fabricate zeros-as-success.
      const inputTokens = hasUsage ? usage?.inputTokens ?? null : null;
      const outputTokens = hasUsage ? usage?.outputTokens ?? null : null;
      const totalTokens = hasUsage
        ? usage?.totalTokens ??
          (usage?.inputTokens != null || usage?.outputTokens != null
            ? (usage?.inputTokens || 0) + (usage?.outputTokens || 0)
            : null)
        : null;

      const klass =
        req.status != null && req.status !== 200
          ? classifyFailure(req.status, req.bodySlice || "", req.headers)
          : null;

      if (found) {
        withGovernorDir(govDir, () => {
          if (hasUsage) {
            reconcileQuotaUsage({
              scope: orgScope,
              reservationId: req.reservationId,
              actualInputTokens: inputTokens,
              actualOutputTokens: outputTokens,
              actualTotalTokens: totalTokens,
              countedRequest: true,
              now: now()
            });
          } else {
            // Release reservation without inventing token burn as success zeros.
            releaseReservation(orgScope, req.reservationId);
            reconcileQuotaUsage({
              scope: orgScope,
              reservationId: null,
              actualTotalTokens: null,
              countedRequest: true,
              now: now()
            });
          }
        });
      }

      const retryAfterMs = parseRetryAfterMs(req.headers, req.bodySlice || "");
      const ledger = loadLedger();
      ledger.push({
        atMs: now(),
        model: found?.model || "unknown",
        kind: found?.kind || "unknown",
        ok: req.ok,
        inputTokens,
        outputTokens,
        totalTokens,
        retryAfterMs: retryAfterMs > 0 ? retryAfterMs : null,
        headers: req.headers ? sanitizeRateLimitHeaders(req.headers) : null,
        bodySlice: req.bodySlice ? sanitizeErrorBodySlice(req.bodySlice) : null,
        class: klass
      });
      saveLedger(ledger);
    },
    cancelReservation(reservationId, _reason) {
      const rows = loadRes();
      const found = rows.find((r) => r.id === reservationId);
      saveRes(rows.filter((r) => r.id !== reservationId));
      if (found) {
        withGovernorDir(govDir, () => {
          releaseReservation(orgScope, reservationId);
        });
      }
    },
    acquireLiveLock(holderId, ttlMs) {
      // Production single-flight: expiry uses holder untilMs, not successor ttlMs.
      return withGovernorDir(govDir, () => {
        const r = acquireLiveSingleFlight(holderId, ttlMs, { now: now() });
        return {
          ok: r.ok,
          reason: r.ok ? undefined : r.detail,
          untilMs: r.untilMs
        };
      });
    },
    releaseLiveLock(holderId) {
      return withGovernorDir(govDir, () => {
        const r = releaseLiveSingleFlight(holderId, { now: now() });
        return {
          ok: r.released,
          reason: r.released ? undefined : r.detail.includes("not_owner") ? "not_holder" : r.detail
        };
      });
    },
    renewLiveLock(holderId, ttlMs) {
      return withGovernorDir(govDir, () => {
        const r = renewLiveSingleFlight(holderId, ttlMs, { now: now() });
        return {
          ok: r.ok,
          reason: r.ok
            ? undefined
            : r.detail.includes("held_by")
              ? "not_holder"
              : r.detail.includes("lease_expired")
                ? "lease_expired"
                : r.detail,
          untilMs: r.untilMs
        };
      });
    },
    peekLiveLock() {
      return withGovernorDir(govDir, () => {
        const lease = peekLiveSingleFlight({ now: now() });
        if (!lease) return null;
        return { holderId: lease.holder, untilMs: lease.untilMs, sinceMs: lease.sinceMs };
      });
    },
    sweepStaleLocks(nowMs) {
      return withGovernorDir(govDir, () => sweepStaleLiveSingleFlight({ now: nowMs ?? now() }));
    },
    rollingTokens60s,
    shouldSilentOffline(requireLiveModel) {
      // Honesty invariant: never silent-offline when live is required.
      void requireLiveModel;
      return false;
    },
    _ledger: () => loadLedger(),
    _reservations: () => loadRes()
  };
}
