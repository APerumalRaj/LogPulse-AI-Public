import type { EvidenceItem, InvestigationState } from "./investigation-state.ts";
import {
  claimHasExceptionLocalization,
  extractExceptionLocalizationFromText
} from "../v4/exception-localization.ts";
import { classifyCauseFamily } from "../v4/causal-discrimination.ts";

export type ClaimValidation = {
  claim: string;
  evidenceIds: string[];
  ok: boolean;
  reason: string;
  kind: "observation" | "inference" | "confirmed" | "likely" | "unsupported" | "remediation";
};

function tokens(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 2)
  );
}

function overlap(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const t of a) if (b.has(t)) n += 1;
  return n;
}

/** Semantic check: claim must share meaningful tokens with referenced evidence statements. */
export function validateClaimAgainstEvidence(
  claim: string,
  evidenceIds: string[],
  evidence: EvidenceItem[],
  kind: ClaimValidation["kind"]
): ClaimValidation {
  if (!evidenceIds.length) {
    return { claim, evidenceIds, ok: false, reason: "no evidence references", kind };
  }
  const refs = evidence.filter((e) => evidenceIds.includes(e.id));
  if (refs.length !== evidenceIds.length) {
    return { claim, evidenceIds, ok: false, reason: "one or more evidence IDs missing from store", kind };
  }
  if (kind === "confirmed" && refs.every((r) => r.kind !== "observed_fact" && r.kind !== "confirmed_root_cause")) {
    return { claim, evidenceIds, ok: false, reason: "confirmed claim lacks observed_fact support", kind };
  }
  const claimTok = tokens(claim);
  // Score against evidence only — never fold the claim text into the evidence blob (circular overlap).
  const evidenceBlob = refs.map((r) => `${r.statement} ${JSON.stringify(r.details || {})}`).join("\n");
  const best = Math.max(
    ...refs.map((r) => overlap(claimTok, tokens(`${r.statement} ${JSON.stringify(r.details || {})}`))),
    0
  );
  if (best < 1 && kind !== "remediation") {
    return { claim, evidenceIds, ok: false, reason: "claim tokens do not overlap referenced evidence", kind };
  }
  // Confirmed claims need stronger than a single shared stop-word-ish token.
  if (kind === "confirmed" && best < 2) {
    return {
      claim,
      evidenceIds,
      ok: false,
      reason: "confirmed claim requires stronger evidence token support than overlap=1",
      kind
    };
  }
  // Stale / cross-incident isolation: referenced evidence must not span multiple investigation identities.
  if (kind === "confirmed" || kind === "likely") {
    const invIds = new Set(
      refs
        .map((r) => {
          if (r.investigationId) return r.investigationId;
          return String(r.provenance || "").match(/@([^\s]+)$/)?.[1];
        })
        .filter((id): id is string => Boolean(id))
    );
    if (invIds.size > 1) {
      return {
        claim,
        evidenceIds,
        ok: false,
        reason: "referenced evidence provenance spans multiple investigation identities",
        kind
      };
    }
  }

  const claimFam = classifyCauseFamily(claim);
  // V5.8.7: evaluate family support per evidence item — never hard-fail solely because the
  // concatenated blob's first FAMILY_PATTERNS hit differs from the claim family.
  if ((kind === "confirmed" || kind === "likely") && claimFam !== "unknown") {
    type CauseFam = ReturnType<typeof classifyCauseFamily>;
    /** Known cross-family compatibility only — unknown is not support and not contradiction. */
    const familiesCompatible = (a: CauseFam, b: CauseFam): boolean => {
      if (a === b) return true;
      if (a === "unknown" || b === "unknown") return false;
      return (
        (a === "connection_leak" && b === "pool_exhaustion_symptom") ||
        (a === "pool_exhaustion_symptom" && b === "connection_leak") ||
        (a === "ssl_handshake" && b === "application_exception") ||
        (a === "application_exception" && b === "ssl_handshake") ||
        (a === "slow_sql_pool_saturation" && b === "pool_exhaustion_symptom") ||
        (a === "scheduler_timing" &&
          b === "application_exception" &&
          /\b[A-Z][\w$]*(?:Exception|Error)\b/.test(claim)) ||
        (a === "application_exception" &&
          b === "scheduler_timing" &&
          /\b[A-Z][\w$]*(?:Exception|Error)\b/.test(claim))
      );
    };

    /** Strip incidental exception/throw tokens so static source declarations do not monopolize family. */
    const mechanismText = (text: string): string =>
      text
        .replace(/\b(?:throw\s+new\s+)?(?:(?:[a-z][\w$]*\.)+)?[A-Z][\w$]*(?:Exception|Error)\b/g, " ")
        .replace(/\bNullPointer\b|\bNPE\b/gi, " ")
        .replace(/Cannot invoke[^\n]*/gi, " ");

    const itemFamily = (r: EvidenceItem): CauseFam =>
      classifyCauseFamily(`${r.statement} ${JSON.stringify(r.details || {})}`);

    const itemSupportsClaimFamily = (r: EvidenceItem): boolean => {
      const raw = `${r.statement} ${JSON.stringify(r.details || {})}`;
      const fam = classifyCauseFamily(raw);
      if (familiesCompatible(claimFam, fam)) return true;
      // After removing incidental exception tokens, mechanism family may surface (e.g. cron + throw).
      const stripped = mechanismText(raw);
      const strippedFam = classifyCauseFamily(stripped);
      if (familiesCompatible(claimFam, strippedFam)) return true;
      // Non-asserting (unknown) refs may support via mechanism token overlap — not via shared
      // family/exception tokens alone, and never when the item asserts an incompatible primary.
      if (fam === "unknown" && overlap(claimTok, tokens(stripped)) >= 2) return true;
      return false;
    };

    const hasClaimFamilySupport = refs.some((r) => itemSupportsClaimFamily(r));
    const incompatiblePrimaries = refs
      .map((r) => itemFamily(r))
      .filter((f) => f !== "unknown" && !familiesCompatible(claimFam, f));

    /**
     * Incidental / coexisting / secondary-symptom families are not competing causal primaries.
     * - Runtime exception frames may coexist with non-exception RCA (V5.8.6/V5.8.7).
     * - Pool exhaustion symptoms may coexist with non-pool RCA (secondary symptom).
     * This is NOT "any support ⇒ skip contradiction" and NOT family-precedence ranking.
     */
    const isIncidentalCoexisting = (evFam: CauseFam): boolean => {
      if (evFam === "application_exception" && claimFam !== "application_exception") return true;
      if (evFam === "pool_exhaustion_symptom" && claimFam !== "pool_exhaustion_symptom") return true;
      return false;
    };

    // Genuine competing-mechanism contradiction remains effective even when claim-family
    // support also exists (DEF-CLAIM-CONTRA-SUPPRESS).
    const genuineContradictions = incompatiblePrimaries.filter((f) => !isIncidentalCoexisting(f));
    if (genuineContradictions.length) {
      return {
        claim,
        evidenceIds,
        ok: false,
        reason: `claim cause family (${claimFam}) contradicts referenced evidence (${genuineContradictions[0]})`,
        kind
      };
    }

    // Absence of support ≠ contradiction, but unsupported claims citing only incompatible
    // primaries (including incidental exception-only refs) still reject.
    if (!hasClaimFamilySupport && incompatiblePrimaries.length) {
      return {
        claim,
        evidenceIds,
        ok: false,
        reason: `claim cause family (${claimFam}) contradicts referenced evidence (${incompatiblePrimaries[0]})`,
        kind
      };
    }
  }
  // Category labels alone are not confirmed root causes
  if (kind === "confirmed" && /^incident category:/i.test(claim.trim())) {
    return { claim, evidenceIds, ok: false, reason: "incident category is classification, not confirmed root cause", kind };
  }
  // Circumstantial latency metrics must not confirm SSL/TLS mechanism claims and vice versa.
  if (kind === "confirmed" && claimFam === "external_dependency_latency" && /SSLHandshake|javax\.net\.ssl|TlsSession/i.test(evidenceBlob)) {
    return {
      claim,
      evidenceIds,
      ok: false,
      reason: "latency claim contradicted by SSL/TLS handshake evidence",
      kind
    };
  }
  if (
    kind === "confirmed" &&
    (claimFam === "ssl_handshake" || /SSLHandshake|TLS handshake/i.test(claim)) &&
    /\bAPP_TIMEOUT\b|Upstream dependency latency/i.test(claim) &&
    !/SSLHandshake|javax\.net\.ssl|TlsSession/i.test(evidenceBlob)
  ) {
    return { claim, evidenceIds, ok: false, reason: "mixed latency+TLS claim lacks TLS evidence support", kind };
  }
  // Token overlap alone must not establish verified source-localized application-exception RCA.
  if (kind === "confirmed" && classifyCauseFamily(claim) === "application_exception") {
    const loc = extractExceptionLocalizationFromText(`${claim}\n${evidenceBlob}`);
    if (!loc.hasNamedException) {
      return {
        claim,
        evidenceIds,
        ok: false,
        reason: "confirmed application exception requires named exception type in evidence",
        kind
      };
    }
    if (!loc.hasApplicationFrame) {
      return {
        claim,
        evidenceIds,
        ok: false,
        reason: "confirmed application exception requires application-frame or source evidence",
        kind
      };
    }
    if (!loc.hasMechanismHint) {
      return {
        claim,
        evidenceIds,
        ok: false,
        reason: "confirmed application exception requires evidence-supported causal mechanism",
        kind
      };
    }
    if (!claimHasExceptionLocalization(claim, loc)) {
      return {
        claim,
        evidenceIds,
        ok: false,
        reason: "confirmed claim lacks exception identification and source localization specificity",
        kind
      };
    }
  }
  return { claim, evidenceIds, ok: true, reason: `overlap=${best}`, kind };
}

export type StructuredReport = {
  directObservations: string[];
  supportedInferences: string[];
  confirmedCauses: string[];
  likelyCauses: string[];
  rejectedHypotheses: Array<{ id: string; text: string; reason?: string }>;
  missingEvidence: string[];
  recommendedRemediation: string[];
  validationSteps: string[];
  claimValidations: ClaimValidation[];
};

export function buildStructuredReport(state: InvestigationState): StructuredReport {
  const observations = state.evidence
    .filter((e) => e.kind === "observed_fact")
    .map((e) => e.statement);
  const rejected = state.rejectedHypotheses.map((h) => ({
    id: h.id,
    text: h.text,
    reason: h.rejectReason
  }));
  const supported = state.hypotheses.filter((h) => h.status === "supported");
  const confirmed: string[] = [];
  const likely: string[] = [];
  const inferences: string[] = [];
  const validations: ClaimValidation[] = [];

  for (const h of supported) {
    const evidenceStatements = h.evidenceIds.map(
      (id) => state.evidence.find((e) => e.id === id)?.statement || ""
    );
    const blob = h.text + " " + evidenceStatements.join(" ");
    // Pool exhaustion / slow-sql keyword alone is NOT confirmed — requires independent verification.
    // "Pool saturation caused by slow..." historically matched /pool/ and was over-confirmed (V4.1 audit).
    const poolSymptomOnly = /pool exhaustion|connections unavailable/i.test(h.text) && !/leak|unclosed|not released|slow or blocked sql/i.test(h.text);
    const slowSqlClaim = /slow or blocked sql|sql contention|saturation caused by slow/i.test(h.text);
    const claimFam = classifyCauseFamily(h.text);
    // Non-exception strong signals (claim or evidence).
    const nonExceptionStrong =
      /recon CRITICAL|FINANCE_BRIDGE|APP_TIMEOUT|dependency latency|RESOURCE_EXHAUSTION|No space left|disk\/resource|connection leak|borrow without|timeout configuration|connectionTimeoutMs|JDBC validation failed|connectivity failure|database\/backend/i.test(
        blob
      );
    // Exception strong signals count only for exception-family claims (or when the claim itself
    // states the exception). Incidental NPE frames must not force CONFIRMED on scheduler/leak RCA.
    const exceptionStrong =
      /NullPointer|Java exception/i.test(blob) &&
      (claimFam === "application_exception" || /NullPointer|Java exception/i.test(h.text));
    const strong = !poolSymptomOnly && !slowSqlClaim && (nonExceptionStrong || exceptionStrong);
    // V4.1 audit: slow-sql is LIKELY by default (never auto-confirmed from keywords alone).
    // Pool symptom alone is also never confirmed.
    // Scheduler timing stays LIKELY here; finalizeReport/mayConfirmCause also refuse CONFIRMED.
    const kind =
      strong && !slowSqlClaim && claimFam !== "scheduler_timing" ? "confirmed" : "likely";
    const v = validateClaimAgainstEvidence(
      h.text,
      h.evidenceIds,
      state.evidence,
      kind === "confirmed" ? "confirmed" : "likely"
    );
    validations.push(v);
    if (v.ok) {
      if (kind === "confirmed") confirmed.push(h.text);
      else likely.push(h.text);
    } else if (kind === "confirmed") {
      // Do not collapse evidence-supported claims to inference solely because CONFIRMED
      // gates failed — retain LIKELY when likely validation still passes.
      const asLikely = validateClaimAgainstEvidence(h.text, h.evidenceIds, state.evidence, "likely");
      validations.push({
        ...asLikely,
        reason: asLikely.ok
          ? `confirmed gate failed; retained as likely (${v.reason})`
          : asLikely.reason
      });
      if (asLikely.ok) likely.push(h.text);
      else {
        inferences.push(h.text);
        validations.push({
          ...asLikely,
          kind: "inference",
          ok: true,
          reason: "downgraded to inference: " + v.reason
        });
      }
    } else {
      inferences.push(h.text);
      validations.push({ ...v, kind: "inference", ok: true, reason: "downgraded to inference: " + v.reason });
    }
  }

  // Do not promote bare category conclusions to confirmed
  for (const c of state.finalConclusions) {
    if (/^incident category:/i.test(c) || /unclassified/i.test(c)) {
      const obsIds = state.evidence.filter((e) => e.kind === "observed_fact").map((e) => e.id);
      validations.push(validateClaimAgainstEvidence(c, obsIds.slice(-3), state.evidence, "inference"));
      if (!inferences.includes(c) && !likely.includes(c)) inferences.push(c);
    }
  }

  const remediation: string[] = [];
  const missing = [...state.missingInformation];
  if (confirmed.some((c) => /pool/i.test(c)) || likely.some((c) => /pool/i.test(c))) {
    remediation.push("Recommend: inspect datasource pool size/leaks; validate with pool metrics (not executed).");
  }
  if (confirmed.some((c) => /timeout/i.test(c)) || likely.some((c) => /timeout/i.test(c))) {
    remediation.push("Recommend: check upstream dependency SLAs and timeouts; validate with dependency health (not executed).");
  }
  if (confirmed.some((c) => /finance|recon/i.test(c))) {
    remediation.push("Recommend: L2 finance recon review for LMRECIRSS imbalances (not auto-remediated).");
  }
  if (confirmed.some((c) => /disk|resource|space/i.test(c)) || /RESOURCE_EXHAUSTION|No space left/i.test(observations.join(" "))) {
    remediation.push("Recommend: free report volume disk space and rerun report job (not executed).");
  }
  if (!confirmed.length && !likely.length) {
    missing.push("Stronger root-cause evidence (metrics, dependency health, or finance signatures)");
  }

  return {
    directObservations: observations,
    supportedInferences: inferences,
    confirmedCauses: confirmed,
    likelyCauses: likely,
    rejectedHypotheses: rejected,
    missingEvidence: [...new Set(missing)],
    recommendedRemediation: remediation,
    validationSteps: [
      "Re-ingest same investigationId and compare signature counts",
      "Confirm remediation only after human approval and verified side-effect journal"
    ],
    claimValidations: validations
  };
}
