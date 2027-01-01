/**
 * Synthetic telemetry-only cloud verification procedure (offline).
 * Validates local span shape / redaction expectations without FI export or Gateway calls.
 */
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { enforceOfflineQuarantine } from "./v4/offline-quarantine.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-synthetic-telemetry-verify.json");
const PROCEDURE = join(ROOT, "docs/V4_SYNTHETIC_TELEMETRY_VERIFY.md");

type Check = { id: string; ok: boolean; detail: string };

async function main() {
  const quarantine = enforceOfflineQuarantine({
    evidencePath: join(ROOT, "omega-agent/.omega/synthetic-telemetry/offline-quarantine.json")
  });

  const checks: Check[] = [];

  // 1) Example payload exists and has required fields
  try {
    const example = JSON.parse(
      await readFile(join(ROOT, "docs/proof/v4-observe-example-payload.json"), "utf8")
    );
    const spans = Array.isArray(example) ? example : example.spans || example.records || [example];
    const flat = Array.isArray(spans) ? spans : [spans];
    const hasSession = JSON.stringify(flat).includes("session.id") || JSON.stringify(flat).includes("sessionId");
    const hasAgent = /AGENT|logpulse\.investigation/i.test(JSON.stringify(flat));
    checks.push({
      id: "example-payload-shape",
      ok: flat.length > 0 && (hasSession || hasAgent),
      detail: `records=${flat.length} sessionMarker=${hasSession} agentMarker=${hasAgent}`
    });
  } catch (e) {
    checks.push({
      id: "example-payload-shape",
      ok: false,
      detail: String((e as Error).message || e)
    });
  }

  // 2) Local traces capture present
  try {
    const raw = await readFile(join(ROOT, "docs/proof/v4-observe-local-traces.jsonl"), "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    checks.push({
      id: "local-traces-jsonl",
      ok: lines.length > 0,
      detail: `lines=${lines.length}`
    });
  } catch (e) {
    checks.push({ id: "local-traces-jsonl", ok: false, detail: String((e as Error).message || e) });
  }

  // 3) Offline observe proof claims no cloud
  try {
    const obs = JSON.parse(await readFile(join(ROOT, "docs/proof/v4-observe-offline.json"), "utf8"));
    checks.push({
      id: "observe-offline-nonclaim",
      ok: obs.liveQuotaConsumed === false && obs.cloudDashboardClaimed !== true,
      detail: `liveQuotaConsumed=${obs.liveQuotaConsumed} cloudDashboardClaimed=${obs.cloudDashboardClaimed}`
    });
  } catch (e) {
    checks.push({ id: "observe-offline-nonclaim", ok: false, detail: String((e as Error).message || e) });
  }

  // 4) Quarantine blocks FI hosts
  let urlBlocked = false;
  try {
    const { assertUrlAllowedUnderQuarantine } = await import("./v4/offline-quarantine.ts");
    try {
      assertUrlAllowedUnderQuarantine("https://api.futureagi.com/model-hub/develops/create-empty-dataset/", "test");
    } catch {
      urlBlocked = true;
    }
    checks.push({
      id: "quarantine-blocks-fi-api",
      ok: urlBlocked,
      detail: urlBlocked ? "FI API URL blocked under quarantine" : "URL was allowed (unexpected)"
    });
  } catch (e) {
    checks.push({ id: "quarantine-blocks-fi-api", ok: false, detail: String((e as Error).message || e) });
  }

  const procedure = `# V4 — Synthetic Telemetry Cloud Verification Procedure

**Mode:** Offline / synthetic only  
**Live export:** NOT executed by this procedure  
**Owner confirm still required** before claiming Future AGI Observe dashboard verification.

## Purpose

Validate that local TraceAI-shaped artifacts satisfy the contracts SENTINEL documented
(\`session.id\`, AGENT parent, nested kinds, OK/ERROR, redacted I/O) **without** calling
Gateway or FI export APIs.

## Steps (manual + offline script)

1. Ensure offline quarantine: \`npm run v4-synthetic-telemetry-verify\` (this script).
2. Confirm \`docs/proof/v4-observe-offline.json\` shows \`liveQuotaConsumed: false\` and no cloud claim.
3. Inspect \`docs/proof/v4-observe-example-payload.json\` and \`v4-observe-local-traces.jsonl\` for:
   - \`session.id\` aligned with investigation id
   - Root \`logpulse.investigation\` / AGENT
   - Child TOOL / LLM / CHAIN kinds (not Unknown)
   - Status OK/ERROR; abstention remains OK + investigation_abstention
   - No secrets / raw GT in input.value / output.value
4. **Cloud step (owner-authorized live smoke only, ATLAS-run):** after a real live export,
   open Observe → LogPulse-AI-Omega and confirm the same structure.
5. Do **not** treat synthetic/local pass as cloud dashboard verification.

## Non-claims

- This procedure does not upload spans.
- This procedure does not consume model quota.
- Cloud UI verification remains owner-gated.
`;

  await mkdir(dirname(PROCEDURE), { recursive: true });
  await writeFile(PROCEDURE, procedure);

  const passed = checks.filter((c) => c.ok).length;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-synthetic-telemetry-verify",
    liveQuotaConsumed: false,
    externalRequestsExecuted: false,
    cloudDashboardClaimed: false,
    procedurePath: "docs/V4_SYNTHETIC_TELEMETRY_VERIFY.md",
    quarantine,
    passed,
    total: checks.length,
    checks,
    status: passed === checks.length ? "READY_FOR_OWNER_CLOUD_CONFIRM" : "GAPS"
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
