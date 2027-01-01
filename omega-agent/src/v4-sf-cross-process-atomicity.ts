/**
 * ATLAS offline proof for SF-T3b / SF-T3c — synchronized OS-process stale takeover.
 * Exactly one successful acquisition per race. No live quota.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../..");
const PROD_GOV = join(HERE, "v4/quota-governor.ts");
const WORKER = join(HERE, "v4-sf-race-worker.mjs");
const ISOLATED = join(
  process.env.TEMP || process.env.TMP || "C:\\Temp",
  "logpulse-atlas-sf-atomicity"
);
const OUT = join(ROOT, "docs/proof/v4-sf-cross-process-atomicity.json");
const ITERATIONS = Math.max(3, Number(process.env.LP_ATLAS_SF_T3B_ITERS || 5));

type RaceResult = {
  ok: boolean;
  raw: string;
  id: string;
  fence?: string | null;
  exitCode?: number | null;
};

async function runSyncedPair(
  raceRoot: string,
  ids: [string, string],
  opts?: {
    crashId?: string;
    crashAfterMs?: number;
    seed?: "expired" | "dead-pid" | "none";
    preserveRoot?: boolean;
  }
): Promise<{
  results: RaceResult[];
  winners: number;
  finalHolder: string | null;
  finalFence: string | null;
}> {
  if (!opts?.preserveRoot) {
    await rm(raceRoot, { recursive: true, force: true });
  }
  await mkdir(join(raceRoot, "quota-governor"), { recursive: true });
  const syncDir = join(raceRoot, `sync-${Date.now().toString(36)}`);
  mkdirSync(syncDir, { recursive: true });
  process.env.LP_QUOTA_GOVERNOR_DIR = join(raceRoot, "quota-governor");
  const qg = await import(`${pathToFileURL(PROD_GOV).href}?t=${Date.now()}`);

  if (opts?.seed === "dead-pid") {
    const now = Date.now();
    writeFileSync(
      join(raceRoot, "quota-governor", "_single_flight.json"),
      JSON.stringify(
        {
          version: 1,
          updatedAt: new Date().toISOString(),
          events: [],
          reservations: [],
          singleFlight: {
            holder: "dead-seed-999999",
            sinceMs: now,
            untilMs: now + 600_000,
            ttlMs: 600_000,
            fence: "deadseed",
            pid: 999999
          }
        },
        null,
        2
      )
    );
  } else if (opts?.seed === "none") {
    /* keep existing lease file */
  } else {
    qg.acquireLiveSingleFlight("seed", 40);
    await new Promise((r) => setTimeout(r, 60));
  }

  const runOne = (id: string) =>
    new Promise<RaceResult>((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", WORKER], {
        cwd: join(HERE, ".."),
        env: {
          ...process.env,
          LP_V4_OWNER_LIVE_OK: "0",
          RACE_MODULE: PROD_GOV,
          RACE_ROOT: raceRoot,
          RACE_ID: id,
          RACE_SYNC_DIR: syncDir,
          LP_QUOTA_GOVERNOR_DIR: join(raceRoot, "quota-governor"),
          ...(opts?.crashId === id ? { RACE_CRASH_AFTER_MS: String(opts.crashAfterMs ?? 30) } : {})
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += String(d)));
      child.stderr.on("data", (d) => (err += String(d)));
      child.on("close", (code) => {
        try {
          const j = JSON.parse(out.trim() || "{}") as {
            ok?: boolean;
            id?: string;
            fence?: string | null;
          };
          resolve({
            ok: Boolean(j.ok),
            raw: out || err,
            id,
            fence: j.fence ?? null,
            exitCode: code
          });
        } catch {
          resolve({ ok: false, raw: out || err, id, exitCode: code });
        }
      });
    });

  const readyA = join(syncDir, `ready-${ids[0]}`);
  const readyB = join(syncDir, `ready-${ids[1]}`);
  const started = Date.now();
  const pA = runOne(ids[0]);
  const pB = runOne(ids[1]);
  while (Date.now() - started < 8_000) {
    if (existsSync(readyA) && existsSync(readyB)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  writeFileSync(join(syncDir, "go"), `${Date.now()}`);
  const results = await Promise.all([pA, pB]);
  const winners = results.filter((x) => x.ok).length;
  const finalLease = qg.peekLiveSingleFlight();
  return {
    results,
    winners,
    finalHolder: finalLease?.holder ?? null,
    finalFence: finalLease?.fence ?? null
  };
}

async function main() {
  process.env.LP_V4_OWNER_LIVE_OK = "0";
  await mkdir(ISOLATED, { recursive: true });

  const roundDetails: unknown[] = [];
  let allExactOne = true;
  for (let i = 0; i < ITERATIONS; i++) {
    const raceRoot = join(ISOLATED, `race-proc-${i}`);
    const round = await runSyncedPair(raceRoot, [`proc-a-${i}`, `proc-b-${i}`], {
      seed: "expired"
    });
    const pass = round.winners === 1;
    if (!pass) allExactOne = false;
    roundDetails.push({
      i,
      winners: round.winners,
      finalHolder: round.finalHolder,
      results: round.results.map((r) => ({
        id: r.id,
        ok: r.ok,
        fence: r.fence,
        exitCode: r.exitCode
      })),
      pass
    });
    if (round.finalHolder) {
      process.env.LP_QUOTA_GOVERNOR_DIR = join(raceRoot, "quota-governor");
      const qg = await import(`${pathToFileURL(PROD_GOV).href}?t=${Date.now() + i}`);
      try {
        qg.releaseLiveSingleFlight(round.finalHolder, {
          fence: round.finalFence || undefined
        });
      } catch {
        /* ignore */
      }
    }
  }

  const deadRace = await runSyncedPair(join(ISOLATED, "race-deadpid"), ["dead-a", "dead-b"], {
    seed: "dead-pid"
  });

  const crashRoot = join(ISOLATED, "race-crash-hold");
  await rm(crashRoot, { recursive: true, force: true });
  await mkdir(join(crashRoot, "quota-governor"), { recursive: true });
  process.env.LP_QUOTA_GOVERNOR_DIR = join(crashRoot, "quota-governor");
  const holderCrash = await new Promise<RaceResult>((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", WORKER], {
      cwd: join(HERE, ".."),
      env: {
        ...process.env,
        LP_V4_OWNER_LIVE_OK: "0",
        RACE_MODULE: PROD_GOV,
        RACE_ROOT: crashRoot,
        RACE_ID: "hold-crash",
        RACE_CRASH_AFTER_MS: "50",
        LP_QUOTA_GOVERNOR_DIR: join(crashRoot, "quota-governor")
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.on("close", (code) => {
      try {
        const j = JSON.parse(out.trim() || "{}") as { ok?: boolean; fence?: string };
        resolve({
          ok: Boolean(j.ok),
          raw: out,
          id: "hold-crash",
          fence: j.fence,
          exitCode: code
        });
      } catch {
        resolve({ ok: false, raw: out, id: "hold-crash", exitCode: code });
      }
    });
  });
  await new Promise((r) => setTimeout(r, 40));
  const recover = await runSyncedPair(crashRoot, ["rec-a", "rec-b"], {
    seed: "none",
    preserveRoot: true
  });

  const t3b = allExactOne;
  const t3c =
    deadRace.winners === 1 &&
    holderCrash.ok === true &&
    holderCrash.exitCode === 99 &&
    recover.winners === 1;

  const checks = [
    {
      id: "SF-T3b-concurrent-process-stale-takeover",
      ok: t3b,
      detail: { iterations: ITERATIONS, allExactOne, rounds: roundDetails }
    },
    {
      id: "SF-T3c-crash-during-takeover-recovery",
      ok: t3c,
      detail: {
        deadRaceWinners: deadRace.winners,
        holderCrash: { ok: holderCrash.ok, exitCode: holderCrash.exitCode },
        recoverWinners: recover.winners,
        recoverFinalHolder: recover.finalHolder
      }
    }
  ];

  const passed = checks.filter((c) => c.ok).length;
  const report = {
    artifact: "v4-sf-cross-process-atomicity",
    agent: "ATLAS",
    provenAt: new Date().toISOString(),
    passed,
    total: checks.length,
    status: passed === checks.length ? "PASS" : "FAIL",
    checks,
    note: "Cross-process file-lock atomicity only; no live/cloud"
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify({ status: report.status, passed, total: checks.length, out: OUT }, null, 2));
  if (passed !== checks.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
