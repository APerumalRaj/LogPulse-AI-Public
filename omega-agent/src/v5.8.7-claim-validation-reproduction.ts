/**
 * V5.8.7 W1 — Baseline FAIL reproduction: aggregated evidence-family contradiction.
 *
 * Live structure (sanitized / generalized):
 * - Supported non-exception claim (scheduler / leak)
 * - Cited evidence includes incidental NPE frames and/or source with Exception declarations
 * - validateClaimAgainstEvidence classifies concatenated blob as application_exception (first FAMILY_PATTERNS hit)
 * - Hard family mismatch → ok:false → buildStructuredReport demotes to inference → abstain
 *
 * Offline only. No held-out GT. No fixture answer hardcoding in product.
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

function schedulerLiveSequenceState() {
  const state = createInitialState({
    userObjective: "missed settlement window",
    logText:
      "WARN scheduler window miss timezone skew CronConfig\n" +
      "java.lang.NullPointerException: Cannot invoke \"String.length()\" because \"sink\" is null\n" +
      "\tat com.demo.ops.LogSink.write(LogSink.java:2)\n" +
      "\tat com.demo.ops.WindowCoordinator.runWindow(WindowCoordinator.java:41)"
  });
  const evSched = addEvidence(state, {
    kind: "observed_fact",
    statement:
      "Missed UTC window; CronConfig timezone skew; WindowCoordinator.java:41 scheduler timing localization",
    provenance: `probe_signatures@${state.investigationId}`,
    success: true
  });
  const evNpe = addEvidence(state, {
    kind: "observed_fact",
    statement:
      "java.lang.NullPointerException: Cannot invoke \"String.length()\" because \"sink\" is null at LogSink.java:2",
    provenance: `repo_resolve_stack@${state.investigationId}`,
    success: true
  });
  const evSrc = addEvidence(state, {
    kind: "observed_fact",
    statement:
      "repo_read_source WindowCoordinator.java contains throw new IllegalStateException(\"window closed\") declaration",
    provenance: `repo_read_source@${state.investigationId}`,
    success: true,
    details: {
      path: "src/main/java/com/demo/ops/WindowCoordinator.java",
      snippet: "throw new IllegalStateException(\"window closed\");"
    }
  });
  const claim =
    "Missed UTC window caused by scheduler timing / CronConfig timezone skew at WindowCoordinator.java:41";
  // Mimic finalizeReport: attach last mixed observed facts to supported hyp
  supportHypothesis(state, "h-sched", claim, [evSched.id, evNpe.id, evSrc.id]);
  return { state, claim, evIds: [evSched.id, evNpe.id, evSrc.id] };
}

function leakLiveSequenceState() {
  const state = createInitialState({
    userObjective: "pool exhaustion",
    logText:
      "HikariPool - Connection is not available\n" +
      "java.sql.SQLTransientConnectionException: timeout\n" +
      "java.lang.NullPointerException: incidental\n\tat com.demo.LogSink.write(LogSink.java:2)"
  });
  // Mechanism evidence deliberately avoids FAMILY_PATTERNS connection_leak keywords so the
  // concatenated blob's first hit is application_exception (NPE) — reproducing aggregated mismatch.
  const evLeak = addEvidence(state, {
    kind: "observed_fact",
    statement:
      "BatchImporter retains JDBC Connection across request boundary; pool waiters grow under load",
    provenance: `repo_read_source@${state.investigationId}`,
    success: true
  });
  const evNpe = addEvidence(state, {
    kind: "observed_fact",
    statement: "java.lang.NullPointerException: incidental at LogSink.java:2",
    provenance: `repo_resolve_stack@${state.investigationId}`,
    success: true
  });
  const claim = "Connection leak — borrow without reliable success-path release in BatchImporter";
  supportHypothesis(state, "h-leak", claim, [evLeak.id, evNpe.id]);
  return { state, claim, evIds: [evLeak.id, evNpe.id] };
}

async function main(): Promise<void> {
  // --- Scheduler path (A5/L2 class) ---
  {
    const { state, claim, evIds } = schedulerLiveSequenceState();
    check(
      "repro-claim-family-scheduler",
      classifyCauseFamily(claim) === "scheduler_timing",
      `fam=${classifyCauseFamily(claim)}`
    );
    const blob = state.evidence
      .filter((e) => evIds.includes(e.id))
      .map((e) => `${e.statement} ${JSON.stringify(e.details || {})}`)
      .join("\n");
    const evidenceFam = classifyCauseFamily(blob);
    check(
      "repro-blob-first-match-application-exception",
      evidenceFam === "application_exception",
      `evidenceFam=${evidenceFam}`
    );
    const v = validateClaimAgainstEvidence(claim, evIds, state.evidence, "likely");
    check(
      "repro-baseline-FAIL-family-contradiction",
      v.ok === false && /contradicts referenced evidence/i.test(v.reason),
      v.reason
    );
    const report = buildStructuredReport(state);
    check(
      "repro-baseline-FAIL-demoted-to-inference",
      report.likelyCauses.length === 0 &&
        report.confirmedCauses.length === 0 &&
        report.supportedInferences.some((i) => /scheduler|CronConfig|missed UTC/i.test(i)),
      `likely=${report.likelyCauses.join("|")} inf=${report.supportedInferences.join("|")}`
    );
    check(
      "repro-baseline-FAIL-abstain-missing-stronger",
      report.missingEvidence.some((m) => /Stronger root-cause evidence/i.test(m)),
      report.missingEvidence.join("|")
    );
  }

  // --- Leak path (F3 class) ---
  {
    const { state, claim, evIds } = leakLiveSequenceState();
    check(
      "repro-leak-claim-family",
      classifyCauseFamily(claim) === "connection_leak",
      `fam=${classifyCauseFamily(claim)}`
    );
    const v = validateClaimAgainstEvidence(claim, evIds, state.evidence, "likely");
    check(
      "repro-leak-baseline-FAIL-or-blob-mismatch",
      v.ok === false && /contradicts referenced evidence/i.test(v.reason),
      v.reason
    );
    const report = buildStructuredReport(state);
    check(
      "repro-leak-demoted-not-likely",
      !report.likelyCauses.some((c) => /connection leak/i.test(c)) &&
        report.supportedInferences.some((i) => /connection leak/i.test(i)),
      `likely=${report.likelyCauses.join("|")} inf=${report.supportedInferences.join("|")}`
    );
  }

  // Desired invariant (must FAIL on baseline — documents defect)
  {
    const { state, claim, evIds } = schedulerLiveSequenceState();
    const v = validateClaimAgainstEvidence(claim, evIds, state.evidence, "likely");
    check(
      "repro-desired-invariant-mixed-refs-allow-likely",
      v.ok === true,
      `desired=allow likely with incidental exception refs; actual ok=${v.ok} reason=${v.reason}`
    );
  }

  const failed = cases.filter((c) => !c.ok);
  const summary = {
    provenAt: new Date().toISOString(),
    suite: "v5.8.7-claim-validation-reproduction",
    defect: "CLAIM-FAMILY-AGGREGATED-CONTRADICTION",
    earliestDivergence:
      "validateClaimAgainstEvidence: classifyCauseFamily(concatenated evidenceBlob) first-match hard-fails supported non-exception claims",
    purpose: "baseline FAIL evidence before V5.8.7 correction",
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
    "v5.8.7-claim-validation-reproduction-baseline-FAIL.json"
  );
  await mkdir(join(process.cwd(), "..", "docs", "proof"), { recursive: true });
  await writeFile(out, JSON.stringify(summary, null, 2), "utf8");
  console.log(
    JSON.stringify({ done: true, passed: summary.passed, failed: summary.failed, out }, null, 2)
  );
  // W1 succeeds if baseline defect is demonstrated (contradiction FAIL checks pass)
  // and desired-invariant check FAILs (ok=false).
  const defectShown = cases.find((c) => c.id === "repro-baseline-FAIL-family-contradiction")?.ok;
  const desiredStillBroken = cases.find(
    (c) => c.id === "repro-desired-invariant-mixed-refs-allow-likely"
  );
  if (!defectShown) {
    console.error("W1 did not demonstrate aggregated family contradiction");
    process.exit(1);
  }
  if (desiredStillBroken?.ok) {
    console.error("W1 expected desired invariant to FAIL on baseline");
    process.exit(1);
  }
  const setupFailed = failed.filter(
    (c) => c.id !== "repro-desired-invariant-mixed-refs-allow-likely"
  );
  if (setupFailed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
