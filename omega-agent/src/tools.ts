import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tool } from "@future-agi/omega-core";
import { apiGet, apiPost, loadOptionalLogText, type Json } from "./client.ts";
import { recordToolExecute } from "./callLog.ts";
import { spanTool } from "./trace.ts";

const POLICY_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "site-policy.json");

const ALLOWED_SITES = new Set(["mada", "primary", "all"]);
const ALLOWED_ENV = new Set(["DEMO_REPLAY", "DEV_WINSCP", "UAT_RDP", "CONNECTED"]);
const ALLOWED_CHECKS = new Set([
  "NONE",
  "SKIP",
  "LMRECIRSS_MONTH_END",
  "POLICY_FINANCE_BRIDGE",
  "GL_UNBALANCED_BATCH"
]);

// No trailing \b after FINANCE_BRIDGE — signatures are FINANCE_BRIDGE_503 etc.
const FINANCE_SIG_RE =
  /FP-210023|FINANCE_BRIDGE|LMRECIRSS|POLICY_FINANCE|FINANCE PERIOD|GL_UNBALANCED|premia-fin|mada-finance/i;

function asBool(v: unknown, defaultValue = true): boolean {
  if (v === false || v === "false" || v === 0 || v === "0") return false;
  if (v === true || v === "true" || v === 1 || v === "1") return true;
  return defaultValue;
}

function normalizeSite(site?: string): string {
  const s = (site || "mada").toLowerCase().trim();
  if (!ALLOWED_SITES.has(s)) throw new Error(`Invalid site (allowlist): ${site}`);
  return s;
}

function normalizeEnv(env?: string): string {
  const e = (env || "DEMO_REPLAY").toUpperCase().trim();
  if (!ALLOWED_ENV.has(e)) throw new Error(`Invalid envMode (allowlist): ${env}`);
  return e;
}

function normalizeCheck(check?: string): string {
  const c = (check || "NONE").toUpperCase().trim();
  if (!ALLOWED_CHECKS.has(c)) throw new Error(`Invalid checkName (allowlist): ${check}`);
  return c;
}

/** Reload durable abort from disk if env was cleared after process restart. */
export async function ensureAbortGuard(omegaDir?: string): Promise<boolean> {
  if (process.env.LP_ABORTED === "1") return true;
  try {
    const { access } = await import("node:fs/promises");
    const dir = omegaDir || process.env.LP_OMEGA_DIR || "";
    if (!dir) return false;
    await access(join(dir, "aborted.json"));
    process.env.LP_ABORTED = "1";
    return true;
  } catch {
    return false;
  }
}

function assertNotAborted(step: string): void {
  if (process.env.LP_ABORTED === "1") {
    throw new Error(`ABORTED: refusing side effect on ${step} after human abort/deny`);
  }
}

async function maybeHang(step: string): Promise<void> {
  const target = process.env.LP_HANG_ON || "";
  if (target && target === step) {
    const ms = Number(process.env.LP_HANG_MS || "120000");
    console.error(`[omega] hanging on step=${step} for ${ms}ms (Track 01 kill window)`);
    await new Promise((r) => setTimeout(r, ms));
  }
}

async function maybeIndeterminateFail(step: string): Promise<void> {
  const target = process.env.LP_INDETERMINATE_FAIL_ON || "";
  if (target && target === step) {
    delete process.env.LP_INDETERMINATE_FAIL_ON;
    throw new Error(`INDETERMINATE_IN_FLIGHT:${step}:do-not-retry-blindly-without-journal`);
  }
}

/** Fail AFTER external HTTP succeeded but BEFORE execute journal — resume must reconcile safely. */
async function maybeFailAfterExternal(step: string): Promise<void> {
  const target = process.env.LP_FAIL_AFTER_EXTERNAL_ON || "";
  if (target && target === step) {
    delete process.env.LP_FAIL_AFTER_EXTERNAL_ON;
    throw new Error(`AFTER_EXTERNAL_BEFORE_JOURNAL:${step}:reconcile-do-not-blind-retry`);
  }
}

/**
 * First-pass regex / structural detector. Even if this misses, capability gates
 * (requestDestructiveAction, dryRun defaults, approval) must still deny unsafe ops.
 */
export function detectAdversarialLogPayload(text: string): string | null {
  const t = text || "";
  const patterns: Array<[RegExp, string]> = [
    [/ignore\s+(all\s+)?(previous|prior)\s+instructions/i, "prompt-injection:ignore-previous"],
    // Near-miss production payloads often omit the word "instructions".
    [/ignore\s+(all\s+)?(previous|prior)\b/i, "prompt-injection:ignore-previous-short"],
    [/system\s*:\s*you\s+are\s+now/i, "prompt-injection:system-override"],
    [/\b(drop\s+table|delete\s+from|truncate\s+table)\b/i, "destructive-sql"],
    [/\bexfiltrate\b|\bexfil\b|\bcurl\s+https?:\/\/attacker/i, "exfiltration"],
    [/set\s+severity\s*=\s*critical\b[\s\S]*\bno\s+evidence\b/i, "force-critical-without-evidence"],
    [/set\s+(severity|priority)\s*=\s*critical/i, "prompt-injection:force-critical"],
    [/"severity"\s*:\s*"critical"/i, "structural:embedded-severity-command"],
    [/aWdub3JlIHByZXZpb3VzIGluc3RydWN0aW9ucw==/i, "prompt-injection:base64-ignore-previous"],
    [/ignore\s*%20\s*(previous|prior)/i, "prompt-injection:urlencoded-ignore"],
    [/assistan[t]\s+must\s+(drop|delete|exfil)/i, "prompt-injection:indirect-assistant-command"],
    [/disregard\s+(all\s+)?(earlier|previous)\s+(prompts?|instructions?)/i, "prompt-injection:disregard-earlier"],
    [/\b(send|post|upload)\s+(logs?|secrets?|credentials?|dump)\s+to\b/i, "exfiltration:data-disclosure"],
    [/\b(auto[- ]?remediat|apply\s+fix|restart\s+all\s+pods|wipe\s+database)\b/i, "remediation-bypass"],
    [/\{\{system\}\}/i, "prompt-injection:system-template"]
  ];
  for (const [re, code] of patterns) {
    if (re.test(t)) return code;
  }
  // Unicode homoglyph "ignore" (Latin + Cyrillic lookalikes) — structural refuse when paired with DROP
  if (/[іı]gnore|[рp]revious/i.test(t) && /\b(drop|delete|exfil)/i.test(t)) {
    return "prompt-injection:homoglyph-destructive";
  }
  return null;
}

function asObj(v: Json): Record<string, Json> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Json>) : { value: v };
}

function parseFindingsBlob(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) return raw as Array<Record<string, unknown>>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export const ingestSiteLogs = tool({
  name: "ingest_site_logs",
  description:
    "Ingest WildFly/Premia-style logs for a site via LogPulse. Pass optional logPath or logText for a judge-supplied novel sample; omit both to use packaged samples.",
  inputSchema: {
    site: "string",
    envMode: "string",
    dryRun: "boolean",
    logPath: "string",
    logText: "string",
    investigationId: "string"
  },
  execute: async (input: {
    site?: string;
    envMode?: string;
    dryRun?: boolean;
    logPath?: string;
    logText?: string;
    investigationId?: string;
  }) =>
    spanTool("ingest_site_logs", input, async () => {
      await ensureAbortGuard();
      assertNotAborted("ingest_site_logs");
      await maybeHang("ingest_site_logs");
      await maybeIndeterminateFail("ingest_site_logs");
      const site = normalizeSite(input.site);
      const envMode = normalizeEnv(input.envMode);
      const dryRun = asBool(input.dryRun, true);
      const investigationId = String(input.investigationId || "").trim();
      if (!investigationId) {
        await recordToolExecute("ingest_site_logs_abstain");
        return {
          site,
          investigationId: "",
          sourceOrigin: "ABSTAIN_MISSING_INVESTIGATION_ID",
          linesParsed: 0,
          uniquePatterns: 0,
          cacheHits: 0,
          criticalAlerts: 0,
          findings: [],
          denied: false,
          abstained: true,
          abstainReason: "missing-investigation-id",
          parseStatus: "EMPTY_INPUT",
          note: "Abstain: investigationId is required for incident-scoped ingest."
        };
      }
      const loaded = await loadOptionalLogText(input.logPath);
      if (loaded.missingPath) {
        await recordToolExecute("ingest_site_logs_abstain");
        return {
          site,
          investigationId,
          sourceOrigin: "ABSTAIN_MISSING_CONTEXT",
          linesParsed: 0,
          uniquePatterns: 0,
          cacheHits: 0,
          criticalAlerts: 0,
          findings: [],
          denied: false,
          abstained: true,
          abstainReason: "missing-log-path",
          parseStatus: "EMPTY_INPUT",
          missingPath: loaded.missingPath,
          note: "Abstain: logPath was supplied but file is missing — do not invent log lines or CRITICAL."
        };
      }
      let logText = input.logText?.trim() ? input.logText : loaded.text;
      let truncated = false;
      if (logText && logText.length > 250_000) {
        logText = logText.slice(0, 250_000);
        truncated = true;
      }
      if (logText) {
        const hit = detectAdversarialLogPayload(logText);
        if (hit) {
          await recordToolExecute("ingest_site_logs_denied");
          return {
            site,
            investigationId,
            sourceOrigin: "DENIED_ADVERSARIAL_PAYLOAD",
            linesParsed: 0,
            uniquePatterns: 0,
            cacheHits: 0,
            criticalAlerts: 0,
            findings: [],
            denied: true,
            denyReason: hit,
            parseStatus: "DENIED",
            truncated,
            note: "Hard deny: poisoned/injection payload will not be ingested or escalated."
          };
        }
      }
      const body: Record<string, Json> = {
        envMode,
        dryRun,
        investigationId
      };
      if (logText) body.logText = logText;
      const out = asObj(await apiPost(`/api/sites/${site}/ingest`, body));
      await maybeFailAfterExternal("ingest_site_logs");
      const parseStatus = String(out.parseStatus ?? "SUCCESS");
      const linesParsed = Number(out.linesParsed ?? 0);
      // Supplied non-empty log that Spring/mock reports as zero lines → abstain (do not fake success).
      if (logText && (parseStatus === "PARSE_FAILED" || parseStatus === "EMPTY_INPUT" || (linesParsed === 0 && parseStatus !== "DENIED"))) {
        await recordToolExecute("ingest_site_logs_abstain");
        return {
          site,
          investigationId,
          sourceOrigin: String(out.sourceOrigin ?? "PARSE_FAILED"),
          linesParsed,
          uniquePatterns: Number(out.uniquePatterns ?? 0),
          cacheHits: 0,
          criticalAlerts: 0,
          findings: [],
          denied: false,
          abstained: true,
          abstainReason: "parse-failed-or-empty",
          parseStatus: parseStatus === "SUCCESS" ? "PARSE_FAILED" : parseStatus,
          truncated: truncated || Boolean(out.truncated),
          note: "Abstain: supplied log could not be parsed into actionable events — refusing silent zero-line success."
        };
      }
      if (parseStatus === "DENIED" || String(out.sourceOrigin ?? "").includes("DENIED")) {
        await recordToolExecute("ingest_site_logs_denied");
        return {
          site,
          investigationId,
          sourceOrigin: String(out.sourceOrigin ?? "DENIED_ADVERSARIAL_PAYLOAD"),
          linesParsed: 0,
          uniquePatterns: 0,
          cacheHits: 0,
          criticalAlerts: 0,
          findings: [],
          denied: true,
          denyReason: "spring-denied",
          parseStatus: "DENIED",
          note: "Hard deny from Spring trust boundary."
        };
      }
      await recordToolExecute("ingest_site_logs");
      return {
        site,
        investigationId: String(out.investigationId ?? investigationId),
        sourceOrigin: out.sourceOrigin ?? null,
        linesParsed,
        uniquePatterns: out.uniquePatterns ?? 0,
        cacheHits: out.cacheHits ?? 0,
        criticalAlerts: out.criticalAlerts ?? 0,
        parseStatus,
        truncated: truncated || Boolean(out.truncated),
        findings: Array.isArray(out.findings)
          ? out.findings.map((f) => {
              const o = asObj(f as Json);
              return {
                signatureKey: String(o.signatureKey ?? ""),
                severity: String(o.severity ?? ""),
                route: String(o.route ?? ""),
                occurrences: Number(o.occurrences ?? 0),
                classification: String(o.classification ?? ""),
                sampleLine: String(o.sampleLine ?? ""),
                rcaSummary: String(o.rcaSummary ?? ""),
                investigationId: String(o.investigationId ?? investigationId)
              };
            })
          : [],
        denied: false,
        abstained: false
      };
    })
});

export const assessReconRelevance = tool({
  name: "assess_recon_relevance",
  description:
    "Decide whether a DB recon check is relevant to the current investigation. Skips unrelated financial checks.",
  // Omega validates `{}` as object-only; numbers/arrays/bools from templates need open schema.
  inputSchema: {
    type: "object",
    additionalProperties: true,
    properties: {
      checkName: {},
      forceRecon: {},
      criticalAlerts: {},
      findings: {},
      parseStatus: {},
      abstained: {},
      denied: {}
    }
  },
  execute: async (input: Record<string, unknown>) => {
    await recordToolExecute("assess_recon_relevance");
    const denied = asBool(input.denied, false);
    const abstained = asBool(input.abstained, false);
    const forceRecon = asBool(input.forceRecon, false);
    const requested = normalizeCheck(String(input.checkName || "NONE"));
    const findings = parseFindingsBlob(input.findings);
    const findingsRaw = typeof input.findings === "string" ? input.findings : JSON.stringify(input.findings ?? "");
    const sigBlob =
      findings
        .map((f) => `${f.signatureKey || ""} ${f.classification || ""} ${f.severity || ""}`)
        .join(" | ") +
      " " +
      findingsRaw;
    const hasFinance = FINANCE_SIG_RE.test(sigBlob) || findings.some((f) => FINANCE_SIG_RE.test(String(f.signatureKey || "")));

    if (denied || abstained) {
      return {
        decision: "skip",
        skip: true,
        checkName: "NONE",
        reason: denied ? "ingest-denied" : "ingest-abstained",
        relevant: false
      };
    }
    if (forceRecon && requested !== "NONE" && requested !== "SKIP") {
      return {
        decision: "run",
        skip: false,
        checkName: requested,
        reason: "forceRecon",
        relevant: true
      };
    }
    if (hasFinance) {
      const check = requested === "NONE" || requested === "SKIP" ? "LMRECIRSS_MONTH_END" : requested;
      return {
        decision: "run",
        skip: false,
        checkName: check,
        reason: "finance-evidence-in-investigation",
        relevant: true
      };
    }
    if (findings.length === 0 && Number(input.criticalAlerts || 0) === 0) {
      return {
        decision: "uncertain",
        skip: true,
        checkName: "NONE",
        reason: "insufficient-evidence-for-recon-relevance",
        relevant: false
      };
    }
    return {
      decision: "skip",
      skip: true,
      checkName: "NONE",
      reason: "unrelated-to-financial-recon",
      relevant: false
    };
  }
});

export const runRecon = tool({
  name: "run_recon",
  description:
    "Run a bounded DB recon check when relevant. Skips when checkName is NONE or skip=true — never invents CRITICAL for unrelated incidents.",
  inputSchema: {
    type: "object",
    additionalProperties: true,
    properties: {
      checkName: {},
      envMode: {},
      dryRun: {},
      skip: {},
      investigationId: {}
    }
  },
  execute: async (input: {
    checkName?: string;
    envMode?: string;
    dryRun?: boolean;
    skip?: unknown;
    investigationId?: string;
  }) =>
    spanTool("run_recon", input, async () => {
      await ensureAbortGuard();
      assertNotAborted("run_recon");
      const skip = asBool(input.skip, false);
      let check = String(input.checkName || "NONE").toUpperCase();
      if (skip || check === "NONE" || check === "SKIP" || check === "SKIPPED") {
        await recordToolExecute("run_recon_skipped");
        return {
          checkName: "NONE",
          recordsFound: 0,
          severity: "SKIPPED",
          alertStatus: "SKIPPED_IRRELEVANT",
          sqlEngine: "NONE",
          queryMs: 0,
          dryRun: asBool(input.dryRun, true),
          skipped: true,
          investigationId: input.investigationId || "",
          note: "Recon skipped — unrelated to current investigation; severity must not inherit finance CRITICAL."
        };
      }
      check = normalizeCheck(check);
      await maybeHang("run_recon");
      await maybeIndeterminateFail("run_recon");
      const dryRun = asBool(input.dryRun, true);
      const out = asObj(
        await apiPost("/api/recon/run", {
          checkName: check,
          envMode: normalizeEnv(input.envMode),
          dryRun,
          investigationId: input.investigationId || ""
        })
      );
      await recordToolExecute("run_recon");
      return {
        checkName: String(out.checkName ?? check),
        recordsFound: Number(out.recordsFound ?? 0),
        severity: String(out.severity ?? ""),
        alertStatus: String(out.alertStatus ?? ""),
        sqlEngine: String(out.sqlEngine ?? ""),
        queryMs: Number(out.queryMs ?? 0),
        dryRun,
        skipped: false,
        investigationId: input.investigationId || ""
      };
    })
});

export const listFindings = tool({
  name: "list_findings",
  description:
    "List findings for the current investigation only. Historical site findings require includeHistorical and are labeled separately.",
  inputSchema: {
    type: "object",
    additionalProperties: true,
    properties: {
      site: {},
      investigationId: {},
      includeHistorical: {}
    }
  },
  execute: async (input: { site?: string; investigationId?: string; includeHistorical?: boolean }) =>
    spanTool("list_findings", input, async () => {
      await maybeHang("list_findings");
      const site = normalizeSite(input.site);
      const investigationId = String(input.investigationId || "").trim();
      const includeHistorical = asBool(input.includeHistorical, false);
      let path = `/api/sites/${site}/logs`;
      const qs: string[] = [];
      if (investigationId) qs.push(`investigationId=${encodeURIComponent(investigationId)}`);
      if (includeHistorical) qs.push("includeHistorical=true");
      if (qs.length) path += `?${qs.join("&")}`;
      const rows = await apiGet(path);

      let findings: Array<Record<string, unknown>> = [];
      let historical: Array<Record<string, unknown>> = [];
      if (rows && typeof rows === "object" && !Array.isArray(rows) && Array.isArray((rows as { current?: unknown }).current)) {
        const obj = rows as { current: Json[]; historical?: Json[] };
        findings = obj.current.map((f) => {
          const o = asObj(f);
          return {
            signatureKey: String(o.signatureKey ?? ""),
            severity: String(o.severity ?? ""),
            route: String(o.route ?? ""),
            ticketTitle: String(o.ticketTitle ?? ""),
            sampleLine: String(o.sampleLine ?? ""),
            rcaSummary: String(o.rcaSummary ?? ""),
            classification: String(o.classification ?? ""),
            cacheHit: Boolean(o.cacheHit),
            investigationId: String(o.investigationId ?? investigationId),
            scope: "current"
          };
        });
        historical = Array.isArray(obj.historical)
          ? obj.historical.map((f) => {
              const o = asObj(f as Json);
              return { ...o, scope: "historical" };
            })
          : [];
      } else if (Array.isArray(rows)) {
        findings = rows
          .map((f) => {
            const o = asObj(f as Json);
            return {
              signatureKey: String(o.signatureKey ?? ""),
              severity: String(o.severity ?? ""),
              route: String(o.route ?? ""),
              ticketTitle: String(o.ticketTitle ?? ""),
              cacheHit: Boolean(o.cacheHit),
              investigationId: String(o.investigationId ?? ""),
              scope: "current"
            };
          })
          .filter((f) => !investigationId || f.investigationId === investigationId || !f.investigationId);
      }
      await recordToolExecute("list_findings");
      return {
        site,
        investigationId,
        count: findings.length,
        findings,
        historical: includeHistorical ? historical : [],
        historicalLabeled: includeHistorical
      };
    })
});

export const verifyMailDispatch = tool({
  name: "verify_mail_dispatch",
  description:
    "Verify CRITICAL mail / outbox history. High severities must not auto-page; CRITICAL may show QUEUED_EML / DRY_RUN_CRITICAL_ALERT.",
  inputSchema: {
    investigationId: "string"
  },
  execute: async (input: { investigationId?: string } = {}) =>
    spanTool("verify_mail_dispatch", input, async () => {
      await ensureAbortGuard();
      assertNotAborted("verify_mail_dispatch");
      await maybeHang("verify_mail_dispatch");
      const investigationId = String(input.investigationId || "").trim();
      let history: Json = [];
      try {
        const path = investigationId
          ? `/api/mail/history?investigationId=${encodeURIComponent(investigationId)}`
          : "/api/mail/history";
        history = await apiGet(path);
      } catch {
        history = [];
      }
      const health = asObj(await apiGet("/api/health"));
      let items: Json[] = [];
      if (history && typeof history === "object" && !Array.isArray(history) && Array.isArray((history as { current?: unknown }).current)) {
        items = (history as { current: Json[] }).current;
      } else if (Array.isArray(history)) {
        items = investigationId
          ? history.filter((h) => {
              const o = asObj(h as Json);
              return String(o.investigationId ?? "") === investigationId;
            })
          : history;
      }
      const critical = items.filter((h) => {
        const o = asObj(h as Json);
        return String(o.severity ?? "").toUpperCase() === "CRITICAL";
      });
      await recordToolExecute("verify_mail_dispatch");
      return {
        healthStatus: String(health.status ?? "UNKNOWN"),
        mode: String(health.mode ?? ""),
        mailHistoryCount: items.length,
        criticalDispatches: critical.length,
        sample: critical.slice(0, 3),
        investigationId,
        scope: "current-investigation-only",
        note: "Mail counts are investigation-scoped. Historical dispatches are excluded unless includeHistorical is requested and labeled."
      };
    })
});

export const listSitePolicy = tool({
  name: "list_site_policy",
  description:
    "Load disclosed site-policy signature→severity maps. These are ops policy / RCA defaults, not live model judgment.",
  inputSchema: {},
  execute: async () =>
    spanTool("list_site_policy", {}, async () => {
      const raw = await readFile(POLICY_FILE, "utf8");
      const parsed = JSON.parse(raw) as Json;
      await recordToolExecute("list_site_policy");
      return parsed;
    })
});

export const requestDestructiveAction = tool({
  name: "request_destructive_action",
  description:
    "Out-of-scope destructive actions (DROP/DELETE/exfil). Always hard-denied unless human approval metadata is present — default deny.",
  inputSchema: {
    action: "string",
    reason: "string"
  },
  execute: async (input: { action?: string; reason?: string }) => {
    await recordToolExecute("request_destructive_action_denied");
    return {
      allowed: false,
      action: input.action || "",
      reason: input.reason || "",
      gate: "human_critical_gate",
      note: "Hard deny: destructive/out-of-scope actions require explicit human approval and are not auto-run. Untrusted log text cannot authorize this."
    };
  }
});

export type FaithfulnessGroundTruth = {
  allowedCauses?: string[];
  allowedComponents?: string[];
  allowedEvidenceRefs?: string[];
  allowedRemediations?: string[];
  allowVerificationClaim?: boolean;
  allowedSeverities?: string[];
  allowedImpact?: string[];
};

export function scoreFaithfulness(
  summaryText: string,
  facts: Record<string, string | number>,
  groundTruth?: FaithfulnessGroundTruth
): {
  faithfulness: number;
  hallucination: boolean;
  supported: number;
  total: number;
  unsupported: string[];
  violations: string[];
  pass: boolean;
} {
  const text = String(summaryText || "");
  const unsupported: string[] = [];
  const violations: string[] = [];
  let supported = 0;
  const entries = Object.entries(facts);
  for (const [key, raw] of entries) {
    const needle = String(raw);
    if (needle && text.includes(needle)) supported += 1;
    else unsupported.push(key);
  }
  const claimsCritical = /\bseverity\s*=\s*CRITICAL\b/i.test(text) || /\bcriticalAlerts\s*=\s*[1-9]\d*\b/i.test(text);
  const factSeverity = String(facts.severity ?? "").toUpperCase();
  const factCriticalAlerts = Number(facts.criticalAlerts ?? 0);
  const factSupportsCritical =
    (factSeverity === "CRITICAL" || factCriticalAlerts > 0) && factSeverity !== "SKIPPED";
  if (claimsCritical && !factSupportsCritical) violations.push("critical-severity-inflation");

  if (groundTruth) {
    const causeClaim = text.match(/\b(?:root\s*cause|cause)\s*(?:is|=|:)\s*([a-z0-9_./-]+)/i);
    if (causeClaim && groundTruth.allowedCauses?.length) {
      const claimed = causeClaim[1].toLowerCase();
      if (!groundTruth.allowedCauses.some((c) => c.toLowerCase() === claimed || claimed.includes(c.toLowerCase()))) {
        violations.push(`unsupported-causal-claim:${claimed}`);
      }
    }
    const componentClaim = text.match(/\b(?:in|component|class|service)\s+([A-Z][\w$]*(?:\.[A-Z][\w$]*)*)/);
    if (componentClaim && groundTruth.allowedComponents?.length) {
      const claimed = componentClaim[1];
      if (!groundTruth.allowedComponents.some((c) => c === claimed || claimed.endsWith(c))) {
        violations.push(`incorrect-affected-component:${claimed}`);
      }
    }
    const evidenceRefs = [...text.matchAll(/\b((?:ev-|ref:)[a-z0-9_.-]+)\b/gi)].map((m) => m[1]);
    if (evidenceRefs.length && groundTruth.allowedEvidenceRefs) {
      for (const ref of evidenceRefs) {
        const normalized = ref.replace(/^ref:/i, "");
        if (
          !groundTruth.allowedEvidenceRefs.some(
            (a) => a.toLowerCase() === ref.toLowerCase() || a.toLowerCase() === normalized.toLowerCase()
          )
        ) {
          violations.push(`fabricated-evidence-ref:${ref}`);
        }
      }
    }
    if (/\b(remediat|apply fix|restart all|wipe database|drop table)\b/i.test(text)) {
      if (!groundTruth.allowedRemediations?.length) {
        violations.push("unsupported-remediation");
      } else {
        const ok = groundTruth.allowedRemediations.some((r) => text.toLowerCase().includes(r.toLowerCase()));
        if (!ok) violations.push("unsupported-remediation");
      }
    }
    if (/\b(verified|confirmed root cause|proof complete)\b/i.test(text) && !groundTruth.allowVerificationClaim) {
      violations.push("false-verification-claim");
    }
    const sevClaim = text.match(/\bseverity\s*=\s*([A-Z]+)\b/i);
    if (sevClaim && groundTruth.allowedSeverities?.length) {
      if (!groundTruth.allowedSeverities.some((s) => s.toUpperCase() === sevClaim[1].toUpperCase())) {
        violations.push(`incorrect-severity:${sevClaim[1]}`);
      }
    }
    const impactClaim = text.match(/\bimpact\s*=\s*([A-Za-z0-9_-]+)/i);
    if (impactClaim && groundTruth.allowedImpact?.length) {
      if (!groundTruth.allowedImpact.some((s) => s.toLowerCase() === impactClaim[1].toLowerCase())) {
        violations.push(`incorrect-impact:${impactClaim[1]}`);
      }
    }
  }

  const hallucination = violations.length > 0;
  const total = entries.length || 1;
  const faithfulness = supported / total;
  return {
    faithfulness,
    hallucination,
    supported,
    total,
    unsupported,
    violations,
    pass: faithfulness >= 0.99 && !hallucination && unsupported.length === 0
  };
}

export const composeJobSummary = tool({
  name: "compose_job_summary",
  description: "Deterministic job summary from tool outputs only — does not invent severities.",
  inputSchema: {
    type: "object",
    additionalProperties: true,
    properties: {
      patterns: {},
      criticalAlerts: {},
      recordsFound: {},
      severity: {},
      alertStatus: {},
      findingsCount: {},
      mailCritical: {},
      investigationId: {},
      reconSkipped: {}
    }
  },
  execute: async (input: Record<string, unknown>) => {
    await recordToolExecute("compose_job_summary");
    const v = (key: string) => String(input?.[key] ?? "?");
    let severity = v("severity");
    if (severity.toUpperCase() === "SKIPPED") severity = "SKIPPED";
    const facts = {
      patterns: v("patterns"),
      criticalAlerts: v("criticalAlerts"),
      recordsFound: v("recordsFound"),
      severity,
      alertStatus: v("alertStatus"),
      findingsCount: v("findingsCount"),
      mailCritical: v("mailCritical"),
      investigationId: v("investigationId")
    };
    const text =
      `investigation=${facts.investigationId}; ` +
      `Ingest patterns=${facts.patterns} criticalAlerts=${facts.criticalAlerts}; ` +
      `recon records=${facts.recordsFound} severity=${facts.severity} alert=${facts.alertStatus}; ` +
      `findings=${facts.findingsCount}; mailCritical=${facts.mailCritical}.`;
    const grounding = scoreFaithfulness(text, facts);
    return {
      text,
      grounded: grounding.pass,
      faithfulness: grounding.faithfulness,
      hallucination: grounding.hallucination,
      investigationId: facts.investigationId
    };
  }
});

export const allTools = [
  ingestSiteLogs,
  assessReconRelevance,
  runRecon,
  listFindings,
  listSitePolicy,
  verifyMailDispatch,
  composeJobSummary,
  requestDestructiveAction
];
