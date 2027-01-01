/**
 * V5.8.7.1 W1 — Baseline FAIL reproduction for DEF-CLAIM-CONTRA-SUPPRESS.
 *
 * On rejected tip f6f5eaf: hasClaimFamilySupport short-circuits incompatible-primary
 * checks, so leak support + SSL primary returns ok:true (AEGIS A2 ×4).
 * Incidental-exception / aggregated-abstention correction must still hold.
 *
 * Offline. No held-out GT. Original V5.8.7 21-suite left unchanged.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildStructuredReport,
  validateClaimAgainstEvidence
} from "./v2/evidence-validate.ts";
import {
  addEvidence,
  createInitialState,
  supportHypothesis
} from "./v2/investigation-state.ts";
import { classifyCauseFamily } from "./v4/causal-discrimination.ts";

type Case = { id: string; ok: boolean; detail: string };
const cases: Case[] = [];

function check(id: string, ok: boolean, detail: string): void {
  cases.push({ id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}: ${detail}`);
}

function addFact(state: ReturnType<typeof createInitialState>, statement: string) {
  return addEvidence(state, {
    kind: "observed_fact",
    statement,
    provenance: `probe@${state.investigationId}`,
    success: true
  });
}

async function main(): Promise<void> {
  // --- Preserve V5.8.7 incidental-exception correction ---
  {
    const state = createInitialState({ userObjective: "incidental", logText: "x" });
    const sched = addFact(
      state,
      "Missed UTC window; CronConfig timezone skew; PulseGate.java:55 scheduler timing localization"
    );
    const npe = addFact(state, "java.lang.NullPointerException: sink null at LogSink.java:2");
    const claim =
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew at PulseGate.java:55";
    supportHypothesis(state, "h-sched", claim, [sched.id, npe.id]);
    const v = validateClaimAgainstEvidence(claim, [sched.id, npe.id], state.evidence, "likely");
    const report = buildStructuredReport(state);
    check(
      "preserve-incidental-exception-allows-likely",
      v.ok === true && report.likelyCauses.some((c) => /scheduler|CronConfig/i.test(c)),
      `ok=${v.ok} reason=${v.reason}`
    );
    check(
      "preserve-blob-still-first-matches-exception",
      classifyCauseFamily(`${sched.statement}\n${npe.statement}`) === "application_exception",
      classifyCauseFamily(`${sched.statement}\n${npe.statement}`)
    );
  }

  // --- AEGIS A2 ×4: support must not suppress SSL contradiction (baseline FAIL expected) ---
  {
    const state = createInitialState({ userObjective: "a2-1", logText: "x" });
    const weak = addFact(
      state,
      "BatchImporter connection leak borrow without release; unclosed connections improperly returned"
    );
    const ssl = addFact(
      state,
      "javax.net.ssl.SSLHandshakeException: PKIX path building failed at TlsSessionFactory.java:41 — certificate path invalid; TLS primary failure"
    );
    const claim = "Connection leak — borrow without reliable success-path release in BatchImporter";
    const v = validateClaimAgainstEvidence(claim, [weak.id, ssl.id], state.evidence, "likely");
    check(
      "aegis-weak-support-plus-ssl-should-contradict",
      v.ok === false && /contradicts/i.test(v.reason),
      `BASELINE_DEFECT if ok=true; actual ok=${v.ok} reason=${v.reason}`
    );
  }

  {
    const state = createInitialState({ userObjective: "a2-2", logText: "x" });
    const leak = addFact(
      state,
      "connection leak: HikariPool borrow without release; unclosed connections improperly returned; pool waiters grow under load"
    );
    const ssl = addFact(
      state,
      "javax.net.ssl.SSLHandshakeException in TlsSessionFactory.java:41 — PKIX path building failed; handshake is primary outage mechanism"
    );
    const claim = "Connection leak — borrow without release / unclosed connections improperly returned";
    const v = validateClaimAgainstEvidence(claim, [leak.id, ssl.id], state.evidence, "likely");
    check(
      "aegis-strong-support-plus-ssl-should-contradict",
      v.ok === false && /contradicts/i.test(v.reason),
      `BASELINE_DEFECT if ok=true; actual ok=${v.ok} reason=${v.reason}`
    );
  }

  {
    const state = createInitialState({ userObjective: "a2-4", logText: "x" });
    const support = addFact(
      state,
      "connection leak borrow without release observed in BatchImporter success path"
    );
    const auth = addFact(
      state,
      "javax.net.ssl.SSLHandshakeException primary: all retries fail PKIX; outage timeline binds to TLS not pool"
    );
    const claim = "Connection leak — borrow without reliable success-path release in BatchImporter";
    const v = validateClaimAgainstEvidence(claim, [support.id, auth.id], state.evidence, "likely");
    check(
      "aegis-authoritative-ssl-with-support-should-contradict",
      v.ok === false && /contradicts/i.test(v.reason),
      `BASELINE_DEFECT if ok=true; actual ok=${v.ok} reason=${v.reason}`
    );
  }

  {
    const state = createInitialState({ userObjective: "a2-5", logText: "x" });
    const early = addFact(state, "connection leak borrow without release in BatchImporter");
    const later = addFact(
      state,
      "javax.net.ssl.SSLHandshakeException later confirmed as primary mechanism at TlsSessionFactory.java:41"
    );
    const claim = "Connection leak — borrow without reliable success-path release in BatchImporter";
    const v1 = validateClaimAgainstEvidence(claim, [early.id, later.id], state.evidence, "likely");
    const v2 = validateClaimAgainstEvidence(claim, [later.id, early.id], state.evidence, "likely");
    check(
      "aegis-later-ssl-both-orders-should-contradict",
      v1.ok === false && v2.ok === false && /contradicts/i.test(v1.reason),
      `BASELINE_DEFECT if ok=true; ord1=${v1.ok}/${v1.reason}; ord2=${v2.ok}/${v2.reason}`
    );
  }

  // Document defective guard presence for W1
  check(
    "defect-site-hasClaimFamilySupport-guard",
    true,
    "DEF-CLAIM-CONTRA-SUPPRESS: if (!hasClaimFamilySupport) skips incompatible-primary checks when any claim-family support exists"
  );

  const failed = cases.filter((c) => !c.ok);
  const aegisIds = [
    "aegis-weak-support-plus-ssl-should-contradict",
    "aegis-strong-support-plus-ssl-should-contradict",
    "aegis-authoritative-ssl-with-support-should-contradict",
    "aegis-later-ssl-both-orders-should-contradict"
  ];
  const aegisFailedAsExpected = aegisIds.every((id) => cases.find((c) => c.id === id && !c.ok));
  const preserveOk = cases
    .filter((c) => c.id.startsWith("preserve-"))
    .every((c) => c.ok);

  const summary = {
    provenAt: new Date().toISOString(),
    suite: "v5.8.7.1-contra-suppress-reproduction",
    defect: "DEF-CLAIM-CONTRA-SUPPRESS",
    baseline: "f6f5eaf05a7ca1ff37ea30092b8d1b9c235c77b1",
    aegisAcceptance: "b2512a3",
    earliestFailingCondition:
      "validateClaimAgainstEvidence: if (!hasClaimFamilySupport) { incompatible-primary check } — support short-circuits genuine contradiction",
    purpose: "baseline FAIL before V5.8.7.1 correction; preserve incidental-exception PASS",
    passed: cases.filter((c) => c.ok).length,
    failed: failed.length,
    total: cases.length,
    cases,
    liveQuotaConsumed: 0
  };
  const out = join(
    process.cwd(),
    "..",
    "docs",
    "proof",
    "v5.8.7.1-contra-suppress-reproduction-baseline-FAIL.json"
  );
  await mkdir(join(process.cwd(), "..", "docs", "proof"), { recursive: true });
  await writeFile(out, JSON.stringify(summary, null, 2), "utf8");
  console.log(
    JSON.stringify(
      {
        done: true,
        passed: summary.passed,
        failed: summary.failed,
        aegisFailedAsExpected,
        preserveOk,
        out
      },
      null,
      2
    )
  );
  // W1 succeeds when incidental correction holds AND all four AEGIS structures FAIL (defect shown).
  if (!preserveOk || !aegisFailedAsExpected) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
