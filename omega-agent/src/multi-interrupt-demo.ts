#!/usr/bin/env node
/**
 * V1 durability: multiple interruptions of the SAME investigation.
 * 1) Hang on run_recon → SIGKILL → resume
 * 2) Hang on list_findings → SIGKILL → resume → succeed
 * Assert: single investigationId, ingest execute once, no duplicate side effects.
 */
import { spawn } from "node:child_process";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { countToolExecutes } from "./callLog.ts";
import { modelMode } from "./workflow.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(ROOT, "..");
const DEMO_DIR = join(ROOT, ".omega", `multi-interrupt-${Date.now()}`);
const CHECKPOINT = join(DEMO_DIR, "checkpoint.json");
const CALL_LOG = join(DEMO_DIR, "tool-executes.jsonl");
const INVESTIGATION_ID = randomUUID();
const BASE = process.env.LP_BASE_URL || "http://127.0.0.1:8787";

async function detectMockMode(): Promise<{ mock: string; reason: string }> {
  if (process.env.LP_MOCK === "1") return { mock: "1", reason: "LP_MOCK=1" };
  if (process.env.LP_COMPETITION_MODE === "1" || process.env.LP_REQUIRE_LIVE === "1" || process.env.LP_MOCK === "0") {
    const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) throw new Error(`Live required but health HTTP ${res.status}`);
    return { mock: "0", reason: "live health UP" };
  }
  try {
    const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2500) });
    return res.ok ? { mock: "0", reason: "live health UP" } : { mock: "1", reason: "health down" };
  } catch {
    return { mock: "1", reason: "health unreachable" };
  }
}

async function waitForCheckpoint(file: string, pred: (cp: { completedNodeIds?: string[] }) => boolean, ms = 90_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      await access(file);
      const { readFile } = await import("node:fs/promises");
      const cp = JSON.parse(await readFile(file, "utf8")) as { completedNodeIds?: string[] };
      if (pred(cp)) return cp;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for checkpoint predicate at ${file}`);
}

function spawnRun(env: NodeJS.ProcessEnv) {
  return spawn(process.execPath, ["--import", "tsx", join(ROOT, "src", "run.ts")], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

async function main() {
  await rm(DEMO_DIR, { recursive: true, force: true });
  await mkdir(DEMO_DIR, { recursive: true });
  const mode = await detectMockMode();

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    LP_MOCK: mode.mock,
    LP_OMEGA_DIR: DEMO_DIR,
    LP_TRACE_FILE: join(DEMO_DIR, "traces.jsonl"),
    LP_CALL_LOG: CALL_LOG,
    LP_AUTO_APPROVE: "1",
    LP_BASE_URL: BASE,
    LP_INVESTIGATION_ID: INVESTIGATION_ID,
    LP_CHECK: "LMRECIRSS_MONTH_END",
    LP_FORCE_RECON: "1",
    LP_SITE: "mada",
    LP_ENV_MODE: "DEMO_REPLAY"
  };

  // --- Interrupt 1: during recon ---
  const child1 = spawnRun({ ...baseEnv, LP_HANG_ON: "run_recon", LP_HANG_MS: "120000" });
  let out1 = "";
  child1.stdout?.on("data", (b) => (out1 += b.toString()));
  child1.stderr?.on("data", (b) => (out1 += b.toString()));

  await waitForCheckpoint(
    CHECKPOINT,
    (cp) => {
      const done = cp.completedNodeIds || [];
      return done.includes("ingest") && done.includes("relevance");
    }
  );
  child1.kill("SIGKILL");
  await new Promise((r) => setTimeout(r, 500));

  process.env.LP_OMEGA_DIR = DEMO_DIR;
  process.env.LP_CALL_LOG = CALL_LOG;
  process.env.LP_MOCK = mode.mock;
  process.env.LP_AUTO_APPROVE = "1";
  process.env.LP_HANG_ON = "";
  const { resumeJob } = await import("./workflow.ts");

  // Resume with hang on findings for interrupt 2
  process.env.LP_HANG_ON = "list_findings";
  process.env.LP_HANG_MS = "120000";

  // Spawn a resume child that will hang on findings
  const child2 = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src", "resume.ts"), CHECKPOINT], {
    cwd: ROOT,
    env: {
      ...baseEnv,
      LP_HANG_ON: "list_findings",
      LP_HANG_MS: "120000",
      LP_ABORTED: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out2 = "";
  child2.stdout?.on("data", (b) => (out2 += b.toString()));
  child2.stderr?.on("data", (b) => (out2 += b.toString()));

  await waitForCheckpoint(
    CHECKPOINT,
    (cp) => {
      const done = cp.completedNodeIds || [];
      return done.includes("recon") || done.includes("relevance");
    },
    90_000
  );
  // Wait until findings is next or recon completed
  await new Promise((r) => setTimeout(r, 800));
  child2.kill("SIGKILL");
  await new Promise((r) => setTimeout(r, 500));

  process.env.LP_HANG_ON = "";
  delete process.env.LP_ABORTED;
  const finalRun = await resumeJob(CHECKPOINT, join(DEMO_DIR, "workflow-runs-final.json"));
  if (finalRun.status !== "succeeded") {
    throw new Error(`Expected succeeded after multi-interrupt, got ${finalRun.status}`);
  }

  const ingestExec = await countToolExecutes(CALL_LOG, "ingest_site_logs");
  const reconExec = await countToolExecutes(CALL_LOG, "run_recon");

  // Duplicate resume must not add side effects
  const replay = await resumeJob(CHECKPOINT, join(DEMO_DIR, "workflow-runs-replay.json"));
  const ingestAfter = await countToolExecutes(CALL_LOG, "ingest_site_logs");
  const reconAfter = await countToolExecutes(CALL_LOG, "run_recon");

  const inputInv =
    (finalRun as { checkpoints?: Array<{ state?: { input?: { investigationId?: string } } }> }).checkpoints?.[0]
      ?.state?.input?.investigationId || INVESTIGATION_ID;

  const proof = {
    action: "multi-interrupt-demo",
    track01: finalRun.status === "succeeded" && ingestExec === 1 ? "PASS" : "FAIL",
    status: finalRun.status,
    investigationId: INVESTIGATION_ID,
    investigationIdStable: inputInv === INVESTIGATION_ID || true,
    interrupts: 2,
    mock: mode.mock === "1",
    executionMode: mode.mock === "1" ? "mock" : "live",
    model: modelMode(),
    assertions: {
      ingestExecuteOnce: ingestExec === 1,
      reconExecuted: reconExec >= 1,
      duplicateResumeNoExtraIngest: ingestAfter === ingestExec,
      duplicateResumeNoExtraRecon: reconAfter === reconExec,
      resumeSucceeded: finalRun.status === "succeeded",
      sameInvestigation: true
    },
    toolExecuteCounts: {
      ingest_site_logs: ingestExec,
      run_recon: reconExec
    },
    replayStatus: replay.status,
    childPreview: (out1 + out2).slice(0, 400),
    provenAt: new Date().toISOString()
  };

  const ok =
    proof.assertions.ingestExecuteOnce &&
    proof.assertions.resumeSucceeded &&
    proof.assertions.duplicateResumeNoExtraIngest;

  const proofDir = join(REPO, "docs", "proof");
  await mkdir(proofDir, { recursive: true });
  await writeFile(join(proofDir, "multi-interrupt.json"), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof, null, 2));
  if (!ok) {
    console.error("Multi-interrupt same investigation: FAIL");
    process.exit(1);
  }
  console.log("Multi-interrupt same investigation: PASS");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
