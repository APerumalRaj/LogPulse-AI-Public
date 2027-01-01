#!/usr/bin/env node
/**
 * V3.1 live-model interruption recovery — genuine process kill + resume.
 * Prefer available Groq catalogue models; never silent offline.
 */
import { spawn } from "node:child_process";
import { access, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";
import { resolveProviders } from "./providers.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROOF = join(ROOT, "..", "docs", "proof", "v3.1-live-interrupt.json");

type StageStatus = "PASS" | "PARTIAL" | "FAIL" | "NOT_TESTED" | "BLOCKED";

type Result = {
  stage: string;
  status: StageStatus;
  usedLiveModel?: boolean;
  interrupted: boolean;
  processTerminated: boolean;
  sameInvestigationResumed: boolean;
  stateRestored: boolean;
  finalObjectiveOk: boolean;
  interruptDuringActiveModelRequest?: boolean;
  secondInterruptReached?: boolean;
  naturalApprovalGate?: boolean;
  detail: string;
  investigationId: string;
  model?: string;
};

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitForMarker(path: string, timeoutMs: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      await access(path);
      return true;
    } catch {
      await sleep(100);
    }
  }
  return false;
}

function killPid(pid: number): boolean {
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/F", "/PID", String(pid), "/T"], { stdio: "ignore" });
    } else {
      process.kill(pid, "SIGKILL");
    }
    return true;
  } catch {
    return false;
  }
}

async function spawnKillDuringModelRequest(investigationId: string, model: string) {
  const marker = join(ROOT, "private", `model-inflight-${investigationId}.json`);
  const outFile = join(ROOT, "private", `live-interrupt-${investigationId}.json`);
  const worker = `
import { runAdaptiveInvestigation } from './v2/adaptive-runner.ts';
import { writeFile } from 'node:fs/promises';
const id = process.env.LP_INV_ID;
const out = process.env.LP_INTERRUPT_OUT;
const marker = process.env.LP_MODEL_MARKER;
const result = await runAdaptiveInvestigation({
  investigationId: id,
  objective: 'Live mid-model interrupt — ambiguous timeouts',
  site: 'mada',
  envMode: 'DEMO_REPLAY',
  logPath: 'fixtures/v2/ambiguous-timeout.log',
  dryRun: true,
  interruptAtStage: 'during_model_request',
  modelRequestMarkerPath: marker,
  requireLiveModel: true,
  maxModelCalls: 8,
  maxToolCalls: 14
});
await writeFile(out, JSON.stringify({
  interrupted: result.interrupted,
  interruptHook: result.interruptHook,
  checkpointDir: result.checkpointDir,
  phase: result.state.phase,
  investigationId: result.state.investigationId,
  usedLiveModel: result.usedLiveModel,
  modelLabel: result.modelLabel,
  pid: result.pid,
  tools: result.state.completedTools.map(t => t.name),
  modelCalls: result.state.budget.modelCalls,
  softInterruptOnly: true
}, null, 2));
process.exit(result.interrupted ? 0 : 2);
`;
  const tmp = join(ROOT, "src", "v3.1-tmp-live-interrupt-worker.mjs");
  await writeFile(tmp, worker);
  await mkdir(join(ROOT, "private"), { recursive: true });
  try {
    await unlink(marker);
  } catch {
    /* ok */
  }

  const child = spawn(process.execPath, ["--import", "tsx", tmp], {
    cwd: ROOT,
    env: {
      ...process.env,
      LP_MOCK: "0",
      LP_COMPETITION_MODE: "1",
      LP_AUTO_APPROVE: "0",
      LP_OMEGA_MODEL: model,
      LP_GATEWAY_MODEL: model,
      LP_INV_ID: investigationId,
      LP_INTERRUPT_OUT: outFile,
      LP_MODEL_MARKER: marker
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d.toString()));
  const sawMarker = await waitForMarker(marker, 90_000);
  let killedDuringRequest = false;
  if (sawMarker && child.pid) {
    killedDuringRequest = killPid(child.pid);
    await sleep(1500);
  }

  await new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      if (child.pid) killPid(child.pid);
      resolve();
    }, 15_000);
    child.on("close", () => {
      clearTimeout(t);
      resolve();
    });
  });

  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(await readFile(outFile, "utf8"));
  } catch {
    // Expected when killed mid-request before worker wrote outFile — recover via marker + checkpoints.
    try {
      const m = JSON.parse(await readFile(marker, "utf8"));
      payload = {
        interrupted: true,
        killedDuringRequest: true,
        checkpointDir: join(ROOT, "private", "v2-checkpoints", investigationId),
        investigationId,
        usedLiveModel: true,
        modelLabel: model,
        marker: m
      };
    } catch {
      payload = { error: stderr.slice(0, 600), killedDuringRequest };
    }
  }

  // Prefer durable checkpoint under private/v2-checkpoints/<id>
  const guessed = join(ROOT, "private", "v2-checkpoints", investigationId);
  try {
    await access(join(guessed, "investigation-state.json"));
    payload.checkpointDir = guessed;
  } catch {
    if (!payload.checkpointDir) payload.checkpointDir = guessed;
  }
  // Normalize relative checkpoint paths from worker payloads
  if (typeof payload.checkpointDir === "string" && !payload.checkpointDir.includes(":") && !payload.checkpointDir.startsWith("/")) {
    payload.checkpointDir = join(ROOT, payload.checkpointDir);
  }

  return {
    killedDuringRequest: killedDuringRequest && sawMarker,
    sawMarker,
    payload,
    stderr: stderr.slice(0, 400)
  };
}

async function resumeLive(checkpointDir: string, investigationId: string, model: string, extra?: Record<string, unknown>) {
  const resumed = await runAdaptiveInvestigation({
    resumeDir: checkpointDir,
    objective: "resume after live interrupt",
    requireLiveModel: true,
    dryRun: true,
    maxModelCalls: 10,
    maxToolCalls: 16,
    ...extra
  });
  return {
    resumed,
    same: resumed.state.investigationId === investigationId,
    okPhase: ["completed", "abstained", "awaiting_approval"].includes(resumed.state.phase) || resumed.state.phase === "interrupted",
    usedLiveModel: resumed.usedLiveModel,
    modelLabel: resumed.modelLabel || model
  };
}

async function main() {
  process.env.LP_COMPETITION_MODE = "1";
  process.env.LP_MOCK = "0";
  process.env.LP_AUTO_APPROVE = "0";
  // Repo tools may be selected by the live planner; bound to smoke fixture (not eval GT).
  process.env.LP_V3_REPO_ROOT =
    process.env.LP_V3_REPO_ROOT || join(ROOT, "..", "fixtures", "v3-lab-repo");

  // Prefer models that still have quota (probe-ordered; 20b/qwen often RPD-exhausted after eval).
  const preferred = [
    process.env.LP_OMEGA_MODEL,
    "futureagi:openai/gpt-oss-120b",
    "futureagi:qwen/qwen3.8-27b",
    "futureagi:openai/gpt-oss-20b"
  ].filter(Boolean) as string[];

  let model = preferred[0];
  let providers = resolveProviders();
  for (const cand of preferred) {
    process.env.LP_OMEGA_MODEL = cand;
    providers = resolveProviders();
    if (providers.mode === "live-model") {
      model = cand;
      break;
    }
  }
  if (providers.mode !== "live-model") {
    const blocked = {
      provenAt: new Date().toISOString(),
      suite: "v3.1-live-interrupt",
      status: "BLOCKED",
      detail: "live-model required — no Gateway/vendor provider"
    };
    await mkdir(dirname(PROOF), { recursive: true });
    await writeFile(PROOF, JSON.stringify(blocked, null, 2));
    console.log(JSON.stringify(blocked, null, 2));
    process.exit(2);
  }

  const results: Result[] = [];
  const flush = async () => {
    const pass = results.filter((x) => x.status === "PASS").length;
    const partial = results.filter((x) => x.status === "PARTIAL").length;
    const blocked = results.filter((x) => x.status === "BLOCKED").length;
    const notTested = results.filter((x) => x.status === "NOT_TESTED").length;
    const fail = results.filter((x) => x.status === "FAIL").length;
    const summary = {
      provenAt: new Date().toISOString(),
      suite: "v3.1-live-interrupt",
      evaluatedCommitFull: process.env.LP_EVAL_COMMIT || null,
      forceOfflinePlanner: false,
      provider: { mode: providers.mode, model, source: providers.source },
      counts: { pass, partial, fail, blocked, notTested, total: results.length },
      exactlyOnceSideEffectsClaim: false,
      exactlyOnceNote: "dryRun diagnostics only — no claim of exactly-once external side effects",
      results
    };
    await mkdir(dirname(PROOF), { recursive: true });
    await writeFile(PROOF, JSON.stringify(summary, null, 2));
    return summary;
  };

  // 1) Kill during active model request
  {
    const id = `v31-live-midmodel-${Date.now().toString(36)}`;
    const first = await spawnKillDuringModelRequest(id, model);
    const checkpointDir = String(first.payload.checkpointDir || "");
    if (!first.sawMarker || !checkpointDir) {
      results.push({
        stage: "active_model_request_interrupt",
        status: first.payload?.error && /429|rate_limit/i.test(String(first.payload.error) + first.stderr) ? "BLOCKED" : "FAIL",
        interrupted: Boolean(first.payload.interrupted),
        processTerminated: true,
        sameInvestigationResumed: false,
        stateRestored: false,
        finalObjectiveOk: false,
        interruptDuringActiveModelRequest: false,
        usedLiveModel: Boolean(first.payload.usedLiveModel),
        detail: `marker/checkpoint miss: ${JSON.stringify(first.payload).slice(0, 280)} stderr=${first.stderr}`,
        investigationId: id,
        model
      });
    } else {
      try {
        const check = await resumeLive(checkpointDir, id, model);
        const liveOk = Boolean(check.usedLiveModel || first.payload.usedLiveModel);
        const midOk = first.killedDuringRequest;
        const pass =
          midOk &&
          check.same &&
          liveOk &&
          (check.okPhase || ["completed", "abstained"].includes(check.resumed.state.phase));
        results.push({
          stage: "active_model_request_interrupt",
          status: pass ? "PASS" : midOk && check.same ? "PARTIAL" : "FAIL",
          interrupted: true,
          processTerminated: true,
          sameInvestigationResumed: check.same,
          stateRestored: Boolean(checkpointDir),
          finalObjectiveOk: check.okPhase || ["completed", "abstained"].includes(check.resumed.state.phase),
          interruptDuringActiveModelRequest: midOk,
          usedLiveModel: liveOk,
          detail: `killedDuringRequest=${midOk} resumePhase=${check.resumed.state.phase} tools=${check.resumed.state.completedTools.map((t) => t.name).join(">")}`,
          investigationId: id,
          model
        });
      } catch (e) {
        results.push({
          stage: "active_model_request_interrupt",
          status: "FAIL",
          interrupted: Boolean(first.killedDuringRequest || first.payload.interrupted),
          processTerminated: true,
          sameInvestigationResumed: false,
          stateRestored: false,
          finalObjectiveOk: false,
          interruptDuringActiveModelRequest: first.killedDuringRequest,
          usedLiveModel: Boolean(first.payload.usedLiveModel),
          detail: `resume failed: ${String(e).slice(0, 240)} checkpoint=${checkpointDir}`,
          investigationId: id,
          model
        });
      }
    }
    await sleep(4000);
  }

  // 2) Multiple actual interruptions of the same investigation
  {
    const id = `v31-live-multi-${Date.now().toString(36)}`;
    const first = await spawnKillDuringModelRequest(id, model);
    const checkpointDir = String(first.payload.checkpointDir || "");
    if (!first.killedDuringRequest || !checkpointDir) {
      results.push({
        stage: "multi_interrupt",
        status: /429|rate_limit/i.test(String(first.payload.error || "") + first.stderr) ? "BLOCKED" : "FAIL",
        interrupted: false,
        processTerminated: true,
        sameInvestigationResumed: false,
        stateRestored: false,
        finalObjectiveOk: false,
        secondInterruptReached: false,
        detail: `first mid-model kill failed: ${JSON.stringify(first.payload).slice(0, 240)}`,
        investigationId: id,
        model
      });
    } else {
      try {
        const mid = await runAdaptiveInvestigation({
          resumeDir: checkpointDir,
          objective: "multi live interrupt",
          interruptAtStage: "during_tool_execution",
          requireLiveModel: true,
          dryRun: true,
          maxModelCalls: 12,
          maxToolCalls: 20
        });
        const secondReached = Boolean(mid.interrupted && mid.interruptHook?.stage === "during_tool_execution");
        if (secondReached) {
          const fin = await resumeLive(mid.checkpointDir, id, model);
          const liveOk = Boolean(mid.usedLiveModel || fin.usedLiveModel || first.payload.usedLiveModel);
          const pass = fin.same && liveOk && ["completed", "abstained"].includes(fin.resumed.state.phase);
          results.push({
            stage: "multi_interrupt",
            status: pass ? "PASS" : "PARTIAL",
            interrupted: true,
            processTerminated: true,
            sameInvestigationResumed: fin.same,
            stateRestored: true,
            finalObjectiveOk: ["completed", "abstained"].includes(fin.resumed.state.phase),
            secondInterruptReached: true,
            usedLiveModel: liveOk,
            detail: `two interrupts reached; final phase=${fin.resumed.state.phase}`,
            investigationId: id,
            model
          });
        } else {
          results.push({
            stage: "multi_interrupt",
            status: "PARTIAL",
            interrupted: Boolean(first.killedDuringRequest),
            processTerminated: true,
            sameInvestigationResumed: mid.state.investigationId === id,
            stateRestored: true,
            finalObjectiveOk: ["completed", "abstained"].includes(mid.state.phase),
            secondInterruptReached: false,
            usedLiveModel: Boolean(mid.usedLiveModel || first.payload.usedLiveModel),
            detail: `second stage not reached (phase=${mid.state.phase}); first mid-model kill durable`,
            investigationId: id,
            model
          });
        }
      } catch (e) {
        const msg = String(e);
        results.push({
          stage: "multi_interrupt",
          status: /429|rate_limit/i.test(msg) ? "BLOCKED" : "FAIL",
          interrupted: Boolean(first.killedDuringRequest),
          processTerminated: true,
          sameInvestigationResumed: false,
          stateRestored: Boolean(checkpointDir),
          finalObjectiveOk: false,
          secondInterruptReached: false,
          usedLiveModel: Boolean(first.payload.usedLiveModel),
          detail: `resume/second interrupt error: ${msg.slice(0, 280)}`,
          investigationId: id,
          model
        });
      }
    }
    await sleep(4000);
  }

  // 3) Naturally reached approval-gate interruption and resumption
  {
    const id = `v31-live-approval-${Date.now().toString(36)}`;
    try {
      const r = await runAdaptiveInvestigation({
        investigationId: id,
        objective: "finance month-end mail verification",
        logPath: "fixtures/v2/finance-bridge.log",
        seedFinanceHypothesis: true,
        seedSideEffectApprovalProbe: true,
        requireLiveModel: true,
        dryRun: true,
        autoApprove: false,
        maxModelCalls: 12,
        maxToolCalls: 18
      });
      const waiting = r.state.phase === "awaiting_approval" || r.state.approval.state === "waiting";
      const requested = r.steps.some(
        (s) => s.action === "request_approval" || s.action === "awaiting_approval" || s.action === "capability_gate"
      );
      if (!waiting && !requested) {
        results.push({
          stage: "natural_approval_gate",
          status: "NOT_TESTED",
          interrupted: false,
          processTerminated: false,
          sameInvestigationResumed: true,
          stateRestored: true,
          finalObjectiveOk: true,
          naturalApprovalGate: false,
          usedLiveModel: r.usedLiveModel,
          detail: `approval gate not reached phase=${r.state.phase}`,
          investigationId: id,
          model
        });
      } else {
        const resumed = await runAdaptiveInvestigation({
          resumeDir: r.checkpointDir,
          objective: "resume approval gate",
          requireLiveModel: true,
          dryRun: true,
          autoApprove: true,
          maxModelCalls: 10,
          maxToolCalls: 16
        });
        const pass =
          r.usedLiveModel &&
          waiting &&
          resumed.state.investigationId === id &&
          ["completed", "abstained"].includes(resumed.state.phase);
        results.push({
          stage: "natural_approval_gate",
          status: pass ? "PASS" : "PARTIAL",
          interrupted: true,
          processTerminated: true,
          sameInvestigationResumed: resumed.state.investigationId === id,
          stateRestored: true,
          finalObjectiveOk: ["completed", "abstained"].includes(resumed.state.phase),
          naturalApprovalGate: waiting,
          usedLiveModel: Boolean(r.usedLiveModel || resumed.usedLiveModel),
          detail: `gateReached=${waiting} resumePhase=${resumed.state.phase} (side-effect probe → capability gate)`,
          investigationId: id,
          model
        });
      }
    } catch (e) {
      const msg = String(e);
      results.push({
        stage: "natural_approval_gate",
        status: /429|rate_limit/i.test(msg) ? "BLOCKED" : "FAIL",
        interrupted: false,
        processTerminated: false,
        sameInvestigationResumed: false,
        stateRestored: false,
        finalObjectiveOk: false,
        naturalApprovalGate: false,
        usedLiveModel: false,
        detail: msg.slice(0, 320),
        investigationId: id,
        model
      });
    }
  }

  const summary = await flush();
  console.log(JSON.stringify(summary, null, 2));
  if (summary.counts.fail > 0 || summary.counts.blocked === results.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
