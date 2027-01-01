/**
 * Credential hygiene: on Windows, sync FI_* from User scope when Process differs.
 * Never logs credential values.
 */
import { execFileSync } from "node:child_process";

export type EnvHygieneReport = {
  synced: string[];
  present: Record<string, boolean>;
  warnings: string[];
  processMatchedUser?: Record<string, boolean>;
};

function userEnv(name: string): string | null {
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", `[Environment]::GetEnvironmentVariable('${name}','User')`],
      { encoding: "utf8", timeout: 5000, windowsHide: true }
    );
    const v = String(out || "").replace(/\r?\n$/, "");
    return v.length ? v : null;
  } catch {
    return null;
  }
}

export function ensureObserveCredentials(): EnvHygieneReport {
  const report: EnvHygieneReport = {
    synced: [],
    present: {},
    warnings: [],
    processMatchedUser: {}
  };

  for (const name of ["FI_API_KEY", "FI_SECRET_KEY"] as const) {
    const proc = String(process.env[name] || "").trim();
    const user = userEnv(name);
    report.present[name] = Boolean(proc || user);
    if (user) {
      report.processMatchedUser![name] = proc === user.trim();
      if (proc !== user.trim()) {
        process.env[name] = user.trim();
        report.synced.push(`${name}.fromUser`);
      }
    } else if (process.env[name] && process.env[name] !== proc) {
      process.env[name] = proc;
      report.synced.push(`${name}.trim`);
    }
  }

  const api = String(process.env.FI_API_KEY || "").trim();
  const secret = String(process.env.FI_SECRET_KEY || "").trim();
  const gw = String(process.env.AGENTCC_API_KEY || "").trim();
  report.present.AGENTCC_API_KEY = Boolean(gw);

  if (!api || !secret) {
    report.warnings.push("FI_API_KEY/FI_SECRET_KEY missing — Observe stays local JSONL");
  }
  if (api && gw && api === gw) {
    report.warnings.push("FI_API_KEY equals AGENTCC_API_KEY — Observe needs Build/Keys pair");
  }
  if (api && secret && api === secret) {
    report.warnings.push("FI_API_KEY equals FI_SECRET_KEY — likely misconfigured pair");
  }
  if (!process.env.FI_PROJECT_NAME) {
    process.env.FI_PROJECT_NAME = "LogPulse-AI-Omega";
    report.synced.push("FI_PROJECT_NAME.default");
  }
  return report;
}
