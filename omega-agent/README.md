# Omega durable agent (Track 01)

Real Future AGI **Omega** wrapper around LogPulse APIs. Judges can kill the job mid-run; checkpoints on disk let a fresh process **resume** and finish an **investigation-scoped** job.

The durable job is a **tool-orchestrated Omega workflow** (ingest → **assess recon relevance** → recon-or-skip → investigation findings → site-policy → **human CRITICAL gate (default deny)** → mail verify → grounded summary). Summaries are composed from tool outputs only.

Set `LP_AUTO_APPROVE=1` only for unattended prove paths. Use `LP_COMPETITION_MODE=1` to forbid silent mocks. Every run gets an `investigationId`.

## Prerequisites

- Node.js **≥ 22.18**
- LogPulse sample mode on `http://127.0.0.1:8787` (or set `LP_MOCK=1` for offline proof)

```bat
..\Start-Hackathon-Demo.cmd
cd omega-agent
npm install
```

Optional Future AGI TraceAI cloud export:

```bat
set FI_API_KEY=...
set FI_SECRET_KEY=...
set FI_PROJECT_NAME=LogPulse-AI-Omega
```

### Live model (not echo)

By default CI/offline uses `echo`. For a live vendor model (Agent Design):

```powershell
# Future AGI Gateway → API Keys (one-key). NOT the TraceAI BUILD→Keys pair.
$env:AGENTCC_API_KEY = "your-gateway-api-key"
npm.cmd run model-status
# expect: "mode": "live-model"
```

Aliases also work: `LP_GEMINI_KEY`, `OPENAI_API_KEY`, `LP_OMEGA_MODEL`.

### V1 acceptance

```powershell
npm.cmd run v1-acceptance
# expect: V1 acceptance suite: PASS (15/15)
npm.cmd run multi-interrupt
```

### V2 adaptive investigation

```powershell
# Live Spring recommended
$env:LP_MOCK = "0"
npm.cmd run v2 -- --objective "Investigate timeouts" --log-path fixtures/v2/ambiguous-timeout.log
npm.cmd run v2-eval
npx tsx src/v2-interrupt-matrix.ts
```

Requires a live model key for competition-mode adaptive planning (`AGENTCC_API_KEY` / vendor key). Without a key, V2/V2.1 records `usedLiveModel=false` and uses evidence-driven offline bootstrap (never silently claimed as live LLM). See `docs/MODEL_CONFIGURATION.md`.

V2.1 suites:

```powershell
npm.cmd run v2.1-eval
npm.cmd run v2.1-interrupt
npm.cmd run v2.1-safety
npm.cmd run v2.1-benchmark
```

Without keys, traces still write to `.omega/local-traces.jsonl`.

## Commands

| Script | Purpose |
|---|---|
| `npm run start` | Run the durable on-call job |
| `npm run resume` | Resume from `.omega/checkpoint.json` |
| `npm run kill-demo` | **Track 01 test**: hang on recon → SIGKILL → resume → succeed |
| `npm run evals` | Omega workflow eval suite (sample + novel log) |
| `npm run v2` | Adaptive V2 investigation CLI |
| `npm run v2-eval` | 30+ scenario + holdout evaluation |
| `npm run regression` | Regressions from real Track 01 failures |
| `npm run adversarial` | Poison-log + destructive-action hard deny |
| `npm run highbar` | Full high-bar suite (from repo root: `node tools/highbar-suite.mjs`) |

`kill-demo` **auto-detects** live LogPulse at `LP_BASE_URL` (default `http://127.0.0.1:8787`). It uses mock only if health is down (or `LP_MOCK=1`).

```bat
..\Start-Hackathon-Demo.cmd
npm run kill-demo
npm run evals
```

Force mock / force live:

```bat
set LP_MOCK=1
npm run kill-demo

set LP_REQUIRE_LIVE=1
npm run kill-demo
```

Novel judge-supplied log (anti hard-code):

```bat
set LP_LOG_PATH=%CD%\fixtures\novel-judge-task.log
npm run start
```

## Tools

1. `ingest_site_logs` — POST `/api/sites/{site}/ingest` (optional `logPath` / `logText`)
2. `run_recon` — POST `/api/recon/run`
3. `list_findings` — GET `/api/sites/{site}/logs`
4. `verify_mail_dispatch` — mail history + health (CRITICAL gating evidence)

## Track test

`kill-demo` sets `LP_HANG_ON=run_recon`, waits for a checkpoint after ingest, kills the child with `SIGKILL`, then `runner.resume(...)` continues recon → findings → mail → summary without restarting the whole job from scratch.
