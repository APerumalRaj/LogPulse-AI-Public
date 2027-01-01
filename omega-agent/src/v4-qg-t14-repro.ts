/**
 * Standalone QG-T14 repro against production acquireLiveSingleFlight.
 * Mirrors AEGIS product-acceptance stale-lock case (short holder / long successor).
 * No live quota.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireLiveSingleFlight,
  releaseLiveSingleFlight,
  resetQuotaGovernorForTests
} from "./v4/quota-governor.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v4-qg-t14-repro.json");

async function main() {
  process.env.LP_QUOTA_GOVERNOR_TEST_RESET = "1";
  process.env.LP_QUOTA_GOVERNOR_DIR = join(ROOT, "omega-agent/.omega/v4-qg-t14-repro");
  await rm(process.env.LP_QUOTA_GOVERNOR_DIR, { recursive: true, force: true });
  await mkdir(process.env.LP_QUOTA_GOVERNOR_DIR, { recursive: true });
  resetQuotaGovernorForTests();

  const first = acquireLiveSingleFlight("old", 50);
  await new Promise((r) => setTimeout(r, 80));
  const nextLongTtl = acquireLiveSingleFlight("new", 60_000);
  if (nextLongTtl.ok) releaseLiveSingleFlight("new");
  else releaseLiveSingleFlight("old");

  const ok = first.ok === true && nextLongTtl.ok === true;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v4-qg-t14-repro",
    ok,
    first,
    nextLongTtl,
    finding: nextLongTtl.ok
      ? "holder TTL expired; successor acquired regardless of successor ttlMs"
      : "FAIL: successor blocked — holder lease not persisted"
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
