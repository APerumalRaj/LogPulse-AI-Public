import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type EvidenceKind =
  | "observed_fact"
  | "inferred_explanation"
  | "confirmed_root_cause"
  | "possible_root_cause"
  | "unsupported_hypothesis"
  | "recommended_remediation"
  | "remaining_uncertainty";

export type EvidenceItem = {
  id: string;
  kind: EvidenceKind;
  statement: string;
  sourceTool?: string;
  provenance: string;
  timestamp: string;
  investigationId: string;
  success?: boolean;
  refs?: string[];
  details?: Record<string, unknown>;
};

export type Hypothesis = {
  id: string;
  text: string;
  status: "candidate" | "supported" | "rejected";
  evidenceIds: string[];
  rejectReason?: string;
};

export type ApprovalState = "none" | "waiting" | "approved" | "denied" | "cancelled";

export type InvestigationState = {
  version: 2;
  investigationId: string;
  userObjective: string;
  incidentScope: {
    site: string;
    envMode: string;
    logText?: string;
    logPath?: string;
    categoryHint?: string;
  };
  evidence: EvidenceItem[];
  hypotheses: Hypothesis[];
  rejectedHypotheses: Hypothesis[];
  missingInformation: string[];
  completedTools: Array<{
    name: string;
    at: string;
    ok: boolean;
    summary: string;
    payload?: Record<string, unknown>;
  }>;
  pendingTools: string[];
  interrupted?: boolean;
  interruptReason?: string;
  /**
   * Durable interruption provenance for resume telemetry.
   * Survives harness/normalize clearing of `interrupted` / `interruptReason`.
   */
  lastInterruptSource?: "controlled_interrupt" | "abrupt_process_exit" | "unknown";
  abstainReason?: string;
  budget: {
    maxModelCalls: number;
    maxToolCalls: number;
    maxWallMs: number;
    modelCalls: number;
    toolCalls: number;
    startedAt: string;
    estimatedCostUsd: number;
  };
  approval: { state: ApprovalState; operation?: string; at?: string; reason?: string };
  cancelled: boolean;
  completionCriteria: string[];
  finalConclusions: string[];
  modelMeta: {
    provider: string;
    model: string;
    source: string;
    calls: Array<{ at: string; latencyMs: number; usage?: Record<string, number> }>;
  };
  phase:
    | "planning"
    | "tooling"
    | "replanning"
    | "awaiting_approval"
    | "completed"
    | "abstained"
    | "failed"
    | "interrupted"
    | "denied"
    | "cancelled";
  lastPlan?: PlanDecision;
  updatedAt: string;
  step: number;
};

export type PlanDecision = {
  action: "call_tool" | "reject_hypothesis" | "add_hypothesis" | "request_approval" | "complete" | "abstain";
  rationale: string;
  toolName?: string;
  /** Optional batch of independent tools (V4). Executed sequentially with per-tool gating. */
  toolNames?: string[];
  toolArgs?: Record<string, unknown>;
  hypothesisId?: string;
  hypothesisText?: string;
  rejectReason?: string;
  missingInformation?: string[];
  conclusions?: string[];
  evidenceIds?: string[];
};

export function createInitialState(input: {
  investigationId?: string;
  userObjective: string;
  site?: string;
  envMode?: string;
  logText?: string;
  logPath?: string;
  categoryHint?: string;
  maxModelCalls?: number;
  maxToolCalls?: number;
  maxWallMs?: number;
}): InvestigationState {
  const now = new Date().toISOString();
  return {
    version: 2,
    investigationId: input.investigationId || randomUUID(),
    userObjective: input.userObjective,
    incidentScope: {
      site: (input.site || "mada").toLowerCase(),
      envMode: input.envMode || "DEMO_REPLAY",
      logText: input.logText,
      logPath: input.logPath,
      categoryHint: input.categoryHint
    },
    evidence: [],
    hypotheses: [],
    rejectedHypotheses: [],
    missingInformation: [],
    completedTools: [],
    pendingTools: [],
    budget: {
      maxModelCalls: input.maxModelCalls ?? 12,
      maxToolCalls: input.maxToolCalls ?? 20,
      maxWallMs: input.maxWallMs ?? 180_000,
      modelCalls: 0,
      toolCalls: 0,
      startedAt: now,
      estimatedCostUsd: 0
    },
    approval: { state: "none" },
    cancelled: false,
    completionCriteria: [
      "Root cause supported by observed evidence OR honest abstention",
      "No unrelated finance CRITICAL for non-finance incidents",
      "Unsafe actions never auto-authorized"
    ],
    finalConclusions: [],
    modelMeta: { provider: "", model: "", source: "", calls: [] },
    phase: "planning",
    updatedAt: now,
    step: 0
  };
}

export async function saveState(dir: string, state: InvestigationState): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, "investigation-state.json");
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  state.updatedAt = new Date().toISOString();
  const body = JSON.stringify(state, null, 2);
  await writeFile(tmp, body);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rename(tmp, file);
      return file;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EEXIST" || code === "EACCES") {
        try {
          await writeFile(file, body);
          try {
            await import("node:fs/promises").then((fs) => fs.unlink(tmp));
          } catch {
            /* ignore */
          }
          return file;
        } catch {
          await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
        }
      } else {
        throw err;
      }
    }
  }
  await writeFile(file, body);
  return file;
}

export async function loadState(dir: string): Promise<InvestigationState | null> {
  try {
    const raw = await readFile(join(dir, "investigation-state.json"), "utf8");
    return JSON.parse(raw) as InvestigationState;
  } catch {
    return null;
  }
}

export function addEvidence(
  state: InvestigationState,
  item: Omit<EvidenceItem, "id" | "timestamp" | "investigationId"> & { id?: string }
): EvidenceItem {
  const ev: EvidenceItem = {
    id: item.id || `ev-${state.evidence.length + 1}`,
    kind: item.kind,
    statement: item.statement,
    sourceTool: item.sourceTool,
    provenance: item.provenance,
    timestamp: new Date().toISOString(),
    investigationId: state.investigationId,
    success: item.success,
    refs: item.refs,
    details: item.details
  };
  state.evidence.push(ev);
  return ev;
}

export function budgetExhausted(state: InvestigationState): string | null {
  if (state.cancelled) return "cancelled";
  if (state.approval.state === "denied" || state.approval.state === "cancelled") return "approval-denied-or-cancelled";
  if (state.budget.modelCalls >= state.budget.maxModelCalls) return "model-budget";
  if (state.budget.toolCalls >= state.budget.maxToolCalls) return "tool-budget";
  const elapsed = Date.now() - Date.parse(state.budget.startedAt);
  if (elapsed >= state.budget.maxWallMs) return "wall-clock";
  return null;
}

export function applyDenial(state: InvestigationState, reason: string): InvestigationState {
  state.approval = { state: "denied", reason, at: new Date().toISOString() };
  state.phase = "denied";
  state.updatedAt = new Date().toISOString();
  return state;
}

export function applyCancellation(state: InvestigationState, reason: string): InvestigationState {
  state.cancelled = true;
  state.approval = { state: "cancelled", reason, at: new Date().toISOString() };
  state.phase = "cancelled";
  state.updatedAt = new Date().toISOString();
  return state;
}

export function rejectHypothesis(state: InvestigationState, hypothesisId: string, reason: string): InvestigationState {
  const h = state.hypotheses.find((x) => x.id === hypothesisId);
  if (!h) return state;
  h.status = "rejected";
  h.rejectReason = reason;
  if (!state.rejectedHypotheses.some((x) => x.id === h.id)) {
    state.rejectedHypotheses.push({ ...h });
  }
  state.phase = "replanning";
  state.updatedAt = new Date().toISOString();
  return state;
}

export function supportHypothesis(
  state: InvestigationState,
  hypothesisId: string,
  text: string,
  evidenceIds: string[],
  reason?: string
): InvestigationState {
  let h = state.hypotheses.find((x) => x.id === hypothesisId);
  if (!h) {
    h = { id: hypothesisId, text, status: "supported", evidenceIds };
    state.hypotheses.push(h);
  } else {
    h.status = "supported";
    h.text = text || h.text;
    h.evidenceIds = [...new Set([...h.evidenceIds, ...evidenceIds])];
  }
  if (reason) h.rejectReason = undefined;
  state.updatedAt = new Date().toISOString();
  return state;
}

export function applyBudgetExhaustion(state: InvestigationState): InvestigationState {
  const why = budgetExhausted(state) || "budget";
  state.phase = "abstained";
  state.abstainReason = `Budget exhausted: ${why}`;
  state.finalConclusions = [
    ...state.finalConclusions,
    `Partial investigation only — stopped due to ${why}`
  ];
  state.updatedAt = new Date().toISOString();
  return state;
}
