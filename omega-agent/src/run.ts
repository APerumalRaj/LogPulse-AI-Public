#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { DEFAULT_CHECKPOINT, DEFAULT_RUN_STORE, OMEGA_DIR, defaultInput, startJob } from "./workflow.ts";
import { FileWorkflowRunStore } from "@future-agi/omega-core";
import { onCallJob } from "./workflow.ts";
import { getSession } from "./client.ts";
import { initTracing, LOCAL_TRACE_FILE } from "./trace.ts";

async function main() {
  const tracing = await initTracing();
  const session = await getSession(true);
  const input = defaultInput({
    site: process.env.LP_SITE || "mada",
    envMode: process.env.LP_ENV_MODE || "DEMO_REPLAY",
    // Prefer env override; otherwise NONE — relevance tool enables finance recon when evidence warrants it.
    checkName: process.env.LP_CHECK || "NONE",
    logPath: process.env.LP_LOG_PATH || "",
    logText: process.env.LP_LOG_TEXT || "",
    dryRun: process.env.LP_DRY_RUN !== "0",
    investigationId: process.env.LP_INVESTIGATION_ID || undefined,
    forceRecon: process.env.LP_FORCE_RECON === "1"
  });

  console.log(
    JSON.stringify(
      {
        action: "start",
        mock: session.mock,
        tracing: tracing.mode,
        traceFile: LOCAL_TRACE_FILE,
        checkpoint: DEFAULT_CHECKPOINT,
        input
      },
      null,
      2
    )
  );

  const run = await startJob(input, DEFAULT_CHECKPOINT);
  await mkdir(OMEGA_DIR, { recursive: true });
  const store = new FileWorkflowRunStore(DEFAULT_RUN_STORE);
  await store.save({
    workflow: onCallJob.workflow,
    input: { input },
    run
  });
  await writeFile(
    `${OMEGA_DIR}/last-run.json`,
    JSON.stringify(
      {
        status: run.status,
        output: run.output,
        mock: session.mock,
        tracing: tracing.mode
      },
      null,
      2
    )
  );

  console.log(JSON.stringify({ status: run.status, output: run.output }, null, 2));
  if (run.status !== "succeeded") process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
