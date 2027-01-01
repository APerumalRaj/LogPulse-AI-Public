# Architecture — LogPulse AI + Omega (Track 01) — V1

## One job

Finish an on-call triage **investigation**: **ingest logs → relevance-gated recon → investigation-scoped findings → site policy → human CRITICAL gate → mail verify → grounded summary**.

Every run has a persistent `investigationId`. Unrelated month-end recon must not raise severity for non-finance incidents.

## Boundary

```text
┌────────────────────────────┐
│  Omega durable workflow    │  omega-agent/ (Node ≥22.18)
│  checkpoints + tool journal│
│  gate-decision.json        │
│  tools → HTTP + CSRF       │
└─────────────┬──────────────┘
              │ localhost:8787
┌─────────────▼──────────────┐
│  LogPulse Spring Boot      │  logpulse-connected/
│  investigation_id findings │
│  adversarial ingest deny   │
│  rules → RCA → optional AI │
│  CRITICAL-only auto mail   │
└────────────────────────────┘
              │
┌─────────────▼──────────────┐
│  TraceAI / local JSONL     │  FI_* → Observe; else local
└────────────────────────────┘
```

## V1 control flow

```text
input(investigationId)
  → ingest (scoped, parseStatus, deny/abstain)
  → assess_recon_relevance (run | skip | uncertain→skip)
  → run_recon OR skip (severity=SKIPPED, no API)
  → list_findings(investigationId)
  → site_policy
  → approvalStep (default deny; LP_AUTO_APPROVE=1 opt-in)
  → verify_mail
  → compose_job_summary (grounded; includes investigationId)
```

## Why Omega

Track 01 stops the agent mid-job. Omega checkpoints after each superstep. `kill-demo` SIGKILLs during `run_recon` (after relevance); `resume` continues so finished ingest is not replayed. `multi-interrupt-demo` proves multiple kills of the **same** investigation.

## Safety gates

- Evidence-bound severity; recon skipped when irrelevant.
- Human CRITICAL gate default-off; durable deny/cancel.
- Spring + Omega adversarial deny; destructive tools hard-denied.
- `LP_COMPETITION_MODE=1` forbids silent mock fallback.
- Site-policy CRITICAL maps disclosed — not sold as live model judgment.

## Modes

| Env | Behavior |
|---|---|
| `LP_AUTO_APPROVE=1` | Opt-in auto-approve CRITICAL gate |
| `LP_FORCE_RECON=1` | Force catalog recon (durability demos) |
| `LP_COMPETITION_MODE=1` | Live required; no mock |
| `LP_MOCK=1` | Explicit offline mock (disclosed) |

## Novel / judge tasks

Pass `LP_LOG_PATH` / `logText` with a fresh `investigationId`. Do not treat packaged sample CRITICAL maps as the scored answer.
