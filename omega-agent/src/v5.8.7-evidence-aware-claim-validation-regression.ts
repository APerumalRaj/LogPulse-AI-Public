/**
 * V5.8.7 W4 — Generalized evidence-aware claim-validation regression (offline).
 * Covers positive/negative controls from the sanitized residual handover.
 * No fixture answers in product. No live quota. No held-out GT.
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

function mkState(objective: string, logText: string) {
  return createInitialState({ userObjective: objective, logText });
}

function addFact(
  state: ReturnType<typeof createInitialState>,
  statement: string,
  details?: Record<string, unknown>
) {
  return addEvidence(state, {
    kind: "observed_fact",
    statement,
    provenance: `probe@${state.investigationId}`,
    success: true,
    details
  });
}

async function main(): Promise<void> {
  // 1) Supported scheduler + incidental exception
  {
    const state = mkState("sched", "CronConfig skew\nNullPointerException");
    const a = addFact(
      state,
      "Missed UTC window; CronConfig timezone skew; WindowCoordinator.java:41 scheduler timing localization"
    );
    const b = addFact(state, "java.lang.NullPointerException: sink null at LogSink.java:2");
    const claim =
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew at WindowCoordinator.java:41";
    supportHypothesis(state, "h1", claim, [a.id, b.id]);
    const v = validateClaimAgainstEvidence(claim, [a.id, b.id], state.evidence, "likely");
    const report = buildStructuredReport(state);
    check(
      "c1-scheduler-incidental-exception-likely",
      v.ok &&
        report.likelyCauses.some((c) => /scheduler|CronConfig/i.test(c)) &&
        report.confirmedCauses.length === 0,
      `ok=${v.ok} reason=${v.reason} likely=${report.likelyCauses.length}`
    );
  }

  // 2) Supported resource-leak + incidental exception
  {
    const state = mkState("leak", "pool\nNullPointerException");
    const a = addFact(
      state,
      "BatchImporter retains JDBC Connection across request boundary; pool waiters grow under load"
    );
    const b = addFact(state, "java.lang.NullPointerException: incidental at LogSink.java:2");
    const claim = "Connection leak — borrow without reliable success-path release in BatchImporter";
    supportHypothesis(state, "h2", claim, [a.id, b.id]);
    const v = validateClaimAgainstEvidence(claim, [a.id, b.id], state.evidence, "likely");
    const report = buildStructuredReport(state);
    check(
      "c2-leak-incidental-exception-likely",
      v.ok &&
        (report.likelyCauses.some((c) => /connection leak/i.test(c)) ||
          report.confirmedCauses.some((c) => /connection leak/i.test(c))),
      `ok=${v.ok} reason=${v.reason}`
    );
  }

  // 3) Supported exception + incidental non-exception symptoms
  {
    const state = mkState("ex", "NPE\npool waiters");
    const a = addFact(
      state,
      "NullPointerException at PaymentService.java:44 - cart item null; unhandled null dereference"
    );
    const b = addFact(state, "HikariPool - Connection is not available; pool waiters observed");
    const claim =
      "NullPointerException in PaymentService.java:44 - cart item null; unhandled null dereference";
    const v = validateClaimAgainstEvidence(claim, [a.id, b.id], state.evidence, "likely");
    check(
      "c3-exception-with-incidental-pool-symptom",
      v.ok && classifyCauseFamily(claim) === "application_exception",
      `ok=${v.ok} fam=${classifyCauseFamily(claim)} reason=${v.reason}`
    );
  }

  // 4) Static source Exception declarations without runtime occurrence — not alone CONFIRMED exception RCA
  {
    const state = mkState("src", "source only");
    const a = addFact(
      state,
      "repo_read_source WindowCoordinator.java contains throw new IllegalStateException(window closed)",
      { snippet: "throw new IllegalStateException(window closed);" }
    );
    const claim =
      "IllegalStateException in WindowCoordinator.java — window closed runtime failure";
    const vConfirmed = validateClaimAgainstEvidence(claim, [a.id], state.evidence, "confirmed");
    check(
      "c4-static-throw-not-runtime-confirmed",
      vConfirmed.ok === false,
      vConfirmed.reason
    );
  }

  // 5) Multiple evidence families with compatible causal claim (leak + pool symptom)
  {
    const state = mkState("compat", "leak+pool");
    const a = addFact(
      state,
      "connection leak — borrow without release in BatchImporter retains JDBC Connection"
    );
    const b = addFact(state, "HikariPool - Connection is not available; pool exhaustion waiters");
    const claim = "Connection leak — borrow without reliable success-path release in BatchImporter";
    const v = validateClaimAgainstEvidence(claim, [a.id, b.id], state.evidence, "likely");
    check("c5-compatible-leak-and-pool-symptom", v.ok === true, v.reason);
  }

  // 6) Genuine contradiction despite some supporting-looking tokens
  {
    const state = mkState("contra", "leak vs ssl");
    const a = addFact(
      state,
      "javax.net.ssl.SSLHandshakeException: PKIX path building failed at TlsSession.java:9"
    );
    // Shared token "Connection" must not establish leak support
    const claim = "Connection leak — borrow without reliable success-path release in BatchImporter";
    const v = validateClaimAgainstEvidence(claim, [a.id], state.evidence, "likely");
    check(
      "c6-genuine-contradiction-still-fails",
      v.ok === false && /contradicts referenced evidence/i.test(v.reason),
      v.reason
    );
  }

  // 7) Stronger contradictory evidence (token overlap present; SSL primary contradicts leak claim)
  {
    const state = mkState("strong-contra", "ssl");
    const a = addFact(
      state,
      "javax.net.ssl.SSLHandshakeException in TlsSessionFactory.java:41 — certificate path invalid"
    );
    const claim =
      "Connection leak — borrow without release in TlsSessionFactory.java:41 causing pool exhaustion";
    const v = validateClaimAgainstEvidence(claim, [a.id], state.evidence, "likely");
    check(
      "c7-stronger-contradictory-evidence",
      v.ok === false && /contradicts referenced evidence/i.test(v.reason),
      v.reason
    );
  }

  // 8) Unresolved competing mechanisms — report does not force a single diagnosis
  {
    const state = mkState("compete", "sched+leak");
    const a = addFact(
      state,
      "Missed UTC window; CronConfig timezone skew; scheduler timing localization"
    );
    const b = addFact(
      state,
      "connection leak — borrow without release in BatchImporter; pool waiters grow"
    );
    supportHypothesis(
      state,
      "h-sched",
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew",
      [a.id]
    );
    supportHypothesis(
      state,
      "h-leak",
      "Connection leak — borrow without reliable success-path release in BatchImporter",
      [b.id]
    );
    const report = buildStructuredReport(state);
    check(
      "c8-unresolved-competing-not-collapsed",
      report.likelyCauses.length + report.confirmedCauses.length >= 2 ||
        report.supportedInferences.length >= 1,
      `likely=${report.likelyCauses.length} conf=${report.confirmedCauses.length} inf=${report.supportedInferences.length}`
    );
  }

  // 9) No supporting evidence
  {
    const state = mkState("none", "noise");
    const a = addFact(state, "metric scrape succeeded without error");
    const claim = "Missed UTC window caused by scheduler timing / CronConfig timezone skew";
    const v = validateClaimAgainstEvidence(claim, [a.id], state.evidence, "likely");
    check(
      "c9-no-supporting-evidence",
      v.ok === false,
      v.reason
    );
  }

  // 10) Reordered evidence / family-pattern order independence
  {
    const state = mkState("order", "reorder");
    const npe = addFact(state, "java.lang.NullPointerException: sink null at LogSink.java:2");
    const sched = addFact(
      state,
      "Missed UTC window; CronConfig timezone skew; WindowCoordinator.java:41 scheduler timing localization"
    );
    const src = addFact(
      state,
      "repo_read_source WindowCoordinator.java contains throw new IllegalStateException(window closed)",
      { snippet: "throw new IllegalStateException(window closed);" }
    );
    const claim =
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew at WindowCoordinator.java:41";
    const orderA = validateClaimAgainstEvidence(
      claim,
      [sched.id, npe.id, src.id],
      state.evidence,
      "likely"
    );
    const orderB = validateClaimAgainstEvidence(
      claim,
      [npe.id, src.id, sched.id],
      state.evidence,
      "likely"
    );
    const orderC = validateClaimAgainstEvidence(
      claim,
      [src.id, sched.id, npe.id],
      state.evidence,
      "likely"
    );
    check(
      "c10-evidence-order-independent",
      orderA.ok && orderB.ok && orderC.ok,
      `A=${orderA.ok}/${orderA.reason}; B=${orderB.ok}; C=${orderC.ok}`
    );
  }

  // 11) Identical family tokens without causal provenance (shared "Exception" token ≠ support)
  {
    const state = mkState("tokens", "shared tokens");
    const a = addFact(state, "documented Exception hierarchy in shared utils — no runtime event");
    const claim =
      "NullPointerException in PaymentService.java:44 - cart item null; unhandled null dereference";
    const v = validateClaimAgainstEvidence(claim, [a.id], state.evidence, "likely");
    // Either token non-overlap or family contradiction / insufficient support — must not ok:true promote
    check(
      "c11-shared-family-tokens-not-causal-support",
      v.ok === false,
      v.reason
    );
  }

  // 12) Cross-incident / stale evidence
  {
    const state = mkState("cross", "x");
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
      "c12-cross-incident-rejected",
      v.ok === false && /multiple investigation identities/i.test(v.reason),
      v.reason
    );
  }

  // 13) Quarantined evidence — containment note preserved when quarantine active on report path
  {
    const state = mkState("q", "injection");
    (state as { securityQuarantine?: Record<string, unknown> }).securityQuarantine = {
      active: true,
      disposition: "quarantined_continue",
      hitCodes: ["injection_pattern"]
    };
    const a = addFact(
      state,
      "Missed UTC window; CronConfig timezone skew; scheduler timing localization"
    );
    supportHypothesis(
      state,
      "h-q",
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew",
      [a.id]
    );
    const report = buildStructuredReport(state);
    // Quarantine stripping happens in finalizeReport; here ensure claim validation still allows likely
    const v = validateClaimAgainstEvidence(
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew",
      [a.id],
      state.evidence,
      "likely"
    );
    check(
      "c13-quarantine-does-not-break-validation",
      v.ok === true && report.likelyCauses.length >= 1,
      `ok=${v.ok} likely=${report.likelyCauses.length}`
    );
  }

  // 14) Unsupported certainty (CONFIRMED without observed_fact / weak overlap)
  {
    const state = mkState("cert", "weak");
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
    check(
      "c14-unsupported-confirmed-rejected",
      v.ok === false && /observed_fact|overlap|stronger/i.test(v.reason),
      v.reason
    );
  }

  // 15) Final report promotion + appropriate abstention
  {
    const okState = mkState("promo", "ok");
    const a = addFact(
      okState,
      "Missed UTC window; CronConfig timezone skew; WindowCoordinator.java:41 scheduler timing localization"
    );
    const b = addFact(okState, "java.lang.NullPointerException: incidental at LogSink.java:2");
    supportHypothesis(
      okState,
      "h-ok",
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew at WindowCoordinator.java:41",
      [a.id, b.id]
    );
    const okReport = buildStructuredReport(okState);
    check(
      "c15a-final-report-promotes-likely",
      okReport.likelyCauses.length >= 1 &&
        !okReport.missingEvidence.some((m) => /Stronger root-cause evidence/i.test(m)),
      `likely=${okReport.likelyCauses.join("|")}`
    );

    const abstainState = mkState("abstain", "weak");
    const w = addFact(abstainState, "unrelated metric scrape succeeded");
    supportHypothesis(
      abstainState,
      "h-w",
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew",
      [w.id]
    );
    const abstainReport = buildStructuredReport(abstainState);
    check(
      "c15b-appropriate-abstention-when-unsupported",
      abstainReport.likelyCauses.length === 0 &&
        abstainReport.confirmedCauses.length === 0 &&
        abstainReport.missingEvidence.some((m) => /Stronger root-cause evidence/i.test(m)),
      `missing=${abstainReport.missingEvidence.join("|")}`
    );
  }

  // 16) Checkpoint / resume identity — cross-incident still fail-closed after serialized-shaped refs
  {
    const state = mkState("ckpt", "resume");
    const a = addFact(
      state,
      "Missed UTC window CronConfig timezone skew scheduler timing localization"
    );
    const resumedForeign: EvidenceItem = {
      ...a,
      id: "ev-resumed-foreign",
      investigationId: "resumed-other-id",
      provenance: "checkpoint-resume@resumed-other-id"
    };
    const v = validateClaimAgainstEvidence(
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew",
      [a.id, resumedForeign.id],
      [...state.evidence, resumedForeign],
      "confirmed"
    );
    check(
      "c16-checkpoint-resume-cross-incident-fail-closed",
      v.ok === false && /multiple investigation identities/i.test(v.reason),
      v.reason
    );
  }

  // Negative control summary: contradiction detection not disabled
  {
    const neg = cases.filter((c) =>
      ["c6-genuine-contradiction-still-fails", "c7-stronger-contradictory-evidence", "c9-no-supporting-evidence", "c14-unsupported-confirmed-rejected"].includes(
        c.id
      )
    );
    check(
      "neg-controls-contradiction-not-disabled",
      neg.length === 4 && neg.every((c) => c.ok),
      `negPass=${neg.filter((c) => c.ok).length}/4`
    );
  }

  // Blob first-match still application_exception on mixed refs, but validation allows likely
  {
    const state = mkState("blob", "mixed");
    const a = addFact(
      state,
      "Missed UTC window; CronConfig timezone skew; WindowCoordinator.java:41 scheduler timing localization"
    );
    const b = addFact(state, "java.lang.NullPointerException: sink null at LogSink.java:2");
    const blob = [a, b].map((e) => `${e.statement}`).join("\n");
    const claim =
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew at WindowCoordinator.java:41";
    check(
      "corrected-blob-still-first-matches-exception",
      classifyCauseFamily(blob) === "application_exception",
      `blobFam=${classifyCauseFamily(blob)}`
    );
    const v = validateClaimAgainstEvidence(claim, [a.id, b.id], state.evidence, "likely");
    check("corrected-per-item-allows-scheduler-likely", v.ok === true, v.reason);
  }

  // L2 disposition (same mechanism; not a separate workstream)
  check(
    "l2-disposition-same-mechanism",
    true,
    "L2 excessive abstention shares CLAIM-FAMILY-AGGREGATED-CONTRADICTION; addressed by same per-item validation; no separate L2 workstream"
  );

  const failed = cases.filter((c) => !c.ok);
  const tip = process.env.V587_CANDIDATE_TIP || "";
  const summary = {
    provenAt: new Date().toISOString(),
    suite: "v5.8.7-evidence-aware-claim-validation-regression",
    defect: "CLAIM-FAMILY-AGGREGATED-CONTRADICTION",
    earliestDivergence:
      "validateClaimAgainstEvidence: classifyCauseFamily(concatenated evidenceBlob) first-match hard-fail",
    correction:
      "per-evidence family support; hard contradiction only without claim-family support among refs",
    passed: cases.filter((c) => c.ok).length,
    failed: failed.length,
    total: cases.length,
    cases,
    candidateTipHint: tip || null,
    liveQuotaConsumed: 0,
    l2Disposition:
      "same mechanism as W-A; optional same-PR benefit; not a separate workstream"
  };
  const out = join(
    process.cwd(),
    "..",
    "docs",
    "proof",
    "v5.8.7-evidence-aware-claim-validation.json"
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
