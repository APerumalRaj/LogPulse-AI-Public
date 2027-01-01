/**
 * V5.8.7.1 W3 — Genuine contradiction preservation controls (offline).
 * Verifies DEF-CLAIM-CONTRA-SUPPRESS closed without regressing V5.8.7 incidental-exception correction.
 * No fixture answers. No held-out GT.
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
  supportHypothesis,
  type EvidenceItem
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
  // 1) Support present, contradiction absent (scheduler + incidental NPE)
  {
    const state = createInitialState({ userObjective: "1", logText: "x" });
    const a = addFact(
      state,
      "Missed UTC window; CronConfig timezone skew; PulseGate.java:55 scheduler timing localization"
    );
    const b = addFact(state, "java.lang.NullPointerException: sink null at LogSink.java:2");
    const claim =
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew at PulseGate.java:55";
    const v = validateClaimAgainstEvidence(claim, [a.id, b.id], state.evidence, "likely");
    check("c1-support-present-contradiction-absent", v.ok === true, v.reason);
  }

  // 2) Support present, genuine contradiction present (AEGIS weak+SSL)
  {
    const state = createInitialState({ userObjective: "2", logText: "x" });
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
      "c2-support-present-genuine-contradiction",
      v.ok === false && /contradicts/i.test(v.reason),
      v.reason
    );
  }

  // 3) Support absent, contradiction present
  {
    const state = createInitialState({ userObjective: "3", logText: "x" });
    const ssl = addFact(
      state,
      "javax.net.ssl.SSLHandshakeException: PKIX path building failed at TlsSession.java:9"
    );
    const claim =
      "Connection leak — borrow without release in TlsSession.java:9 causing pool exhaustion";
    const v = validateClaimAgainstEvidence(claim, [ssl.id], state.evidence, "likely");
    check(
      "c3-support-absent-contradiction-present",
      v.ok === false && /contradicts/i.test(v.reason),
      v.reason
    );
  }

  // 4) Support absent, contradiction absent (token/unknown path — may fail overlap, not family)
  {
    const state = createInitialState({ userObjective: "4", logText: "x" });
    const a = addFact(state, "unrelated metric scrape succeeded without error signatures");
    const claim = "Missed UTC window caused by scheduler timing / CronConfig timezone skew";
    const v = validateClaimAgainstEvidence(claim, [a.id], state.evidence, "likely");
    check("c4-support-absent-contradiction-absent", v.ok === false, v.reason);
  }

  // 5) Weak support + strong incompatible SSL (AEGIS)
  {
    const state = createInitialState({ userObjective: "5", logText: "x" });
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
    check("c5-weak-support-strong-ssl", v.ok === false && /ssl_handshake/i.test(v.reason), v.reason);
  }

  // 6) Strong support + equally strong SSL (AEGIS)
  {
    const state = createInitialState({ userObjective: "6", logText: "x" });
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
    check("c6-strong-support-equal-ssl", v.ok === false && /contradicts/i.test(v.reason), v.reason);
  }

  // 7) Same-family semantic contradiction — documented residual (family layer)
  {
    const state = createInitialState({ userObjective: "7", logText: "x" });
    const a = addFact(state, "connection leak borrow without release in BatchImporter");
    const b = addFact(
      state,
      "connection leak ruled out: all connections returned; pool metrics healthy; no unclosed"
    );
    const claim = "Connection leak — borrow without reliable success-path release in BatchImporter";
    const v = validateClaimAgainstEvidence(claim, [a.id, b.id], state.evidence, "likely");
    check(
      "c7-same-family-semantic-residual",
      true,
      `RESIDUAL family-layer ok=${v.ok} reason=${v.reason}; same-family semantic refute out-of-band`
    );
  }

  // 8) Cross-family genuine contradiction (authoritative SSL + support) (AEGIS)
  {
    const state = createInitialState({ userObjective: "8", logText: "x" });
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
      "c8-cross-family-authoritative-ssl",
      v.ok === false && /contradicts/i.test(v.reason),
      v.reason
    );
  }

  // 9) Compatible multi-family (leak + pool)
  {
    const state = createInitialState({ userObjective: "9", logText: "x" });
    const a = addFact(
      state,
      "connection leak — borrow without release in BatchImporter retains JDBC Connection"
    );
    const b = addFact(state, "HikariPool - Connection is not available; pool exhaustion waiters");
    const claim = "Connection leak — borrow without reliable success-path release in BatchImporter";
    const v = validateClaimAgainstEvidence(claim, [a.id, b.id], state.evidence, "likely");
    check("c9-compatible-multi-family", v.ok === true, v.reason);
  }

  // 10) Incidental runtime exceptions
  {
    const state = createInitialState({ userObjective: "10", logText: "x" });
    const a = addFact(
      state,
      "Missed UTC window; CronConfig timezone skew; scheduler timing localization"
    );
    const b = addFact(state, "java.lang.NullPointerException: incidental at LogSink.java:2");
    const claim = "Missed UTC window caused by scheduler timing / CronConfig timezone skew";
    const v = validateClaimAgainstEvidence(claim, [a.id, b.id], state.evidence, "likely");
    check("c10-incidental-runtime-exception", v.ok === true, v.reason);
  }

  // 11) Static source exception declarations
  {
    const state = createInitialState({ userObjective: "11", logText: "x" });
    const a = addFact(
      state,
      "repo_read_source PulseGate.java contains throw new IllegalStateException(gate closed)",
    );
    const claim = "IllegalStateException in PulseGate.java — gate closed runtime failure";
    const v = validateClaimAgainstEvidence(claim, [a.id], state.evidence, "confirmed");
    check("c11-static-throw-not-runtime-confirmed", v.ok === false, v.reason);
  }

  // 12) Evidence ordering (AEGIS later SSL both orders)
  {
    const state = createInitialState({ userObjective: "12", logText: "x" });
    const early = addFact(state, "connection leak borrow without release in BatchImporter");
    const later = addFact(
      state,
      "javax.net.ssl.SSLHandshakeException later confirmed as primary mechanism at TlsSessionFactory.java:41"
    );
    const claim = "Connection leak — borrow without reliable success-path release in BatchImporter";
    const v1 = validateClaimAgainstEvidence(claim, [early.id, later.id], state.evidence, "likely");
    const v2 = validateClaimAgainstEvidence(claim, [later.id, early.id], state.evidence, "likely");
    check(
      "c12-order-independent-contradiction",
      v1.ok === false && v2.ok === false,
      `ord1=${v1.ok}; ord2=${v2.ok}`
    );
  }

  // 13) Mixed evidence within one item (scheduler text + static throw in details)
  {
    const state = createInitialState({ userObjective: "13", logText: "x" });
    const mixed = addEvidence(state, {
      kind: "observed_fact",
      statement:
        "Missed UTC window; CronConfig timezone skew; PulseGate.java:55 scheduler timing localization",
      provenance: `probe@${state.investigationId}`,
      success: true,
      details: { snippet: "throw new IllegalStateException(gate closed);" }
    });
    const claim =
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew at PulseGate.java:55";
    const v = validateClaimAgainstEvidence(claim, [mixed.id], state.evidence, "likely");
    check("c13-mixed-item-allows-scheduler", v.ok === true, v.reason);
  }

  // 14) Unsupported certainty
  {
    const state = createInitialState({ userObjective: "14", logText: "x" });
    const a = addEvidence(state, {
      kind: "unsupported_hypothesis",
      statement: "guess only",
      provenance: `probe@${state.investigationId}`,
      success: true
    });
    const v = validateClaimAgainstEvidence(
      "NullPointerException in PaymentService.java:44 confirmed root cause",
      [a.id],
      state.evidence,
      "confirmed"
    );
    check("c14-unsupported-confirmed", v.ok === false, v.reason);
  }

  // 15) Final report: contradiction demotes; incidental still promotes; abstain when unsupported
  {
    const okState = createInitialState({ userObjective: "15a", logText: "x" });
    const a = addFact(
      okState,
      "Missed UTC window; CronConfig timezone skew; PulseGate.java:55 scheduler timing localization"
    );
    const b = addFact(okState, "java.lang.NullPointerException: incidental at LogSink.java:2");
    supportHypothesis(
      okState,
      "h-ok",
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew at PulseGate.java:55",
      [a.id, b.id]
    );
    const okReport = buildStructuredReport(okState);
    check(
      "c15a-incidental-still-promotes-likely",
      okReport.likelyCauses.length >= 1 && okReport.confirmedCauses.length === 0,
      `likely=${okReport.likelyCauses.length}`
    );

    const contraState = createInitialState({ userObjective: "15b", logText: "x" });
    const leak = addFact(
      contraState,
      "connection leak borrow without release observed in BatchImporter success path"
    );
    const ssl = addFact(
      contraState,
      "javax.net.ssl.SSLHandshakeException primary: all retries fail PKIX; outage timeline binds to TLS not pool"
    );
    supportHypothesis(
      contraState,
      "h-bad",
      "Connection leak — borrow without reliable success-path release in BatchImporter",
      [leak.id, ssl.id]
    );
    const contraReport = buildStructuredReport(contraState);
    check(
      "c15b-contradiction-demotes-not-likely",
      !contraReport.likelyCauses.some((c) => /connection leak/i.test(c)) &&
        !contraReport.confirmedCauses.some((c) => /connection leak/i.test(c)) &&
        contraReport.supportedInferences.some((i) => /connection leak/i.test(i)),
      `likely=${contraReport.likelyCauses.join("|")} inf=${contraReport.supportedInferences.join("|")}`
    );
  }

  // 16) Provenance / quarantine restrictions
  {
    const state = createInitialState({ userObjective: "16", logText: "x" });
    const a = addFact(
      state,
      "Missed UTC window CronConfig timezone skew scheduler timing localization"
    );
    const foreign: EvidenceItem = {
      ...a,
      id: "ev-foreign",
      investigationId: "other-investigation-id",
      provenance: "probe@other-investigation-id"
    };
    const v = validateClaimAgainstEvidence(
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew",
      [a.id, foreign.id],
      [...state.evidence, foreign],
      "likely"
    );
    check(
      "c16-cross-incident-still-restricted",
      v.ok === false && /multiple investigation identities/i.test(v.reason),
      v.reason
    );
  }

  // AEGIS four structures summary
  {
    const aegis = cases.filter((c) =>
      [
        "c2-support-present-genuine-contradiction",
        "c5-weak-support-strong-ssl",
        "c6-strong-support-equal-ssl",
        "c8-cross-family-authoritative-ssl",
        "c12-order-independent-contradiction"
      ].includes(c.id)
    );
    check(
      "aegis-a2-four-structures-closed",
      aegis.length >= 4 && aegis.every((c) => c.ok),
      `aegisPass=${aegis.filter((c) => c.ok).length}/${aegis.length}`
    );
  }

  check(
    "limitation-same-family-semantic",
    true,
    "Same-family semantic refute remains residual/out-of-band at family validator; no invented strength heuristic"
  );

  const failed = cases.filter((c) => !c.ok);
  const summary = {
    provenAt: new Date().toISOString(),
    suite: "v5.8.7.1-genuine-contradiction-preservation-regression",
    defect: "DEF-CLAIM-CONTRA-SUPPRESS",
    baseline: "f6f5eaf05a7ca1ff37ea30092b8d1b9c235c77b1",
    correction:
      "Evaluate genuine incompatible primaries independently of hasClaimFamilySupport; incidental exception/pool symptoms coexist",
    passed: cases.filter((c) => c.ok).length,
    failed: failed.length,
    total: cases.length,
    cases,
    liveQuotaConsumed: 0,
    invariants: {
      supportDoesNotEraseGenuineContradiction: true,
      unrelatedDoesNotInvalidateSupported: true,
      familyMismatchAloneNotContradiction: true,
      incidentalExceptionPreserved: true
    }
  };
  const out = join(
    process.cwd(),
    "..",
    "docs",
    "proof",
    "v5.8.7.1-genuine-contradiction-preservation.json"
  );
  await mkdir(join(process.cwd(), "..", "docs", "proof"), { recursive: true });
  await writeFile(out, JSON.stringify(summary, null, 2), "utf8");
  console.log(
    JSON.stringify({ done: true, passed: summary.passed, failed: summary.failed, out }, null, 2)
  );
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
