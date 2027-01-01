/**
 * Shared SENTINEL/ATLAS runtime root resolution for observe harnesses.
 * Prefer LP_SENTINEL_RUNTIME; never use blind ../../ under nested runtime/aegis/audit-* trees.
 */
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Canonical shared runtime on the hackathon host. */
export const DEFAULT_SENTINEL_RUNTIME =
  "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-runtime";

export type RuntimeResolveOptions = {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  /** Injected for unit tests — defaults to existsSync. */
  exists?: (path: string) => boolean;
};

/**
 * Resolve the shared Future-AGI-Hacks-runtime directory.
 * Order: LP_SENTINEL_RUNTIME → canonical DEFAULT if present → walk parents for sibling
 * (skipping nested …/Future-AGI-Hacks-runtime/Future-AGI-Hacks-runtime) → legacy ../../ fallback.
 */
export function resolveSentinelRuntimeRoot(opts: RuntimeResolveOptions): string {
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const fromEnv = env.LP_SENTINEL_RUNTIME?.trim();
  if (fromEnv) return fromEnv;

  if (exists(DEFAULT_SENTINEL_RUNTIME)) return DEFAULT_SENTINEL_RUNTIME;

  let dir = opts.repoRoot;
  for (let i = 0; i < 10; i++) {
    const parent = dirname(dir);
    if (parent === dir) break;
    const candidate = join(parent, "Future-AGI-Hacks-runtime");
    // Nested wrong path: parent folder is already named Future-AGI-Hacks-runtime
    if (exists(candidate) && basename(parent).toLowerCase() !== "future-agi-hacks-runtime") {
      return candidate;
    }
    dir = parent;
  }

  // Prefer canonical default over legacy ../../ which breaks under runtime/<agent>/audit-* trees.
  return DEFAULT_SENTINEL_RUNTIME;
}

/** Readiness markers written by the observe kill-recovery worker (harness-only). */
export const KILL_READY_MARKERS = new Set(["ready-for-kill", "alive-mid-run"]);

export function isKillReadyMarker(content: string | undefined): boolean {
  if (!content) return false;
  const t = content.trim();
  return KILL_READY_MARKERS.has(t);
}
