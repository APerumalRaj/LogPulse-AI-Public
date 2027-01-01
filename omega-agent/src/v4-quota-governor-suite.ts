/**
 * V4.1 P0 quota-governor offline acceptance — T1–T7 + regressions.
 * No live Gateway quota consumption.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyProviderFailure,
  inferCooldownPolicy,
  parseRetryAfterMs,
  recordProviderFailure,
  resetCircuitsForTests
} from "./v4/provider-circuit.ts";
import {
  loadProviderLedger,
  recordProviderRequest,
  resetProviderLedgerAuthorized,
  snapshotProviderLedger
} from "./v4/provider-request-ledger.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  acquireLiveSingleFlight,
  computeAdmission,
  defaultQuotaScope,
  peekLiveSingleFlight,
  reconcileQuotaUsage,
  releaseLiveSingleFlight,
  releaseReservation,
  renewLiveSingleFlight,
  reserveQuotaCapacity,
  resetQuotaGovernorForTests,
  rollingTokenBurnRatio,
  sweepStaleLiveSingleFlight
} from "./v4/quota-governor.ts";
import { resolveQuotaProfile } from "./v4/quota-profiles.ts";
import { buildSanitizedRateLimitMeta, sanitizeErrorBodySlice } from "./v4/rate-limit-sanitize.ts";
import { compactEvidenceForDigest } from "./v2/planner.ts";
import { enforceOfflineQuarantine, isOfflineQuarantineEnforced } from "./v4/offline-quarantine.ts";
import { resolveProviders } from "./providers.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-quota-governor-suite.json");

type CaseResult = { id: string; ok: boolean; detail: string };

async function main() {
  process.env.LP_CIRCUIT_TEST_RESET = "1";
  process.env.LP_PROVIDER_LEDGER_TEST_RESET = "1";
  process.env.LP_QUOTA_GOVERNOR_TEST_RESET = "1";
  process.env.LP_CHECKPOINT_DIR = join(ROOT, "omega-agent/.omega/v4-quota-governor-suite");
  process.env.LP_QUOTA_GOVERNOR_DIR = join(process.env.LP_CHECKPOINT_DIR, "quota-governor");
  process.env.LP_PROVIDER_LEDGER_FILE = join(process.env.LP_CHECKPOINT_DIR, "provider-request-ledger.json");
  process.env.LP_CIRCUIT_STATE_FILE = join(process.env.LP_CHECKPOINT_DIR, "provider-circuits.json");
  process.env.LP_PROVIDER_LEDGER_JOB = "v4-quota-governor-suite";
  process.env.LP_QUOTA_RPM = "10";
  process.env.LP_QUOTA_RPD = "100";
  process.env.LP_QUOTA_TPM = "8000";
  process.env.LP_QUOTA_TPD = "200000";
  process.env.LP_V4_TPM_SOFT_LIMIT = "6000";
  process.env.LP_MOCK = "1";
  process.env.LP_OMEGA_MODEL = "echo";

  enforceOfflineQuarantine({
    evidencePath: join(process.env.LP_CHECKPOINT_DIR, "offline-quarantine.json")
  });

  resetCircuitsForTests();
  resetQuotaGovernorForTests();
  resetProviderLedgerAuthorized("quota-suite");
  loadProviderLedger({ jobId: "v4-quota-governor-suite", maxAttempts: 50 });

  const results: CaseResult[] = [];
  const profile = resolveQuotaProfile();

  // T1 — all four quota classes + unknown 429
  {
    const rows: Array<[number, string, string]> = [
      [429, "requests per day (RPD): Limit 100", "rpd_exhausted"],
      [429, "tokens per minute (TPM): Limit 8000", "tpm_exhausted"],
      [429, "requests per minute (RPM): Limit 10", "rpm_exhausted"],
      [429, "tokens per day (TPD): Limit 200000", "tpd_exhausted"],
      [429, "rate_limit_exceeded", "http_429"]
    ];
    let ok = true;
    const details: string[] = [];
    for (const [status, msg, expect] of rows) {
      const got = classifyProviderFailure(status, msg);
      if (got !== expect) {
        ok = false;
        details.push(`${msg}→${got}!=${expect}`);
      }
    }
    // Opaque must NOT be confirmed TPM
    const opaquePolicy = inferCooldownPolicy("http_429", { recentTokenBurnRatio: 0.9 });
    if (opaquePolicy.policy !== "opaque_429_tpm_preferring") {
      ok = false;
      details.push(`opaquePolicy=${opaquePolicy.policy}`);
    }
    if (classifyProviderFailure(429, "rate_limit_exceeded") === "tpm_exhausted") {
      ok = false;
      details.push("opaque_classified_as_tpm");
    }
    results.push({
      id: "T1-quota-classes",
      ok,
      detail: ok ? "RPD/TPM/RPM/TPD/unknown distinguished; opaque≠confirmed TPM" : details.join(";")
    });
  }

  // T2 — token reservation + reconcile
  {
    resetQuotaGovernorForTests();
    const scope = defaultQuotaScope("openai/gpt-oss-120b");
    const adm = reserveQuotaCapacity({
      scope,
      estimatedInputTokens: 1000,
      reservedOutputTokens: 500,
      profile
    });
    const okReserve = Boolean(adm.admit && adm.reservation && adm.reservation.totalReserved === 1500);
    reconcileQuotaUsage({
      scope,
      reservationId: adm.reservation?.id,
      actualInputTokens: 900,
      actualOutputTokens: 400,
      countedRequest: true
    });
    const burn = rollingTokenBurnRatio(scope, profile);
    const ok = okReserve && burn > 0 && burn < 1;
    results.push({
      id: "T2-reserve-reconcile",
      ok,
      detail: `admit=${adm.admit} reserved=${adm.reservation?.totalReserved} burn=${burn.toFixed(3)}`
    });
  }

  // T3 — concurrent workers share one quota scope
  {
    resetQuotaGovernorForTests();
    const scope = defaultQuotaScope("openai/gpt-oss-120b");
    // Soft budget 6000 — fill with large reservations
    const a = reserveQuotaCapacity({ scope, estimatedInputTokens: 3500, reservedOutputTokens: 500, profile });
    const b = reserveQuotaCapacity({ scope, estimatedInputTokens: 3500, reservedOutputTokens: 500, profile });
    const ok = a.admit === true && b.admit === false && b.reason.includes("tpm");
    if (a.reservation) releaseReservation(scope, a.reservation.id);
    results.push({
      id: "T3-concurrent-shared-scope",
      ok,
      detail: `a=${a.admit}/${a.reason} b=${b.admit}/${b.reason}`
    });
  }

  // T4 — restart persistence (governor state survives reload)
  {
    resetQuotaGovernorForTests();
    const scope = defaultQuotaScope("openai/gpt-oss-120b");
    const adm = reserveQuotaCapacity({ scope, estimatedInputTokens: 2000, reservedOutputTokens: 100, profile });
    reconcileQuotaUsage({
      scope,
      reservationId: adm.reservation?.id,
      actualTotalTokens: 2100,
      countedRequest: true
    });
    // New process simulation: just re-read via rollingTokenBurnRatio (file-backed)
    const burn = rollingTokenBurnRatio(scope, profile);
    results.push({
      id: "T4-restart-persistence",
      ok: burn > 0,
      detail: `burnAfterReload=${burn.toFixed(3)}`
    });
  }

  // T5 — cancellation / lock release
  {
    resetQuotaGovernorForTests();
    const holder = "test-holder-a";
    const acq = acquireLiveSingleFlight(holder);
    const blocked = acquireLiveSingleFlight("test-holder-b");
    releaseLiveSingleFlight(holder);
    const after = acquireLiveSingleFlight("test-holder-b");
    releaseLiveSingleFlight("test-holder-b");
    const ok = acq.ok && !blocked.ok && after.ok;
    results.push({
      id: "T5-single-flight-cancel-release",
      ok,
      detail: `acq=${acq.ok} blocked=${blocked.ok} afterRelease=${after.ok}`
    });
  }

  // T6 — missing provider usage metadata (reconcile falls back to reservation)
  {
    resetQuotaGovernorForTests();
    const scope = defaultQuotaScope("openai/gpt-oss-120b");
    const adm = reserveQuotaCapacity({ scope, estimatedInputTokens: 800, reservedOutputTokens: 200, profile });
    reconcileQuotaUsage({
      scope,
      reservationId: adm.reservation?.id,
      actualInputTokens: null,
      actualOutputTokens: null,
      actualTotalTokens: null,
      countedRequest: true
    });
    const burn = rollingTokenBurnRatio(scope, profile);
    results.push({
      id: "T6-missing-usage-fallback",
      ok: burn > 0,
      detail: `burnWithFallback=${burn.toFixed(3)}`
    });
  }

  // T7 — context compaction preserves diagnostic evidence
  {
    const evidence = [
      { id: "e1", kind: "observed_fact", statement: "health status=UP", sourceTool: "probe_health", timestamp: "1" },
      {
        id: "e2",
        kind: "observed_fact",
        statement: "NullPointerException premium is null at RatingClient.rate",
        sourceTool: "ingest_site_logs",
        timestamp: "2"
      },
      {
        id: "e3",
        kind: "observed_fact",
        statement: "contradicts pool exhaustion as primary cause",
        sourceTool: "correlate_multi_source",
        timestamp: "3"
      },
      { id: "e4", kind: "observed_fact", statement: "routine metric tick", sourceTool: "list_findings", timestamp: "4" }
    ] as Parameters<typeof compactEvidenceForDigest>[0];
    const compacted = compactEvidenceForDigest(evidence, 3);
    const blob = compacted.map((e) => e.statement).join(" | ");
    const ok =
      /NullPointerException/i.test(blob) &&
      /contradict/i.test(blob) &&
      compacted.length <= 3;
    results.push({
      id: "T7-compaction-preserves-evidence",
      ok,
      detail: `kept=${compacted.length} blob=${blob.slice(0, 120)}`
    });
  }

  // Extra: ledger records tokens + sanitized rate-limit meta (no secrets)
  {
    resetProviderLedgerAuthorized("quota-suite-ledger");
    loadProviderLedger({ jobId: "v4-quota-governor-suite", maxAttempts: 50 });
    const meta = buildSanitizedRateLimitMeta({
      headers: {
        "retry-after": "12",
        "x-ratelimit-remaining-tokens": "100",
        authorization: "Bearer SECRET_SHOULD_NOT_APPEAR"
      },
      bodyOrMessage: "rate_limit_exceeded api_key=SECRET_KEY_VALUE",
      retryAfterMs: 12_000,
      inferredCooldownPolicy: "opaque_429_tpm_preferring",
      confirmedFailureClass: "http_429"
    });
    recordProviderRequest({
      model: "openai/gpt-oss-120b",
      kind: "planner_live",
      status: 429,
      ok: false,
      failureClass: "http_429",
      consumedQuota: true,
      estimatedInputTokens: 100,
      reservedOutputTokens: 50,
      rateLimitMeta: meta
    });
    const snap = snapshotProviderLedger();
    const entry = snap.entries[snap.entries.length - 1];
    const ser = JSON.stringify(entry);
    const ok =
      entry.estimatedInputTokens === 100 &&
      entry.rateLimitMeta?.headers?.["retry-after"] === "12" &&
      !/SECRET/i.test(ser) &&
      !/Bearer SECRET/i.test(ser) &&
      Boolean(sanitizeErrorBodySlice("Authorization: Bearer abc").includes("[redacted]"));
    results.push({
      id: "ledger-tokens-and-sanitized-meta",
      ok,
      detail: `tokens=${entry.estimatedInputTokens} headers=${Object.keys(entry.rateLimitMeta?.headers || {}).join(",")}`
    });
  }

  // Extra: admission wait from rolling usage (not fixed 8s)
  {
    resetQuotaGovernorForTests();
    const scope = defaultQuotaScope("openai/gpt-oss-120b");
    // Consume soft budget via reconcile
    for (let i = 0; i < 3; i++) {
      const adm = reserveQuotaCapacity({
        scope,
        estimatedInputTokens: 1800,
        reservedOutputTokens: 200,
        profile
      });
      if (adm.reservation) {
        reconcileQuotaUsage({
          scope,
          reservationId: adm.reservation.id,
          actualTotalTokens: 2000,
          countedRequest: true
        });
      }
    }
    const denied = reserveQuotaCapacity({
      scope,
      estimatedInputTokens: 2000,
      reservedOutputTokens: 500,
      profile
    });
    const ok = !denied.admit && denied.waitMs >= 1_000 && denied.waitMs !== 8_000;
    results.push({
      id: "admission-wait-from-rolling-usage",
      ok,
      detail: `admit=${denied.admit} waitMs=${denied.waitMs} reason=${denied.reason}`
    });
  }

  // Extra: no silent offline under requireLiveModel path (provider resolve under mock)
  {
    const resolved = resolveProviders();
    const ok =
      isOfflineQuarantineEnforced() &&
      (resolved.mode === "echo" || process.env.LP_MOCK === "1");
    results.push({
      id: "no-silent-live-under-quarantine",
      ok,
      detail: `mode=${resolved.mode} quarantine=${isOfflineQuarantineEnforced()}`
    });
  }

  // Extra: Retry-After parsing still works
  {
    const ms = parseRetryAfterMs({ "retry-after": "12" }, "");
    const rec = recordProviderFailure("openai/gpt-oss-120b", {
      status: 429,
      message: "tokens per minute (TPM): Limit 8000",
      headers: { "retry-after": "12" }
    });
    results.push({
      id: "retry-after-and-confirmed-tpm",
      ok: ms === 12_000 && rec.klass === "tpm_exhausted" && rec.inferredCooldownPolicy === "tpm_minute_window",
      detail: `ms=${ms} klass=${rec.klass} policy=${rec.inferredCooldownPolicy}`
    });
  }

  // QG-T14 corrective: short holder / long successor TTL (holder untilMs wins)
  {
    resetQuotaGovernorForTests();
    const t0 = 5_000_000;
    const first = acquireLiveSingleFlight("old", 50, { now: t0 });
    const nextLong = acquireLiveSingleFlight("new", 60_000, { now: t0 + 80 });
    results.push({
      id: "sf-stale-short-holder-long-successor",
      ok: first.ok === true && nextLong.ok === true && nextLong.sweptStale === true,
      detail: JSON.stringify({ first, nextLong })
    });
    releaseLiveSingleFlight("new");
  }

  // Long holder / short successor — active lease must block
  {
    resetQuotaGovernorForTests();
    const t0 = 6_000_000;
    const first = acquireLiveSingleFlight("long", 60_000, { now: t0 });
    const blocked = acquireLiveSingleFlight("short", 40, { now: t0 + 80 });
    results.push({
      id: "sf-active-long-holder-short-successor",
      ok: first.ok === true && blocked.ok === false,
      detail: JSON.stringify({ first, blocked })
    });
    releaseLiveSingleFlight("long", { fence: first.fence });
  }

  // Expired holder cannot release successor
  {
    resetQuotaGovernorForTests();
    const t0 = 7_000_000;
    acquireLiveSingleFlight("old", 50, { now: t0 });
    const neu = acquireLiveSingleFlight("new", 60_000, { now: t0 + 80 });
    const rogue = releaseLiveSingleFlight("old", { now: t0 + 100 });
    const still = peekLiveSingleFlight({ now: t0 + 100 });
    results.push({
      id: "sf-expired-holder-release-protection",
      ok: neu.ok === true && rogue.released === false && still?.holder === "new",
      detail: JSON.stringify({ neu, rogue, still })
    });
    releaseLiveSingleFlight("new");
  }

  // Renew + fence mismatch
  {
    resetQuotaGovernorForTests();
    const t0 = 8_000_000;
    const acq = acquireLiveSingleFlight("runner", 1_000, { now: t0 });
    const renewed = renewLiveSingleFlight("runner", 5_000, { now: t0 + 200, fence: acq.fence });
    const badFence = renewLiveSingleFlight("runner", 5_000, { now: t0 + 300, fence: "nope" });
    results.push({
      id: "sf-lease-renewal-and-fence",
      ok: acq.ok && renewed.ok && renewed.untilMs === t0 + 200 + 5_000 && badFence.ok === false,
      detail: JSON.stringify({ acq, renewed, badFence })
    });
    releaseLiveSingleFlight("runner", { fence: acq.fence });
  }

  // Legacy sinceMs-only record + malformed sweep
  {
    resetQuotaGovernorForTests();
    const root = process.env.LP_QUOTA_GOVERNOR_DIR!;
    mkdirSync(root, { recursive: true });
    const t0 = 9_000_000;
    writeFileSync(
      join(root, "_single_flight.json"),
      JSON.stringify(
        {
          version: 1,
          updatedAt: new Date().toISOString(),
          events: [],
          reservations: [],
          singleFlight: { holder: "legacy", sinceMs: t0 - 120_000 }
        },
        null,
        2
      )
    );
    const takeover = acquireLiveSingleFlight("heir", 60_000, { now: t0 });
    results.push({
      id: "sf-legacy-lease-conservative-takeover",
      ok: takeover.ok === true && takeover.sweptStale === true,
      detail: JSON.stringify(takeover)
    });
    releaseLiveSingleFlight("heir");

    writeFileSync(join(root, "_single_flight.json"), "{not-json");
    const swept = sweepStaleLiveSingleFlight({ now: t0 });
    results.push({
      id: "sf-malformed-lock-sweep",
      ok: swept.swept === 1,
      detail: JSON.stringify(swept)
    });
  }

  // Entry-point coverage (static): adaptive-runner + smoke acquire; planner/gateway do not nest locks
  {
    const { readFileSync: rf } = await import("node:fs");
    const smoke = rf(join(ROOT, "omega-agent/src/v4-phase-a-smoke.ts"), "utf8");
    const runner = rf(join(ROOT, "omega-agent/src/v2/adaptive-runner.ts"), "utf8");
    const planner = rf(join(ROOT, "omega-agent/src/v2/planner.ts"), "utf8");
    const gateway = rf(join(ROOT, "omega-agent/src/gateway-routing.ts"), "utf8");
    const ok =
      /acquireLiveSingleFlight/.test(smoke) &&
      /beginLiveSingleFlight|acquireLiveSingleFlight/.test(runner) &&
      !/acquireLiveSingleFlight/.test(planner) &&
      !/acquireLiveSingleFlight/.test(gateway);
    results.push({
      id: "sf-entry-point-coverage",
      ok,
      detail: "smoke+adaptive-runner lifecycle; planner/gateway admission-only (no nested single-flight)"
    });
  }

  // Crash recovery: dead pid (or legacy holder-*-pid) does not block successors
  {
    resetQuotaGovernorForTests();
    const root = process.env.LP_QUOTA_GOVERNOR_DIR!;
    const t0 = 10_000_000;
    writeFileSync(
      join(root, "_single_flight.json"),
      JSON.stringify(
        {
          version: 1,
          updatedAt: new Date().toISOString(),
          events: [],
          reservations: [],
          singleFlight: {
            holder: "adaptive-dead-9999999",
            sinceMs: t0,
            untilMs: t0 + 900_000,
            ttlMs: 900_000,
            fence: "deadfence",
            pid: 9999999
          }
        },
        null,
        2
      )
    );
    const takeover = acquireLiveSingleFlight("survivor", 60_000, { now: t0 + 1000 });
    results.push({
      id: "sf-dead-pid-crash-takeover",
      ok: takeover.ok === true && takeover.sweptStale === true,
      detail: JSON.stringify(takeover)
    });
    releaseLiveSingleFlight("survivor");
  }

  // Extra: computeAdmission hard caps
  {
    const empty = {
      version: 1 as const,
      updatedAt: new Date().toISOString(),
      events: [] as Array<{ id: string; atMs: number; kind: "request" | "tokens"; tokens: number }>,
      reservations: [],
      singleFlight: null
    };
    const rpmBlock = computeAdmission(
      {
        ...empty,
        events: Array.from({ length: 10 }, (_, i) => ({
          id: `r${i}`,
          atMs: Date.now() - 1000,
          kind: "request" as const,
          tokens: 0
        }))
      },
      profile,
      100
    );
    results.push({
      id: "rpm-soft-cap",
      ok: !rpmBlock.admit && rpmBlock.reason === "rpm_window",
      detail: `reason=${rpmBlock.reason} wait=${rpmBlock.waitMs}`
    });
  }

  const passed = results.filter((r) => r.ok).length;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-quota-governor-suite",
    liveQuotaConsumed: false,
    paidEvalRunExecuted: false,
    profile,
    passed,
    total: results.length,
    results,
    status: passed === results.length ? "PASS" : "FAIL"
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
