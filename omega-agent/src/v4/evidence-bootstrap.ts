/**
 * Evidence-first bootstrap: collect safe independent diagnostics before the first model call.
 * Does not invent diagnoses or hard-code incident answers.
 */
import { executeDiagnosticTool } from "../v2/diagnostic-tools.ts";
import type { InvestigationState } from "../v2/investigation-state.ts";

export type BootstrapStep = {
  toolName: string;
  ok: boolean;
  summary: string;
  skipped?: boolean;
  reason?: string;
};

function hasTool(state: InvestigationState, name: string): boolean {
  return state.completedTools.some((t) => t.name === name);
}

function logBlob(state: InvestigationState): string {
  return String(state.incidentScope.logText || "");
}

/**
 * Run a bounded batch of high-value, independent probes when logs are available.
 * Returns steps executed (caller applies them via applyToolToState).
 */
export async function collectInitialEvidenceBatch(
  state: InvestigationState,
  apply: (toolName: string, result: Awaited<ReturnType<typeof executeDiagnosticTool>>) => void
): Promise<BootstrapStep[]> {
  const steps: BootstrapStep[] = [];
  const hasLogs = Boolean(state.incidentScope.logText || state.incidentScope.logPath);
  if (!hasLogs) {
    steps.push({ toolName: "*", ok: false, summary: "no logs", skipped: true, reason: "no logText/logPath" });
    return steps;
  }

  const plan: string[] = [];
  if (!hasTool(state, "ingest_site_logs")) plan.push("ingest_site_logs");
  if (!hasTool(state, "probe_signatures")) plan.push("probe_signatures");

  // After ingest content is known, add symptom-driven independent probes (still no diagnosis).
  const blob = () =>
    [
      logBlob(state),
      ...state.completedTools.map((t) => `${t.summary} ${JSON.stringify(t.payload || {}).slice(0, 400)}`)
    ].join("\n");

  for (const toolName of plan) {
    if (state.budget.toolCalls >= state.budget.maxToolCalls) break;
    const result = await executeDiagnosticTool(toolName, {}, state);
    apply(toolName, result);
    steps.push({ toolName, ok: result.ok, summary: result.summary });
  }

  const text = blob();
  const extras: string[] = [];
  if (/POOL_EXHAUSTION|connection.*(leak|unavailable)|HikariPool/i.test(text) && !hasTool(state, "probe_pool_signals")) {
    extras.push("probe_pool_signals");
  }
  if (/Connection refused|JDBC|database.*(down|unavailable)|SQLException/i.test(text) && !hasTool(state, "probe_db_connectivity")) {
    extras.push("probe_db_connectivity");
  }
  if (/APP_TIMEOUT|dependency|upstream|latency/i.test(text) && !hasTool(state, "probe_dependency_latency")) {
    extras.push("probe_dependency_latency");
  }
  if (/NullPointer|Exception|at\s+[\w.$]+\(/i.test(text) && !hasTool(state, "repo_resolve_stack")) {
    if (process.env.LP_V3_REPO_ROOT) extras.push("repo_resolve_stack");
  }
  if (/slow.?sql|lock|contention|awaiting/i.test(text) && !hasTool(state, "probe_sql_contention")) {
    extras.push("probe_sql_contention");
  }

  // Bound extras so bootstrap stays cheap (max 3 additional independent probes).
  for (const toolName of extras.slice(0, 3)) {
    if (state.budget.toolCalls >= state.budget.maxToolCalls) break;
    if (hasTool(state, toolName)) continue;
    const args =
      toolName === "repo_resolve_stack"
        ? { stackText: text.slice(0, 8000) }
        : {};
    const result = await executeDiagnosticTool(toolName, args, state);
    apply(toolName, result);
    steps.push({ toolName, ok: result.ok, summary: result.summary });
  }

  return steps;
}
