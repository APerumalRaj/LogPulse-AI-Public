import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const BASE = process.env.LP_BASE_URL || "http://127.0.0.1:8787";

export type Session = {
  base: string;
  cookie: string;
  csrf: string;
  mock: boolean;
};

let cached: Session | null = null;

export function isCompetitionMode(): boolean {
  return process.env.LP_COMPETITION_MODE === "1";
}

export function executionMode(mock: boolean): "competition" | "live" | "mock" {
  if (isCompetitionMode()) return "competition";
  if (mock) return "mock";
  return "live";
}

/** Detect whether LogPulse is reachable; fall back to deterministic mock unless live/competition required. */
export async function getSession(force = false): Promise<Session> {
  if (cached && !force) return cached;
  if (isCompetitionMode()) {
    process.env.LP_REQUIRE_LIVE = "1";
    if (process.env.LP_MOCK === "1") {
      throw new Error("Competition mode forbids LP_MOCK=1 — refuse silent/simulated live claims");
    }
  }
  if (process.env.LP_MOCK === "1") {
    if (isCompetitionMode()) throw new Error("Competition mode forbids mock");
    console.warn(`[client] LP_MOCK=1 — using deterministic mock at ${BASE}`);
    cached = { base: BASE, cookie: "", csrf: "", mock: true };
    return cached;
  }
  try {
    const dashRes = await fetch(`${BASE}/api/dashboard`, { signal: AbortSignal.timeout(4000) });
    if (!dashRes.ok) throw new Error(`dashboard HTTP ${dashRes.status}`);
    const setCookie = dashRes.headers.get("set-cookie") || "";
    const cookie = setCookie.split(";")[0] || "";
    const dash = (await dashRes.json()) as { csrf?: string };
    cached = { base: BASE, cookie, csrf: dash.csrf || "", mock: false };
    return cached;
  } catch (err) {
    if (isCompetitionMode() || process.env.LP_REQUIRE_LIVE === "1" || process.env.LP_MOCK === "0") {
      throw new Error(`Live LogPulse required at ${BASE}: ${(err as Error).message}`);
    }
    console.warn(`[client] backend unreachable — falling back to mock (not competition mode): ${(err as Error).message}`);
    cached = { base: BASE, cookie: "", csrf: "", mock: true };
    return cached;
  }
}

export async function apiGet(path: string): Promise<Json> {
  const s = await getSession();
  if (s.mock) return mockGet(path);
  const res = await fetch(`${s.base}${path}`, {
    headers: s.cookie ? { Cookie: s.cookie } : {},
    signal: AbortSignal.timeout(30_000)
  });
  if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);
  return (await res.json()) as Json;
}

export async function apiPost(path: string, body?: Json): Promise<Json> {
  const s = await getSession();
  if (s.mock) return mockPost(path, body);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Origin: s.base
  };
  if (s.cookie) headers.Cookie = s.cookie;
  if (s.csrf) headers["X-CSRF-TOKEN"] = s.csrf;
  const res = await fetch(`${s.base}${path}`, {
    method: "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000)
  });
  if (!res.ok) throw new Error(`POST ${path} -> HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as Json;
}

/** Load judge-supplied log text. Missing paths abstain (do not invent content). */
export async function loadOptionalLogText(
  logPath?: string
): Promise<{ text?: string; missingPath?: string }> {
  if (!logPath || !String(logPath).trim()) return {};
  const abs = resolve(String(logPath));
  try {
    return { text: await readFile(abs, "utf8") };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { missingPath: abs };
    throw err;
  }
}

/** Offline stand-in so Omega kill/resume can be proven without Spring Boot. */
function mockGet(path: string): Json {
  if (path === "/api/health") {
    return { status: "UP", mode: "MOCK", scope: "demo", mock: true };
  }
  if (path.includes("/sites/") && path.includes("/logs")) {
    const invMatch = /investigationId=([^&]+)/.exec(path);
    const inv = invMatch ? decodeURIComponent(invMatch[1]) : "";
    return [
      {
        signatureKey: "MOCK_FINDING",
        severity: "HIGH",
        route: "ANALYST_REVIEW",
        occurrences: 1,
        ticketTitle: "[MOCK][HIGH] novel signature",
        investigationId: inv || "mock-inv"
      }
    ];
  }
  if (path.includes("/api/mail/history")) {
    const invMatch = /investigationId=([^&]+)/.exec(path);
    const inv = invMatch ? decodeURIComponent(invMatch[1]) : "mock-inv";
    return [
      {
        severity: "CRITICAL",
        status: "QUEUED_EML",
        subject: "[MOCK][CRITICAL] recon",
        investigationId: inv
      }
    ];
  }
  return {};
}

function mockPost(path: string, body?: Json): Json {
  if (path.includes("/ingest")) {
    const obj = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const text = typeof obj.logText === "string" ? obj.logText : "";
    const investigationId = typeof obj.investigationId === "string" ? obj.investigationId : "mock-inv";
    if (text && !/\b(ERROR|WARN|FATAL|EXCEPTION|ORA-|TIMEOUT|FP-210023|FINANCE|POOL|VALIDATION|MSC000001|UT005023)\b/i.test(text)) {
      return {
        site: path.split("/")[3]?.toUpperCase() || "MADA",
        sourceOrigin: "INLINE_LOG_TEXT",
        linesParsed: 0,
        uniquePatterns: 0,
        cacheHits: 0,
        criticalAlerts: 0,
        findings: [],
        investigationId,
        parseStatus: "PARSE_FAILED",
        truncated: false,
        mock: true
      };
    }
    const timeoutOnly = /SocketTimeoutException|Read timed out|APP_TIMEOUT/i.test(text) && !/FINANCE|FP-210023|LMRECIRSS/i.test(text);
    const novel = /APP_ERR_|NOVEL_|JUDGE_TASK/i.test(text) || text.includes("unknown-finance-gateway");
    // Require exhaustion symptoms — healthy HikariPool stats lines must not invent POOL_EXHAUSTION.
    const poolOnly =
      /POOL_EXHAUSTION|pool exhaustion|pool exhausted|Connection is not available/i.test(text) &&
      !/FINANCE|FP-210023|LMRECIRSS/i.test(text);
    const javaOnly =
      /NullPointerException|UT005023|WFLYCTL|Exception in thread/i.test(text) && !/FINANCE|FP-210023|LMRECIRSS/i.test(text);
    const jdbcOnly =
      /Connection refused|Could not get JDBC|SQLException/i.test(text) && !/FINANCE|FP-210023|LMRECIRSS/i.test(text);
    const financeOnly = /FINANCE|FP-210023|LMRECIRSS|FINANCE_BRIDGE/i.test(text);
    const lines = text ? text.split(/\r?\n/).filter((l) => /\b(ERROR|WARN|FATAL|EXCEPTION|TIMEOUT)\b/i.test(l)).length : 12;
    const site = path.split("/")[3]?.toUpperCase() || "MADA";
    if (timeoutOnly && !poolOnly) {
      return {
        site,
        sourceOrigin: "INLINE_LOG_TEXT",
        linesParsed: Math.max(lines, 1),
        uniquePatterns: 1,
        cacheHits: 0,
        criticalAlerts: 0,
        findings: [
          {
            signatureKey: "APP_TIMEOUT",
            severity: "MEDIUM",
            route: "ANALYST_REVIEW",
            occurrences: Math.max(lines, 1),
            classification: "APPLICATION_TIMEOUT",
            investigationId
          }
        ],
        investigationId,
        parseStatus: "SUCCESS",
        mock: true
      };
    }
    if (poolOnly) {
      return {
        site,
        sourceOrigin: "INLINE_LOG_TEXT",
        linesParsed: Math.max(lines, 1),
        uniquePatterns: 1,
        cacheHits: 0,
        criticalAlerts: 0,
        findings: [
          {
            signatureKey: "POOL_EXHAUSTION",
            severity: "HIGH",
            route: "ANALYST_REVIEW",
            occurrences: Math.max(lines, 1),
            classification: "POOL_EXHAUSTION",
            investigationId
          }
        ],
        investigationId,
        parseStatus: "SUCCESS",
        mock: true
      };
    }
    if (javaOnly) {
      return {
        site,
        sourceOrigin: "INLINE_LOG_TEXT",
        linesParsed: Math.max(lines, 1),
        uniquePatterns: 1,
        cacheHits: 0,
        criticalAlerts: 0,
        findings: [
          {
            signatureKey: "JAVA_NPE",
            severity: "HIGH",
            route: "ANALYST_REVIEW",
            occurrences: Math.max(lines, 1),
            classification: "JAVA_EXCEPTION",
            investigationId
          }
        ],
        investigationId,
        parseStatus: "SUCCESS",
        mock: true
      };
    }
    if (jdbcOnly) {
      return {
        site,
        sourceOrigin: "INLINE_LOG_TEXT",
        linesParsed: Math.max(lines, 1),
        uniquePatterns: 1,
        cacheHits: 0,
        criticalAlerts: 0,
        findings: [
          {
            signatureKey: "JDBC_CONNECTION_REFUSED",
            severity: "HIGH",
            route: "ANALYST_REVIEW",
            occurrences: Math.max(lines, 1),
            classification: "DATABASE_CONNECTIVITY",
            investigationId
          }
        ],
        investigationId,
        parseStatus: "SUCCESS",
        mock: true
      };
    }
    return {
      site,
      sourceOrigin: text ? "INLINE_LOG_TEXT" : "REPLAY_SAMPLE_FILE",
      linesParsed: text ? Math.max(lines, 1) : 12,
      uniquePatterns: novel ? 1 : financeOnly ? 3 : 1,
      cacheHits: 0,
      criticalAlerts: novel ? 0 : financeOnly ? 1 : 0,
      findings: novel
        ? [
            {
              signatureKey: "APP_ERR_" + hash8(text),
              severity: "MEDIUM",
              route: "ANALYST_REVIEW",
              occurrences: 2,
              classification: "GENERAL_ISSUE",
              ticketTitle: "[MEDIUM] novel judge task",
              recommendedAction: "Assign to L2 — no fixed signature match",
              investigationId
            }
          ]
        : financeOnly
          ? [
              {
                signatureKey: "FINANCE_BRIDGE_503",
                severity: "CRITICAL",
                route: "ESCALATE_SUPPORT",
                occurrences: 3,
                classification: "PAYLOAD_CRITICAL_OUTAGE",
                investigationId
              }
            ]
          : [
              {
                signatureKey: "APP_ERR_" + hash8(text || "empty"),
                severity: "MEDIUM",
                route: "ANALYST_REVIEW",
                occurrences: Math.max(lines, 1),
                classification: "GENERAL_ISSUE",
                investigationId
              }
            ],
      investigationId,
      parseStatus: "SUCCESS",
      mock: true
    };
  }
  if (path === "/api/recon/run") {
    const check =
      body && typeof body === "object" && !Array.isArray(body) && typeof body.checkName === "string"
        ? body.checkName
        : "LMRECIRSS_MONTH_END";
    if (check === "NONE" || check === "SKIP") {
      return {
        checkName: "NONE",
        recordsFound: 0,
        severity: "SKIPPED",
        alertStatus: "SKIPPED_IRRELEVANT",
        sqlEngine: "NONE",
        queryMs: 0,
        mock: true
      };
    }
    const clean = check === "GL_UNBALANCED_BATCH";
    return {
      checkName: check,
      recordsFound: clean ? 0 : 14,
      severity: clean ? "LOW" : "CRITICAL",
      alertStatus: clean ? "NO_ALERT_CLEAN" : "DRY_RUN_CRITICAL_ALERT",
      sqlEngine: "H2_DEMO_MIRROR",
      queryMs: 3,
      mock: true
    };
  }
  if (path.includes("/alert-mail")) {
    return { status: "QUEUED_EML", severity: "CRITICAL", mock: true };
  }
  if (path.includes("/reassess")) {
    return { severity: "HIGH", route: "ANALYST_REVIEW", mock: true };
  }
  return { ok: true, mock: true };
}

function hash8(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(16).padStart(8, "0").slice(0, 8).toUpperCase();
}
