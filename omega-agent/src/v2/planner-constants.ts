/** Shared planner constants — avoid circular imports between planner.ts and planner-compact.ts */

export const PLAN_ACTIONS_LIST = [
  "call_tool",
  "reject_hypothesis",
  "add_hypothesis",
  "request_approval",
  "complete",
  "abstain"
] as const;

export type PlanActionName = (typeof PLAN_ACTIONS_LIST)[number];

export const ALLOWED_TOOLS = [
  "ingest_site_logs",
  "list_findings",
  "assess_recon_relevance",
  "run_recon",
  "probe_health",
  "probe_signatures",
  "probe_pool_signals",
  "probe_dependency_latency",
  "probe_db_connectivity",
  "probe_sql_contention",
  "probe_jvm_health",
  "probe_host_utilization",
  "probe_external_dependency",
  "correlate_multi_source",
  "repo_discover_sources",
  "repo_resolve_stack",
  "repo_read_source",
  "repo_search_symbol",
  "repo_read_config",
  "list_site_policy",
  "verify_mail_dispatch",
  "compose_investigation_report",
  "retrieve_omitted_evidence"
] as const;
