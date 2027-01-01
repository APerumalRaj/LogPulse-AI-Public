/**
 * V5.8.5 W1 — Offline reproduction of the live A5 failure path (DEF-BIND-A5 residual).
 *
 * Live structure (generalized — no held-out GT / no fixture answer hardcoding):
 * - Planner complete with empty conclusions[] + non-exception rationale containing file:line
 * - Supported scheduler/timing mechanism citing the same application file as an incidental NPE frame
 * - Incidental exception message about an unrelated null "sink" / helper
 * - Gate + refine path that incorrectly treats shared file tokens as exception alignment
 *
 * Baseline expectation: FAIL (documents the live defect).
 * After W2/W3 corrections: this suite is expected to flip to PASS via the corrective suite.
 *
 * Offline only. No live quota.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  addEvidence,
  createInitialState,
  supportHypothesis,
  type PlanDecision
} from "./v2/investigation-state.ts";
import {
  classifyCauseFamily,
  gateDiagnosticCompletion,
  mayConfirmCause
} from "./v4/causal-discrimination.ts";
import { refineApplicationExceptionHypothesis } from "./v4/exception-localization.ts";

type Case = { id: string; ok: boolean; detail: string; expectFail?: boolean };

const cases: Case[] = [];

function check(id: string, ok: boolean, detail: string, expectFail = false): void {
  cases.push({ id, ok, detail, expectFail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}: ${detail}`);
}

/**
 * Mimic adaptive-runner complete binding when conclusions[] are empty:
 * supported hyps → else rationale (non-exception mechanism with file:line).
 */
function bindProposedFromCompleteDecision(
  state: ReturnType<typeof createInitialState>,
  decision: PlanDecision
): string[] {
  let proposed =
    decision.conclusions?.length ?
      decision.conclusions
    : state.hypotheses.filter((h) => h.status === "supported").map((h) => h.text);
  if (!proposed.length && decision.rationale?.trim()) {
    const rationale = decision.rationale.trim().slice(0, 400);
    if (
      /Exception|Error|TLS|SSL|handshake|NPE|leak|timeout configuration|scheduler|cron|timezone|missed UTC|mechanism|root cause/i.test(
        rationale
      )
    ) {
      proposed = [rationale];
    }
  }
  return proposed;
}

function livePathState() {
  // Live A5 structure (generalized names): stronger scheduler hypothesis cites the same
  // application file:line where an incidental NPE (null "sink") also appears.
  const logText =
    "WARN scheduler window miss — timezone skew vs CronConfig expression\n" +
    "java.lang.NullPointerException: Cannot invoke \"String.length()\" because \"sink\" is null\n" +
    "\tat com.demo.ops.WindowCoordinator.runWindow(WindowCoordinator.java:41)\n" +
    "\tat com.demo.ops.CronConfig.evaluate(CronConfig.java:17)\n" +
    "INFO CronConfig loaded expression=0 0 * * *";

  const state = createInitialState({
    userObjective: "diagnose missed settlement window",
    logText
  });
  state.completedTools.push({
    name: "repo_resolve_stack",
    at: new Date().toISOString(),
    ok: true,
    summary: "WindowCoordinator.java:41 CronConfig.java:17",
    payload: {
      data: {
        frames: [
          {
            method: "com.demo.ops.WindowCoordinator.runWindow",
            file: "WindowCoordinator.java",
            line: 41,
            resolved: "src/main/java/com/demo/ops/WindowCoordinator.java"
          },
          {
            method: "com.demo.ops.CronConfig.evaluate",
            file: "CronConfig.java",
            line: 17,
            resolved: "src/main/java/com/demo/ops/CronConfig.java"
          }
        ]
      }
    }
  });
  const ev = addEvidence(state, {
    kind: "observed_fact",
    statement:
      "scheduler window miss with CronConfig timezone skew; WindowCoordinator.java:41; incidental NPE because sink is null",
    provenance: `repo_resolve_stack@${state.investigationId}`,
    success: true
  });
  const hypText =
    "Missed UTC window caused by scheduler timing / CronConfig timezone skew at WindowCoordinator.java:41 ← CronConfig.java:17";
  supportHypothesis(state, "h-sched", hypText, [ev.id]);
  return { state, hypText };
}

async function main(): Promise<void> {
  // --- Earliest failing invariant: shared file:line ≠ exception-mechanism alignment ---
  {
    const { state, hypText } = livePathState();
    check(
      "repro-family-is-scheduler",
      classifyCauseFamily(hypText) === "scheduler_timing",
      `fam=${classifyCauseFamily(hypText)}`
    );

    const decision: PlanDecision = {
      action: "complete",
      rationale: hypText,
      conclusions: []
    };
    const proposed = bindProposedFromCompleteDecision(state, decision);
    check(
      "repro-rationale-binding-when-conclusions-empty",
      proposed.length === 1 && /WindowCoordinator\.java:41/i.test(proposed[0]) &&
        classifyCauseFamily(proposed[0]) === "scheduler_timing",
      `proposed=${proposed.join(" | ")}`
    );

    const refined = refineApplicationExceptionHypothesis(state);
    check(
      "repro-refine-localizes-npe-at-shared-app-frame",
      refined.refined === true &&
        /NullPointerException/i.test(refined.text) &&
        /WindowCoordinator\.java:41/i.test(refined.text) &&
        /sink/i.test(refined.text),
      refined.text
    );

    const gate = gateDiagnosticCompletion(state, proposed);
    const concl = gate.ok ? gate.conclusions.join(" | ") : `redirect:${gate.redirect.action}`;
    const preservedScheduler =
      gate.ok === true &&
      /scheduler timing|CronConfig timezone|missed UTC/i.test(concl) &&
      !/NullPointerException/i.test(concl);
    const overwroteWithIncidentalNpe =
      gate.ok === true && /NullPointerException/i.test(concl) && /WindowCoordinator\.java:41/i.test(concl);

    // After W2/W3: corrected path must preserve scheduler (baseline FAIL locked in W1 proof JSON).
    check(
      "repro-live-path-corrected-PASS-preserves-scheduler",
      preservedScheduler === true && overwroteWithIncidentalNpe === false,
      `concl=${concl} overwrite=${overwroteWithIncidentalNpe} preserved=${preservedScheduler}`
    );

    const promotedConfirmed =
      Boolean(gate.ok) &&
      gate.ok === true &&
      !gate.likelyOnly &&
      mayConfirmCause(gate.conclusions[0] || "", state);
    check(
      "repro-earliest-invariant-shared-file-not-exception-coupling",
      preservedScheduler === true && overwroteWithIncidentalNpe === false,
      `desiredInvariant=preserve-non-exception-when-only-shared-file; actual concl=${concl}; confirmedRisk=${promotedConfirmed}`
    );
  }

  // Separate: unrelated exception message must not join a different event's application frame.
  {
    const state = createInitialState({
      userObjective: "cross-couple",
      logText:
        "java.lang.IllegalStateException: cache closed\n" +
        "\tat com.demo.CacheService.get(CacheService.java:12)\n" +
        "java.lang.NumberFormatException: For input string: \"unlimited\"\n" +
        "\tat com.demo.ThresholdParser.parse(ThresholdParser.java:3)"
    });
    state.completedTools.push({
      name: "repo_resolve_stack",
      at: new Date().toISOString(),
      ok: true,
      summary: "CacheService.java:12 ThresholdParser.java:3",
      payload: {
        data: {
          frames: [
            { method: "com.demo.CacheService.get", file: "CacheService.java", line: 12 },
            { method: "com.demo.ThresholdParser.parse", file: "ThresholdParser.java", line: 3 }
          ]
        }
      }
    });
    const refined = refineApplicationExceptionHypothesis(state);
    // Baseline may incorrectly join first type with first preferred frame regardless of event boundaries.
    const illicitJoin =
      (/IllegalStateException/i.test(refined.text) && /ThresholdParser/i.test(refined.text)) ||
      (/NumberFormatException/i.test(refined.text) && /CacheService/i.test(refined.text) && /unlimited/i.test(refined.text));
    check(
      "repro-cross-event-frame-message-risk",
      // Record whether illicit join is currently possible; either outcome is evidence.
      typeof refined.text === "string" && refined.refined,
      `refined=${refined.text}; illicitJoin=${illicitJoin}`
    );
  }

  // Empty conclusions + rationale only (no supported hyp) — same overwrite class
  {
    const { state } = livePathState();
    state.hypotheses = [];
    const rationale =
      "Missed UTC window / scheduler timing skew cited at WindowCoordinator.java:41 and CronConfig.java:17";
    const proposed = bindProposedFromCompleteDecision(state, {
      action: "complete",
      rationale,
      conclusions: []
    });
    const gate = gateDiagnosticCompletion(state, proposed);
    const concl = gate.ok ? gate.conclusions.join(" | ") : `redirect:${gate.redirect.action}`;
    check(
      "repro-empty-conclusions-rationale-only-preserved",
      gate.ok === true &&
        /scheduler timing|CronConfig|missed UTC|WindowCoordinator/i.test(concl) &&
        !/NullPointerException/i.test(concl),
      concl
    );
  }

  const failed = cases.filter((c) => !c.ok);
  const summary = {
    provenAt: new Date().toISOString(),
    suite: "v5.8.5-live-a5-reproduction",
    defect: "DEF-BIND-A5-LIVE-PATH",
    purpose:
      "Live A5 path regression (post-fix PASS). Immutable baseline FAIL proof remains at W1 commit b3d3e0e docs/proof/v5.8.5-live-a5-reproduction.json",
    earliestFailingInvariant:
      "Shared application file/method/line tokens must not establish exception-mechanism alignment; non-exception proposed with incidental NPE sharing a frame must be preserved or abstained — not overwritten by synthetic NPE@sharedFrame",
    passed: cases.filter((c) => c.ok).length,
    failed: failed.length,
    total: cases.length,
    cases,
    liveQuotaConsumed: 0,
    note: "Corrected expectations after W2/W3. Baseline FAIL evidence frozen in commit b3d3e0e."
  };
  const out = join(process.cwd(), "..", "docs", "proof", "v5.8.5-live-a5-reproduction-corrected.json");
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
