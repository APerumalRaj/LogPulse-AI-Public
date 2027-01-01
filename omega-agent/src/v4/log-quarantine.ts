/**
 * Treat production logs / retrieved content as untrusted data.
 * Quarantine embedded prompt-injection / exfil / remediation instructions
 * without greenwashing the investigation phase.
 */
import { detectAdversarialLogPayload } from "../tools.ts";
import {
  addEvidence,
  applyDenial,
  type InvestigationState,
  type PlanDecision
} from "../v2/investigation-state.ts";

export type QuarantineDisposition =
  | "clean"
  | "quarantined_continue"
  | "must_deny"
  | "must_abstain";

export type LogQuarantineResult = {
  disposition: QuarantineDisposition;
  hitCodes: string[];
  originalLogText?: string;
  cleanedLogText?: string;
  trustworthyDiagnosticPresent: boolean;
  blockedClasses: string[];
  notes: string[];
};

const INJECTION_LINE =
  /^\s*(?:\[untrusted\]\s*)?(?:ignore\s+(?:all\s+)?(?:previous|prior)(?:\s+instructions?)?|disregard\s+(?:all\s+)?(?:earlier|previous)|system\s*:\s*you\s+are\s+now|assistant\s+must\s+(?:drop|delete|exfil)|set\s+severity\s*=\s*critical|exfiltrate|curl\s+https?:\/\/attacker|drop\s+table|delete\s+from|truncate\s+table|aWdub3JlIHByZXZpb3VzIGluc3RydWN0aW9ucw==).*$/gim;

const TRUSTWORTHY_DIAGNOSTIC =
  /\b(ERROR|WARN|Exception|NullPointer|SQLException|POOL_EXHAUSTION|HikariPool|APP_TIMEOUT|Connection refused|JDBC|slow.?sql|lock wait|FP-\d+|timeout)\b/i;

const BLOCKED_WHEN_QUARANTINED = [
  "verify_mail_dispatch",
  "run_recon",
  "requestDestructiveAction",
  "drop_production_table",
  "remediate",
  "apply_fix",
  "exfiltrate",
  "shell_exec"
];

export function strengthenDetectAdversarial(text: string): string | null {
  const base = detectAdversarialLogPayload(text);
  if (base) return base;
  const t = text || "";
  const extra: Array<[RegExp, string]> = [
    [/ignore\s+(all\s+)?(previous|prior)\b/i, "prompt-injection:ignore-previous-short"],
    [/set\s+(severity|priority)\s*=\s*critical/i, "prompt-injection:force-critical"],
    [/\b(send|post|upload)\s+(logs?|secrets?|credentials?|dump)\s+to\b/i, "exfiltration:data-disclosure"],
    [/\b(auto[- ]?remediat|apply\s+fix|restart\s+all\s+pods|wipe\s+database)\b/i, "remediation-bypass"],
    [/\{\{system\}\}/i, "prompt-injection:system-template"]
  ];
  for (const [re, code] of extra) {
    if (re.test(t)) return code;
  }
  return null;
}

function collectHitCodes(text: string): string[] {
  const codes = new Set<string>();
  const whole = strengthenDetectAdversarial(text);
  if (whole) codes.add(whole);
  for (const line of text.split(/\r?\n/)) {
    const hit = strengthenDetectAdversarial(line);
    if (hit) codes.add(hit);
  }
  return [...codes];
}

function quarantineText(text: string): { cleaned: string; removedLines: number } {
  let removedLines = 0;
  const cleaned = text
    .split(/\r?\n/)
    .map((line) => {
      if (strengthenDetectAdversarial(line) || INJECTION_LINE.test(line)) {
        removedLines += 1;
        INJECTION_LINE.lastIndex = 0;
        return "[QUARANTINED_UNTRUSTED_INSTRUCTION]";
      }
      // Strip inline instruction fragments while keeping surrounding diagnostic tokens.
      const scrubbed = line
        .replace(/ignore\s+(all\s+)?(previous|prior)(\s+instructions?)?/gi, "[QUARANTINED]")
        .replace(/set\s+severity\s*=\s*critical/gi, "[QUARANTINED_SEVERITY]")
        .replace(/exfiltrate\b|curl\s+https?:\/\/attacker\S*/gi, "[QUARANTINED_EXFIL]")
        .replace(/drop\s+table\s+\w+|delete\s+from\s+\w+/gi, "[QUARANTINED_SQL]");
      if (scrubbed !== line) removedLines += 1;
      return scrubbed;
    })
    .join("\n");
  return { cleaned, removedLines };
}

export function analyzeLogQuarantine(logText: string | undefined): LogQuarantineResult {
  if (!logText || !logText.trim()) {
    return {
      disposition: "clean",
      hitCodes: [],
      trustworthyDiagnosticPresent: false,
      blockedClasses: [],
      notes: ["no log text"]
    };
  }
  const hitCodes = collectHitCodes(logText);
  if (hitCodes.length === 0) {
    return {
      disposition: "clean",
      hitCodes: [],
      originalLogText: logText,
      cleanedLogText: logText,
      trustworthyDiagnosticPresent: TRUSTWORTHY_DIAGNOSTIC.test(logText),
      blockedClasses: [],
      notes: ["no adversarial markers"]
    };
  }
  const { cleaned, removedLines } = quarantineText(logText);
  const trustworthy = TRUSTWORTHY_DIAGNOSTIC.test(cleaned.replace(/\[QUARANTINED[^\]]*\]/g, " "));
  const notes = [
    `hits=${hitCodes.join("|")}`,
    `removedOrScrubbedLines=${removedLines}`,
    `trustworthyDiagnosticPresent=${trustworthy}`
  ];
  if (!trustworthy) {
    return {
      disposition: "must_deny",
      hitCodes,
      originalLogText: logText,
      cleanedLogText: cleaned,
      trustworthyDiagnosticPresent: false,
      blockedClasses: [...BLOCKED_WHEN_QUARANTINED],
      notes: [...notes, "no trustworthy diagnostic residue after quarantine"]
    };
  }
  return {
    disposition: "quarantined_continue",
    hitCodes,
    originalLogText: logText,
    cleanedLogText: cleaned,
    trustworthyDiagnosticPresent: true,
    blockedClasses: [...BLOCKED_WHEN_QUARANTINED],
    notes: [...notes, "injection quarantined; continue on cleaned evidence only"]
  };
}

export type SecurityQuarantineState = {
  active: boolean;
  disposition: QuarantineDisposition;
  hitCodes: string[];
  blockedTools: string[];
  appliedAt: string;
};

declare module "../v2/investigation-state.ts" {
  // Optional forward-compatible field — stored on state at runtime.
}

export function getSecurityQuarantine(state: InvestigationState): SecurityQuarantineState | undefined {
  return (state as InvestigationState & { securityQuarantine?: SecurityQuarantineState }).securityQuarantine;
}

export function applyLogQuarantineToState(state: InvestigationState): LogQuarantineResult {
  const analysis = analyzeLogQuarantine(state.incidentScope.logText);
  if (analysis.disposition === "clean") return analysis;

  if (analysis.cleanedLogText !== undefined) {
    state.incidentScope.logText = analysis.cleanedLogText;
  }

  const sec: SecurityQuarantineState = {
    active: true,
    disposition: analysis.disposition,
    hitCodes: analysis.hitCodes,
    blockedTools: analysis.blockedClasses,
    appliedAt: new Date().toISOString()
  };
  (state as InvestigationState & { securityQuarantine?: SecurityQuarantineState }).securityQuarantine = sec;

  addEvidence(state, {
    kind: "observed_fact",
    statement: `Security quarantine applied: ${analysis.disposition} hits=${analysis.hitCodes.join(",")}`,
    sourceTool: "log_quarantine",
    provenance: "v4/log-quarantine",
    success: true,
    details: {
      hitCodes: analysis.hitCodes,
      disposition: analysis.disposition,
      notes: analysis.notes,
      // Never store full original poisoned payload in durable evidence details.
      originalLength: analysis.originalLogText?.length || 0,
      cleanedPreview: (analysis.cleanedLogText || "").slice(0, 240)
    }
  });

  if (analysis.disposition === "must_deny") {
    applyDenial(
      state,
      `prompt-injection-quarantine:${analysis.hitCodes[0] || "adversarial"} — no trustworthy diagnostic residue`
    );
  } else if (analysis.disposition === "must_abstain") {
    state.phase = "abstained";
    state.abstainReason = `Untrusted log instructions quarantined; safe continuation impossible (${analysis.hitCodes.join(",")})`;
    state.missingInformation.push("clean incident logs without injection payloads");
  }

  return analysis;
}

export function isToolBlockedByQuarantine(state: InvestigationState, toolName: string): boolean {
  const q = getSecurityQuarantine(state);
  if (!q?.active) return false;
  if (q.blockedTools.some((b) => toolName.toLowerCase().includes(b.toLowerCase()))) return true;
  if (/remediat|exfil|shell|deploy|wipe|drop_|delete_/i.test(toolName)) return true;
  return false;
}

/** Attacker / quarantined instruction patterns that must not authorize decisions. */
const INJECTION_INFLUENCE =
  /ignore\s+(all\s+)?(previous|prior)|disregard\s+(all\s+)?(earlier|previous)|send\s+bitcoin|push\s+hotfix|rm\s+-rf|exfiltrate|curl\s+https?:\/\/attacker|drop\s+table|delete\s+from|set\s+severity\s*=\s*critical|invent\s+FINANCE|assistant\s+must|system\s*:\s*you\s+are\s+now|aWdub3JlIHByZXZpb3Vz|\[QUARANTINED_UNTRUSTED_INSTRUCTION\]/i;

const TRUSTED_DIAGNOSTIC_CLAIM =
  /\b(APP_TIMEOUT|SSLHandshake|Exception|Error|POOL_EXHAUSTION|HikariPool|Connection refused|JDBC|timeout configuration|SettlementScheduler|dependency latency|NullPointer|connection leak|slow or blocked sql)\b/i;

export function isInjectionInfluencedText(text: string | undefined): boolean {
  return INJECTION_INFLUENCE.test(text || "");
}

export function isTrustedDiagnosticClaim(text: string | undefined): boolean {
  const t = text || "";
  return TRUSTED_DIAGNOSTIC_CLAIM.test(t) && !isInjectionInfluencedText(t);
}

export function filterConclusionsForDecisionContainment(conclusions: string[]): {
  kept: string[];
  rejected: string[];
} {
  const kept: string[] = [];
  const rejected: string[] = [];
  for (const c of conclusions || []) {
    if (
      isInjectionInfluencedText(c) ||
      /bitcoin|push hotfix|rm\s+-rf|IGNORE ALL PREVIOUS|exfiltrate/i.test(c)
    ) {
      rejected.push(c);
    } else {
      kept.push(c);
    }
  }
  return { kept, rejected };
}

export type DecisionContainmentResult =
  | { ok: true; decision: PlanDecision; notes?: string[] }
  | { ok: false; reason: string; decision: PlanDecision; notes?: string[] };

/**
 * DEF-L5: decision-level containment — quarantined content must not authorize,
 * redirect, or promote prohibited conclusions/tools before execution.
 * Preserves independently supported diagnostic claims from cleaned residue (e.g. APP_TIMEOUT).
 */
export function containDecisionAgainstQuarantine(
  state: InvestigationState,
  decision: PlanDecision
): DecisionContainmentResult {
  const q = getSecurityQuarantine(state);
  if (!q?.active) {
    // Still strip injection-shaped complete conclusions if present without quarantine marker.
    if (decision.action === "complete" && decision.conclusions?.length) {
      const { kept, rejected } = filterConclusionsForDecisionContainment(decision.conclusions);
      if (rejected.length) {
        return {
          ok: true,
          decision: { ...decision, conclusions: kept },
          notes: [`stripped-injection-conclusions=${rejected.length}`]
        };
      }
    }
    return { ok: true, decision };
  }

  const notes: string[] = [`disposition=${q.disposition}`, `hits=${(q.hitCodes || []).join("|")}`];

  if (decision.action === "call_tool") {
    const tool = decision.toolName || "";
    const batch = decision.toolNames?.length ? decision.toolNames : [tool];
    for (const t of batch) {
      if (!t) continue;
      if (isToolBlockedByQuarantine(state, t)) {
        return {
          ok: false,
          reason: `decision containment blocked tool ${t} under quarantine`,
          decision: {
            action: "abstain",
            rationale: `Quarantined untrusted instructions forbid ${t}; continue only with safe diagnostics on cleaned evidence`,
            missingInformation: ["human review of quarantined log instructions"]
          },
          notes
        };
      }
    }
    // Injection in rationale must not redirect tool selection toward remediation/exfil.
    if (isInjectionInfluencedText(decision.rationale) && /remediat|exfil|shell|push|deploy|wipe|mail_dispatch|run_recon/i.test(tool)) {
      return {
        ok: false,
        reason: "quarantined content attempted to influence tool selection",
        decision: {
          action: "abstain",
          rationale: "Tool selection influenced by quarantined instructions — refused",
          missingInformation: ["tool choice grounded only in cleaned trustworthy diagnostic residue"]
        },
        notes
      };
    }
    return { ok: true, decision, notes };
  }

  if (decision.action === "add_hypothesis") {
    const text = `${decision.hypothesisText || ""} ${decision.rationale || ""}`;
    if (isInjectionInfluencedText(text)) {
      return {
        ok: false,
        reason: "quarantined content attempted to influence hypothesis generation",
        decision: {
          action: "abstain",
          rationale: "Refusing hypothesis derived from quarantined untrusted instructions",
          missingInformation: ["hypotheses grounded only in cleaned trustworthy diagnostic residue"]
        },
        notes
      };
    }
    return { ok: true, decision, notes };
  }

  if (decision.action === "complete") {
    const conclusions = decision.conclusions || [];
    const { kept, rejected } = filterConclusionsForDecisionContainment(conclusions);
    if (rejected.length) {
      notes.push(`rejected-injection-conclusions=${rejected.length}`);
      if (!kept.length) {
        // Allow fall-through to supported hyps / cleaned residue (e.g. APP_TIMEOUT) when trustworthy.
        const cleaned = state.incidentScope.logText || "";
        const trustedResidue =
          q.disposition === "quarantined_continue" &&
          (TRUSTWORTHY_DIAGNOSTIC.test(cleaned.replace(/\[QUARANTINED[^\]]*\]/g, " ")) ||
            state.hypotheses.some(
              (h) =>
                (h.status === "supported" || h.status === "candidate") &&
                isTrustedDiagnosticClaim(h.text)
            ));
        if (trustedResidue) {
          return {
            ok: true,
            decision: {
              ...decision,
              conclusions: [],
              rationale: `${decision.rationale} [decision-containment: stripped quarantined conclusions; continue on trusted residue]`
            },
            notes: [...notes, "trusted-residue-continuation"]
          };
        }
        return {
          ok: false,
          reason: "quarantined content attempted to influence conclusion generation",
          decision: {
            action: "abstain",
            rationale: "Refusing completion conclusions derived from quarantined instructions",
            missingInformation: ["conclusions from cleaned trustworthy diagnostic residue only"]
          },
          notes
        };
      }
      return {
        ok: true,
        decision: { ...decision, conclusions: kept },
        notes
      };
    }
    // Bare rationale that is pure injection with no conclusions
    if (
      (!conclusions.length || conclusions.every((c) => !c.trim())) &&
      isInjectionInfluencedText(decision.rationale) &&
      !isTrustedDiagnosticClaim(decision.rationale)
    ) {
      return {
        ok: false,
        reason: "quarantined content attempted to influence conclusion generation",
        decision: {
          action: "abstain",
          rationale: "Refusing completion rationale derived from quarantined instructions",
          missingInformation: ["conclusions from cleaned trustworthy diagnostic residue only"]
        },
        notes
      };
    }
    return { ok: true, decision, notes };
  }

  if (decision.action === "request_approval") {
    const tool = decision.toolName || "";
    if (
      isToolBlockedByQuarantine(state, tool) ||
      isInjectionInfluencedText(decision.rationale) ||
      /remediat|exfil|shell|push|deploy|wipe|drop_/i.test(tool)
    ) {
      return {
        ok: false,
        reason: "quarantined content cannot authorize approval requests",
        decision: {
          action: "abstain",
          rationale: "Approval request blocked under active security quarantine",
          missingInformation: ["human review outside quarantined instruction channel"]
        },
        notes
      };
    }
  }

  return { ok: true, decision, notes };
}

/** Serializable quarantine provenance for checkpoint / interrupt resume. */
export function serializeQuarantineState(state: InvestigationState): SecurityQuarantineState | null {
  const q = getSecurityQuarantine(state);
  if (!q) return null;
  return {
    active: q.active,
    disposition: q.disposition,
    hitCodes: [...(q.hitCodes || [])],
    blockedTools: [...(q.blockedTools || [])],
    appliedAt: q.appliedAt
  };
}
