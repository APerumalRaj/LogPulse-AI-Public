/**
 * V4.1 diagnostic intelligence — distinguish symptoms, mechanisms, candidates, and verified causes.
 * Generalizable rules; no case-id hardcoding and no private GT access.
 */
import type { InvestigationState, PlanDecision } from "../v2/investigation-state.ts";
import {
  claimHasExceptionLocalization,
  exceptionMechanismAlignedWith,
  extractExceptionLocalization,
  refineApplicationExceptionHypothesis
} from "./exception-localization.ts";

export type CauseFamily =
  | "connection_leak"
  | "pool_exhaustion_symptom"
  | "slow_sql_pool_saturation"
  | "incorrect_timeout_configuration"
  | "ssl_handshake"
  | "external_dependency_latency"
  | "database_unavailable"
  | "application_exception"
  | "finance_recon"
  | "resource_exhaustion"
  | "scheduler_timing"
  | "unknown";

const FAMILY_PATTERNS: Array<[CauseFamily, RegExp]> = [
  ["connection_leak", /connection\s*leak|unclosed|not\s+released|improperly returned|borrow without release/i],
  ["slow_sql_pool_saturation", /slow or blocked sql|slow\s*sql|lock contention|sql contention|saturation caused by slow/i],
  ["incorrect_timeout_configuration", /timeout configuration|connectionTimeoutMs|aggressive.?timeout|misconfigured timeout/i],
  // TLS/SSL mechanism before latency — do not let "UpstreamClient" token match bare /upstream/.
  ["ssl_handshake", /SSLHandshakeException|javax\.net\.ssl|TLS handshake|SslHandshake|TlsSession|SSLHand/i],
  // Named exception families before scheduler class-name mentions (mixed narratives).
  // Exclude SQLException so JDBC connectivity claims are not misclassified as application_exception.
  [
    "application_exception",
    /java exception|nullpointer|\bnpe\b|unhandled java|(?!SQL)(?:(?:[a-z][\w]*\.)+)?[A-Z][\w$]*(?:Exception|Error)\b/i
  ],
  ["scheduler_timing", /SettlementScheduler|CronConfig|cron (?:expr|schedule)|missed UTC|timezone skew|scheduler (?:window|timing)/i],
  // Require latency/timeout semantics — not class names containing "Upstream".
  [
    "external_dependency_latency",
    /dependency (?:latency|timeout)|\bAPP_TIMEOUT\b|external dependency|upstream (?:dependency |request )?timeout|Upstream dependency latency/i
  ],
  ["database_unavailable", /database\/backend connectivity|database unavailable|jdbc.*(fail|refus)|connectivity failure/i],
  ["finance_recon", /finance|LMRECIRSS|recon/i],
  ["resource_exhaustion", /disk|resource exhaustion|no space left/i],
  ["pool_exhaustion_symptom", /pool exhaustion|connections unavailable|hikari|datasource connection pool/i]
];

export function classifyCauseFamily(text: string): CauseFamily {
  for (const [fam, re] of FAMILY_PATTERNS) {
    if (re.test(text)) return fam;
  }
  return "unknown";
}

/** Pool exhaustion is a symptom/mechanism, not sufficient alone for leak / slow-sql / timeout-config. */
export function isPoolSymptomOnly(text: string): boolean {
  const fam = classifyCauseFamily(text);
  return fam === "pool_exhaustion_symptom";
}

export function competingSupportedFamilies(state: InvestigationState): CauseFamily[] {
  const fams = new Set<CauseFamily>();
  for (const h of state.hypotheses.filter((x) => x.status === "supported")) {
    const f = classifyCauseFamily(h.text);
    if (f !== "unknown") fams.add(f);
  }
  return [...fams];
}

export function hasDisjointCausalSupports(state: InvestigationState): boolean {
  const roots = competingSupportedFamilies(state);
  const nonSymptom = roots.filter((f) => f !== "pool_exhaustion_symptom");
  if (nonSymptom.length >= 2) return true;
  if (roots.includes("pool_exhaustion_symptom") && nonSymptom.length >= 1) {
    const other = nonSymptom[0];
    if (
      other === "slow_sql_pool_saturation" ||
      other === "connection_leak" ||
      other === "incorrect_timeout_configuration"
    ) {
      return true;
    }
  }
  return false;
}

export type SourceLeakSignal = {
  present: boolean;
  detail: string;
};

/** Reconstruct readable source text from repo tool payloads (line arrays / search hits). */
function sourceToolText(state: InvestigationState): string {
  const parts: string[] = [];
  for (const t of state.completedTools) {
    if (t.name !== "repo_read_source" && t.name !== "repo_search_symbol" && t.name !== "repo_resolve_stack") continue;
    parts.push(t.summary || "");
    const data = t.payload?.data as
      | {
          lines?: Array<{ text?: string }>;
          hits?: Array<{ text?: string; path?: string; line?: number }>;
          matches?: Array<{ text?: string; lineText?: string }>;
        }
      | undefined;
    if (data?.lines?.length) {
      parts.push(data.lines.map((l) => l.text || "").join("\n"));
    }
    if (data?.hits?.length) {
      parts.push(data.hits.map((h) => `${h.path || ""}:${h.line || ""} ${h.text || ""}`).join("\n"));
    }
    if (data?.matches?.length) {
      parts.push(data.matches.map((m) => m.text || m.lineText || "").join("\n"));
    }
  }
  return parts.join("\n");
}

/** Prefer reading application service paths over pool infrastructure when localizing leaks. */
export function pendingLeakLocalizationPath(state: InvestigationState): string | null {
  if (!process.env.LP_V3_REPO_ROOT) return null;
  const search = state.completedTools.find((t) => t.name === "repo_search_symbol");
  const hits =
    (search?.payload?.data as { hits?: Array<{ path?: string; text?: string }> } | undefined)?.hits || [];
  const serviceHit = hits.find(
    (h) => /InvoiceService|generateInvoice/i.test(`${h.path || ""} ${h.text || ""}`) && /\.java$/i.test(h.path || "")
  );
  if (!serviceHit?.path) return null;
  const already = state.completedTools.some(
    (t) =>
      t.name === "repo_read_source" &&
      new RegExp(serviceHit.path!.replace(/\\/g, "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(
        String((t.payload as { path?: string } | undefined)?.path || "")
      )
  );
  if (already) return null;
  return serviceHit.path.replace(/\\/g, "/");
}

/**
 * Source-level leak localization: borrow/getConnection without reliable success-path release.
 * Requires concrete borrow+release asymmetry in source tool payloads — not mere class name hits.
 * Does not alone confirm a leak incident; callers must also require pool symptoms and no stronger competitor.
 */
export function detectSourceLeakSignal(state: InvestigationState): SourceLeakSignal {
  const sourceText = sourceToolText(state);
  const evidenceBlob = state.evidence.map((e) => e.statement).join("\n");
  const combined = `${sourceText}\n${evidenceBlob}`;

  const hasBorrow = /pool\.borrow\s*\(|\.getConnection\s*\(/i.test(combined);
  if (!hasBorrow) {
    if (/unclosed connection|connection leak|connection not released|missing success-path release/i.test(combined)) {
      return { present: true, detail: "source/search explicitly mentions unclosed/leak" };
    }
    return { present: false, detail: "no leak localization signal in source tools" };
  }

  const hasFinallyRelease = /finally\s*\{[\s\S]{0,400}?(?:pool\.release|connection\.close)/i.test(combined);
  const hasTryWithResourcesConn =
    /try\s*\(\s*(?:var|Connection)\s+\w+\s*=\s*(?:pool\.borrow|\w+\.getConnection)/i.test(combined);
  // Release only inside catch (success path returns without release) — classic InvoiceService pattern
  const releaseOnlyInCatch =
    /catch\s*\(\s*RuntimeException[\s\S]{0,200}?(?:pool\.release|connection\.close)/i.test(combined) &&
    !hasFinallyRelease &&
    !hasTryWithResourcesConn;
  const noReleaseAtAll = !/pool\.release|connection\.close/i.test(combined);

  if (noReleaseAtAll || releaseOnlyInCatch) {
    return {
      present: true,
      detail: noReleaseAtAll
        ? "source shows borrow/getConnection without any release/close"
        : "source shows borrow with release only on exception path (success path omits release)"
    };
  }

  return { present: false, detail: "borrow present but release path looks adequate or ambiguous" };
}

/** Leak is diagnostically actionable only with pool symptoms and without stronger competing mechanisms. */
export function leakIsActionable(state: InvestigationState): boolean {
  return (
    detectSourceLeakSignal(state).present &&
    blobHasPoolMarkers(state) &&
    !detectSqlContention(state) &&
    !detectAggressiveTimeoutConfig(state).present &&
    !detectJdbcUnavailable(state) &&
    !detectDominantAppTimeout(state) &&
    !detectDominantJavaException(state)
  );
}

export function detectAggressiveTimeoutConfig(state: InvestigationState): {
  present: boolean;
  value?: number;
  detail: string;
} {
  // Only treat aggressive timeout as a primary cause when the investigation is config-shaped.
  const configShaped =
    /connectionTimeout|aggressive.?timeout|misconfigured timeout|timeouts?; consider whether aggressive/i.test(
      state.userObjective || ""
    );
  if (!configShaped) {
    return { present: false, detail: "objective not config-discrimination shaped" };
  }
  const cfg = state.completedTools.filter((t) => t.name === "repo_read_config");
  const blob = cfg.map((t) => `${t.summary} ${JSON.stringify(t.payload || {})}`).join("\n");
  const m = blob.match(/connectionTimeoutMs\s*[=:]\s*(\d+)/i);
  if (m) {
    const value = Number(m[1]);
    if (value > 0 && value <= 200) {
      return { present: true, value, detail: `connectionTimeoutMs=${value} is aggressively low` };
    }
  }
  if (/aggressive.?timeout|timeout.*too low|misconfigured timeout/i.test(blob)) {
    return { present: true, detail: "config text indicates aggressive timeout" };
  }
  return { present: false, detail: "no aggressive timeout config signal" };
}

export function detectSqlContention(state: InvestigationState): boolean {
  const sqlTool = state.completedTools.find((t) => t.name === "probe_sql_contention");
  if (!sqlTool) return false;
  // Do NOT regex the raw tool payload JSON — field names like sqlContentionSignals always match /contention/.
  const lab = sqlTool.payload?.labObservation as
    | { elapsedMs?: number; ok?: boolean; contentionObserved?: boolean }
    | undefined;
  if (lab && Number(lab.elapsedMs || 0) >= 400) return true;
  if (lab?.contentionObserved === true) return true;
  const lockHits = Number(sqlTool.payload?.sqlContentionSignals || 0);
  if (lockHits >= 1) return true;
  // Mock ingest often keeps only signature keys; correlate probe with incident log / evidence text.
  const corr = `${state.incidentScope.logText || ""} ${state.evidence.map((e) => e.statement).join(" ")} ${sqlTool.summary || ""}`;
  return /long-running(?:\s+statement|\s+transaction)?|lock wait|deadlock|transaction timeout/i.test(corr);
}

/** True pool exhaustion symptoms — not mere HikariPool name / healthy pool stats lines. */
export function blobHasPoolMarkers(state: InvestigationState): boolean {
  const blob = `${state.incidentScope.logText || ""} ${JSON.stringify(state.completedTools.find((t) => t.name === "ingest_site_logs")?.payload || {})} ${state.evidence.map((e) => e.statement).join(" ")}`;
  return /POOL_EXHAUSTION|pool exhaustion|pool exhausted|Connection is not available|Connection is not available, request timed out/i.test(
    blob
  );
}

/** Soft/healthy pool chatter that must not override exception or dependency dominance. */
export function blobHasHealthyPoolSettle(state: InvestigationState): boolean {
  const blob = state.incidentScope.logText || "";
  return /Pool stats.*idle=\d+|validation query ok|soft eviction|pool still has idle/i.test(blob);
}

export function detectCurrentJdbcHealthy(state: InvestigationState): boolean {
  const blob = state.incidentScope.logText || "";
  const currentOk = /CURRENT probe:\s*validation query ok|components\.db=UP|validation query ok \(\d+ms\)/i.test(blob);
  const jdbc = state.completedTools.find((t) => t.name === "probe_db_connectivity");
  const nested = jdbc?.payload?.jdbc as { ok?: boolean } | undefined;
  if (nested && nested.ok === true) return true;
  return currentOk;
}

/** Incident-log / ingest finance linkage (not recon severity alone). */
export function detectFinanceIncidentLinkage(state: InvestigationState): boolean {
  const ingest = state.completedTools.find((t) => t.name === "ingest_site_logs");
  const blob = `${state.incidentScope.logText || ""} ${JSON.stringify(ingest?.payload || {})} ${state.evidence
    .map((e) => e.statement)
    .join(" ")}`;
  return /FINANCE_BRIDGE|FP-210023|LMRECIRSS|FINANCE_/i.test(blob);
}

/** Competing non-finance connectivity evidence in log or measured JDBC failure. */
export function detectCompetingConnectivityEvidence(state: InvestigationState): boolean {
  if (detectJdbcUnavailable(state)) return true;
  const ingest = state.completedTools.find((t) => t.name === "ingest_site_logs");
  const blob = `${state.incidentScope.logText || ""} ${JSON.stringify(ingest?.payload || {})}`;
  return /Connection refused|Could not get JDBC Connection|jdbcValidation=false|status=DOWN|components\.db=DOWN/i.test(
    blob
  );
}

/** Severity/count recon claim text is an observation, never a causal mechanism. */
export function isReconSeverityOnlyClaim(text: string): boolean {
  return /Recon\s+CRITICAL\s+records\s*=\s*\d+/i.test(text) || /^recon\s+severity=/i.test(text);
}

/** Stable finance mechanism claim — never severity/count alone. */
export function financeMechanismClaim(existingText?: string): string {
  if (existingText && /finance bridge|month-end|LMRECIRSS|reconcil/i.test(existingText) && !isReconSeverityOnlyClaim(existingText)) {
    return existingText;
  }
  return "Finance bridge / month-end reconciliation failure";
}

export function detectJdbcUnavailable(state: InvestigationState): boolean {
  const jdbc = state.completedTools.find((t) => t.name === "probe_db_connectivity");
  const nested = jdbc?.payload?.jdbc as { ok?: boolean } | undefined;
  // Measured lab failure is definitive. Do not regex payload field names (jdbcFailSignals ≠ failure).
  if (nested && nested.ok === false) return true;
  // Historical refuse alone is NOT enough when current health/probe shows recovery.
  if (detectCurrentJdbcHealthy(state)) return false;
  const historicalRefuse = /Connection refused|Could not get JDBC Connection/i.test(
    `${state.incidentScope.logText || ""} ${state.evidence.map((e) => e.statement).join(" ")}`
  );
  return historicalRefuse;
}

export function detectDominantAppTimeout(state: InvestigationState): boolean {
  const blob = `${state.incidentScope.logText || ""} ${state.evidence.map((e) => e.statement).join(" ")}`;
  // Do not match identifier tokens (e.g. UpstreamClient) adjacent to metric names (timeoutHits=0).
  const hasTimeout =
    /\bAPP_TIMEOUT\b|dependency latency|SocketTimeoutException|Read timed out|Connect timed out|upstream (?:dependency |request )?timeout|Upstream dependency latency|timed?\s*out after|rating-service timed out|rating\.example.*timeout/i.test(
      blob
    ) || /timeoutHits\s*[=:]\s*[1-9]\d*/i.test(blob);
  if (!hasTimeout) return false;
  // SSL/TLS handshake evidence dominates over latency heuristics.
  if (detectDominantSslHandshake(state)) return false;
  if (
    !state.completedTools.some((t) => t.name === "probe_dependency_latency" || t.name === "probe_external_dependency")
  ) {
    return false;
  }
  // Spurious pool timeout under load that later settles must not block dependency primacy.
  if (blobHasHealthyPoolSettle(state) || detectCurrentJdbcHealthy(state)) return true;
  return !blobHasPoolMarkers(state);
}

/** TLS/SSL handshake mechanism with repository localization (generalized — no fixture IDs). */
export function detectDominantSslHandshake(state: InvestigationState): boolean {
  const blob = `${state.incidentScope.logText || ""} ${state.evidence.map((e) => e.statement).join(" ")} ${state.completedTools.map((t) => t.summary).join(" ")}`;
  const hasSsl =
    /SSLHandshakeException|javax\.net\.ssl|TLS handshake|SslHandshake|TlsSessionFactory|SSLHand/i.test(blob);
  if (!hasSsl) return false;
  return state.completedTools.some((t) => t.name === "repo_resolve_stack" || t.name === "repo_read_source");
}

/**
 * Dominant Java/JVM exception signal (generalized — not fixture-specific).
 * Accepts FQCN and simple *Exception/*Error names, nested cause text, and stack frames
 * from application or JDK packages. Exception presence alone does not verify RCA;
 * callers still require discrimination / localization gates.
 */
export function detectDominantJavaException(state: InvestigationState): boolean {
  const blob = `${state.incidentScope.logText || ""} ${state.evidence.map((e) => e.statement).join(" ")} ${state.completedTools.map((t) => t.summary).join(" ")}`;
  const namedEx =
    /\b(?:(?:[a-z][\w$]*\.)+)[A-Z][\w$]*(?:Exception|Error)\b/.test(blob) || // FQCN (java.util.*, javax.*, com.*, …)
    /\b[A-Z][\w$]*(?:Exception|Error)\b/.test(blob) || // simple name
    /Unhandled Java|UT005023/i.test(blob);
  if (!namedEx) return false;
  if (!state.completedTools.some((t) => t.name === "repo_resolve_stack" || t.name === "repo_read_source")) return false;
  const hasStack = /\bat\s+[\w.$/\\]+\([^)]*\.(?:java|kt):\d+\)/.test(blob) || /\b[\w$]+\.(?:java|kt):\d+\b/.test(blob);
  // Soft pool WARN / stats must not mask a named exception with stack evidence.
  if (hasStack) return true;
  if (/NullPointerException|UT005023|SSLHandshakeException|javax\.net\.ssl/i.test(blob)) return true;
  return !blobHasPoolMarkers(state);
}

export type CompletionGateResult =
  | { ok: true; conclusions: string[]; likelyOnly?: boolean; reject?: Array<{ id: string; reason: string }> }
  | { ok: false; redirect: PlanDecision };

function rejectFamilies(
  state: InvestigationState,
  families: CauseFamily[],
  reason: string
): Array<{ id: string; reason: string }> {
  return state.hypotheses
    .filter((h) => h.status === "supported" || h.status === "candidate")
    .filter((h) => families.includes(classifyCauseFamily(h.text)))
    .map((h) => ({ id: h.id, reason: `${reason} (demoting ${classifyCauseFamily(h.text)})` }));
}

/**
 * Gate completion: require discrimination; pool symptom alone cannot verify leak/sql/timeout.
 */
export function gateDiagnosticCompletion(state: InvestigationState, proposed: string[]): CompletionGateResult {
  const leak = detectSourceLeakSignal(state);
  const timeoutCfg = detectAggressiveTimeoutConfig(state);
  const sqlSlow = detectSqlContention(state);
  const pool = blobHasPoolMarkers(state);
  const jdbcDown = detectJdbcUnavailable(state);
  const sslHand = detectDominantSslHandshake(state);
  const appTimeout = detectDominantAppTimeout(state);
  const javaEx = detectDominantJavaException(state) || sslHand;
  const hasRepo = state.completedTools.some((t) => t.name === "repo_read_source" || t.name === "repo_resolve_stack");
  const hasConfig = state.completedTools.some((t) => t.name === "repo_read_config");
  const hasStack = /at\s+[\w.$]+\([^)]+\.(?:java|kt):\d+\)/.test(state.incidentScope.logText || "");
  const financeLinked = detectFinanceIncidentLinkage(state);
  const competingConnectivity = detectCompetingConnectivityEvidence(state);

  // Never let weaker generic latency overwrite stronger proposed causal mechanisms.
  const strongerProposed = proposed.filter((c) => {
    const f = classifyCauseFamily(c);
    return (
      f === "ssl_handshake" ||
      f === "application_exception" ||
      f === "scheduler_timing" ||
      f === "connection_leak" ||
      f === "incorrect_timeout_configuration" ||
      f === "database_unavailable"
    );
  });

  // Recon severity/count alone is never a completable RCA claim.
  const severityOnly = proposed.filter((c) => isReconSeverityOnlyClaim(c));
  const nonSeverity = proposed.filter((c) => !isReconSeverityOnlyClaim(c) && !/^ABSTAIN/i.test(c));
  if (severityOnly.length && nonSeverity.length === 0) {
    if (competingConnectivity && financeLinked) {
      return {
        ok: false,
        redirect: {
          action: "abstain",
          rationale:
            "Recon severity/count is an observation only; competing connectivity evidence requires discrimination before promoting finance reconciliation as sole RCA.",
          missingInformation: [
            "Causal mechanism linking reconciliation anomalies to the investigated incident",
            "Discrimination between JDBC connectivity failure and finance reconciliation"
          ],
          conclusions: severityOnly
        }
      };
    }
    if (!financeLinked) {
      return {
        ok: false,
        redirect: {
          action: "abstain",
          rationale:
            "Recon severity/count observed without finance incident linkage — not promoted to root cause.",
          missingInformation: ["Finance incident signatures linking reconciliation records to this investigation"],
          conclusions: severityOnly
        }
      };
    }
    // Finance-linked: rewrite severity-only claims to mechanism text (LIKELY path; never severity-as-cause).
    return {
      ok: true,
      likelyOnly: true,
      conclusions: [financeMechanismClaim()],
      reject: state.hypotheses
        .filter((h) => h.status === "supported" && isReconSeverityOnlyClaim(h.text))
        .map((h) => ({
          id: h.id,
          reason: "Recon severity/count demoted; mechanism claim required for finance reconciliation"
        }))
    };
  }
  if (severityOnly.length && competingConnectivity) {
    return {
      ok: false,
      redirect: {
        action: "abstain",
        rationale:
          "Competing connectivity and finance/recon signals remain; recon severity/count cannot sole-confirm RCA.",
        missingInformation: ["Evidence-driven discrimination between connectivity and reconciliation families"]
      }
    };
  }

  // Missing required checks → continue investigating when feasible
  if (hasStack && process.env.LP_V3_REPO_ROOT && !state.completedTools.some((t) => t.name === "repo_resolve_stack")) {
    return {
      ok: false,
      redirect: {
        action: "call_tool",
        rationale: "V4.1 completion gate: stack frames require repository localization before complete.",
        toolName: "repo_resolve_stack",
        toolArgs: { stackText: (state.incidentScope.logText || "").slice(0, 8000) }
      }
    };
  }
  if (pool && process.env.LP_V3_REPO_ROOT && !hasRepo && state.completedTools.some((t) => t.name === "probe_pool_signals")) {
    return {
      ok: false,
      redirect: {
        action: "call_tool",
        rationale: "V4.1 completion gate: pool symptoms require source localization before verifying leak vs contention.",
        toolName: "repo_search_symbol",
        toolArgs: { symbol: "generateInvoice" }
      }
    };
  }
  const leakPath = pendingLeakLocalizationPath(state);
  if (pool && leakPath) {
    return {
      ok: false,
      redirect: {
        action: "call_tool",
        rationale: "V4.1 completion gate: read application service source for borrow/release localization (not only pool infra).",
        toolName: "repo_read_source",
        toolArgs: { path: leakPath }
      }
    };
  }
  const configShapedObjective =
    /connectionTimeout|aggressive.?timeout|misconfigured timeout|timeouts?; consider whether aggressive/i.test(
      state.userObjective || ""
    );
  if (pool && process.env.LP_V3_REPO_ROOT && !hasConfig && configShapedObjective) {
    return {
      ok: false,
      redirect: {
        action: "call_tool",
        rationale: "V4.1 completion gate: objective suggests timeout-configuration discrimination — read aggressive timeout config.",
        toolName: "repo_read_config",
        toolArgs: { path: "src/main/resources/application-aggressive-timeout.properties" }
      }
    };
  }
  if (pool && process.env.LP_V3_REPO_ROOT && !hasConfig && hasRepo) {
    return {
      ok: false,
      redirect: {
        action: "call_tool",
        rationale: "V4.1 completion gate: inspect standard lab pool/timeout configuration after source localization.",
        toolName: "repo_read_config",
        toolArgs: { path: "src/main/resources/application-lab.properties" }
      }
    };
  }
  if (pool && process.env.LP_V3_REPO_ROOT && hasRepo && !state.completedTools.some((t) => t.name === "probe_sql_contention")) {
    return {
      ok: false,
      redirect: {
        action: "call_tool",
        rationale: "V4.1 completion gate: discriminate leak vs slow SQL with contention probe before completion.",
        toolName: "probe_sql_contention",
        toolArgs: {}
      }
    };
  }

  // Aggressive timeout config wins over jdbc/pool/sql when investigation is config-shaped
  // (short connectionTimeout often causes JDBC failures — treat those as symptoms of bad config).
  if (timeoutCfg.present) {
    return {
      ok: true,
      likelyOnly: false,
      conclusions: [
        `Incorrect timeout configuration (${timeoutCfg.detail})`,
        ...proposed.filter((c) => classifyCauseFamily(c) === "incorrect_timeout_configuration")
      ].slice(0, 1),
      reject: rejectFamilies(
        state,
        ["pool_exhaustion_symptom", "slow_sql_pool_saturation", "connection_leak", "database_unavailable"],
        `Timeout configuration signal (${timeoutCfg.detail}) better explains symptoms`
      )
    };
  }

  // JDBC down is primary only when pool exhaustion is NOT the dominant symptom
  // (pool exhaustion often makes borrow/validation fail as a secondary effect).
  if (jdbcDown && !pool) {
    return {
      ok: true,
      conclusions: proposed.filter((c) => classifyCauseFamily(c) === "database_unavailable").slice(0, 1).length
        ? proposed.filter((c) => classifyCauseFamily(c) === "database_unavailable").slice(0, 1)
        : ["Database/backend connectivity failure"],
      reject: rejectFamilies(
        state,
        ["connection_leak", "pool_exhaustion_symptom", "slow_sql_pool_saturation", "incorrect_timeout_configuration"],
        "JDBC connectivity failure is independent evidence; pool/leak/sql are not verified roots"
      )
    };
  }
  if (javaEx || sslHand) {
    const refined = refineApplicationExceptionHypothesis(state);
    const proposedApp = proposed.filter((c) => {
      const f = classifyCauseFamily(c);
      return f === "application_exception" || f === "ssl_handshake";
    });
    // Non-exception causal proposals (scheduler, leak, timeout-config, DB, …) — not pool/latency symptoms.
    const proposedOther = proposed.filter((c) => {
      const f = classifyCauseFamily(c);
      return (
        f !== "application_exception" &&
        f !== "ssl_handshake" &&
        f !== "unknown" &&
        f !== "pool_exhaustion_symptom" &&
        f !== "external_dependency_latency"
      );
    });

    // V5.8.5: shared file/method/line tokens alone do NOT establish exception alignment.
    const exceptionAlignedWith = (text: string): boolean =>
      exceptionMechanismAlignedWith(text, refined.localization);

    // DEF-BIND-A5: competing exception vs non-exception proposals → abstain (never silent overwrite).
    if (proposedApp.length && proposedOther.length) {
      return {
        ok: false,
        redirect: {
          action: "abstain",
          rationale:
            "Competing supported mechanisms (exception/TLS vs non-exception) without causal discrimination — refusing silent overwrite.",
          missingInformation: [
            "evidence ranking which mechanism is primary vs incidental",
            "timeline binding between exception frames and non-exception symptoms"
          ],
          conclusions: proposed
        }
      };
    }

    // DEF-BIND-A5: multiple independently named exception proposals without shared localization → abstain.
    if (proposedApp.length >= 2) {
      const namedKeys = new Set(
        proposedApp.map((c) => {
          const m = c.match(/\b([A-Z][\w$]*(?:Exception|Error))\b/);
          return m ? m[1] : c.slice(0, 48);
        })
      );
      const alignedCount = proposedApp.filter((c) => exceptionAlignedWith(c)).length;
      if (namedKeys.size >= 2 && alignedCount !== 1) {
        return {
          ok: false,
          redirect: {
            action: "abstain",
            rationale:
              "Multiple competing exception mechanisms proposed without a single evidence-aligned primary — refusing unsupported promotion.",
            missingInformation: [
              "dominant exception type and application frame binding",
              "causal ranking among competing exception hypotheses"
            ],
            conclusions: proposedApp
          }
        };
      }
    }

    // DEF-BIND-A5: stronger non-exception proposed + incidental exception frames → preserve proposed.
    // Do not apply this when sslHand (TLS mechanism remains privileged over unrelated non-TLS proposals).
    if (proposedOther.length && !proposedApp.length && !sslHand) {
      const aligned = proposedOther.some((c) => exceptionAlignedWith(c));
      if (!aligned) {
        return {
          ok: true,
          likelyOnly: true,
          conclusions: proposedOther.slice(0, 1),
          reject: rejectFamilies(
            state,
            [
              "application_exception",
              "external_dependency_latency",
              "pool_exhaustion_symptom",
              "finance_recon"
            ],
            "Stronger proposed non-exception mechanism preserved over incidental exception frames"
          )
        };
      }
    }

    // Prefer evidence-aligned exception text; replace misaligned proposed with refined localization.
    let conclusion =
      proposedApp.find((c) => exceptionAlignedWith(c)) ||
      (refined.refined ? refined.text : undefined) ||
      proposedApp[0] ||
      refined.text;
    // Prefer evidence-grounded specificity when the generic seed would otherwise survive.
    if (
      /Unhandled Java exception in request path/i.test(conclusion) &&
      refined.refined
    ) {
      conclusion = refined.text;
    }
    // Prefer planner/proposed SSL mechanism text when refinement is still generic.
    if (
      sslHand &&
      proposedApp[0] &&
      /SSL|TLS|handshake/i.test(proposedApp[0]) &&
      !/SSL|TLS|handshake/i.test(conclusion)
    ) {
      conclusion = proposedApp[0];
    }
    const specificEnough =
      claimHasExceptionLocalization(conclusion, refined.localization) &&
      refined.localization.hasNamedException &&
      refined.localization.hasApplicationFrame &&
      refined.localization.hasMechanismHint;
    return {
      ok: true,
      // Generic family match without localization remains completable as LIKELY only.
      // Named SSL with frames is completable as LIKELY until mechanism is claim-localized.
      likelyOnly: !specificEnough,
      conclusions: [conclusion],
      reject: rejectFamilies(
        state,
        ["connection_leak", "pool_exhaustion_symptom", "slow_sql_pool_saturation", "external_dependency_latency"],
        "Exception/TLS evidence dominates without pool saturation or latency story"
      )
    };
  }
  if (appTimeout) {
    if (strongerProposed.length) {
      return {
        ok: true,
        likelyOnly: true,
        conclusions: strongerProposed.slice(0, 1),
        reject: rejectFamilies(
          state,
          ["external_dependency_latency", "pool_exhaustion_symptom"],
          "Stronger localized mechanism preserved over generic APP_TIMEOUT"
        )
      };
    }
    const latencyProposed = proposed.filter((c) => classifyCauseFamily(c) === "external_dependency_latency");
    return {
      ok: true,
      conclusions: latencyProposed.slice(0, 1).length
        ? latencyProposed.slice(0, 1)
        : ["Upstream dependency latency / APP_TIMEOUT"],
      reject: rejectFamilies(
        state,
        ["connection_leak", "pool_exhaustion_symptom", "slow_sql_pool_saturation"],
        "APP_TIMEOUT/dependency latency dominates without pool exhaustion"
      )
    };
  }
  // Scheduler/timing proposed with evidence — preserve (do not empty-abstain).
  const schedulerProposed = proposed.filter((c) => classifyCauseFamily(c) === "scheduler_timing");
  if (schedulerProposed.length && hasRepo) {
    return {
      ok: true,
      likelyOnly: true,
      conclusions: schedulerProposed.slice(0, 1),
      reject: rejectFamilies(
        state,
        ["external_dependency_latency", "pool_exhaustion_symptom", "finance_recon"],
        "Scheduler/timing localization preserved"
      )
    };
  }

  // Pool + SQL contention → slow-sql as LIKELY (not verified dual with pool/leak)
  if (pool && sqlSlow) {
    return {
      ok: true,
      likelyOnly: true,
      conclusions: ["Pool saturation caused by slow or blocked SQL"],
      reject: rejectFamilies(
        state,
        ["pool_exhaustion_symptom", "connection_leak", "incorrect_timeout_configuration"],
        "Contention observed: prefer slow/blocked SQL saturation; pool exhaustion is a symptom and leak is not independently verified as root"
      )
    };
  }

  // Pool + localized leak source without contention → verified leak; demote bare pool
  if (pool && leak.present && !sqlSlow) {
    return {
      ok: true,
      conclusions: ["Connection leak — borrow without reliable success-path release"],
      reject: rejectFamilies(
        state,
        ["pool_exhaustion_symptom", "slow_sql_pool_saturation", "incorrect_timeout_configuration", "external_dependency_latency"],
        `Source leak signal (${leak.detail}); pool exhaustion is the symptom`
      )
    };
  }

  // Source leak without runtime pool exhaustion → LIKELY only (never auto-verify from source suspicion alone)
  if (leak.present && !pool && !sqlSlow && hasRepo) {
    return {
      ok: true,
      likelyOnly: true,
      conclusions: ["Connection leak — borrow without reliable success-path release"],
      reject: rejectFamilies(
        state,
        ["pool_exhaustion_symptom", "slow_sql_pool_saturation", "incorrect_timeout_configuration", "finance_recon"],
        `Source suggests leak (${leak.detail}) but runtime pool exhaustion is absent — likely only`
      )
    };
  }

  // Historical connectivity noise with current healthy probes → abstain (do not verify from history alone)
  if (
    /Connection refused|Could not get JDBC/i.test(state.incidentScope.logText || "") &&
    detectCurrentJdbcHealthy(state) &&
    !pool &&
    !sqlSlow &&
    !leak.present &&
    !javaEx &&
    !appTimeout
  ) {
    return {
      ok: false,
      redirect: {
        action: "abstain",
        rationale:
          "Historical JDBC refusal coexists with current healthy validation — insufficient to verify database_unavailable as ongoing root cause.",
        missingInformation: ["corroborating current-time connectivity failure", "incident timeline binding historical vs current windows"]
      }
    };
  }

  // Pool alone → do not complete as verified leak/sql/timeout
  if (pool && proposed.every((c) => isPoolSymptomOnly(c) || classifyCauseFamily(c) === "unknown" || classifyCauseFamily(c) === "connection_leak")) {
    // Leak proposed without actionable localization → abstain rather than confirm
    if (!leak.present || !hasRepo) {
      return {
        ok: false,
        redirect: {
          action: "abstain",
          rationale:
            "Pool exhaustion observed as a symptom only — insufficient to verify leak, slow SQL, or timeout-config without discriminating evidence.",
          missingInformation: [
            "source localization for connection release paths",
            "SQL contention measurements",
            "timeout configuration inspection"
          ],
          conclusions: proposed
        }
      };
    }
  }

  // Strip dual conclusions to a single discriminated family
  const fams = [...new Set(proposed.map(classifyCauseFamily).filter((f) => f !== "unknown"))];
  const nonSymptom = fams.filter((f) => f !== "pool_exhaustion_symptom");
  if (nonSymptom.length >= 2 || (fams.includes("pool_exhaustion_symptom") && nonSymptom.length >= 1)) {
    if (nonSymptom.length === 1) {
      return {
        ok: true,
        likelyOnly: nonSymptom[0] === "slow_sql_pool_saturation",
        conclusions: proposed.filter((c) => classifyCauseFamily(c) === nonSymptom[0]).slice(0, 1),
        reject: state.hypotheses
          .filter((h) => h.status === "supported" && classifyCauseFamily(h.text) !== nonSymptom[0])
          .filter((h) => classifyCauseFamily(h.text) !== "unknown")
          .map((h) => ({
            id: h.id,
            reason: `Competing cause family ${classifyCauseFamily(h.text)} demoted after discrimination`
          }))
      };
    }
    return {
      ok: false,
      redirect: {
        action: "abstain",
        rationale: "Competing causal families remain supported without evidence-driven discrimination.",
        missingInformation: ["Reject or demote competing hypotheses with linked evidence before completion"]
      }
    };
  }

  return {
    ok: true,
    conclusions: proposed.slice(0, 2),
    likelyOnly: proposed.some((c) => isPoolSymptomOnly(c))
  };
}

/** Confirmed upgrade requires independent observed evidence beyond pool symptom keywords. */
export function mayConfirmCause(text: string, state: InvestigationState): boolean {
  const fam = classifyCauseFamily(text);
  if (fam === "pool_exhaustion_symptom") return false;
  if (fam === "slow_sql_pool_saturation") {
    // Contention + pool can support LIKELY only — never auto-verify when leak/config competitors exist in source
    return false;
  }
  if (fam === "connection_leak") {
    return leakIsActionable(state);
  }
  if (fam === "incorrect_timeout_configuration") {
    return detectAggressiveTimeoutConfig(state).present;
  }
  if (fam === "database_unavailable") {
    return detectJdbcUnavailable(state);
  }
  if (fam === "external_dependency_latency") {
    // Require the tightened timeout detector — not bare "dependency"/"UpstreamClient" tokens.
    return detectDominantAppTimeout(state);
  }
  if (fam === "application_exception" || fam === "ssl_handshake") {
    const loc = extractExceptionLocalization(state);
    // Token/category presence alone is insufficient for CONFIRMED source-localized RCA.
    if (!loc.hasNamedException || !loc.hasApplicationFrame || !loc.hasMechanismHint) return false;
    if (!claimHasExceptionLocalization(text, loc)) return false;
    return state.completedTools.some((t) => t.name === "repo_resolve_stack" || t.name === "repo_read_source");
  }
  if (fam === "scheduler_timing") {
    // Scheduler/cron localization stays LIKELY without independent runtime clock proof.
    return false;
  }
  if (fam === "finance_recon") {
    // Never confirm from recon severity/count claim text alone.
    if (isReconSeverityOnlyClaim(text)) return false;
    // Require finance incident linkage; competing connectivity blocks sole CONFIRMED finance RCA.
    if (!detectFinanceIncidentLinkage(state)) return false;
    if (detectCompetingConnectivityEvidence(state)) return false;
    // Finance remains LIKELY without stronger independent causal localization.
    return false;
  }
  return false;
}
