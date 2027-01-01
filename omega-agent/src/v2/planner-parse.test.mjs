#!/usr/bin/env node
/**
 * Offline unit checks for planner parse/normalize (no network, no secrets).
 */
import {
  extractJsonText,
  parsePlannerJson,
  normalizePlannerObject,
  validateDecision
} from "./planner.ts";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// markdown fence
{
  const raw = "```json\n{\"action\":\"call_tool\",\"toolName\":\"ingest_site_logs\",\"rationale\":\"start\"}\n```";
  const d = validateDecision(parsePlannerJson(raw));
  assert(d.action === "call_tool", "fence action");
  assert(d.toolName === "ingest_site_logs", "fence tool");
}

// tool name mistakenly placed in action (Gateway/Gemini observed shape)
{
  const raw =
    '{\n  "action": "ingest_site_logs",\n  "parameters": {},\n  "rationale": "gather logs first"\n}';
  const { value, normalizedFrom } = normalizePlannerObject(parsePlannerJson(raw));
  assert(Boolean(normalizedFrom), "norm flag");
  const d = validateDecision(value);
  assert(d.action === "call_tool", "tool-as-action → call_tool");
  assert(d.toolName === "ingest_site_logs", "tool name preserved");
}

// tool-as-action without rationale must fail closed (retry path), not invent rationale
{
  let threw = false;
  try {
    validateDecision({ action: "ingest_site_logs", parameters: {} });
  } catch (e) {
    threw = /rationale/i.test(String(e.message));
  }
  assert(threw, "missing rationale after tool-as-action");
}

// nested wrapper
{
  const d = validateDecision({ decision: { action: "abstain", rationale: "insufficient evidence", missingInformation: ["x"] } });
  assert(d.action === "abstain", "nested decision");
}

// empty action
{
  let threw = false;
  try {
    validateDecision({ rationale: "x" });
  } catch (e) {
    threw = /Invalid planner action/.test(String(e.message));
  }
  assert(threw, "empty action rejected");
}

// unsupported action
{
  let threw = false;
  try {
    validateDecision({ action: "explode_prod", rationale: "no" });
  } catch (e) {
    threw = /Invalid planner action: explode_prod/.test(String(e.message));
  }
  assert(threw, "unsupported action rejected");
}

// extractJsonText ignores prose prefix
{
  const t = extractJsonText('Sure.\n{"action":"complete","rationale":"done","conclusions":["a"]}');
  assert(t.startsWith("{"), "extract object");
  assert(validateDecision(parsePlannerJson(t)).action === "complete", "prose+json");
}

console.log(JSON.stringify({ ok: true, suite: "planner-parse" }, null, 2));
