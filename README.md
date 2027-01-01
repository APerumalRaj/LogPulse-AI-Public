# LogPulse AI

**Future AGI Hacks** (Geek Room × Future AGI)  
**Problem:** Engineering at enterprise scale  
**Track 01:** Best agent for a real job (**Omega**)  
**Team:** LogPulse  

**Frozen product source tip (evaluated):** `d2fbb360d1ecd47f82c0c5ec0e6c9ed0b5b66ab1`  
**This release tree:** sanitized public export (V5.9.4.1) — **not** identical to the private development repository history.  
**Authoritative scores:** technical **85.0/110** · judge-visible **73.0/110** · Track 01 **PASS**

LogPulse AI is an **autonomous production support engineer** for enterprise app-server / ops triage: it ingests error logs, gathers bounded evidence, evaluates hypotheses with source localization, persists checkpoints, and produces incident artifacts — with human approval on risky paths.

> Theme: AI agents hallucinate. LogPulse grounds triage in parsed evidence, deterministic capability gates, dry-run boundaries, and explicit CRITICAL gating. Why an agent (not a script)? [`docs/WHY_AGENT.md`](docs/WHY_AGENT.md).

**Demo URL:** `PENDING_OWNER_RECORDING_UPLOAD`

## Setup

Requirements: **JDK 21**, **Maven 3.9+**, **Node.js ≥ 22.18**.

```bat
copy .env.example .env
Start-Hackathon-Demo.cmd
```

Open http://127.0.0.1:8787/

Offline / sample mode uses **synthetic** lab logs under `samples/` (see `samples/README.md`).

```bat
cd omega-agent
npm install
npm run kill-demo
npm run grounding
```

## Evaluation honesty (final live matrix)

| Case | Independent verdict |
| --- | --- |
| A5 | **FAIL** — incidental NPE incorrectly promoted |
| F4 | **PARTIAL** — budget stop; no accepted primary RCA |
| L1 | **PASS** (grading criteria) with **runtime abstention** — not a confirmed RCA |

Historical authorization overrun is documented in the private evaluation lineage (not redistributed here).

**Five Zeros** remains the long-term product vision — not a claim that this demo has achieved zero-human / zero-error operation.

## Public evidence

Approved public proof artifacts in this export: `docs/proof/` (transcript + kill-resume + v2.1-safety JSON). Public Observe evidence: [`docs/proof/observe/LogPulse_AI_V5.9.4.1_R1_Observe_Evidence_L1_PUBLIC_REDACTED.pdf`](docs/proof/observe/LogPulse_AI_V5.9.4.1_R1_Observe_Evidence_L1_PUBLIC_REDACTED.pdf) (PUBLIC_REDACTED derivative of the private CORRECTED L1 pack; RECORDED_LIVE · DEMO_REPLAY preserved).

## Licensing

No open-source license is asserted in this export without separate owner approval.

## Security note

This tree was assembled with a **deny-by-default allowlist** for public release preparation. Proprietary-appearing samples, ground-truth fixtures, private evaluator materials, and PII-bearing screenshots are excluded.
