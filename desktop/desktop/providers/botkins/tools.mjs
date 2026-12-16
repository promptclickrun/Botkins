// Botkins legacy: a session's tools as Pi tool definitions.
//
// Botkins tools (provider.mjs defineTool) run in this process: Pi calls `execute`, which calls the
// tool's handler, with no MCP server and no ToolBridge in between. The list a session gets is
// fixed and canonical: sorted by name, with sorted schema keys, so the serialized tools are the
// same bytes on every turn and the model's prompt cache holds. A tool a later turn lacks stays
// listed and answers that it isn't available (session-prompts.mjs stableTools).
import { typedSchema } from "../provider.mjs";
import { skillSupport } from "../skills.mjs";
import { updatePlanTool } from "../shared/plan.mjs";
import { stableTools } from "../../session-prompts.mjs";
import { deferralFor } from "./deferral.mjs";
import { WidgetProofError } from "../widget-proof.mjs";

/** Keys whose values are data, not schemas: their insides keep their order. */
const VALUES = new Set(["enum", "const", "default", "examples", "required"]);

/** Maps of names to schemas: their names keep the author's order, which is the order the model reads the parameters in. */
const MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

/** A copy of a schema with its keywords in code-unit order, so it serializes the same each time. */
function canonical(value, keep = false) {
  if (Array.isArray(value)) return value.map((entry) => canonical(entry));
  if (!value || typeof value !== "object") return value;
  const out = {};
  const keys = keep ? Object.keys(value) : Object.keys(value).sort();
  for (const key of keys) out[key] = !keep && VALUES.has(key) ? value[key] : canonical(value[key], !keep && MAPS.has(key));
  return out;
}

/** Text the model reads for any value a handler returns: a string as it is, anything else as JSON (as toolbridge.mjs). */
const textOf = (value) => (typeof value === "string" ? value : value == null ? "" : JSON.stringify(value));

/** True for a handler result that is already model content: `{ content: [{ type: "text" | "image", ... }] }`. */
const isContent = (value) =>
  Array.isArray(value?.content) &&
  value.content.length > 0 &&
  value.content.every((part) => (part?.type === "text" && typeof part.text === "string") || (part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string"));

/**
 * A handler's answer as a Pi tool result. Text, images and failures have the same words as over
 * the ToolBridge: a thrown error's message (or "The tool failed.") goes back marked as an error,
 * so the model reads what to do instead.
 */
export async function runHandler(tool, args, extra) {
  try {
    const value = await tool.handler(args ?? {}, extra);
    if (isContent(value)) return { content: value.content, details: undefined, ...(value.isError === true && { isError: true }) };
    return { content: [{ type: "text", text: textOf(value) }], details: undefined };
  } catch (error) {
    if (error instanceof WidgetProofError) return { content: error.content, details: undefined, isError: true };
    return { content: [{ type: "text", text: error?.message || "The tool failed." }], details: undefined, isError: true };
  }
}

/** One Botkins tool as a Pi ToolDefinition with a model-safe schema (typed `enum` and `const`, #326). */
export function piTool(tool) {
  return {
    name: tool.name,
    label: tool.name,
    description: tool.description ?? "",
    parameters: canonical(typedSchema(tool.parameters ?? { type: "object", properties: {} })),
    execute: (toolCallId, params, signal) => runHandler(tool, params, { toolCallId, signal }),
  };
}

/** Each session's tool declarations so far, for stableTools. Kept per session object, gone with it. */
const known = new WeakMap();

/**
 * The Pi tool definitions for a session, in a fixed order, and how deferred tools are reached.
 *   spec     the session spec (provider.mjs): tools, sourcesOnly, temporary, skills, model
 *   session  the LegacySession: its earlier lists are kept with it
 *   plan     what update_plan saves to (setPlan, or plan and emit); omitted in throwaway and
 *            sources-only sessions
 *   skills   skillSupport(spec) when the session already has it
 * Returns { tools, names, mode, deferred }: `deferred` are the names the Claude gateway loads on
 * demand ("claude-gateway") or tool_call reaches ("bridge").
 */
export function sessionTools(spec, { session = null, plan = null, skills = null } = {}) {
  const own = spec.tools ?? [];
  const extra = spec.sourcesOnly ? [] : [...(skills ?? skillSupport(spec)).tools, ...(!spec.temporary && plan ? [updatePlanTool(plan)] : [])];
  const seen = new Set(own.map((tool) => tool.name));
  const { mode, tools: current, deferred } = deferralFor(spec, [...own, ...extra.filter((tool) => !seen.has(tool.name))]);

  const record = (session && known.get(session)) ?? [];
  if (session) known.set(session, record);
  const { tools } = stableTools(record, current, (name) => name + " isn't available in this turn.");
  return { tools: tools.map(piTool), names: tools.map((tool) => tool.name), mode, deferred };
}
