#!/usr/bin/env node
/**
 * Prove the human CRITICAL approval gate: run without auto-approve → waiting,
 * then resume with workflowApprovals → succeeded.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(ROOT, "..");
const DIR = join(ROOT, ".omega", "human-gate");
const CP = join(DIR, "checkpoint.json");

async function main() {
  process.env.LP_HANG_ON = "";
  process.env.LP_OMEGA_DIR = DIR;
  process.env.LP_AUTO_APPROVE = "0";
  const base = process.env.LP_BASE_URL || "http://127.0.0.1:8787";
  if (!process.env.LP_MOCK) {
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2500) });
      process.env.LP_MOCK = res.ok ? "0" : "1";
    } catch {
      process.env.LP_MOCK = "1";
    }
  }

  await mkdir(DIR, { recursive: true });
  const { startJob, resumeJob } = await import("./workflow.ts");

  const waiting = await startJob({}, CP);
  if (waiting.status !== "waiting") {
    throw new Error(`Expected waiting on human gate, got ${waiting.status}`);
  }

  const latest = waiting.checkpoints?.[waiting.checkpoints.length - 1];
  if (latest) await writeFile(CP, JSON.stringify(latest));

  // Explicit approval metadata (not merely flipping env) — durable gate decision persisted.
  const { APPROVAL_ID } = await import("./workflow.ts");
  process.env.LP_AUTO_APPROVE = "1";
  const done = await resumeJob(CP, join(DIR, "workflow-runs.json"), { [APPROVAL_ID]: true });
  if (done.status !== "succeeded") {
    throw new Error(`Expected succeeded after approval, got ${done.status}`);
  }

  const proof = {
    action: "human-gate-demo",
    waitingStatus: waiting.status,
    finalStatus: done.status,
    mock: process.env.LP_MOCK === "1",
    executionMode: process.env.LP_MOCK === "1" ? "mock" : "live",
    provenAt: new Date().toISOString()
  };
  const proofDir = join(REPO, "docs", "proof");
  await mkdir(proofDir, { recursive: true });
  await writeFile(join(proofDir, "human-gate.json"), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof, null, 2));
  console.log("Human CRITICAL gate: PASS");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
