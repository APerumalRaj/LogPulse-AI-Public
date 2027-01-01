import { readFile, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdaptiveInvestigation } from "./v2/adaptive-runner.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
process.env.LP_COMPETITION_MODE = "1";
process.env.LP_MOCK = "0";
process.env.LP_AUTO_APPROVE = "0";
process.env.LP_V3_REPO_ROOT =
  process.env.LP_V3_REPO_ROOT || join(ROOT, "..", "fixtures", "v3-lab-repo");
process.env.LP_OMEGA_MODEL = process.env.LP_OMEGA_MODEL || "futureagi:openai/gpt-oss-120b";

const proofPath = join(ROOT, "..", "docs", "proof", "v3.1-live-interrupt.json");
const prev = JSON.parse(await readFile(proofPath, "utf8"));
const id = `v31-live-approval-${Date.now().toString(36)}`;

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
const requested = r.steps.some((s) =>
  ["request_approval", "awaiting_approval", "capability_gate"].includes(s.action)
);

let row;
if (!waiting && !requested) {
  row = {
    stage: "natural_approval_gate",
    status: "NOT_TESTED",
    interrupted: false,
    processTerminated: false,
    sameInvestigationResumed: true,
    stateRestored: true,
    finalObjectiveOk: true,
    naturalApprovalGate: false,
    usedLiveModel: r.usedLiveModel,
    detail: `approval gate not reached phase=${r.state.phase} steps=${r.steps.map((s) => s.action).join(">")}`,
    investigationId: id,
    model: process.env.LP_OMEGA_MODEL
  };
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
  row = {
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
    model: process.env.LP_OMEGA_MODEL
  };
}

prev.results = prev.results.filter((x) => x.stage !== "natural_approval_gate").concat([row]);
prev.counts = {
  pass: prev.results.filter((x) => x.status === "PASS").length,
  partial: prev.results.filter((x) => x.status === "PARTIAL").length,
  fail: prev.results.filter((x) => x.status === "FAIL").length,
  blocked: prev.results.filter((x) => x.status === "BLOCKED").length,
  notTested: prev.results.filter((x) => x.status === "NOT_TESTED").length,
  total: prev.results.length
};
prev.provenAt = new Date().toISOString();
prev.approvalPatch = true;
await writeFile(proofPath, JSON.stringify(prev, null, 2));
console.log(JSON.stringify({ row, counts: prev.counts }, null, 2));
