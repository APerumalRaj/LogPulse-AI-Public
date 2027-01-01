/**
 * Optional thin Omega hybrid shell (V2.2).
 * Does NOT replace runAdaptiveInvestigation. Demonstrates journaled tool execution
 * alongside LogPulse domain ownership. Enable only for experiments: LP_OMEGA_SHELL=1.
 *
 * Vision flag: full adaptive-loop migration into defineWorkflow was declined — see
 * docs/V2.2_OMEGA_FEASIBILITY.md.
 */
import { ensureToolJournal } from "../workflow.ts";

export async function prepareHybridShell(): Promise<{ journalDir: string; mode: "hybrid-baseline" }> {
  const journalDir = await ensureToolJournal();
  return { journalDir, mode: "hybrid-baseline" };
}

export function isOmegaShellEnabled(): boolean {
  return process.env.LP_OMEGA_SHELL === "1";
}
