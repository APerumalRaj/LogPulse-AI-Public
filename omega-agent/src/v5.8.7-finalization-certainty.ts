/**
 * V5.8.7 W3 — Finalization / certainty integrity after evidence-aware validation.
 * Offline. No held-out GT. No fixture answer hardcoding in product paths.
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
import { mayConfirmCause } from "./v4/causal-discrimination.ts";

type Case = { id: string; ok: boolean; detail: string };
const cases: Case[] = [];

function check(id: string, ok: boolean, detail: string): void {
  cases.push({ id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}: ${detail}`);
}

function mixedSchedulerState() {
  const state = createInitialState({
    userObjective: "missed settlement window",
    logText: "WARN CronConfig timezone skew\njava.lang.NullPointerException at LogSink.java:2"
  });
  const evSched = addEvidence(state, {
    kind: "observed_fact",
    statement:
      "Missed UTC window; CronConfig timezone skew; WindowCoordinator.java:41 scheduler timing localization",
    provenance: `probe@${state.investigationId}`,
    success: true
  });
  const evNpe = addEvidence(state, {
    kind: "observed_fact",
    statement: "java.lang.NullPointerException: sink null at LogSink.java:2",
    provenance: `probe@${state.investigationId}`,
    success: true
  });
  const evSrc = addEvidence(state, {
    kind: "observed_fact",
    statement:
      "repo_read_source WindowCoordinator.java contains throw new IllegalStateException(window closed)",
    provenance: `probe@${state.investigationId}`,
    success: true,
    details: { snippet: "throw new IllegalStateException(window closed);" }
  });
  const claim =
    "Missed UTC window caused by scheduler timing / CronConfig timezone skew at WindowCoordinator.java:41";
  supportHypothesis(state, "h-sched", claim, [evSched.id, evNpe.id, evSrc.id]);
  return { state, claim, evIds: [evSched.id, evNpe.id, evSrc.id] };
}

async function main(): Promise<void> {
  {
    const { state, claim, evIds } = mixedSchedulerState();
    const v = validateClaimAgainstEvidence(claim, evIds, state.evidence, "likely");
    check("w3-validation-allows-likely", v.ok === true, v.reason);
    const report = buildStructuredReport(state);
    check(
      "w3-report-promotes-likely-not-inference",
      report.likelyCauses.some((c) => /scheduler|CronConfig|Missed UTC/i.test(c)) &&
        !report.supportedInferences.some((i) => /scheduler|CronConfig|Missed UTC/i.test(i)),
      `likely=${report.likelyCauses.join("|")} inf=${report.supportedInferences.join("|")}`
    );
    check(
      "w3-incidental-npe-does-not-force-confirmed",
      report.confirmedCauses.length === 0,
      `confirmed=${report.confirmedCauses.join("|")}`
    );
    check(
      "w3-no-false-abstain-missing",
      !report.missingEvidence.some((m) => /Stronger root-cause evidence/i.test(m)),
      report.missingEvidence.join("|")
    );
    check(
      "w3-mayConfirm-scheduler-stays-unconfirmed",
      mayConfirmCause(claim, state) === false,
      "scheduler_timing must remain non-CONFIRMED"
    );
  }

  {
    const state = createInitialState({ userObjective: "npe", logText: "NullPointerException" });
    const ev = addEvidence(state, {
      kind: "observed_fact",
      statement:
        "Java exception NullPointerException at PaymentService.java:44 - cart item null; unhandled null dereference",
      provenance: `probe@${state.investigationId}`,
      success: true
    });
    const claim =
      "NullPointerException in PaymentService.java:44 - cart item null; unhandled null dereference";
    supportHypothesis(state, "h-ex", claim, [ev.id]);
    const report = buildStructuredReport(state);
    check(
      "w3-genuine-exception-still-promotable",
      (report.confirmedCauses.some((c) => /NullPointerException/i.test(c)) ||
        report.likelyCauses.some((c) => /NullPointerException/i.test(c))) &&
        !report.supportedInferences.some((i) => /NullPointerException/i.test(i)),
      `confirmed=${report.confirmedCauses.join("|")} likely=${report.likelyCauses.join("|")} inf=${report.supportedInferences.join("|")}`
    );
  }

  {
    const state = createInitialState({ userObjective: "weak", logText: "noise" });
    const ev = addEvidence(state, {
      kind: "observed_fact",
      statement: "unrelated metric scrape succeeded",
      provenance: `probe@${state.investigationId}`,
      success: true
    });
    supportHypothesis(
      state,
      "h-weak",
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew",
      [ev.id]
    );
    const report = buildStructuredReport(state);
    check(
      "w3-unsupported-demotes-and-abstain-available",
      report.likelyCauses.length === 0 &&
        report.confirmedCauses.length === 0 &&
        (report.supportedInferences.length > 0 ||
          report.missingEvidence.some((m) => /Stronger root-cause evidence/i.test(m))),
      `inf=${report.supportedInferences.join("|")} missing=${report.missingEvidence.join("|")}`
    );
  }

  {
    const state = createInitialState({ userObjective: "cross", logText: "x" });
    const a = addEvidence(state, {
      kind: "observed_fact",
      statement: "Missed UTC window CronConfig timezone skew scheduler timing",
      provenance: `probe@${state.investigationId}`,
      success: true
    });
    const foreign: EvidenceItem = {
      ...a,
      id: "ev-foreign",
      investigationId: "other-investigation-id",
      provenance: "probe@other-investigation-id",
      statement: "Missed UTC window CronConfig timezone skew scheduler timing copy"
    };
    const v = validateClaimAgainstEvidence(
      "Missed UTC window caused by scheduler timing / CronConfig timezone skew",
      [a.id, foreign.id],
      [...state.evidence, foreign],
      "likely"
    );
    check(
      "w3-cross-incident-still-rejected",
      v.ok === false && /multiple investigation identities/i.test(v.reason),
      v.reason
    );
  }

  const failed = cases.filter((c) => !c.ok);
  const summary = {
    provenAt: new Date().toISOString(),
    suite: "v5.8.7-finalization-certainty",
    passed: cases.filter((c) => c.ok).length,
    failed: failed.length,
    total: cases.length,
    cases,
    liveQuotaConsumed: 0
  };
  const out = join(process.cwd(), "..", "docs", "proof", "v5.8.7-finalization-certainty.json");
  await mkdir(join(process.cwd(), "..", "docs", "proof"), { recursive: true });
  await writeFile(out, JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify({ done: true, passed: summary.passed, failed: summary.failed, out }, null, 2));
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
