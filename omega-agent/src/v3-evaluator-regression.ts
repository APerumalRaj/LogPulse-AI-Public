/**
 * Evaluator regression — fails CI if taxonomy distinctions regress.
 */
import { writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyInvestigation, regressClassifyFixtures } from "./v3/evaluator.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "docs/proof/v3.1-evaluator-regression.json");

async function main() {
  const fixtures = regressClassifyFixtures();
  const rows = fixtures.map((f) => {
    const got = classifyInvestigation(f.gt, f.result);
    return {
      name: f.name,
      expect: f.expect,
      got: got.bucket,
      ok: got.bucket === f.expect,
      detail: got.detail,
      scoringNotes: got.scoringNotes
    };
  });
  const passed = rows.filter((r) => r.ok).length;
  const report = {
    provenAt: new Date().toISOString(),
    suite: "v3.1-evaluator-regression",
    passed,
    total: rows.length,
    rows
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed, total: rows.length, failed: rows.filter((r) => !r.ok) }, null, 2));
  if (passed !== rows.length) process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
