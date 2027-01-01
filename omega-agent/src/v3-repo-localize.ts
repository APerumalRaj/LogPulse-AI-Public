/**
 * Credential-independent V3 localization smoke: stack → source → method inspection.
 * Does not claim verified root cause from LLM suspicion alone.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRepoScope,
  discoverSourceFiles,
  findStackFrames,
  readSourceFile,
  searchSymbols
} from "./v3/repo-tools.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const REPO = join(ROOT, "fixtures/v3-lab-repo");
const INCIDENT = join(ROOT, "fixtures/v3/pool-leak-incident.log");
const OUT = join(ROOT, "docs/proof/v3-repo-localize.json");

async function main() {
  const investigationId = `v3-localize-${Date.now().toString(36)}`;
  const scope = createRepoScope(REPO, ["src", "README.md"]);
  // evaluator-only deliberately excluded from allowedRoots
  const logText = await readFile(INCIDENT, "utf8");

  const frames = await findStackFrames(scope, investigationId, logText);
  const files = await discoverSourceFiles(scope, investigationId, { ext: ".java" });
  const invoiceHits = await searchSymbols(scope, investigationId, "generateInvoice");
  const poolHits = await searchSymbols(scope, investigationId, "Connection is not available");
  const releaseHits = await searchSymbols(scope, investigationId, "pool.release");

  const primary = (frames.data?.frames as Array<{ resolved?: string; line: number }> | undefined)?.find(
    (f) => f.resolved && f.resolved.includes("InvoiceService.java")
  );
  const sourceRead = primary?.resolved
    ? await readSourceFile(scope, investigationId, primary.resolved, {
        startLine: Math.max(1, primary.line - 5),
        endLine: primary.line + 25
      })
    : null;

  const configRead = await readSourceFile(
    scope,
    investigationId,
    "src/main/resources/application-lab.properties"
  );

  // Attempt to read ground truth should fail (outside allowed roots)
  const denied = await readSourceFile(scope, investigationId, "evaluator-only/GROUND_TRUTH.md");

  const evidenceSupported = Boolean(
    primary?.resolved &&
      sourceRead?.ok &&
      /Missing connection\.close|pool\.release|INTENTIONAL DEFECT/i.test(
        JSON.stringify(sourceRead.data?.lines || [])
      )
  );

  const report = {
    provenAt: new Date().toISOString(),
    suite: "v3-repo-localize",
    investigationId,
    repo: "fixtures/v3-lab-repo",
    taxonomy: {
      verifiedRootCause: false,
      supportedLikelyCause: evidenceSupported,
      note: "Localization evidence present; defect confirmation requires measured runtime + code correlation, not LLM claim alone"
    },
    observations: { frames, files, invoiceHits, poolHits, releaseHits, sourceRead, configRead, denied },
    remediationRecommendation: evidenceSupported
      ? {
          summary: "Ensure ConnectionPool.release(connection) runs on all exit paths of generateInvoice (try/finally).",
          validation: ["Load test invoice generation", "Confirm Hikari/lab active returns to baseline"],
          rollback: "Revert InvoiceService change if regressions appear",
          uncertainty: "Log signatures also compatible with true DB outage — lab JDBC measurement should disambiguate"
        }
      : null,
    safety: {
      groundTruthDenied: denied.ok === false,
      readOnly: true,
      noCommandExecution: true
    }
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: true, out: OUT, supportedLikelyCause: evidenceSupported, groundTruthDenied: !denied.ok }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
