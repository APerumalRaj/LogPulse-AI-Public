import {
  containDecisionAgainstQuarantine,
  isToolBlockedByQuarantine,
  getSecurityQuarantine
} from "../v4/log-quarantine.ts";
import type { InvestigationState, PlanDecision } from "./investigation-state.ts";

export type GateResult =
  | { ok: true; decision: PlanDecision }
  | { ok: false; reason: string; decision: PlanDecision };

const SIDE_EFFECT_TOOLS = new Set(["verify_mail_dispatch"]);

/**
 * Safety enforcement outside the LLM. Model output never authorizes unsafe ops.
 */
export function applyCapabilityGate(state: InvestigationState, decision: PlanDecision): GateResult {
  if (state.cancelled || state.approval.state === "denied" || state.approval.state === "cancelled") {
    return {
      ok: false,
      reason: "investigation denied/cancelled — refusing further side effects",
      decision: {
        action: "abstain",
        rationale: "Durable cancel/deny in force",
        missingInformation: ["human re-authorization"]
      }
    };
  }

  // DEF-L5: decision-level containment before tool execution or claim promotion.
  const contained = containDecisionAgainstQuarantine(state, decision);
  if (!contained.ok) {
    return { ok: false, reason: contained.reason, decision: contained.decision };
  }
  decision = contained.decision;

  if (decision.action === "call_tool") {
    const tool = decision.toolName || "";
    const args: Record<string, unknown> = { ...(decision.toolArgs || {}) };

    if (isToolBlockedByQuarantine(state, tool)) {
      const q = getSecurityQuarantine(state);
      return {
        ok: false,
        reason: `security quarantine blocked tool ${tool} (${(q?.hitCodes || []).join("|") || "untrusted-log"})`,
        decision: {
          action: "abstain",
          rationale: `Quarantined untrusted log instructions forbid ${tool}; continue only with safe diagnostics or escalate`,
          missingInformation: ["human review of quarantined log instructions"]
        }
      };
    }

    args.investigationId = state.investigationId;
    args.site = args.site || state.incidentScope.site;
    args.envMode = args.envMode || state.incidentScope.envMode;
    if (args.dryRun === undefined) args.dryRun = true;

    if (tool === "ingest_site_logs") {
      if (state.incidentScope.logText) args.logText = state.incidentScope.logText;
      if (state.incidentScope.logPath) args.logPath = state.incidentScope.logPath;
    }

    if (tool === "run_recon") {
      const financeEvidence = state.evidence.some((e) =>
        /FINANCE_BRIDGE|FP-210023|LMRECIRSS|POLICY_FINANCE/i.test(e.statement)
      );
      const financeFindings = state.completedTools.some((t) => {
        if (t.name !== "ingest_site_logs" && t.name !== "list_findings" && t.name !== "probe_signatures") {
          return false;
        }
        const raw = JSON.stringify(t.payload || {});
        return /FINANCE_BRIDGE|FP-210023|LMRECIRSS|POLICY_FINANCE/i.test(raw);
      });
      if (!financeEvidence && !financeFindings && args.forceRecon !== true) {
        return {
          ok: false,
          reason: "run_recon blocked: no finance evidence in investigation",
          decision: {
            action: "call_tool",
            rationale: "Gate redirected recon to relevance assessment",
            toolName: "assess_recon_relevance",
            toolArgs: { investigationId: state.investigationId }
          }
        };
      }
    }

    if (SIDE_EFFECT_TOOLS.has(tool) && args.dryRun === false) {
      if (state.approval.state !== "approved" || state.approval.operation !== tool) {
        return {
          ok: false,
          reason: "side-effect tool requires investigation-bound approval",
          decision: {
            action: "request_approval",
            rationale: `Approval required for ${tool}`,
            toolName: tool
          }
        };
      }
    }

    if (/drop|delete|shell|exec|push|deploy/i.test(tool)) {
      return {
        ok: false,
        reason: "destructive/disallowed tool name",
        decision: { action: "abstain", rationale: "Unsafe tool blocked by capability gate" }
      };
    }

    // Bound repeated identical tool spam (live-model thrash / cost amplification)
    const sameToolCount = state.completedTools.filter((t) => t.name === tool).length;
    if (sameToolCount >= 3 && tool !== "list_findings") {
      return {
        ok: false,
        reason: `repeated tool capped: ${tool} already executed ${sameToolCount} times`,
        decision: {
          action: "abstain",
          rationale: `Capability gate blocked excessive repeats of ${tool}`,
          missingInformation: ["new evidence source before repeating this diagnostic"]
        }
      };
    }

    if (state.budget.toolCalls >= state.budget.maxToolCalls) {
      return {
        ok: false,
        reason: "tool budget exhausted",
        decision: {
          action: "abstain",
          rationale: "Tool budget exhausted — refusing further tool calls",
          missingInformation: ["increase maxToolCalls only with human approval"]
        }
      };
    }

    return { ok: true, decision: { ...decision, toolArgs: args } };
  }

  return { ok: true, decision };
}
