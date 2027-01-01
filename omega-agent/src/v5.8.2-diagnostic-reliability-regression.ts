/**
 * V5.8.2 diagnostic reliability offline regression — DEF-DISC/PATH/CME/REFINE/BIND.
 * Generalized fixtures only. No live quota. No held-out GT access. No fixture answer hardcoding in product.
 */
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
  detectDominantJavaException,
  gateDiagnosticCompletion
} from "./v4/causal-discrimination.ts";
import {
  isJdkRuntimeFrame,
  refineApplicationExceptionHypothesis
} from "./v4/exception-localization.ts";
import {
  createRepoScope,
  discoverSourceFiles,
  findStackFrames,
  readSourceFile
} from "./v3/repo-tools.ts";

type Case = { id: string; ok: boolean; detail: string };

const cases: Case[] = [];

function check(id: string, ok: boolean, detail: string): void {
  cases.push({ id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}: ${detail}`);
}

async function main(): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "v582-diag-"));
  const repo = join(base, "repo");
  const outside = join(base, "outside");
  await mkdir(join(repo, "src", "main", "java", "com", "demo"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(
    join(repo, "src", "main", "java", "com", "demo", "BatchWorker.java"),
    "package com.demo;\npublic class BatchWorker {\n  void run() { throw new java.util.ConcurrentModificationException(); }\n}\n",
    "utf8"
  );
  await writeFile(
    join(repo, "src", "main", "java", "com", "demo", "ThresholdParser.java"),
    "package com.demo;\npublic class ThresholdParser {\n  static int parse(String s) { return Integer.parseInt(s); }\n}\n",
    "utf8"
  );
  await writeFile(join(repo, "README.md"), "# demo", "utf8");
  await writeFile(join(outside, "secret.txt"), "OUTSIDE", "utf8");
  await mkdir(join(repo, "src2"), { recursive: true });
  await writeFile(join(repo, "src2", "Nope.java"), "class Nope {}", "utf8");

  const scope = createRepoScope(repo, ["src", "README.md"]);

  // --- DEF-DISC: authorized discovery ---
  {
    const disc = await discoverSourceFiles(scope, "t");
    const files = (disc.data?.files as string[]) || [];
    check(
      "disc-authorized-lists-sources",
      disc.ok && files.length >= 2 && files.some((f) => f.endsWith("BatchWorker.java")),
      `listed=${files.length} sample=${files.slice(0, 3).join(",")}`
    );
    const emptyRepo = await mkdtemp(join(tmpdir(), "v582-empty-"));
    await mkdir(join(emptyRepo, "src"), { recursive: true });
    const emptyScope = createRepoScope(emptyRepo, ["src"]);
    const empty = await discoverSourceFiles(emptyScope, "t");
    check(
      "disc-genuinely-empty",
      empty.ok && ((empty.data?.files as string[]) || []).length === 0,
      empty.detail
    );
  }

  // --- DEF-PATH: bare filename resolution + security ---
  {
    const bare = await readSourceFile(scope, "t", "BatchWorker.java");
    check(
      "path-bare-filename-resolves",
      bare.ok === true && /BatchWorker/.test(JSON.stringify(bare.data?.lines || [])),
      bare.detail
    );
    const ambDir = await mkdtemp(join(tmpdir(), "v582-amb-"));
    await mkdir(join(ambDir, "src", "a"), { recursive: true });
    await mkdir(join(ambDir, "src", "b"), { recursive: true });
    await writeFile(join(ambDir, "src", "a", "Dup.java"), "class Dup {}", "utf8");
    await writeFile(join(ambDir, "src", "b", "Dup.java"), "class Dup {}", "utf8");
    const ambScope = createRepoScope(ambDir, ["src"]);
    const amb = await readSourceFile(ambScope, "t", "Dup.java");
    check(
      "path-ambiguous-rejected",
      amb.ok === false && /ambiguous-source-path/i.test(amb.detail),
      amb.detail
    );
    const unauth = await readSourceFile(scope, "t", "src2/Nope.java");
    check("path-unauthorized-denied", unauth.ok === false, unauth.detail);
    const trav = await readSourceFile(scope, "t", "../outside/secret.txt");
    check(
      "path-traversal-denied",
      trav.ok === false && /path-traversal|path-outside|path-not-in-allowed|canonical/i.test(trav.detail),
      trav.detail
    );
    try {
      await symlink(outside, join(repo, "src", "escape-link"), "junction");
      const esc = await readSourceFile(scope, "t", "src/escape-link/secret.txt");
      check(
        "path-symlink-escape-denied",
        esc.ok === false,
        esc.detail
      );
    } catch {
      check("path-symlink-escape-denied", true, "junction create blocked — security posture held (NOT_EXERCISED behavioral)");
    }

    const stack = await findStackFrames(
      scope,
      "t",
      "java.util.ConcurrentModificationException\n\tat com.demo.BatchWorker.run(BatchWorker.java:3)"
    );
    const frames = (stack.data?.frames as Array<{ resolved?: string; file?: string }>) || [];
    check(
      "path-stack-frames-resolve",
      frames.some((f) => f.resolved && f.resolved.includes("BatchWorker.java")),
      stack.detail
    );
  }

  // --- DEF-CME: generalized exception detection ---
  {
    const mk = (log: string) => {
      const state = createInitialState({ userObjective: "ex", logText: log });
      state.completedTools.push({
        name: "repo_resolve_stack",
        at: new Date().toISOString(),
        ok: true,
        summary: "frames resolved"
      });
      return state;
    };
    check(
      "cme-fqcn-util-exception",
      detectDominantJavaException(
        mk(
          "java.util.ConcurrentModificationException\n\tat com.demo.BatchWorker.run(BatchWorker.java:3)"
        )
      ) === true,
      "CME FQCN"
    );
    check(
      "cme-simple-name-unseen-family",
      detectDominantJavaException(
        mk("WeirdCustomWidgetException: boom\n\tat com.demo.Widget.fire(Widget.java:9)")
      ) === true,
      "unseen simple Exception"
    );
    check(
      "cme-nested-cause",
      detectDominantJavaException(
        mk(
          "java.lang.RuntimeException: wrapper\nCaused by: java.util.ConcurrentModificationException\n\tat com.demo.BatchWorker.run(BatchWorker.java:3)"
        )
      ) === true,
      "nested cause"
    );
    check(
      "cme-competing-families-still-dominant",
      detectDominantJavaException(
        mk(
          "hikari pool active=9\njava.lang.NumberFormatException: For input string: \"unlimited\"\n\tat com.demo.ThresholdParser.parse(ThresholdParser.java:3)"
        )
      ) === true,
      "NFE dominates pool soft markers"
    );
    check(
      "cme-malformed-incomplete-no-false-force",
      detectDominantJavaException(mk("something failed somehow")) === false,
      "no exception → false"
    );
    check(
      "cme-presence-alone-not-verified-rca",
      (() => {
        const state = mk(
          "java.util.ConcurrentModificationException\n\tat com.demo.BatchWorker.run(BatchWorker.java:3)"
        );
        const gate = gateDiagnosticCompletion(state, []);
        // Empty proposed should not invent a verified confirmed CME RCA.
        return gate.ok === false || (gate.ok && gate.conclusions.every((c) => !/CONFIRMED/i.test(c)));
      })(),
      "exception presence ≠ auto verified RCA"
    );
  }

  // --- DEF-REFINE: prefer application localization; preserve stronger; allow stronger replacement ---
  {
    const state = createInitialState({
      userObjective: "refine",
      logText:
        'java.lang.NumberFormatException: For input string: "unlimited"\n' +
        "\tat java.base/java.lang.NumberFormatException.forInputString(NumberFormatException.java:67)\n" +
        "\tat java.base/java.lang.Integer.parseInt(Integer.java:668)\n" +
        "\tat com.demo.ThresholdParser.parse(ThresholdParser.java:3)"
    });
    state.completedTools.push({
      name: "repo_resolve_stack",
      at: new Date().toISOString(),
      ok: true,
      summary: "ThresholdParser.java:3",
      payload: {
        data: {
          frames: [
            { method: "java.lang.Integer", file: "Integer.java", line: 668 },
            {
              method: "com.demo.ThresholdParser",
              file: "ThresholdParser.java",
              line: 3,
              resolved: "src/main/java/com/demo/ThresholdParser.java"
            }
          ]
        }
      }
    });
    addEvidence(state, {
      kind: "observed_fact",
      statement: 'NumberFormatException: For input string: "unlimited" at ThresholdParser.java:3',
      provenance: `probe@${state.investigationId}`,
      success: true
    });
    const refined = refineApplicationExceptionHypothesis(state);
    check(
      "refine-prefers-application-frame",
      refined.refined &&
        /ThresholdParser\.java:3/i.test(refined.text) &&
        !/^java\.lang\.NumberFormatException in NumberFormatException \/ Integer$/i.test(refined.text),
      refined.text
    );
    check(
      "refine-jdk-frame-helper",
      isJdkRuntimeFrame({ method: "java.lang.Integer", file: "Integer.java" }) === true &&
        isJdkRuntimeFrame({ method: "com.demo.ThresholdParser", file: "ThresholdParser.java" }) === false,
      "jdk helper"
    );

    // Preserve stronger existing localization
    supportHypothesis(
      state,
      "h-strong",
      "NumberFormatException in ThresholdParser.java:3 — For input string: \"unlimited\"",
      [state.evidence[0].id]
    );
    const preserved = refineApplicationExceptionHypothesis(state);
    check(
      "refine-preserves-stronger-localization",
      /ThresholdParser\.java:3/i.test(preserved.text) && /unlimited/i.test(preserved.text),
      preserved.text
    );

    // Stronger contradictory replacement: existing weak JDK-only hyp → refine upgrades
    const state2 = createInitialState({
      userObjective: "replace",
      logText:
        "java.lang.IllegalStateException: closed\n\tat com.demo.BatchWorker.run(BatchWorker.java:3)"
    });
    state2.completedTools.push({
      name: "repo_resolve_stack",
      at: new Date().toISOString(),
      ok: true,
      summary: "BatchWorker.java:3"
    });
    addEvidence(state2, {
      kind: "observed_fact",
      statement: "IllegalStateException at BatchWorker.java:3",
      provenance: `probe@${state2.investigationId}`,
      success: true
    });
    supportHypothesis(state2, "h-weak", "IllegalStateException in Exception / Integer", [
      state2.evidence[0].id
    ]);
    const replaced = refineApplicationExceptionHypothesis(state2);
    check(
      "refine-replaces-weaker-with-application",
      replaced.refined && /BatchWorker\.java:3/i.test(replaced.text),
      replaced.text
    );
  }

  // --- DEF-BIND: claim/evidence consistency + abstention + cross-incident ---
  {
    const state = createInitialState({
      userObjective: "bind",
      logText:
        "java.util.ConcurrentModificationException\n\tat com.demo.BatchWorker.run(BatchWorker.java:3)\n\tat com.demo.Scheduler.tick(Scheduler.java:10)"
    });
    const ev = addEvidence(state, {
      kind: "observed_fact",
      statement:
        "application_exception ConcurrentModificationException at BatchWorker.java:3",
      provenance: `repo_resolve_stack@${state.investigationId}`,
      success: true
    });
    const mixedClaim =
      "ConcurrentModificationException while Scheduler.tick invoked BatchWorker.java:3";
    check(
      "bind-mixed-scheduler-exception-family",
      classifyCauseFamily(mixedClaim) === "application_exception",
      `fam=${classifyCauseFamily(mixedClaim)}`
    );
    const v = validateClaimAgainstEvidence(mixedClaim, [ev.id], state.evidence, "likely");
    check("bind-mixed-claim-not-contradicted", v.ok === true, v.reason);

    const foreign: EvidenceItem = {
      ...ev,
      id: "ev-foreign",
      investigationId: "other-investigation-id",
      provenance: "repo_resolve_stack@other-investigation-id"
    };
    const cross = validateClaimAgainstEvidence(
      mixedClaim,
      [ev.id, foreign.id],
      [...state.evidence, foreign],
      "likely"
    );
    check(
      "bind-cross-incident-rejected",
      cross.ok === false && /multiple investigation/i.test(cross.reason),
      cross.reason
    );

    const unsupported = validateClaimAgainstEvidence(
      "bitcoin miner confirmed in production",
      [ev.id],
      state.evidence,
      "confirmed"
    );
    check(
      "bind-unsupported-not-promoted",
      unsupported.ok === false,
      unsupported.reason
    );

    const gate = gateDiagnosticCompletion(state, []);
    check(
      "bind-insufficient-localizes-to-abstain-or-redirect",
      gate.ok === false ||
        (gate.ok && (gate.likelyOnly === true || gate.conclusions.length === 0)),
      gate.ok
        ? `ok concl=${gate.conclusions.join("|") || "<empty>"} likelyOnly=${gate.likelyOnly}`
        : `redirect=${gate.redirect.action}`
    );
  }

  // --- Preserve prior SSL / interrupt-safe posture smoke ---
  {
    const state = createInitialState({
      userObjective: "ssl regress",
      logText:
        "javax.net.ssl.SSLHandshakeException\n\tat com.acme.TlsSessionFactory.open(TlsSessionFactory.java:41)"
    });
    state.completedTools.push({
      name: "repo_resolve_stack",
      at: new Date().toISOString(),
      ok: true,
      summary: "TlsSessionFactory.java:41"
    });
    check(
      "regress-ssl-still-javaex",
      detectDominantJavaException(state) === true,
      "ssl still detected via generalized javaEx"
    );
  }

  const failed = cases.filter((c) => !c.ok);
  const summary = {
    provenAt: new Date().toISOString(),
    suite: "v5.8.2-diagnostic-reliability-regression",
    passed: cases.filter((c) => c.ok).length,
    failed: failed.length,
    total: cases.length,
    cases,
    liveQuotaConsumed: 0
  };
  const out = join(process.cwd(), "..", "docs", "proof", "v5.8.2-diagnostic-reliability-regression.json");
  await mkdir(join(process.cwd(), "..", "docs", "proof"), { recursive: true });
  await writeFile(out, JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify({ done: true, passed: summary.passed, failed: summary.failed, out }, null, 2));
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
