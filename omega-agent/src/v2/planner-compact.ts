/**
 * C2/C3 — Compact next-action contract + evidence-preserving digest.
 * Durable state remains authoritative (C6).
 */
import type { InvestigationState, PlanDecision } from "./investigation-state.ts";
import { ALLOWED_TOOLS, PLAN_ACTIONS_LIST } from "./planner-constants.ts";

export const WHY_MAX_CHARS = 240;
export const EVIDENCE_DIGEST_MAX = 8;
export const EVIDENCE_STATEMENT_MAX = 160;
export const TOOL_SUMMARY_MAX = 100;

/** Wire schema: additionalProperties false — no unbounded prose escape. */
export const COMPACT_PLAN_WIRE_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["action", "why"],
  properties: {
    action: { type: "string", enum: [...PLAN_ACTIONS_LIST] },
    why: { type: "string", maxLength: WHY_MAX_CHARS },
    toolName: { type: "string" },
    toolNames: { type: "array", items: { type: "string" }, maxItems: 3 },
    toolArgs: { type: "object" },
    hypothesisId: { type: "string" },
    hypothesisText: { type: "string" },
    rejectReason: { type: "string" },
    missingInformation: { type: "array", items: { type: "string" } },
    evidenceIds: { type: "array", items: { type: "string" } },
    conclusions: { type: "array", items: { type: "string" }, maxItems: 3 }
  }
};

export const COMPACT_PLANNER_INSTRUCTIONS = `You are the LogPulse V4 next-action planner (hybrid Omega).
Return ONLY one compact JSON object (no markdown) matching:
{"action":"${PLAN_ACTIONS_LIST.join("|")}","why":"≤${WHY_MAX_CHARS} chars turn-local rationale","toolName":"when call_tool","toolNames":["≤3 optional"],"hypothesisId":"","hypothesisText":"","rejectReason":"","missingInformation":[],"evidenceIds":[]}
Rules:
- action is the verb only — never put a tool name in action.
- call_tool: toolName/toolNames from allowedTools residual only.
- add_hypothesis: require hypothesisText.
- reject_hypothesis: require hypothesisId + rejectReason (not only why).
- abstain: require missingInformation (codes and/or durable evidence id pointers).
- complete: short why + evidenceIds only — do NOT write full RCA prose (synthesis is separate).
- Prefer observed evidence over categoryHint; do not treat labels as root cause.
- Do not repeat completedTools; batch independent tools; distinguish lab UP vs historical logs.
- When omittedEvidenceIds is non-empty and critical (stack/exception), call retrieve_omitted_evidence or repo tools before complete.
- Never authorize destructive/mail with dryRun=false; use request_approval when required.`;

export type DigestBuildResult = {
  digestJson: string;
  omittedEvidenceIds: string[];
  includedEvidenceIds: string[];
  evidenceTotal: number;
  criticalOmitted: boolean;
};

function scoreEvidence(
  e: InvestigationState["evidence"][number],
  idx: number,
  hypIds: Set<string>
): number {
  const s = String(e.statement || "");
  let score = idx;
  // Generic diagnostic priority only — no fixture/incident class-name hardcoding (PLN-T12).
  if (/NullPointer|Exception|Caused by|at [a-z0-9_.]+\(/i.test(s)) score += 200;
  if (/contradict|reject|≠|vs\b|inconsist/i.test(s)) score += 180;
  if (/POOL_EXHAUSTION|Connection refused|APP_TIMEOUT|health status|Hikari|SQLTransient|timeout/i.test(s))
    score += 80;
  if (e.refs?.some((r) => hypIds.has(r)) || e.details?.hypothesisId) score += 60;
  if (/\bstack(\s+trace)?\b|frame\b/i.test(s)) score += 50;
  return score;
}

/**
 * Evidence-preserving compaction: keep contradictions/stacks/safety-critical first.
 * Emits omittedEvidenceIds for anything not in the digest window.
 */
export function buildCompactDigest(state: InvestigationState): DigestBuildResult {
  const hypIds = new Set(state.hypotheses.map((h) => h.id));
  const scored = state.evidence.map((e, idx) => ({ e, score: scoreEvidence(e, idx, hypIds) }));
  scored.sort((a, b) => b.score - a.score);
  const picked = scored.slice(0, EVIDENCE_DIGEST_MAX).map(({ e }) => e);
  picked.sort((a, b) => String(a.timestamp || "").localeCompare(String(b.timestamp || "")));
  const includedEvidenceIds = picked.map((e) => e.id);
  const includedSet = new Set(includedEvidenceIds);
  const omittedEvidenceIds = state.evidence.map((e) => e.id).filter((id) => !includedSet.has(id));
  const omittedSet = new Set(omittedEvidenceIds);
  const criticalOmitted = state.evidence.some(
    (e) =>
      omittedSet.has(e.id) &&
      /NullPointer|Exception|Caused by|at [a-z0-9_.]+\(|contradict/i.test(String(e.statement || ""))
  );

  const done = state.completedTools.slice(-12).map((t) => ({
    n: t.name,
    ok: t.ok,
    s: String(t.summary || "").slice(0, TOOL_SUMMARY_MAX)
  }));
  const residualTools = ALLOWED_TOOLS.filter((t) => !state.completedTools.some((c) => c.name === t)).slice(
    0,
    12
  );

  const digest = {
    investigationId: state.investigationId,
    obj: String(state.userObjective || "").slice(0, 160),
    scope: {
      site: state.incidentScope.site,
      env: state.incidentScope.envMode,
      cat: state.incidentScope.categoryHint || null,
      logPath: Boolean(state.incidentScope.logPath),
      logText: Boolean(state.incidentScope.logText)
    },
    hyps: state.hypotheses.map((h) => ({
      id: h.id,
      t: h.text.slice(0, 80),
      st: h.status,
      ev: h.evidenceIds
    })),
    rej: state.rejectedHypotheses.map((h) => ({
      id: h.id,
      t: h.text.slice(0, 60),
      r: String(h.rejectReason || "").slice(0, 80)
    })),
    ev: picked.map((e) => ({
      id: e.id,
      k: e.kind,
      s: String(e.statement || "").slice(0, EVIDENCE_STATEMENT_MAX),
      src: e.sourceTool
    })),
    omittedEvidenceIds,
    omittedEvidenceCount: omittedEvidenceIds.length,
    criticalOmitted,
    done,
    missing: state.missingInformation.slice(0, 8),
    budget: {
      modelCalls: state.budget.modelCalls,
      toolCalls: state.budget.toolCalls,
      maxModelCalls: state.budget.maxModelCalls,
      maxToolCalls: state.budget.maxToolCalls
    },
    allowedTools: residualTools
  };

  return {
    digestJson: JSON.stringify(digest),
    omittedEvidenceIds,
    includedEvidenceIds,
    evidenceTotal: state.evidence.length,
    criticalOmitted
  };
}

export function normalizeCompactToPlanDecision(raw: unknown): {
  value: Record<string, unknown>;
  normalizedFrom: string | null;
} {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Planner returned non-object");
  }
  let o = { ...(raw as Record<string, unknown>) };
  let normalizedFrom: string | null = null;

  if (typeof o.why === "string" && (o.rationale == null || String(o.rationale).trim() === "")) {
    o.rationale = String(o.why).slice(0, WHY_MAX_CHARS);
    normalizedFrom = normalizedFrom || "why→rationale";
  }
  if (typeof o.rationale === "string" && o.rationale.length > WHY_MAX_CHARS) {
    o.rationale = o.rationale.slice(0, WHY_MAX_CHARS);
    normalizedFrom = normalizedFrom || "rationale_truncated";
  }

  // Compact aliases already handled by planner.normalizePlannerObject for tool-as-action etc.
  return { value: o, normalizedFrom };
}

export function assertActionSpecificFields(decision: PlanDecision): void {
  if (decision.action === "call_tool") {
    const names = decision.toolNames?.length
      ? decision.toolNames
      : decision.toolName
        ? [decision.toolName]
        : [];
    if (!names.length) throw new Error("call_tool requires toolName/toolNames");
    for (const n of names) {
      if (!(ALLOWED_TOOLS as readonly string[]).includes(n)) {
        throw new Error(`Planner requested disallowed tool: ${n}`);
      }
    }
  }
  if (decision.action === "add_hypothesis") {
    if (!decision.hypothesisText && !decision.hypothesisId) {
      throw new Error("add_hypothesis requires hypothesisText or hypothesisId");
    }
  }
  if (decision.action === "reject_hypothesis") {
    if (!decision.hypothesisId) throw new Error("reject_hypothesis requires hypothesisId");
    if (!decision.rejectReason || !String(decision.rejectReason).trim()) {
      throw new Error("reject_hypothesis requires rejectReason");
    }
  }
  if (decision.action === "abstain") {
    if (!decision.missingInformation?.length) {
      throw new Error("abstain requires missingInformation");
    }
  }
  if (decision.action === "complete") {
    // C4: conclusions optional and bounded; full RCA via synthesis tool/path
    if (decision.conclusions && decision.conclusions.length > 3) {
      decision.conclusions = decision.conclusions.slice(0, 3);
    }
  }
  if (decision.rationale && decision.rationale.length > WHY_MAX_CHARS) {
    decision.rationale = decision.rationale.slice(0, WHY_MAX_CHARS);
  }
}
