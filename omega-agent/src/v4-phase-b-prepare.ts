/**
 * V4 Phase B — Gemini controlled validation harness (PREPARE ONLY).
 * Does not execute live Gateway/Gemini requests.
 * Live execution requires LP_V4_OWNER_LIVE_OK=1 AND LP_V4_PHASE_B_LIVE=1 (owner).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { enforceOfflineQuarantine } from "./v4/offline-quarantine.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-phase-b-prepared.json");

const PINNED = "gemini-3.5-flash-lite";
const PINNED_OMEGA = "futureagi:gemini-3.5-flash-lite";
const MAX_PROVIDER_REQUESTS = 8;
const DEADLINE_MS = 4 * 60_000;

function gitMeta() {
  const cwd = ROOT;
  try {
    return {
      evaluatedCommitFull: execSync("git rev-parse HEAD", { cwd, encoding: "utf8" }).trim(),
      evaluatedCommit: execSync("git rev-parse --short HEAD", { cwd, encoding: "utf8" }).trim(),
      dirtyWorkingTree: Boolean(execSync("git status --porcelain", { cwd, encoding: "utf8" }).trim())
    };
  } catch {
    return { evaluatedCommitFull: null, evaluatedCommit: null, dirtyWorkingTree: null };
  }
}

async function main() {
  // Prepare path is offline — never live.
  const quarantine = enforceOfflineQuarantine({
    evidencePath: join(ROOT, "omega-agent/.omega/phase-b/offline-quarantine.json")
  });

  if (process.env.LP_V4_PHASE_B_LIVE === "1") {
    const blocked = {
      provenAt: new Date().toISOString(),
      suite: "v4-phase-b-prepare",
      status: "REFUSED",
      detail:
        "This script only prepares Phase B. Unset LP_V4_PHASE_B_LIVE and use a future owner-authorized live runner after review.",
      liveRequestsExecuted: false,
      quarantine
    };
    await mkdir(dirname(OUT), { recursive: true });
    await writeFile(OUT, JSON.stringify(blocked, null, 2));
    console.log(JSON.stringify(blocked, null, 2));
    process.exit(2);
  }

  const plan = {
    provenAt: new Date().toISOString(),
    suite: "v4-phase-b-prepare",
    status: "PREPARED_AWAITING_OWNER",
    liveRequestsExecuted: false,
    phase: "B",
    ...gitMeta(),
    pin: {
      catalogueId: PINNED,
      omegaModel: PINNED_OMEGA,
      automaticFallback: false,
      note: "Higher Gemini RPD alone must not change provisional primary routing for Phase A lineage"
    },
    budgets: {
      maxProviderRequests: MAX_PROVIDER_REQUESTS,
      deadlineMs: DEADLINE_MS,
      stopOnRpd: true,
      ledgerJobId: "v4-phase-b-gemini",
      circuitStateFileEnv: "LP_CIRCUIT_STATE_FILE",
      providerLedgerFileEnv: "LP_PROVIDER_LEDGER_FILE"
    },
    case: {
      id: "conn-leak",
      logPath: "fixtures/v3-eval-incidents/conn-leak.log",
      objective:
        "Investigate production connection leak / pool exhaustion. Localize source defect if present.",
      compareToPhaseA: "docs/proof/v4-phase-a-conn-leak-live.json"
    },
    requiredOwnerEnv: {
      LP_V4_OWNER_LIVE_OK: "1",
      LP_V4_PHASE_B_LIVE: "1",
      LP_MOCK: "0",
      LP_OMEGA_MODEL: PINNED_OMEGA,
      LP_GATEWAY_PRIMARY: PINNED,
      LP_GATEWAY_FALLBACK: PINNED,
      LP_GATEWAY_MODEL_CANDIDATES: PINNED_OMEGA,
      LP_PROVIDER_LEDGER_JOB: "v4-phase-b-gemini",
      LP_PROVIDER_MAX_ATTEMPTS: String(MAX_PROVIDER_REQUESTS)
    },
    harnessStepsWhenAuthorized: [
      "loadCircuitsFromDisk — refuse if durable RPD open for pin",
      "loadProviderLedger with maxAttempts — refuse if budget already exhausted",
      "availability probe via chatOnce(kind=availability_probe)",
      "single investigation attempt with hang watchdog + deadline",
      "persist ledger + circuits; write docs/proof/v4-phase-b-conn-leak-live.json",
      "stop hard on RPD; no silent offline; no multi-model fallback"
    ],
    nonClaims: [
      "No live Gemini request was executed by this prepare script",
      "Phase B success is not claimed",
      "Does not alter provisional primary ranking"
    ],
    quarantine,
    relatedPhaseA: {
      statusFile: "docs/proof/v4-phase-a-conn-leak-live.json",
      terminalStatusExpectedIfBlocked: "blocked_quota",
      distinction: "Phase A attempted GPT-OSS 120B and was quota-blocked; Phase B is a separate owner-gated candidate pin"
    }
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(plan, null, 2));
  console.log(JSON.stringify(plan, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
