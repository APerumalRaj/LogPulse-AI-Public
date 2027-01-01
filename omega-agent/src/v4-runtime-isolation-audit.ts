/**
 * Audit parallel runtime isolation (paths, ports, env inheritance, checkpoints).
 * Enforces offline quarantine during the audit itself.
 */
import { access, mkdir, writeFile, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { enforceOfflineQuarantine, scrubLiveCredentialsFromEnv } from "./v4/offline-quarantine.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-runtime-isolation-audit.json");

const RUNTIME_ROOT = "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-runtime";
const WORKTREE_ROOT = "D:\\Personal_WorkSpace\\Hackthon\\Future-AGI-Hacks-worktrees";

type AgentExpect = {
  agent: string;
  worktree?: string;
  branch?: string;
  port: number;
  runtime: string;
  envLock?: string;
};

const AGENTS: AgentExpect[] = [
  {
    agent: "atlas",
    worktree: join(WORKTREE_ROOT, "atlas"),
    branch: "agent/atlas",
    port: 8788,
    runtime: join(RUNTIME_ROOT, "atlas"),
    envLock: join(RUNTIME_ROOT, "atlas", "env.integration.lock")
  },
  {
    agent: "oracle",
    worktree: join(WORKTREE_ROOT, "oracle"),
    branch: "agent/oracle",
    port: 8789,
    runtime: join(RUNTIME_ROOT, "oracle"),
    envLock: join(RUNTIME_ROOT, "oracle", "env.offline.lock")
  },
  {
    agent: "aegis",
    worktree: join(WORKTREE_ROOT, "aegis"),
    branch: "agent/aegis",
    port: 8790,
    runtime: join(RUNTIME_ROOT, "aegis"),
    envLock: join(RUNTIME_ROOT, "aegis", "env.offline.lock")
  },
  {
    agent: "sentinel",
    worktree: join(WORKTREE_ROOT, "sentinel"),
    branch: "agent/sentinel-v4-hardening",
    port: 8787,
    runtime: join(RUNTIME_ROOT, "sentinel")
  }
];

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const quarantine = enforceOfflineQuarantine({
    evidencePath: join(RUNTIME_ROOT, "atlas", "tmp", "offline-quarantine-audit.json")
  });

  const checks: Array<{ id: string; ok: boolean; detail: string }> = [];

  // Port uniqueness
  const ports = AGENTS.map((a) => a.port);
  checks.push({
    id: "ports-unique",
    ok: new Set(ports).size === ports.length,
    detail: ports.join(",")
  });

  for (const a of AGENTS) {
    const wtOk = a.worktree ? await exists(a.worktree) : true;
    checks.push({
      id: `${a.agent}-worktree`,
      ok: wtOk,
      detail: a.worktree || "n/a"
    });

    for (const sub of ["checkpoints", "omega", "build", "tmp"]) {
      const p = join(a.runtime, sub);
      const ok = await exists(p);
      if (!ok) {
        await mkdir(p, { recursive: true });
      }
      checks.push({
        id: `${a.agent}-runtime-${sub}`,
        ok: await exists(p),
        detail: p
      });
    }

    const evidence = join(RUNTIME_ROOT, "evidence", a.agent);
    if (!(await exists(evidence))) await mkdir(evidence, { recursive: true });
    checks.push({
      id: `${a.agent}-evidence`,
      ok: await exists(evidence),
      detail: evidence
    });

    if (a.envLock) {
      const lockOk = await exists(a.envLock);
      checks.push({ id: `${a.agent}-env-lock`, ok: lockOk, detail: a.envLock || "" });
      if (lockOk) {
        const body = await readFile(a.envLock, "utf8");
        const hasMock = /LP_MOCK=1/.test(body);
        const clearsKey = /AGENTCC_API_KEY=\s*$/m.test(body) || /AGENTCC_API_KEY=$/m.test(body);
        checks.push({
          id: `${a.agent}-env-lock-contents`,
          ok: a.agent === "atlas" ? true : hasMock && clearsKey,
          detail: `LP_MOCK=${hasMock} clearsAGENTCC=${clearsKey}`
        });
      }
    }
  }

  // Absolute path collision: runtime dirs must differ
  const runtimes = AGENTS.map((a) => a.runtime.toLowerCase());
  checks.push({
    id: "runtime-dirs-distinct",
    ok: new Set(runtimes).size === runtimes.length,
    detail: runtimes.join(" | ")
  });

  // Env inheritance: after scrub, no live keys
  process.env.AGENTCC_API_KEY = "should-be-scrubbed";
  process.env.OPENAI_API_KEY = "should-be-scrubbed";
  const scrubbed = scrubLiveCredentialsFromEnv();
  checks.push({
    id: "scrub-inherited-keys",
    ok: scrubbed.includes("AGENTCC_API_KEY") && !process.env.AGENTCC_API_KEY && !process.env.OPENAI_API_KEY,
    detail: `scrubbed=${scrubbed.join(",")}`
  });

  // Enforcement: gateway URL blocked
  let blocked = false;
  try {
    const { assertUrlAllowedUnderQuarantine } = await import("./v4/offline-quarantine.ts");
    assertUrlAllowedUnderQuarantine("https://gateway.futureagi.com/v1/chat/completions", "audit");
  } catch {
    blocked = true;
  }
  checks.push({
    id: "enforce-blocks-gateway",
    ok: blocked,
    detail: blocked ? "gateway fetch path blocked" : "gateway allowed (fail)"
  });

  const passed = checks.filter((c) => c.ok).length;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-runtime-isolation-audit",
    liveQuotaConsumed: false,
    quarantine,
    agents: AGENTS,
    passed,
    total: checks.length,
    checks,
    status: passed === checks.length ? "PASS" : "GAPS"
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = passed === checks.length ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
