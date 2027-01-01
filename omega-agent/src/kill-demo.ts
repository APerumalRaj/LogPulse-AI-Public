#!/usr/bin/env node
/**
 * Track 01 stop/resume proof:
 * 1. Prefer live LogPulse when /api/health is UP (unless LP_MOCK=1 forced).
 * 2. Spawn on-call job with hang on run_recon.
 * 3. Wait for checkpoint after ingest; SIGKILL child.
 * 4. Resume; assert succeeded + ingest was completed pre-kill + recon was next.
 */
import { spawn } from "node:child_process";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { countToolExecutes } from "./callLog.ts";
import { resumeJob, OMEGA_DIR, modelMode } from "./workflow.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(ROOT, "..");
const DEMO_DIR = join(OMEGA_DIR, "kill-demo");
const CHECKPOINT = join(DEMO_DIR, "checkpoint.json");
const CALL_LOG = join(DEMO_DIR, "tool-executes.jsonl");
const BASE = process.env.LP_BASE_URL || "http://127.0.0.1:8787";

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function detectMockMode(): Promise<{ mock: "0" | "1"; health?: unknown; reason: string }> {
  if (process.env.LP_MOCK === "1") {
    return { mock: "1", reason: "LP_MOCK=1 forced" };
  }
  if (process.env.LP_MOCK === "0" || process.env.LP_REQUIRE_LIVE === "1") {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const health = await res.json();
      if ((health as { status?: string }).status !== "UP") {
        throw new Error(`status=${(health as { status?: string }).status}`);
      }
      return { mock: "0", health, reason: "live health UP" };
    } catch (err) {
      if (process.env.LP_REQUIRE_LIVE === "1" || process.env.LP_MOCK === "0") {
        throw new Error(`Live LogPulse required at ${BASE} but unavailable: ${(err as Error).message}`);
      }
    }
  }
  try {
    const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const health = await res.json();
      if ((health as { status?: string }).status === "UP") {
        return { mock: "0", health, reason: "auto-detected live health UP" };
      }
    }
  } catch {
    /* fall through */
  }
  return { mock: "1", reason: "LogPulse not reachable; using mock fallback" };
}

async function waitForCheckpoint(file: string, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await exists(file)) {
      try {
        const cp = JSON.parse(await readFile(file, "utf8")) as {
          completedNodeIds?: string[];
          nextNodeIds?: string[];
        };
        const done = cp.completedNodeIds || [];
        // Wait until relevance finished so the hang window is inside run_recon.
        if (done.includes("ingest") && done.includes("relevance")) return;
      } catch {
        /* still writing */
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for post-relevance checkpoint at ${file}`);
}

async function main() {
  await rm(DEMO_DIR, { recursive: true, force: true });
  await mkdir(DEMO_DIR, { recursive: true });

  const mode = await detectMockMode();
  const childEnv = {
    ...process.env,
    LP_MOCK: mode.mock,
    LP_HANG_ON: "run_recon",
    LP_HANG_MS: process.env.LP_HANG_MS || "120000",
    LP_OMEGA_DIR: DEMO_DIR,
    LP_TRACE_FILE: join(DEMO_DIR, "traces.jsonl"),
    LP_CALL_LOG: CALL_LOG,
    LP_AUTO_APPROVE: process.env.LP_AUTO_APPROVE || "1",
    LP_BASE_URL: BASE,
    // Track 01 hang window is on run_recon — force finance recon for the durability demo.
    LP_FORCE_RECON: "1",
    LP_CHECK: process.env.LP_CHECK || "LMRECIRSS_MONTH_END"
  };

  console.log(
    JSON.stringify(
      {
        action: "kill-demo-start",
        hangOn: childEnv.LP_HANG_ON,
        mock: mode.mock === "1",
        mockReason: mode.reason,
        model: modelMode(),
        base: BASE,
        checkpoint: CHECKPOINT
      },
      null,
      2
    )
  );

  const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src", "run.ts")], {
    cwd: ROOT,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"]
  });

  let childOut = "";
  child.stdout?.on("data", (b) => {
    childOut += b.toString();
  });
  child.stderr?.on("data", (b) => {
    childOut += b.toString();
    process.stderr.write(b);
  });

  try {
    await waitForCheckpoint(CHECKPOINT, 60_000);
    await new Promise((r) => setTimeout(r, 800));

    const killed = child.kill("SIGKILL");
    console.log(JSON.stringify({ action: "killed-child", pid: child.pid, killed }, null, 2));

    await new Promise<void>((resolve) => {
      child.on("close", () => resolve());
      setTimeout(resolve, 2000);
    });

    const before = JSON.parse(await readFile(CHECKPOINT, "utf8")) as {
      kind?: string;
      completedNodeIds?: string[];
      nextNodeIds?: string[];
    };
    const completed = before.completedNodeIds || [];
    const next = before.nextNodeIds || [];
    if (!completed.includes("ingest") || !completed.includes("relevance")) {
      throw new Error(`Pre-resume checkpoint missing ingest/relevance; got ${JSON.stringify(completed)}`);
    }
    if (!next.includes("recon") && !completed.includes("recon")) {
      throw new Error(`Pre-resume checkpoint should be at recon; next=${JSON.stringify(next)} completed=${JSON.stringify(completed)}`);
    }

    console.log(
      JSON.stringify(
        {
          action: "checkpoint-before-resume",
          kind: before.kind,
          completedNodeIds: completed,
          nextNodeIds: next
        },
        null,
        2
      )
    );

    process.env.LP_HANG_ON = "";
    process.env.LP_OMEGA_DIR = DEMO_DIR;
    process.env.LP_MOCK = mode.mock;
    process.env.LP_TRACE_FILE = childEnv.LP_TRACE_FILE;
    process.env.LP_CALL_LOG = CALL_LOG;
    process.env.LP_AUTO_APPROVE = childEnv.LP_AUTO_APPROVE;
    process.env.LP_BASE_URL = BASE;

    const run = await resumeJob(CHECKPOINT, join(DEMO_DIR, "workflow-runs.json"));
    if (run.status !== "succeeded") {
      throw new Error(`Resume status=${run.status}`);
    }

    const ingestExecutes = await countToolExecutes(CALL_LOG, "ingest_site_logs");
    const reconExecutes = await countToolExecutes(CALL_LOG, "run_recon");
    const policyExecutes = await countToolExecutes(CALL_LOG, "list_site_policy");
    const mailExecutes = await countToolExecutes(CALL_LOG, "verify_mail_dispatch");
    if (ingestExecutes !== 1) {
      throw new Error(`Non-idempotent resume: ingest_site_logs executed ${ingestExecutes} times (want 1)`);
    }
    // Hang is before side effects, so a killed in-flight recon must NOT count as a completed execute.
    if (reconExecutes !== 1) {
      throw new Error(`Expected exactly 1 completed run_recon after resume (got ${reconExecutes})`);
    }
    if (policyExecutes < 1 || mailExecutes < 1) {
      throw new Error(`Expected policy+mail after resume; policy=${policyExecutes} mail=${mailExecutes}`);
    }

    // Duplicate-event replay: second resume on the same completed checkpoint must not re-fire side effects.
    const replay = await resumeJob(CHECKPOINT, join(DEMO_DIR, "workflow-runs-replay.json"));
    if (replay.status !== "succeeded") {
      throw new Error(`Duplicate resume status=${replay.status}`);
    }
    const ingestAfterReplay = await countToolExecutes(CALL_LOG, "ingest_site_logs");
    const reconAfterReplay = await countToolExecutes(CALL_LOG, "run_recon");
    const mailAfterReplay = await countToolExecutes(CALL_LOG, "verify_mail_dispatch");
    if (ingestAfterReplay !== ingestExecutes || reconAfterReplay !== reconExecutes || mailAfterReplay !== mailExecutes) {
      throw new Error(
        `Duplicate resume re-executed tools: ingest ${ingestExecutes}->${ingestAfterReplay}, ` +
          `recon ${reconExecutes}->${reconAfterReplay}, mail ${mailExecutes}->${mailAfterReplay}`
      );
    }

    const result = {
      action: "kill-demo-result",
      track01: "PASS",
      status: run.status,
      output: run.output,
      mock: mode.mock === "1",
      mockReason: mode.reason,
      model: modelMode(),
      assertions: {
        ingestCompletedBeforeKill: completed.includes("ingest"),
        relevanceCompletedBeforeKill: completed.includes("relevance"),
        reconWasNext: next.includes("recon"),
        resumeSucceeded: run.status === "succeeded",
        ingestExecuteOnce: ingestExecutes === 1,
        reconExecutedAfterResume: reconExecutes >= 1,
        policyExecuted: policyExecutes >= 1,
        mailExecuted: mailExecutes >= 1,
        humanApprovalAutoPath: childEnv.LP_AUTO_APPROVE !== "0",
        duplicateResumeNoExtraSideEffects: true
      },
      toolExecuteCounts: {
        ingest_site_logs: ingestExecutes,
        run_recon: reconExecutes,
        list_site_policy: policyExecutes,
        verify_mail_dispatch: mailExecutes
      },
      checkpointBeforeResume: { completedNodeIds: completed, nextNodeIds: next },
      childPreview: childOut.slice(0, 500),
      provenAt: new Date().toISOString()
    };
    await writeFile(join(DEMO_DIR, "result.json"), JSON.stringify(result, null, 2));
    await writeFile(join(DEMO_DIR, "demo-transcript.txt"), JSON.stringify(result, null, 2) + "\n");

    const proofDir = join(REPO, "docs", "proof");
    await mkdir(proofDir, { recursive: true });
    await writeFile(join(proofDir, "kill-resume.json"), JSON.stringify(result, null, 2));
    await writeFile(join(proofDir, "demo-transcript.txt"), JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify(result, null, 2));
    console.log("Track 01 stop/resume + idempotency: PASS");
  } catch (err) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    throw err;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
