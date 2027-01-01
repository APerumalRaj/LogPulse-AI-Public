#!/usr/bin/env node
import { DEFAULT_CHECKPOINT, resumeJob } from "./workflow.ts";
import { initTracing, LOCAL_TRACE_FILE } from "./trace.ts";

async function main() {
  const tracing = await initTracing();
  const checkpoint = process.argv[2] || DEFAULT_CHECKPOINT;
  console.log(JSON.stringify({ action: "resume", checkpoint, tracing: tracing.mode, traceFile: LOCAL_TRACE_FILE }, null, 2));
  const run = await resumeJob(checkpoint);
  console.log(JSON.stringify({ status: run.status, output: run.output }, null, 2));
  if (run.status !== "succeeded") process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
