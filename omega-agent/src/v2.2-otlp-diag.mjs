#!/usr/bin/env node
/**
 * Isolate Observe OTLP auth — never prints credential values.
 * Reports only: env presence, endpoint, HTTP status, error class.
 */
import { register, ProjectType } from "@traceai/fi-core";

function present(name) {
  const v = process.env[name];
  return { name, present: Boolean(v && String(v).trim()), length: v ? String(v).trim().length : 0 };
}

const envReport = [
  "FI_API_KEY",
  "FI_SECRET_KEY",
  "FI_BASE_URL",
  "FI_TRACES_URL",
  "FI_COLLECTOR_ENDPOINT",
  "FI_PROJECT_NAME",
  "FI_GRPC_URL"
].map(present);

const out = {
  provenAt: new Date().toISOString(),
  suite: "v2.2-otlp-diag",
  sdk: "@traceai/fi-core",
  env: envReport,
  register: null,
  exportProbe: null
};

if (!process.env.FI_API_KEY || !process.env.FI_SECRET_KEY) {
  out.error = "missing FI_API_KEY or FI_SECRET_KEY in process env";
  console.log(JSON.stringify(out, null, 2));
  process.exit(2);
}

const errs = [];
const prev = console.error;
console.error = (...a) => {
  errs.push(a.map(String).join(" ").slice(0, 300));
  prev(...a);
};

try {
  const provider = register({
    projectName: process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega",
    projectType: ProjectType.OBSERVE,
    batch: false,
    verbose: true,
    setGlobalTracerProvider: true
  });
  out.register = {
    ok: true,
    hasForceFlush: typeof provider?.forceFlush === "function",
    hasGetTracer: typeof provider?.getTracer === "function"
  };
  const tracer = provider.getTracer("otlp-diag");
  await new Promise((resolve, reject) => {
    const span = tracer.startSpan("otlp-diag-minimal");
    span.setAttribute("diag", true);
    span.setAttribute("project", process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega");
    span.end();
    const flush = provider.forceFlush?.() || Promise.resolve();
    flush.then(resolve).catch(reject);
  });
  await new Promise((r) => setTimeout(r, 2000));
  const authFail = errs.find((e) => /401|Unauthorized|authentication failed/i.test(e));
  out.exportProbe = {
    ok: !authFail,
    authFailure: Boolean(authFail),
    errorClass: authFail ? "OTLP_401_OR_AUTH" : errs.length ? "OTHER" : "NONE_CAPTURED",
    errorPreview: authFail ? authFail.replace(/[A-Za-z0-9_\-]{20,}/g, "[REDACTED]") : null,
    stderrLines: errs.length
  };
} catch (e) {
  out.register = { ok: false, error: String(e.message || e).slice(0, 240) };
} finally {
  console.error = prev;
}

console.log(JSON.stringify(out, null, 2));
process.exit(out.exportProbe?.ok ? 0 : 2);
