/** Explicit investigation stages for fault-injection / interrupt testing. */
export const INVESTIGATION_STAGES = [
  "initial_planning",
  "during_model_request",
  "after_hypotheses_persisted",
  "during_tool_execution",
  "after_tool_before_durable_record",
  "during_reject_replan",
  "awaiting_approval",
  "before_final_report"
] as const;

export type InvestigationStage = (typeof INVESTIGATION_STAGES)[number];

export type InterruptHook = {
  stage: InvestigationStage;
  fired: boolean;
  at?: string;
  pid: number;
  investigationId: string;
};
