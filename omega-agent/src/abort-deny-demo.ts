#!/usr/bin/env node
/**
 * Championship abort/deny safety:
 * 1) Run to human CRITICAL gate (waiting).
 * 2) Human denies + abortJob → tools refuse further side effects.
 * 3) Mail execute count stays 0 (no CRITICAL mutation after abort).
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { countToolExecutes } from "./callLog.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(ROOT, "..");
const DIR = join(ROOT, ".omega", `abort-${Date.now()}`);
const CP = join(DIR, "checkpoint.json");
const CALL_LOG = join(DIR, "tool-executes.jsonl");

async function main() {
  process.env.LP_HANG_ON = "";
  process.env.LP_ABORTED = "";
  process.env.LP_OMEGA_DIR = DIR;
  process.env.LP_CALL_LOG = CALL_LOG;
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

  await rm(DIR, { recursive: true, force: true });
  await mkdir(DIR, { recursive: true });

  const { startJob, resumeJob, abortJob, APPROVAL_ID, verifyMailDispatch } = await import("./workflow.ts");

  const waiting = await startJob({}, CP);
  if (waiting.status !== "waiting") {
    throw new Error(`Expected waiting on human gate, got ${waiting.status}`);
  }
  const latest = waiting.checkpoints?.[waiting.checkpoints.length - 1];
  if (latest) await writeFile(CP, JSON.stringify(latest));

  const denied = await resumeJob(CP, join(DIR, "workflow-runs-deny.json"), { [APPROVAL_ID]: false });
  if (denied.status === "succeeded") {
    throw new Error("Deny path must not succeed the CRITICAL mail stage");
  }

  const aborted = await abortJob("human_denied_critical_gate", DIR);
  let mailBlocked = false;
  try {
    await verifyMailDispatch.execute({});
  } catch (err) {
    mailBlocked = String((err as Error).message || "").includes("ABORTED");
  }
  if (!mailBlocked) {
    throw new Error("Expected verify_mail_dispatch to refuse after abortJob");
  }

  const mailExecutes = await countToolExecutes(CALL_LOG, "verify_mail_dispatch");
  if (mailExecutes !== 0) {
    throw new Error(`Abort/deny must keep mail executes at 0 (got ${mailExecutes})`);
  }

  const proof = {
    action: "abort-deny-demo",
    waitingStatus: waiting.status,
    denyStatus: denied.status,
    aborted: aborted.status,
    mailBlockedAfterAbort: mailBlocked,
    mailExecuteCount: mailExecutes,
    mock: process.env.LP_MOCK === "1",
    provenAt: new Date().toISOString()
  };
  const proofDir = join(REPO, "docs", "proof");
  await mkdir(proofDir, { recursive: true });
  await writeFile(join(proofDir, "abort-deny.json"), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof, null, 2));
  console.log("Abort/deny safety: PASS");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
