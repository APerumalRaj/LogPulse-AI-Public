#!/usr/bin/env node
/**
 * Minimal standalone OTLP/HTTP auth probe — never prints credential values.
 * Distinguishes missing-header vs invalid-key vs other failures by status body class.
 */
const endpoint =
  process.env.FI_TRACES_URL?.replace(/\/$/, "") ||
  `${(process.env.FI_BASE_URL || "https://api.futureagi.com").replace(/\/$/, "")}/tracer/v1/traces`;

const api = String(process.env.FI_API_KEY || "").trim();
const secret = String(process.env.FI_SECRET_KEY || "").trim();
const project = process.env.FI_PROJECT_NAME || "LogPulse-AI-Omega";

const minimalJson = JSON.stringify({
  resourceSpans: [
    {
      resource: {
        attributes: [
          { key: "project_name", value: { stringValue: project } },
          { key: "project_type", value: { stringValue: "observe" } }
        ]
      },
      scopeSpans: [
        {
          scope: { name: "otlp-http-probe" },
          spans: [
            {
              traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              spanId: "bbbbbbbbbbbbbbbb",
              name: "otlp-http-probe",
              kind: 1,
              startTimeUnixNano: String(Date.now() * 1e6),
              endTimeUnixNano: String(Date.now() * 1e6 + 1e6),
              attributes: [],
              status: { code: 0 }
            }
          ]
        }
      ]
    }
  ]
});

function classifyBody(text) {
  const t = String(text || "").toLowerCase();
  if (/missing credential|missing.*key|both keys/.test(t)) return "MISSING_CREDENTIALS";
  if (/unauthor|authentication failed|invalid.*key|forbidden/.test(t)) return "AUTH_REJECTED";
  if (/project_name|no project/.test(t)) return "PROJECT_ROUTING";
  if (/unsupported|content-type|415/.test(t)) return "CONTENT_TYPE";
  if (!t.trim()) return "EMPTY";
  return "OTHER";
}

async function probe(label, headers) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: minimalJson
  });
  const text = await res.text().catch(() => "");
  return {
    label,
    status: res.status,
    class: classifyBody(text),
    headerNamesSent: Object.keys(headers).sort(),
    bodyPreview: text.replace(/[A-Za-z0-9_\-]{16,}/g, "[REDACTED]").slice(0, 160)
  };
}

const out = {
  provenAt: new Date().toISOString(),
  suite: "v2.2-otlp-http-probe",
  endpoint,
  sdkNotUsed: true,
  credentials: {
    FI_API_KEY: Boolean(api),
    FI_SECRET_KEY: Boolean(secret),
    bothPresent: Boolean(api && secret),
    equalLength: api.length === secret.length,
    lengthBucket:
      !api || !secret
        ? "missing"
        : api.length < 20
          ? "short"
          : api.length <= 40
            ? "medium"
            : "long"
  },
  probes: []
};

if (!api || !secret) {
  out.error = "FI_API_KEY or FI_SECRET_KEY missing in process env";
  console.log(JSON.stringify(out, null, 2));
  process.exit(2);
}

const basic = Buffer.from(`${api}:${secret}`).toString("base64");

out.probes.push(await probe("both-canonical-headers", { "X-Api-Key": api, "X-Secret-Key": secret }));
out.probes.push(await probe("both-lowercase-headers", { "x-api-key": api, "x-secret-key": secret }));
out.probes.push(await probe("basic-auth", { Authorization: `Basic ${basic}` }));
out.probes.push(await probe("api-only", { "X-Api-Key": api }));
out.probes.push(await probe("secret-only", { "X-Secret-Key": secret }));
out.probes.push(await probe("swapped-headers", { "X-Api-Key": secret, "X-Secret-Key": api }));
out.probes.push(
  await probe("both-plus-project-header", {
    "X-Api-Key": api,
    "X-Secret-Key": secret,
    "X-Project-Name": project
  })
);

const ok = out.probes.some((p) => p.status >= 200 && p.status < 300);
out.verdict = ok
  ? "CLOUD_EXPORT_ACCEPTED"
  : out.probes.every((p) => p.status === 401)
    ? "ALL_AUTH_401 — keys rejected by collector for this workspace (pairing/workspace association), not missing headers or endpoint path"
    : "MIXED_FAILURES";

console.log(JSON.stringify(out, null, 2));
process.exit(ok ? 0 : 2);
