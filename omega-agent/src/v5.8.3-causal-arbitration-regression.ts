/**
 * V5.8.3 W1 — DEF-BIND-A5 causal-evidence arbitration (offline).
 * Generalized fixtures only. No fixture answer hardcoding in product. No live quota.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateClaimAgainstEvidence } from "./v2/evidence-validate.ts";
import {
  addEvidence,
  createInitialState,
  supportHypothesis,
  type EvidenceItem
} from "./v2/investigation-state.ts";
import {
  classifyCauseFamily,
  gateDiagnosticCompletion,
  mayConfirmCause
} from "./v4/causal-discrimination.ts";
import { refineApplicationExceptionHypothesis } from "./v4/exception-localization.ts";

type Case = { id: string; ok: boolean; detail: string };

const cases: Case[] = [];

function check(id: string, ok: boolean, detail: string): void {
  cases.push({ id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}: ${detail}`);
}

function withStackResolve(
  logText: string,
  summary: string,
  frames?: Array<Record<string, unknown>>
) {
  const state = createInitialState({ userObjective: "causal-arbitration", logText });
  state.completedTools.push({
    name: "repo_resolve_stack",
    at: new Date().toISOString(),
    ok: true,
    summary,
    payload: frames ? { data: { frames } } : undefined
  });
  return state;
}

async function main(): Promise<void> {
  // 1) Genuine scheduler failure + incidental Java exception → preserve scheduler (not LogSink RCA)
  {
    const state = withStackResolve(
      "SettlementScheduler missed UTC window\nCronConfig expression skew\n" +
        "java.lang.NullPointerException: log sink\n\tat com.acme.LogSink.write(LogSink.java:2)",
      "SettlementScheduler.java + LogSink.java:2",
      [
        { method: "com.acme.SettlementScheduler.run", file: "SettlementScheduler.java", line: 40 },
        { method: "com.acme.LogSink.write", file: "LogSink.java", line: 2 }
      ]
    );
    addEvidence(state, {
      kind: "observed_fact",
      statement: "SettlementScheduler missed UTC; incidental NPE at LogSink.java:2",
      provenance: `repo_resolve_stack@${state.investigationId}`,
      success: true
    });
    const proposed = [
      "Missed UTC window caused by SettlementScheduler / CronConfig timezone skew"
    ];
    const gate = gateDiagnosticCompletion(state, proposed);
    const concl = gate.ok ? gate.conclusions.join(" | ") : `redirect:${gate.redirect.action}`;
    check(
      "a5-scheduler-over-incidental-npe",
      gate.ok === true &&
        /SettlementScheduler|CronConfig|timezone|UTC/i.test(concl) &&
        !/LogSink/i.test(concl),
      concl
    );
    check(
      "a5-incidental-not-verified-rca",
      gate.ok === true &&
        (gate.likelyOnly === true || !mayConfirmCause(gate.conclusions[0] || "", state)),
      `likelyOnly=${gate.ok ? gate.likelyOnly : "n/a"}`
    );
  }

  // 2) Genuine Java failure + incidental scheduler symptoms → keep Java mechanism
  {
    const state = withStackResolve(
      "java.util.ConcurrentModificationException\n\tat com.demo.BatchWorker.run(BatchWorker.java:3)\n" +
        "INFO SettlementScheduler tick ok\nCronConfig loaded",
      "BatchWorker.java:3",
      [
        {
          method: "com.demo.BatchWorker.run",
          file: "BatchWorker.java",
          line: 3,
          resolved: "src/main/java/com/demo/BatchWorker.java"
        }
      ]
    );
    addEvidence(state, {
      kind: "observed_fact",
      statement: "ConcurrentModificationException at BatchWorker.java:3",
      provenance: `repo_resolve_stack@${state.investigationId}`,
      success: true
    });
    const proposed = [
      "ConcurrentModificationException in BatchWorker.java:3 during batch mutation"
    ];
    const gate = gateDiagnosticCompletion(state, proposed);
    const concl = gate.ok ? gate.conclusions.join(" | ") : `redirect:${gate.redirect.action}`;
    check(
      "a5-java-over-scheduler-noise",
      gate.ok === true &&
        /ConcurrentModification|BatchWorker/i.test(concl) &&
        !/Missed UTC|timezone skew/i.test(concl),
      concl
    );
  }

  // 3) Multiple competing Java exceptions → abstain (no silent pick)
  {
    const state = withStackResolve(
      "java.lang.IllegalStateException: closed\n\tat com.demo.Cache.get(Cache.java:9)\n" +
        "java.lang.NumberFormatException: bad\n\tat com.demo.Parser.parse(Parser.java:4)",
      "Cache.java:9 Parser.java:4",
      [
        { method: "com.demo.Cache.get", file: "Cache.java", line: 9 },
        { method: "com.demo.Parser.parse", file: "Parser.java", line: 4 }
      ]
    );
    const gate = gateDiagnosticCompletion(state, [
      "IllegalStateException in Cache.java:9 — closed",
      "NumberFormatException in Parser.java:4 — bad"
    ]);
    check(
      "a5-competing-exceptions-abstain",
      gate.ok === false && gate.redirect.action === "abstain",
      gate.ok ? gate.conclusions.join("|") : gate.redirect.rationale
    );
  }

  // 4) Multiple independently supported failure mechanisms → abstain
  {
    const state = withStackResolve(
      "SettlementScheduler missed UTC window\n" +
        "java.lang.IllegalStateException: closed\n\tat com.demo.Cache.get(Cache.java:9)",
      "both",
      [
        { method: "com.acme.SettlementScheduler.run", file: "SettlementScheduler.java", line: 40 },
        { method: "com.demo.Cache.get", file: "Cache.java", line: 9 }
      ]
    );
    const gate = gateDiagnosticCompletion(state, [
      "Missed UTC window caused by SettlementScheduler / CronConfig timezone skew",
      "IllegalStateException in Cache.java:9 — closed"
    ]);
    check(
      "a5-competing-families-abstain",
      gate.ok === false && gate.redirect.action === "abstain",
      gate.ok ? gate.conclusions.join("|") : gate.redirect.rationale
    );
  }

  // 5) Contradictory evidence → replace weaker/misaligned proposed with refined localization
  {
    const state = withStackResolve(
      "java.lang.IllegalStateException: closed\n\tat com.demo.BatchWorker.run(BatchWorker.java:3)",
      "BatchWorker.java:3",
      [
        {
          method: "com.demo.BatchWorker.run",
          file: "BatchWorker.java",
          line: 3,
          resolved: "src/main/java/com/demo/BatchWorker.java"
        }
      ]
    );
    addEvidence(state, {
      kind: "observed_fact",
      statement: "IllegalStateException at BatchWorker.java:3",
      provenance: `repo_resolve_stack@${state.investigationId}`,
      success: true
    });
    const gate = gateDiagnosticCompletion(state, [
      "IllegalStateException in Exception / Integer"
    ]);
    const concl = gate.ok ? gate.conclusions.join(" | ") : `redirect:${gate.redirect.action}`;
    const refined = refineApplicationExceptionHypothesis(state);
    check(
      "a5-contradiction-replaces-weak-localization",
      gate.ok === true && /BatchWorker\.java:3/i.test(concl) && refined.refined,
      concl
    );
  }

  // 6) Insufficient causal evidence → abstain / not verified
  {
    const state = withStackResolve(
      "java.util.ConcurrentModificationException\n\tat com.demo.BatchWorker.run(BatchWorker.java:3)",
      "BatchWorker.java:3"
    );
    const gate = gateDiagnosticCompletion(state, []);
    check(
      "a5-insufficient-not-verified",
      gate.ok === false ||
        (gate.ok &&
          (gate.likelyOnly === true ||
            gate.conclusions.every((c) => !/CONFIRMED|VERIFIED_ROOT_CAUSE/i.test(c)))),
      gate.ok
        ? `ok likelyOnly=${gate.likelyOnly} concl=${gate.conclusions.join("|")}`
        : `redirect=${gate.redirect.action}`
    );
  }

  // 7) Cross-incident / stale evidence rejection
  {
    const state = createInitialState({
      userObjective: "cross",
      logText:
        "java.util.ConcurrentModificationException\n\tat com.demo.BatchWorker.run(BatchWorker.java:3)"
    });
    const ev = addEvidence(state, {
      kind: "observed_fact",
      statement: "ConcurrentModificationException at BatchWorker.java:3",
      provenance: `repo_resolve_stack@${state.investigationId}`,
      success: true
    });
    const foreign: EvidenceItem = {
      ...ev,
      id: "ev-foreign-stale",
      investigationId: "other-investigation-id",
      provenance: "repo_resolve_stack@other-investigation-id"
    };
    const claim = "ConcurrentModificationException at BatchWorker.java:3";
    const cross = validateClaimAgainstEvidence(
      claim,
      [ev.id, foreign.id],
      [...state.evidence, foreign],
      "likely"
    );
    check(
      "a5-cross-incident-rejected",
      cross.ok === false && /multiple investigation|foreign|cross/i.test(cross.reason),
      cross.reason
    );
  }

  // 8) Preserve previously accepted exception localization
  {
    const state = withStackResolve(
      'java.lang.NumberFormatException: For input string: "unlimited"\n' +
        "\tat java.base/java.lang.Integer.parseInt(Integer.java:668)\n" +
        "\tat com.demo.ThresholdParser.parse(ThresholdParser.java:3)",
      "ThresholdParser.java:3",
      [
        { method: "java.lang.Integer", file: "Integer.java", line: 668 },
        {
          method: "com.demo.ThresholdParser.parse",
          file: "ThresholdParser.java",
          line: 3,
          resolved: "src/main/java/com/demo/ThresholdParser.java"
        }
      ]
    );
    addEvidence(state, {
      kind: "observed_fact",
      statement: 'NumberFormatException: For input string: "unlimited" at ThresholdParser.java:3',
      provenance: `probe@${state.investigationId}`,
      success: true
    });
    supportHypothesis(
      state,
      "h-strong",
      "NumberFormatException in ThresholdParser.java:3 — For input string: \"unlimited\"",
      [state.evidence[0].id]
    );
    const gate = gateDiagnosticCompletion(state, [
      "NumberFormatException in ThresholdParser.java:3 — For input string: \"unlimited\""
    ]);
    const concl = gate.ok ? gate.conclusions.join(" | ") : `redirect:${gate.redirect.action}`;
    check(
      "a5-preserve-exception-localization",
      gate.ok && /ThresholdParser\.java:3/i.test(concl) && /unlimited/i.test(concl),
      concl
    );
  }

  // 9) Preserve legitimate scheduler diagnoses (no incidental exception in blob)
  {
    const state = withStackResolve(
      "SettlementScheduler missed UTC window\nCronConfig expression skew",
      "SettlementScheduler.java",
      [
        {
          method: "com.acme.SettlementScheduler.run",
          file: "SettlementScheduler.java",
          line: 10,
          resolved: "src/main/java/com/acme/SettlementScheduler.java"
        }
      ]
    );
    const rationale =
      "Missed UTC window caused by SettlementScheduler / CronConfig timezone skew";
    const gate = gateDiagnosticCompletion(state, [rationale]);
    check(
      "a5-legitimate-scheduler-preserved",
      gate.ok && /SettlementScheduler|CronConfig|timezone|UTC/i.test(gate.conclusions.join(" ")),
      gate.ok ? gate.conclusions.join("|") : "fail"
    );
  }

  // 10) Previously unseen diagnostic family (custom exception) still localized; no APP_TIMEOUT invent
  {
    const state = withStackResolve(
      "com.vendor.WeirdWidgetException: boom\n\tat com.demo.Widget.fire(Widget.java:9)",
      "Widget.java:9",
      [
        {
          method: "com.demo.Widget.fire",
          file: "Widget.java",
          line: 9,
          resolved: "src/main/java/com/demo/Widget.java"
        }
      ]
    );
    addEvidence(state, {
      kind: "observed_fact",
      statement: "WeirdWidgetException at Widget.java:9",
      provenance: `repo_resolve_stack@${state.investigationId}`,
      success: true
    });
    const gate = gateDiagnosticCompletion(state, [
      "WeirdWidgetException in Widget.java:9 — boom"
    ]);
    const concl = gate.ok ? gate.conclusions.join(" | ") : `redirect:${gate.redirect.action}`;
    check(
      "a5-unseen-exception-family",
      gate.ok && /WeirdWidget|Widget\.java:9/i.test(concl) && !/APP_TIMEOUT/i.test(concl),
      concl
    );
    check(
      "a5-family-order-not-scheduler-first",
      classifyCauseFamily(
        "ConcurrentModificationException while SettlementScheduler.tick invoked BatchWorker"
      ) === "application_exception",
      "FAMILY_PATTERNS still Java-before-scheduler for mixed narratives"
    );
  }

  // SSL still privileged over unrelated non-TLS proposal when sslHand
  {
    const state = withStackResolve(
      "javax.net.ssl.SSLHandshakeException\n\tat com.acme.TlsSessionFactory.open(TlsSessionFactory.java:41)",
      "TlsSessionFactory.java:41",
      [
        {
          method: "com.acme.TlsSessionFactory.open",
          file: "TlsSessionFactory.java",
          line: 41,
          resolved: "src/main/java/com/acme/TlsSessionFactory.java"
        }
      ]
    );
    const gate = gateDiagnosticCompletion(state, [
      "Missed UTC window caused by SettlementScheduler / CronConfig timezone skew"
    ]);
    const concl = gate.ok ? gate.conclusions.join(" | ") : `redirect:${gate.redirect.action}`;
    check(
      "a5-ssl-not-overwritten-by-scheduler-proposal",
      gate.ok && /SSL|TLS|handshake|TlsSession/i.test(concl),
      concl
    );
  }

  const failed = cases.filter((c) => !c.ok);
  const summary = {
    provenAt: new Date().toISOString(),
    suite: "v5.8.3-causal-arbitration-regression",
    defect: "DEF-BIND-A5",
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
    "v5.8.3-causal-arbitration-regression.json"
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
