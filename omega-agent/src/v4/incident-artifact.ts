/**
 * Evidence-grounded incident resolution artifact.
 * Separates verified facts, recommendations, and uncertainty. Never invents impact metrics.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StructuredReport } from "../v2/evidence-validate.ts";
import type { InvestigationState } from "../v2/investigation-state.ts";

export type IncidentResolutionArtifact = {
  schemaVersion: 1;
  investigationId: string;
  generatedAt: string;
  modelRequested: string | null;
  modelActual: string | null;
  providerSource: string | null;
  incidentSummary: string;
  affectedServiceOrComponent: string | null;
  severityAndImpact: {
    statement: string;
    evidenceSupported: boolean;
    note: string;
  };
  incidentTimeline: Array<{ at: string; event: string; source?: string }>;
  observedSymptoms: string[];
  investigatedHypotheses: Array<{ id: string; text: string; status: string; evidenceIds: string[] }>;
  rejectedHypotheses: Array<{ id: string; text: string; reason?: string }>;
  verifiedOrLikelyRootCause: {
    verified: string[];
    likely: string[];
    inferences: string[];
  };
  runtimeEvidence: string[];
  sourceCodeReferences: string[];
  recommendedRemediation: string[];
  remediationRisks: string[];
  verificationProcedure: string[];
  remainingUncertainties: string[];
  escalationRequirements: string[];
  customerSafeCommunicationDraft: string;
  sections: {
    facts: string[];
    recommendations: string[];
    uncertainty: string[];
  };
};

function inferComponent(state: InvestigationState, report: StructuredReport): string | null {
  const blob = [
    ...report.directObservations,
    ...report.confirmedCauses,
    ...report.likelyCauses,
    ...state.evidence.map((e) => e.statement),
    ...state.finalConclusions
  ].join(" ");
  // Prefer exception / application-frame evidence over incidental pool probe text.
  if (/NullPointer|Exception|\.java:\d+|application runtime|in [A-Z][\w$]+ \//i.test(blob)) {
    const frameHint = blob.match(/\b([\w$]+\.java):\d+/);
    if (frameHint) return `application runtime (${frameHint[1]})`;
    return "application runtime";
  }
  if (/connection.?leak|borrow without|success-path release/i.test(blob)) {
    return "application datasource / connection pool";
  }
  if (/Hikari|pool exhaustion|connections unavailable/i.test(blob) && !/NullPointer|Exception|\.java:/i.test(blob)) {
    return "application datasource / connection pool";
  }
  if (/JDBC|database|SQLException|db.?connectivity|connectivity failure/i.test(blob)) {
    return "database connectivity";
  }
  if (/dependency|APP_TIMEOUT|upstream/i.test(blob)) return "external dependency";
  if (/finance|LMRECIRSS|recon/i.test(blob)) return "finance reconciliation bridge";
  if (state.incidentScope.site) return `site=${state.incidentScope.site}`;
  return null;
}

function sourceRefs(state: InvestigationState): string[] {
  const refs: string[] = [];
  for (const t of state.completedTools) {
    if (!/^repo_/.test(t.name)) continue;
    const p = t.payload || {};
    const path = String((p as { path?: string }).path || (p as { file?: string }).file || "");
    const line = (p as { line?: number }).line;
    const hits = (p as { matches?: Array<{ path?: string; line?: number }> }).matches;
    if (path) refs.push(line ? `${path}:${line}` : path);
    if (Array.isArray(hits)) {
      for (const h of hits.slice(0, 5)) {
        if (h.path) refs.push(h.line ? `${h.path}:${h.line}` : h.path);
      }
    }
    if (t.summary && /[\\/].+\.(java|kt|xml|yml|properties)/i.test(t.summary)) {
      refs.push(t.summary.slice(0, 200));
    }
  }
  return [...new Set(refs)].slice(0, 20);
}

export function buildIncidentResolutionArtifact(
  state: InvestigationState,
  report: StructuredReport,
  meta?: { modelRequested?: string; modelActual?: string | null; providerSource?: string | null }
): IncidentResolutionArtifact {
  const verified = report.confirmedCauses;
  const likely = report.likelyCauses;
  const causeLine =
    verified[0] || likely[0] || report.supportedInferences[0] || state.abstainReason || "Insufficient verified root cause";

  const timeline: IncidentResolutionArtifact["incidentTimeline"] = [
    { at: state.createdAt, event: "investigation_started", source: "investigation-state" }
  ];
  for (const t of state.completedTools) {
    timeline.push({ at: t.at, event: `tool:${t.name}`, source: t.ok ? "ok" : "failed" });
  }
  timeline.push({
    at: state.updatedAt,
    event: `phase:${state.phase}`,
    source: "investigation-state"
  });

  const component = inferComponent(state, report);
  const facts = [
    ...report.directObservations.slice(0, 12),
    ...verified.map((c) => `Verified: ${c}`),
    ...likely.map((c) => `Likely: ${c}`)
  ];
  const recommendations = [...report.recommendedRemediation];
  const uncertainty = [
    ...report.missingEvidence,
    ...report.supportedInferences.filter((i) => !verified.includes(i) && !likely.includes(i))
  ];

  const severity = {
    statement:
      verified.length || likely.length
        ? `Engineering severity supported by diagnostic evidence for: ${causeLine}`
        : "Severity/impact not asserted — insufficient verified impact evidence",
    evidenceSupported: Boolean(verified.length || likely.length),
    note: "No user counts, revenue impact, or SLA breach times are invented."
  };

  const escalation: string[] = [];
  if (state.phase === "abstained" || (!verified.length && !likely.length)) {
    escalation.push("Escalate to human on-call with attached evidence pack and missingInformation list.");
  }
  if (state.approval.state === "waiting") {
    escalation.push("Human approval required before any side-effecting verification.");
  }

  const customerDraft = [
    "We are investigating a production incident affecting the reported service path.",
    component ? `Current focus area: ${component}.` : "Affected component is still being confirmed from telemetry.",
    verified.length
      ? "A verified technical root cause has been identified from runtime and/or source evidence; remediation planning is in progress."
      : likely.length
        ? "A likely technical cause is supported by available evidence; confirmation steps remain."
        : "We do not yet have a verified root cause; investigation is continuing or escalated.",
    "We will share confirmed facts only; no speculative customer impact numbers are included."
  ].join(" ");

  return {
    schemaVersion: 1,
    investigationId: state.investigationId,
    generatedAt: new Date().toISOString(),
    modelRequested: meta?.modelRequested || state.modelMeta.model || null,
    modelActual: meta?.modelActual || null,
    providerSource: meta?.providerSource || state.modelMeta.source || null,
    incidentSummary: `${state.userObjective} — outcome=${state.phase}; cause=${causeLine}`,
    affectedServiceOrComponent: component,
    severityAndImpact: severity,
    incidentTimeline: timeline,
    observedSymptoms: report.directObservations,
    investigatedHypotheses: state.hypotheses.map((h) => ({
      id: h.id,
      text: h.text,
      status: h.status,
      evidenceIds: h.evidenceIds
    })),
    rejectedHypotheses: report.rejectedHypotheses,
    verifiedOrLikelyRootCause: {
      verified,
      likely,
      inferences: report.supportedInferences
    },
    runtimeEvidence: [
      ...state.completedTools
        .filter((t) => !t.name.startsWith("repo_"))
        .map((t) => `${t.name}: ${t.summary}`),
      // Keep exception/stack specificity visible even when carried on repo tools.
      ...state.completedTools
        .filter((t) => t.name === "repo_resolve_stack" || t.name === "probe_signatures")
        .map((t) => `${t.name}: ${t.summary}`)
    ].filter((v, i, a) => a.indexOf(v) === i),
    sourceCodeReferences: sourceRefs(state),
    recommendedRemediation: recommendations,
    remediationRisks: [
      "Remediation not executed by the agent in hackathon scope.",
      "Pool/size changes or restarts can cause brief availability impact if applied without change control.",
      "Source fixes require review, test, and authorized deploy."
    ],
    verificationProcedure: report.validationSteps,
    remainingUncertainties: uncertainty,
    escalationRequirements: escalation,
    customerSafeCommunicationDraft: customerDraft,
    sections: {
      facts,
      recommendations,
      uncertainty
    }
  };
}

export async function persistIncidentArtifact(
  checkpointDir: string,
  artifact: IncidentResolutionArtifact
): Promise<string> {
  await mkdir(checkpointDir, { recursive: true });
  const file = join(checkpointDir, "incident-resolution-artifact.json");
  await writeFile(file, JSON.stringify(artifact, null, 2));
  return file;
}
