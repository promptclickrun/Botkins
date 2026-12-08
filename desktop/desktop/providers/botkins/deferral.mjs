// Layer L2 of the Botkins harness: how a session's deferred tools reach the model.
//
// Usually the workspace has already chosen (Workspace.prepareTurnTools): `spec.tools` then holds
// the bridge's tool_search, tool_get and tool_call, or the Claude gateway's tool_search, and this
// file only names the mode. A spec whose tools still carry `defer: "auto"` gets the same choice
// made here, with the same functions from tool-defer.mjs, so nothing is built twice.
import {
  BRIDGE_TOOL_NAMES,
  createClaudeGatewaySearchTool,
  createDeferralBridge,
  resolveDeferralMode,
} from "../../tool-defer.mjs";

/** True when the workspace already put the deferral bridge in the list (tool_get and tool_call are only ever the bridge's). */
const hasBridge = (tools) => tools.some((tool) => tool.name === "tool_call") && tools.some((tool) => tool.name === "tool_get");

/**
 * Which tools a session lists directly, and how the rest are found. `tools` are Botkins tools
 * (provider.mjs defineTool). Returns { mode, tools, always, deferred }:
 *   mode      "all", "claude-gateway" or "bridge" (tool-defer.mjs resolveDeferralMode)
 *   tools     the Botkins tools to list directly, bridge or search tools included
 *   always    the names sent with every request
 *   deferred  the names reached through tool_search: in "bridge" through tool_get and tool_call,
 *             in "claude-gateway" by the gateway's `defer_loading` (the workspace hands these
 *             names to `gateway.setClaudeSessionPolicy`, as it does for Pi and Copilot)
 * A sources-only session gets exactly its tools and no deferral.
 */
export function deferralFor(spec, tools) {
  const names = (list) => list.map((tool) => tool.name);
  if (spec.sourcesOnly) return { mode: "all", tools, always: names(tools), deferred: [] };
  if (hasBridge(tools)) return { mode: "bridge", tools, always: names(tools), deferred: [] };
  if (tools.some((tool) => tool.name === "tool_search")) return { mode: "claude-gateway", tools, always: names(tools), deferred: [] };

  const deferred = tools.filter((tool) => tool.defer === "auto" && !BRIDGE_TOOL_NAMES.has(tool.name));
  const always = tools.filter((tool) => !deferred.includes(tool));
  // The harness sends Claude requests to the gateway as Pi does; under "auto" it defers as the Botkins harness.
  const mode = resolveDeferralMode({
    providerId: "botkins",
    model: spec.model ?? null,
    settings: { toolLoading: spec.toolLoading ?? "deferred" },
    hasDeferred: deferred.length > 0,
  });
  if (mode === "all") return { mode, tools, always: names(tools), deferred: [] };

  if (mode === "claude-gateway") {
    // Every tool stays in the list; the gateway marks the deferred ones `defer_loading` and
    // tool_search answers with `tool_references` that it turns into `tool_reference` blocks.
    const search = createClaudeGatewaySearchTool({ deferredTools: deferred });
    return { mode, tools: [...tools, search], always: [...names(always), search.name], deferred: names(deferred) };
  }

  // Bridge: the deferred tools are only reachable through tool_call, which runs a tool only when it
  // is one of this session's own (`turnTools`) and the policy below names it.
  const allowed = new Set(names(tools));
  const ws = {
    policyFor: (_bot, _chat, _run, _task, name) => (allowed.has(name) ? "deferred" : "off"),
    getToolUsage: () => spec.toolUsage ?? null,
    sqlite: null,
  };
  const bridge = createDeferralBridge({ ws, bot: { id: spec.botId ?? "" }, turnTools: tools, deferredTools: deferred });
  return { mode, tools: [...always, ...bridge], always: [...names(always), ...names(bridge)], deferred: names(deferred) };
}
