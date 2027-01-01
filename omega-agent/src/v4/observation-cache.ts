/**
 * Cache valid tool observations within a single investigation.
 * Invalidates on fault-admin style state changes or explicit clear.
 */
import type { InvestigationState } from "../v2/investigation-state.ts";

const VOLATILE_TOOLS = new Set([
  "probe_health",
  "probe_pool_signals",
  "probe_jvm_health",
  "probe_host_utilization",
  "probe_dependency_latency",
  "probe_db_connectivity",
  "probe_sql_contention",
  "probe_external_dependency"
]);

/** Max age for volatile runtime probes within one investigation (ms). */
const VOLATILE_TTL_MS = Number(process.env.LP_OBS_CACHE_TTL_MS || 60_000);

export function cacheKey(toolName: string, args: Record<string, unknown> = {}): string {
  const normalized = Object.keys(args)
    .sort()
    .reduce<Record<string, unknown>>((acc, k) => {
      if (k === "investigationId" || k === "dryRun") return acc;
      acc[k] = args[k];
      return acc;
    }, {});
  return `${toolName}::${JSON.stringify(normalized)}`;
}

export function findCachedObservation(
  state: InvestigationState,
  toolName: string,
  args: Record<string, unknown> = {},
  now = Date.now()
): InvestigationState["completedTools"][number] | null {
  const key = cacheKey(toolName, args);
  const matches = state.completedTools.filter((t) => {
    if (t.name !== toolName) return false;
    // Prefer exact arg-less matches for probes; for repo tools require same path/symbol in summary/payload
    if (toolName.startsWith("repo_")) {
      const want = String(args.path || args.symbol || args.stackText || "").slice(0, 120);
      if (!want) return true;
      return JSON.stringify(t.payload || {}).includes(want.slice(0, 40)) || t.summary.includes(want.slice(0, 40));
    }
    return cacheKey(t.name, {}) === key || t.name === toolName;
  });
  if (!matches.length) return null;
  const last = matches[matches.length - 1];
  if (!last.ok) return null;
  if (VOLATILE_TOOLS.has(toolName)) {
    const at = Date.parse(last.at);
    if (!Number.isFinite(at) || now - at > VOLATILE_TTL_MS) return null;
  }
  return last;
}

export function isRedundantToolCall(
  state: InvestigationState,
  toolName: string,
  args: Record<string, unknown> = {}
): { redundant: boolean; reason?: string } {
  const cached = findCachedObservation(state, toolName, args);
  if (cached) return { redundant: true, reason: `cached observation from ${cached.at}` };
  const sameCount = state.completedTools.filter((t) => t.name === toolName && t.ok).length;
  if (sameCount >= 2 && !toolName.startsWith("repo_")) {
    return { redundant: true, reason: `${toolName} already succeeded ${sameCount} times` };
  }
  return { redundant: false };
}
