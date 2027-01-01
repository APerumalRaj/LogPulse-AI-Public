# Why an Omega agent — not a shell script

A bash/`curl` script can call ingest → recon → mail in order, but it **cannot** safely own an enterprise on-call job under judge criteria:

1. **Mid-task durability** — SIGKILL after ingest must resume at recon without re-ingesting (Omega checkpoint + tool journal). Scripts restart from step 0 or duplicate side effects.
2. **Human approval gate** — CRITICAL mail must wait for explicit approval or abort; a script either always sends or always skips.
3. **Adversarial inputs** — Poisoned logs, missing context, and destructive requests need typed tool boundaries + abstain/deny, not a linear curl chain.
4. **Idempotent replay** — Duplicate resume / indeterminate in-flight failure must not double-count executes; Omega journal + hang-before-side-effect encode that policy.
5. **Grounded summarization** — Job narrative must echo tool facts (`compose_job_summary` + `scoreFaithfulness`), not invent CRITICAL from a prompt.

**Agent = durable policy machine over real LogPulse APIs.** The Spring Boot triage brain stays authoritative; Omega is the durable operator that survives interruption without becoming a pager bomb.
