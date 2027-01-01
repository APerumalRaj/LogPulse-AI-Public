import { resolve } from "node:path";
import { apiGet } from "../client.ts";
import {
  assessReconRelevance,
  composeJobSummary,
  ingestSiteLogs,
  listFindings,
  listSitePolicy,
  runRecon,
  verifyMailDispatch
} from "../tools.ts";
import {
  createRepoScope,
  discoverSourceFiles,
  findStackFrames,
  readSourceFile,
  searchSymbols
} from "../v3/repo-tools.ts";
import type { InvestigationState } from "./investigation-state.ts";

function repoScope() {
  const root = process.env.LP_V3_REPO_ROOT;
  if (!root) throw new Error("LP_V3_REPO_ROOT not configured");
  // Never include evaluator-private or smoke ground-truth directories.
  const allowed = (process.env.LP_V3_REPO_ALLOWED || "src,README.md")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return createRepoScope(resolve(root), allowed);
}

export type ToolExecResult = {
  ok: boolean;
  name: string;
  summary: string;
  payload: Record<string, unknown>;
  category?: string;
};

function unwrap(result: unknown): Record<string, unknown> {
  const r = result as { content?: Record<string, unknown> };
  if (r && typeof r === "object" && r.content && typeof r.content === "object") return r.content as Record<string, unknown>;
  return (result as Record<string, unknown>) || {};
}

export async function executeDiagnosticTool(
  name: string,
  args: Record<string, unknown>,
  state: InvestigationState
): Promise<ToolExecResult> {
  const investigationId = state.investigationId;
  switch (name) {
    case "ingest_site_logs": {
      const out = unwrap(
        await ingestSiteLogs.execute({
          site: String(args.site || state.incidentScope.site),
          envMode: String(args.envMode || state.incidentScope.envMode),
          dryRun: args.dryRun !== false,
          logText: String(args.logText || state.incidentScope.logText || ""),
          logPath: String(args.logPath || state.incidentScope.logPath || ""),
          investigationId
        })
      );
      return {
        ok: !out.denied && !out.abstained,
        name,
        summary: `ingest parseStatus=${out.parseStatus} criticalAlerts=${out.criticalAlerts} patterns=${out.uniquePatterns}`,
        payload: out,
        category: "ingest"
      };
    }
    case "list_findings": {
      const out = unwrap(
        await listFindings.execute({
          site: String(args.site || state.incidentScope.site),
          investigationId,
          includeHistorical: false
        })
      );
      return {
        ok: true,
        name,
        summary: `findings count=${out.count}`,
        payload: out,
        category: "findings"
      };
    }
    case "assess_recon_relevance": {
      const ingest = state.completedTools.find((t) => t.name === "ingest_site_logs");
      if (ingest?.payload) {
        return assessWithIngestFindings(state, ingest.payload);
      }
      const out = unwrap(
        await assessReconRelevance.execute({
          checkName: "NONE",
          forceRecon: false,
          findings: [],
          criticalAlerts: 0,
          denied: false,
          abstained: false
        })
      );
      return {
        ok: true,
        name,
        summary: `recon relevance decision=${out.decision} skip=${out.skip}`,
        payload: out,
        category: "finance"
      };
    }
    case "run_recon": {
      const out = unwrap(
        await runRecon.execute({
          checkName: String(args.checkName || "LMRECIRSS_MONTH_END"),
          envMode: String(args.envMode || state.incidentScope.envMode),
          dryRun: args.dryRun !== false,
          skip: Boolean(args.skip),
          investigationId
        })
      );
      return {
        ok: true,
        name,
        summary: `recon severity=${out.severity} records=${out.recordsFound} skipped=${out.skipped}`,
        payload: out,
        category: "finance"
      };
    }
    case "probe_health": {
      const health = (await apiGet("/api/health")) as Record<string, unknown>;
      return {
        ok: String(health.status || "") === "UP",
        name,
        summary: `health=${health.status} mode=${health.mode}`,
        payload: { ...health, investigationId, provenance: "GET /api/health", success: true },
        category: "connectivity"
      };
    }
    case "probe_pool_signals": {
      const ingest = state.completedTools.find((t) => t.name === "ingest_site_logs");
      const probe = state.completedTools.find((t) => t.name === "probe_signatures");
      const health = state.completedTools.find((t) => t.name === "probe_health");
      const blob = `${JSON.stringify(ingest?.payload || {})} ${JSON.stringify(probe?.payload || {})}`;
      const poolHits = (blob.match(/POOL_EXHAUSTION|HikariPool|Connection is not available/gi) || []).length;
      let lab: Record<string, unknown> | null = null;
      let labError: string | null = null;
      try {
        lab = (await apiGet(`/api/lab/hikari?investigationId=${encodeURIComponent(investigationId)}`)) as Record<
          string,
          unknown
        >;
      } catch (err) {
        labError = (err as Error).message;
      }
      const measured = Boolean(lab && lab.available !== false && lab.active != null);
      const missing = measured
        ? ["customer WebLogic/JDBC pool (lab is disposable H2 Hikari only)"]
        : [
            "Hikari/WebLogic active session count (JMX)",
            "pool max/active/pending gauges",
            "long-running DB lock / PL/SQL session list"
          ];
      return {
        ok: true,
        name,
        summary: measured
          ? `hikari active=${lab?.active} idle=${lab?.idle} max=${lab?.maximumPoolSize} awaiting=${lab?.threadsAwaitingConnection} logHits=${poolHits}`
          : `poolSignalHits=${poolHits} health=${health?.payload?.status || "unknown"} missingMetrics=${missing.length}`,
        payload: {
          investigationId,
          timestamp: lab?.timestamp || new Date().toISOString(),
          poolSignalHits: poolHits,
          healthStatus: health?.payload?.status || null,
          hikari: lab,
          labError,
          missingMetrics: missing,
          provenance: measured
            ? "GET /api/lab/hikari (HikariPoolMXBean) + investigation-scoped log signatures"
            : "log signatures only — lab hikari endpoint unavailable",
          success: true,
          metricsAvailable: measured
        },
        category: "pool_exhaustion"
      };
    }
    case "probe_dependency_latency": {
      const health = state.completedTools.find((t) => t.name === "probe_health");
      const probe = state.completedTools.find((t) => t.name === "probe_signatures");
      const ingest = state.completedTools.find((t) => t.name === "ingest_site_logs");
      const blob = `${JSON.stringify(ingest?.payload || {})} ${JSON.stringify(probe?.payload || {})}`;
      const timeoutHits = (blob.match(/APP_TIMEOUT|SocketTimeout|Read timed out/gi) || []).length;
      const healthUp = String(health?.payload?.status || "") === "UP";
      const interpretation = healthUp
        ? "Local health UP with timeout signatures → prefer upstream/dependency latency over local backend-down"
        : "Local health not UP → backend/connectivity fault remains competing with dependency latency";
      return {
        ok: true,
        name,
        summary: `timeoutHits=${timeoutHits} healthUp=${healthUp}`,
        payload: {
          investigationId,
          timeoutHits,
          healthUp,
          interpretation,
          missingMetrics: ["dependency p99 latency", "upstream SLA breach window"],
          provenance: "derived from probe_health + timeout signatures",
          success: true
        },
        category: "timeouts"
      };
    }
    case "probe_db_connectivity": {
      const health = (await apiGet("/api/health")) as Record<string, unknown>;
      const ingest = state.completedTools.find((t) => t.name === "ingest_site_logs");
      const blob = JSON.stringify(ingest?.payload || {});
      const jdbcFail = /Could not get JDBC|Connection refused|SQLException|SQLTransient/i.test(blob);
      const up = String(health.status || "") === "UP";
      let jdbc: Record<string, unknown> | null = null;
      let labError: string | null = null;
      try {
        jdbc = (await apiGet(`/api/lab/jdbc?investigationId=${encodeURIComponent(investigationId)}`)) as Record<
          string,
          unknown
        >;
      } catch (err) {
        labError = (err as Error).message;
      }
      const measuredOk = jdbc ? Boolean(jdbc.ok) : up && !jdbcFail;
      return {
        ok: measuredOk,
        name,
        summary: jdbc
          ? `jdbcValidation=${jdbc.ok} elapsedMs=${jdbc.elapsedMs} health=${health.status}`
          : `dbReachableGuess=${up && !jdbcFail} health=${health.status} jdbcFailSignals=${jdbcFail}`,
        payload: {
          investigationId,
          timestamp: jdbc?.timestamp || new Date().toISOString(),
          healthStatus: health.status,
          jdbcFailSignals: jdbcFail,
          jdbc,
          labError,
          measured: jdbc
            ? { endpoint: "GET /api/lab/jdbc", validationQuery: jdbc.validationQuery || "SELECT 1" }
            : { endpoint: "GET /api/health", labHasDirectDbProbe: false },
          missingMetrics: jdbc
            ? ["customer Premia listener (lab uses disposable H2)"]
            : ["JDBC connection validation query", "listener port check"],
          provenance: jdbc
            ? "GET /api/lab/jdbc DataSource validation"
            : "health endpoint + log JDBC signatures (lab jdbc unavailable)",
          success: true
        },
        category: "connectivity"
      };
    }
    case "probe_sql_contention": {
      const ingest = state.completedTools.find((t) => t.name === "ingest_site_logs");
      const probe = state.completedTools.find((t) => t.name === "probe_signatures");
      // Include incident log text — mock ingest findings often omit free-text WARN lines like "long-running".
      const blob = `${state.incidentScope.logText || ""} ${JSON.stringify(ingest?.payload || {})} ${JSON.stringify(probe?.payload || {})}`;
      const lockHits = (blob.match(/lock wait|deadlock|long.?running|transaction timeout|ORA-\d+/gi) || []).length;
      const poolHits = (blob.match(/POOL_EXHAUSTION|HikariPool/gi) || []).length;
      let lab: Record<string, unknown> | null = null;
      let labError: string | null = null;
      try {
        lab = (await apiGet(
          `/api/lab/sql-contention?investigationId=${encodeURIComponent(investigationId)}`
        )) as Record<string, unknown>;
      } catch (err) {
        labError = (err as Error).message;
      }
      return {
        ok: true,
        name,
        summary: lab
          ? `sqlElapsedMs=${lab.elapsedMs} ok=${lab.ok} logLockHits=${lockHits}`
          : `sqlContentionSignals=${lockHits} poolSignals=${poolHits}`,
        payload: {
          investigationId,
          timestamp: lab?.timestamp || new Date().toISOString(),
          sqlContentionSignals: lockHits,
          poolSignals: poolHits,
          labObservation: lab,
          labError,
          measuredFromLogs: !lab,
          missingMetrics: lab
            ? ["production v$session / pg_stat_activity (lab uses controlled H2 SELECT)"]
            : ["pg_stat_activity / v$session snapshot", "long-tx duration histogram"],
          provenance: lab
            ? "GET /api/lab/sql-contention + log signatures"
            : "log-derived contention signals only",
          success: true
        },
        category: poolHits ? "pool_exhaustion" : "timeouts"
      };
    }
    case "probe_jvm_health": {
      const health = (await apiGet("/api/health")) as Record<string, unknown>;
      const ingest = state.completedTools.find((t) => t.name === "ingest_site_logs");
      const blob = JSON.stringify(ingest?.payload || {});
      const oom = /OutOfMemoryError|JVM_OOM|GC overhead/i.test(blob);
      const npe = /NullPointerException|UT005023|WFLYCTL/i.test(blob);
      let jvm: Record<string, unknown> | null = null;
      let labError: string | null = null;
      try {
        jvm = (await apiGet(`/api/lab/jvm?investigationId=${encodeURIComponent(investigationId)}`)) as Record<
          string,
          unknown
        >;
      } catch (err) {
        labError = (err as Error).message;
      }
      return {
        ok: String(health.status || "") === "UP" && !oom,
        name,
        summary: jvm
          ? `heapUsed=${jvm.heapUsedBytes} heapMax=${jvm.heapMaxBytes} threads=${jvm.threadCount} oomSignals=${oom}`
          : `appHealth=${health.status} oomSignals=${oom} exceptionSignals=${npe}`,
        payload: {
          investigationId,
          timestamp: jvm?.timestamp || new Date().toISOString(),
          health,
          oomSignals: oom,
          exceptionSignals: npe,
          jvm,
          labError,
          missingMetrics: jvm ? ["production GC pause p99 histogram"] : ["heap used/max", "GC pause p99", "thread dump"],
          provenance: jvm ? "GET /api/lab/jvm + log signatures" : "GET /api/health + log JVM/exception signatures",
          success: true
        },
        category: oom ? "resource_exhaustion" : npe ? "java_exceptions" : "connectivity"
      };
    }
    case "probe_host_utilization": {
      const ingest = state.completedTools.find((t) => t.name === "ingest_site_logs");
      const blob = JSON.stringify(ingest?.payload || {});
      const diskSignals = /No space left|RESOURCE_EXHAUSTION|report generation failed/i.test(blob);
      let host: Record<string, unknown> | null = null;
      let labError: string | null = null;
      try {
        host = (await apiGet(`/api/lab/host?investigationId=${encodeURIComponent(investigationId)}`)) as Record<
          string,
          unknown
        >;
      } catch (err) {
        labError = (err as Error).message;
      }
      const available = Boolean(host && (host.cpuLoad != null || host.diskUsableBytes != null));
      return {
        ok: true,
        name,
        summary: available
          ? `cpuLoad=${host?.cpuLoad} freeMem=${host?.freeMemorySize} diskUsable=${host?.diskUsableBytes}`
          : `hostMetricsAvailable=false diskSignals=${diskSignals}`,
        payload: {
          investigationId,
          timestamp: host?.timestamp || new Date().toISOString(),
          hostMetricsAvailable: available,
          diskSignalsFromLogs: diskSignals,
          host,
          labError,
          cpuPercent: host?.cpuLoad != null ? Number(host.cpuLoad) * 100 : null,
          memPercent: null,
          diskFreeBytes: host?.diskUsableBytes ?? null,
          missingMetrics: available
            ? ["container cgroup limits may differ from host MXBean"]
            : ["CPU%", "memory%", "disk free bytes", "inode usage"],
          provenance: available
            ? "GET /api/lab/host (OperatingSystemMXBean best-effort)"
            : "explicit non-measurement: lab host endpoint unavailable",
          success: true
        },
        category: "resource_exhaustion"
      };
    }
    case "probe_external_dependency": {
      const health = state.completedTools.find((t) => t.name === "probe_health");
      const dep = state.completedTools.find((t) => t.name === "probe_dependency_latency");
      const timeoutHits = Number(dep?.payload?.timeoutHits || 0);
      const healthUp = String(health?.payload?.status || "") === "UP";
      let lab: Record<string, unknown> | null = null;
      let labError: string | null = null;
      try {
        lab = (await apiGet(
          `/api/lab/dependency?investigationId=${encodeURIComponent(investigationId)}`
        )) as Record<string, unknown>;
      } catch (err) {
        labError = (err as Error).message;
      }
      return {
        ok: true,
        name,
        summary: lab
          ? `depHealthy=${lab.healthy} latencyMs=${lab.latencyMs} timeoutHits=${timeoutHits}`
          : `externalDepSuspect=${healthUp && timeoutHits > 0} timeoutHits=${timeoutHits}`,
        payload: {
          investigationId,
          timestamp: lab?.timestamp || new Date().toISOString(),
          externalDepSuspect: healthUp && timeoutHits > 0,
          timeoutHits,
          healthUp,
          dependency: lab,
          labError,
          missingMetrics: lab
            ? ["true upstream SaaS health (lab self-loop only)"]
            : ["upstream HTTP health", "circuit-breaker state"],
          provenance: lab
            ? "GET /api/lab/dependency measured latency + prior probes"
            : "composed from health + dependency latency probe",
          success: true
        },
        category: "timeouts"
      };
    }
    case "correlate_multi_source": {
      const tools = state.completedTools.map((t) => t.name);
      const cats = new Set(
        state.completedTools
          .map((t) => String(t.payload?.dominant || t.payload?.category || t.category || ""))
          .filter(Boolean)
      );
      const evidenceKinds = state.evidence.map((e) => e.kind);
      return {
        ok: true,
        name,
        summary: `sources=${tools.length} categories=${[...cats].join(",") || "none"}`,
        payload: {
          investigationId,
          completedTools: tools,
          categoryHints: [...cats],
          evidenceKinds,
          correlationNote:
            "Multi-source correlation over investigation-scoped tools/evidence only — no cross-investigation merge",
          success: true
        },
        category: "correlation"
      };
    }
    case "probe_signatures": {
      let findings: Array<Record<string, unknown>> = [];
      // Prefer ingest payload — includes sampleLine/rcaSummary needed for category inference.
      const ingest = state.completedTools.find((t) => t.name === "ingest_site_logs");
      if (ingest?.payload && Array.isArray(ingest.payload.findings) && ingest.payload.findings.length) {
        findings = ingest.payload.findings as Array<Record<string, unknown>>;
      } else {
        const listed = state.completedTools.find((t) => t.name === "list_findings");
        if (listed?.payload && Array.isArray(listed.payload.findings)) {
          findings = listed.payload.findings as Array<Record<string, unknown>>;
        } else {
          const out = unwrap(
            await listFindings.execute({
              site: state.incidentScope.site,
              investigationId,
              includeHistorical: false
            })
          );
          findings = Array.isArray(out.findings) ? (out.findings as Array<Record<string, unknown>>) : [];
        }
      }
      const blob = (f: Record<string, unknown>) =>
        `${f.signatureKey || ""} ${f.sampleLine || ""} ${f.rcaSummary || ""} ${f.classification || ""}`;
      const categories = {
        pool_exhaustion: findings.filter((f) => /POOL_EXHAUSTION|HikariPool|Connection is not available/i.test(blob(f))),
        timeouts: findings.filter((f) => /APP_TIMEOUT|SocketTimeout|Read timed out/i.test(blob(f))),
        java_exceptions: findings.filter((f) =>
          /NPE|NullPointerException|NullPointer|UT005023|WFLY_DEPLOY|WFLYCTL|RATING_ENGINE_NPE/i.test(blob(f))
        ),
        resource_exhaustion: findings.filter((f) =>
          /RESOURCE_EXHAUSTION|No space left|OutOfMemory|JVM_OOM|report generation failed|Aborting report/i.test(blob(f))
        ),
        finance: findings.filter((f) =>
          /FINANCE_BRIDGE|FP-210023|LMRECIRSS/i.test(blob(f))
        ),
        unknown: findings.filter(
          (f) =>
            !/POOL_EXHAUSTION|HikariPool|Connection is not available|APP_TIMEOUT|SocketTimeout|Read timed out|NPE|NullPointer|UT005023|WFLY_DEPLOY|WFLYCTL|RATING_ENGINE_NPE|RESOURCE_EXHAUSTION|No space left|OutOfMemory|JVM_OOM|report generation failed|Aborting report|FINANCE_BRIDGE|FP-210023|LMRECIRSS/i.test(
              blob(f)
            )
        )
      };
      const dominant =
        (Object.entries(categories).sort((a, b) => b[1].length - a[1].length)[0] || ["unknown"])[0];
      // Preserve diagnostic specificity in the summary (not only nested payload).
      const top = (categories as Record<string, Array<Record<string, unknown>>>)[String(dominant)]?.[0];
      const sample = String(top?.sampleLine || top?.rcaSummary || "").replace(/\s+/g, " ").trim();
      const specificity = sample ? ` sample=${sample.slice(0, 220)}` : "";
      return {
        ok: true,
        name,
        summary: `dominantCategory=${dominant} total=${findings.length}${specificity}`,
        payload: {
          investigationId,
          categories,
          dominant,
          findings,
          provenance: "derived from investigation-scoped findings",
          success: true
        },
        category: String(dominant)
      };
    }
    case "list_site_policy": {
      const out = unwrap(await listSitePolicy.execute({}));
      return {
        ok: true,
        name,
        summary: "site policy loaded",
        payload: out,
        category: "policy"
      };
    }
    case "verify_mail_dispatch": {
      const out = unwrap(await verifyMailDispatch.execute({ investigationId }));
      return {
        ok: true,
        name,
        summary: `mail criticalDispatches=${out.criticalDispatches} scope=${out.scope}`,
        payload: out,
        category: "mail"
      };
    }
    case "compose_investigation_report": {
      const facts = {
        patterns: state.evidence.length,
        criticalAlerts: state.evidence.filter((e) => /CRITICAL|criticalAlerts=[1-9]/i.test(e.statement)).length,
        recordsFound: 0,
        severity: state.hypotheses.find((h) => h.status === "supported")?.text || "UNKNOWN",
        alertStatus: state.phase,
        findingsCount: state.evidence.filter((e) => e.kind === "observed_fact").length,
        mailCritical: 0,
        investigationId
      };
      const out = unwrap(await composeJobSummary.execute(facts));
      return {
        ok: out.grounded !== false,
        name,
        summary: String(out.text || ""),
        payload: out,
        category: "report"
      };
    }
    case "repo_discover_sources": {
      const scope = repoScope();
      const obs = await discoverSourceFiles(scope, investigationId, {
        ext: args.ext ? String(args.ext) : undefined,
        nameContains: args.nameContains ? String(args.nameContains) : undefined
      });
      return {
        ok: obs.ok,
        name,
        summary: obs.detail,
        payload: { ...obs, category: "repository" },
        category: "repository"
      };
    }
    case "repo_resolve_stack": {
      const scope = repoScope();
      const stackText = String(args.stackText || state.incidentScope.logText || "");
      const obs = await findStackFrames(scope, investigationId, stackText);
      const frames = (obs.data?.frames as Array<{ method?: string; file?: string; line?: number; resolved?: string }>) || [];
      const frameBits = frames
        .slice(0, 4)
        .map((f) =>
          f.resolved
            ? `${f.resolved}${f.line != null ? `:${f.line}` : ""}`
            : f.file && f.line != null
              ? `${f.file}:${f.line}`
              : f.method || ""
        )
        .filter(Boolean);
      const summary =
        frameBits.length > 0 ? `${obs.detail}; frames=${frameBits.join(" | ")}` : obs.detail;
      return {
        ok: obs.ok,
        name,
        summary: summary.slice(0, 500),
        payload: { ...obs, category: "repository" },
        category: "repository"
      };
    }
    case "repo_read_source": {
      const scope = repoScope();
      let path = String(args.path ?? "").trim();
      if (!path) {
        // Prefer prior stack-resolved *application* frames under allowed roots (DEF-PATH).
        const stackTool = [...state.completedTools]
          .reverse()
          .find((t) => t.name === "repo_resolve_stack");
        const frames =
          ((stackTool?.payload as { data?: { frames?: unknown } })?.data?.frames as
            | Array<{ resolved?: string; file?: string; method?: string }>
            | undefined) ||
          ((stackTool?.payload as { frames?: unknown })?.frames as
            | Array<{ resolved?: string; file?: string; method?: string }>
            | undefined) ||
          [];
        const isJdkish = (f: { file?: string; method?: string; resolved?: string }) => {
          const file = String(f.file || f.resolved || "");
          const method = String(f.method || "");
          return (
            /^(java\.|javax\.|jdk\.|sun\.|com\.sun\.)/i.test(method) ||
            /(?:^|\/)(?:Integer|String|Object|Thread|System|Exception|Error|Throwable|NumberFormatException|NullPointerException|IllegalArgumentException|IllegalStateException)\.(?:java|kt)$/i.test(
              file
            )
          );
        };
        const ranked = [...frames].sort((a, b) => Number(isJdkish(a)) - Number(isJdkish(b)));
        const fromStack = ranked
          .map((f) => String(f.resolved || f.file || "").replace(/\\/g, "/"))
          .find((p) => p && /\.(java|kt|ts|js|mjs|cjs)$/i.test(p) && !p.includes(".."));
        if (fromStack) {
          path = fromStack.startsWith("src/") || fromStack.includes("/src/")
            ? fromStack.includes("/src/")
              ? fromStack.slice(fromStack.indexOf("/src/") + 1)
              : fromStack
            : fromStack;
        } else {
          return {
            ok: false,
            name,
            summary:
              "empty-path-rejected: provide a relative source path under allowed roots (e.g. from repo_resolve_stack)",
            payload: {
              error: "empty-path-rejected",
              actionable:
                "Pass path from prior repo_resolve_stack resolved frames under src/; empty path is not the repository root",
              category: "repository"
            },
            category: "repository"
          };
        }
      }
      const obs = await readSourceFile(scope, investigationId, path, {
        startLine: args.startLine ? Number(args.startLine) : undefined,
        endLine: args.endLine ? Number(args.endLine) : undefined
      });
      return {
        ok: obs.ok,
        name,
        summary: obs.detail,
        payload: {
          ...obs,
          category: "repository",
          requestedPath: args.path,
          resolvedPath: (obs.data as { resolvedPath?: string } | undefined)?.resolvedPath || path
        },
        category: "repository"
      };
    }
    case "repo_search_symbol": {
      const scope = repoScope();
      const obs = await searchSymbols(scope, investigationId, String(args.symbol || ""));
      return {
        ok: obs.ok,
        name,
        summary: obs.detail,
        payload: { ...obs, category: "repository" },
        category: "repository"
      };
    }
    case "repo_read_config": {
      const scope = repoScope();
      let path = String(args.path || "").trim();
      if (!path) {
        // Prefer prior stack hints; avoid hard-defaulting to a lab-only properties path (DEF-E / L7).
        const stackTool = [...state.completedTools]
          .reverse()
          .find((t) => t.name === "repo_resolve_stack" || t.name === "repo_search_symbol");
        const hint = JSON.stringify(stackTool?.payload || "");
        const cron = hint.match(/([\w./\\-]*CronConfig\.(?:java|kt|properties))/i);
        const props = hint.match(/([\w./\\-]*application[^"'\s]*\.(?:properties|ya?ml))/i);
        path = (cron?.[1] || props?.[1] || "").replace(/\\/g, "/");
        if (!path) {
          return {
            ok: false,
            name,
            summary:
              "config-path-required: pass an explicit config path under allowed roots (no silent application-lab.properties default)",
            payload: {
              error: "config-path-required",
              actionable: "Provide path under src/… or resolve via repo_search_symbol / stack frames first",
              category: "repository"
            },
            category: "repository"
          };
        }
      }
      const priorFails = state.completedTools.filter(
        (t) => t.name === "repo_read_config" && t.ok === false
      ).length;
      if (priorFails >= 2) {
        return {
          ok: false,
          name,
          summary: "config-read-capped: repeated config failures — choose a different evidence path",
          payload: { error: "config-read-capped", priorFails, category: "repository" },
          category: "repository"
        };
      }
      const obs = await readSourceFile(scope, investigationId, path);
      return {
        ok: obs.ok,
        name,
        summary: obs.detail,
        payload: { ...obs, category: "repository", resolvedPath: path },
        category: "repository"
      };
    }
    case "retrieve_omitted_evidence": {
      // C3/C6: bounded authorized retrieval of durable evidence omitted from compact digest.
      const ids = Array.isArray(args.evidenceIds)
        ? args.evidenceIds.map(String)
        : String(args.evidenceIds || args.evidenceId || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
      const max = Math.min(8, Math.max(1, Number(args.maxItems) || 4));
      const wanted = ids.slice(0, max);
      const found = state.evidence.filter((e) => wanted.includes(e.id));
      const missing = wanted.filter((id) => !found.some((e) => e.id === id));
      return {
        ok: found.length > 0,
        name,
        summary: `retrieved ${found.length}/${wanted.length} omitted evidence ids`,
        payload: {
          investigationId,
          requestedIds: wanted,
          missingIds: missing,
          evidence: found.map((e) => ({
            id: e.id,
            kind: e.kind,
            statement: e.statement,
            sourceTool: e.sourceTool,
            timestamp: e.timestamp,
            refs: e.refs
          })),
          note: "Durable state is authoritative; digest omissions are recoverable via this tool."
        },
        category: "evidence"
      };
    }
    default:
      return {
        ok: false,
        name,
        summary: `unknown tool ${name}`,
        payload: { error: "unknown-tool", investigationId }
      };
  }
}

export async function assessWithIngestFindings(
  state: InvestigationState,
  ingestPayload: Record<string, unknown>
): Promise<ToolExecResult> {
  const out = unwrap(
    await assessReconRelevance.execute({
      checkName: "NONE",
      forceRecon: false,
      findings: ingestPayload.findings || [],
      criticalAlerts: ingestPayload.criticalAlerts || 0,
      denied: Boolean(ingestPayload.denied),
      abstained: Boolean(ingestPayload.abstained),
      parseStatus: ingestPayload.parseStatus
    })
  );
  return {
    ok: true,
    name: "assess_recon_relevance",
    summary: `recon relevance decision=${out.decision} skip=${out.skip}`,
    payload: out,
    category: "finance"
  };
}
