import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  FileWorkflowRunStore,
  approvalStep,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  setDefaultToolJournal,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
  type JsonValue
} from "@future-agi/omega-core";
import {
  allTools,
  assessReconRelevance,
  composeJobSummary,
  ensureAbortGuard,
  ingestSiteLogs,
  listFindings,
  listSitePolicy,
  runRecon,
  verifyMailDispatch
} from "./tools.ts";
import { resolveProviders } from "./providers.ts";
import { initTracing } from "./trace.ts";

let journalReady = false;

/** Idempotent process-default tool journal (also used by WorkflowEvalRunner). */
export async function ensureToolJournal(): Promise<string> {
  const journalDir = process.env.OMEGA_TOOL_JOURNAL_DIR || join(OMEGA_DIR, "tool-journal");
  await mkdir(journalDir, { recursive: true });
  process.env.OMEGA_TOOL_JOURNAL_DIR = journalDir;
  if (!journalReady) {
    try {
      setDefaultToolJournal((ctx) => {
        const workflowId = ctx.workflowId || "logpulse-on-call-job";
        const runId = `${workflowId}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
        return {
          store: new FileOmegaDurableTaskJournalStore(join(journalDir, `${runId}.json`)),
          runId
        };
      });
    } catch {
      // Default already set in this process.
    }
    journalReady = true;
  }
  return journalDir;
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const OMEGA_DIR = process.env.LP_OMEGA_DIR || join(ROOT, ".omega");
export const DEFAULT_CHECKPOINT = join(OMEGA_DIR, "checkpoint.json");
export const DEFAULT_RUN_STORE = join(OMEGA_DIR, "workflow-runs.json");
export const GATE_DECISION_FILE = "gate-decision.json";

export const APPROVAL_ID = "human_critical_gate";

export type GateDecision = {
  decision: "approved" | "denied" | "cancelled";
  at: string;
  reason: string;
};

export function modelMode(): string {
  const info = resolveProviders();
  return `${info.mode}:${info.model}:${info.source}`;
}

/** Opt-in auto-approve only when LP_AUTO_APPROVE === "1". Default is deny/wait. */
export function defaultApprovals(): Record<string, boolean> {
  if (process.env.LP_AUTO_APPROVE === "1") return { [APPROVAL_ID]: true };
  return {};
}

export function gateDecisionPath(dir = OMEGA_DIR): string {
  return join(dir, GATE_DECISION_FILE);
}

export async function writeGateDecision(
  decision: GateDecision["decision"],
  reason: string,
  dir = OMEGA_DIR
): Promise<GateDecision> {
  await mkdir(dir, { recursive: true });
  const payload: GateDecision = { decision, at: new Date().toISOString(), reason };
  await writeFile(gateDecisionPath(dir), JSON.stringify(payload, null, 2));
  return payload;
}

export async function readGateDecision(dir = OMEGA_DIR): Promise<GateDecision | null> {
  try {
    const raw = await readFile(gateDecisionPath(dir), "utf8");
    return JSON.parse(raw) as GateDecision;
  } catch {
    return null;
  }
}

/**
 * Durable Track 01 job:
 * ingest → assess recon relevance → recon (or skip) → findings (investigation-scoped)
 * → site-policy → human CRITICAL gate → mail verify → grounded summary.
 */
export const onCallJob = defineWorkflow({
  name: "LogPulse on-call job",
  steps: [
    inputStep(),
    toolStep("ingest", ingestSiteLogs, {
      arguments: {
        site: "{{input.site}}",
        envMode: "{{input.envMode}}",
        dryRun: "{{input.dryRun}}",
        logPath: "{{input.logPath}}",
        logText: "{{input.logText}}",
        investigationId: "{{input.investigationId}}"
      }
    }),
    toolStep("relevance", assessReconRelevance, {
      arguments: {
        checkName: "{{input.checkName}}",
        forceRecon: "{{input.forceRecon}}",
        criticalAlerts: "{{nodes.ingest.content.criticalAlerts}}",
        findings: "{{nodes.ingest.content.findings}}",
        parseStatus: "{{nodes.ingest.content.parseStatus}}",
        abstained: "{{nodes.ingest.content.abstained}}",
        denied: "{{nodes.ingest.content.denied}}"
      }
    }),
    toolStep("recon", runRecon, {
      arguments: {
        checkName: "{{nodes.relevance.content.checkName}}",
        skip: "{{nodes.relevance.content.skip}}",
        envMode: "{{input.envMode}}",
        dryRun: "{{input.dryRun}}",
        investigationId: "{{input.investigationId}}"
      }
    }),
    toolStep("findings", listFindings, {
      arguments: {
        site: "{{input.site}}",
        investigationId: "{{input.investigationId}}",
        includeHistorical: "{{input.includeHistorical}}"
      }
    }),
    toolStep("policy", listSitePolicy, { arguments: {} }),
    approvalStep(APPROVAL_ID, {
      reason: "Human gate before CRITICAL mail verification / escalation evidence check."
    }),
    toolStep("mail", verifyMailDispatch, {
      arguments: { investigationId: "{{input.investigationId}}" }
    }),
    toolStep("summary", composeJobSummary, {
      arguments: {
        patterns: "{{nodes.ingest.content.uniquePatterns}}",
        criticalAlerts: "{{nodes.ingest.content.criticalAlerts}}",
        recordsFound: "{{nodes.recon.content.recordsFound}}",
        severity: "{{nodes.recon.content.severity}}",
        alertStatus: "{{nodes.recon.content.alertStatus}}",
        findingsCount: "{{nodes.findings.content.count}}",
        mailCritical: "{{nodes.mail.content.criticalDispatches}}",
        investigationId: "{{input.investigationId}}",
        reconSkipped: "{{nodes.recon.content.skipped}}"
      }
    }),
    outputStep("final", { inputFrom: "nodes.summary.content.text" })
  ]
});

export type OnCallInput = {
  site?: string;
  envMode?: string;
  dryRun?: boolean;
  checkName?: string;
  logPath?: string;
  logText?: string;
  investigationId?: string;
  forceRecon?: boolean;
  includeHistorical?: boolean;
};

export function defaultInput(overrides: OnCallInput = {}): Required<OnCallInput> {
  return {
    site: overrides.site || "mada",
    envMode: overrides.envMode || "DEMO_REPLAY",
    dryRun: overrides.dryRun !== false,
    // Default NONE — recon only when assessReconRelevance finds finance evidence (or forceRecon).
    checkName: overrides.checkName || "NONE",
    logPath: overrides.logPath || "",
    logText: overrides.logText || "",
    investigationId: overrides.investigationId || randomUUID(),
    forceRecon: overrides.forceRecon === true,
    includeHistorical: overrides.includeHistorical === true
  };
}

export function saveCheckpoints(file: string) {
  return async (event: AgentWorkflowStreamEvent) => {
    if (event.kind !== "workflow.checkpointed") return;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(event.checkpoint));
    await rename(`${file}.tmp`, file);
  };
}

export async function buildRunner(checkpointFile = DEFAULT_CHECKPOINT) {
  await initTracing();
  await mkdir(OMEGA_DIR, { recursive: true });
  await ensureToolJournal();
  await ensureAbortGuard(OMEGA_DIR);
  const { providers } = resolveProviders();
  const app = createOmega({
    providers,
    tools: allTools
  });
  return new AgentWorkflowRunner({
    runtime: app.runtime,
    agents: [],
    onEvent: saveCheckpoints(checkpointFile)
  });
}

export async function startJob(input: OnCallInput = {}, checkpointFile = DEFAULT_CHECKPOINT) {
  const runner = await buildRunner(checkpointFile);
  const payload = defaultInput(input);
  const approvals = defaultApprovals();
  if (approvals[APPROVAL_ID] === true) {
    await writeGateDecision("approved", "LP_AUTO_APPROVE=1 at start", OMEGA_DIR);
  }
  return runner.run(onCallJob.workflow, {
    input: payload as unknown as JsonValue,
    metadata: { workflowApprovals: approvals }
  });
}

export async function resumeJob(
  checkpointFile = DEFAULT_CHECKPOINT,
  storePath = DEFAULT_RUN_STORE,
  approvals?: Record<string, boolean>
) {
  await ensureAbortGuard(OMEGA_DIR);
  const persisted = await readGateDecision(OMEGA_DIR);

  // Durable deny/cancel cannot be overridden by flipping LP_AUTO_APPROVE after restart.
  if (persisted?.decision === "denied" || persisted?.decision === "cancelled" || process.env.LP_ABORTED === "1") {
    process.env.LP_ABORTED = "1";
    const checkpoint = JSON.parse(await readFile(checkpointFile, "utf8")) as AgentWorkflowCheckpoint;
    const store = new FileWorkflowRunStore(storePath);
    const blocked = {
      status: "aborted" as const,
      output: `Blocked by durable gate decision=${persisted?.decision || "cancelled"}`,
      checkpoints: [checkpoint]
    };
    await store.save({
      workflow: onCallJob.workflow,
      input: { input: checkpoint.state.input as JsonValue, metadata: { workflowApprovals: {} } },
      run: blocked as never
    });
    return blocked as never;
  }

  const checkpoint = JSON.parse(await readFile(checkpointFile, "utf8")) as AgentWorkflowCheckpoint;
  let resolvedApprovals = approvals ?? defaultApprovals();

  if (approvals && approvals[APPROVAL_ID] === false) {
    await writeGateDecision("denied", "explicit deny on resume", OMEGA_DIR);
    process.env.LP_ABORTED = "1";
    resolvedApprovals = { [APPROVAL_ID]: false };
  } else if (resolvedApprovals[APPROVAL_ID] === true) {
    await writeGateDecision("approved", "approved on resume", OMEGA_DIR);
  }

  const input = {
    input: checkpoint.state.input as JsonValue,
    metadata: { workflowApprovals: resolvedApprovals }
  };
  const runner = await buildRunner(checkpointFile);
  let run = await runner.resume(onCallJob.workflow, input, { checkpoint });
  if (run.status === "waiting" && resolvedApprovals[APPROVAL_ID] === true) {
    const latest =
      (run.checkpoints && run.checkpoints.length
        ? run.checkpoints[run.checkpoints.length - 1]
        : null) || checkpoint;
    await writeFile(checkpointFile, JSON.stringify(latest));
    run = await runner.resume(onCallJob.workflow, input, { checkpoint: latest as AgentWorkflowCheckpoint });
  }
  const store = new FileWorkflowRunStore(storePath);
  await store.save({ workflow: onCallJob.workflow, input, run });
  return run;
}

/** Mark run aborted and set process guard so tools refuse further side effects. */
export async function abortJob(
  reason: string,
  dir = OMEGA_DIR
): Promise<{ status: "aborted"; reason: string; file: string }> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, "aborted.json");
  const payload = { status: "aborted" as const, reason, abortedAt: new Date().toISOString() };
  await writeFile(file, JSON.stringify(payload, null, 2));
  await writeGateDecision("cancelled", reason, dir);
  process.env.LP_ABORTED = "1";
  return { ...payload, file };
}

export const summarizer = null;

export {
  allTools,
  assessReconRelevance,
  ingestSiteLogs,
  listFindings,
  listSitePolicy,
  runRecon,
  verifyMailDispatch,
  composeJobSummary
};
