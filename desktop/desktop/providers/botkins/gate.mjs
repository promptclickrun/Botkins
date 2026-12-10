import { isDeepStrictEqual } from "node:util";
import { scrub } from "../../link/credentials.mjs";
import { displayValue } from "../../display.mjs";
import { describeRequest } from "../copilot/permissions.mjs";
import { permissionName } from "../permission-request.mjs";
import { needsDirectMcpProxy } from "../pi/direct-mcp-oauth.mjs";
import { errorText, EXTRA_USAGE } from "../pi/index.mjs";
import { describeToolCall } from "../pi/permissions.mjs";
export { capImages } from "../pi/extension-shared.mjs";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
// These built-in resource tools can address servers outside the active turn without an MCP tool grant.
const resourceTools = new Set(["read_mcp_resource", "list_mcp_resources", "list_mcp_resource_templates"]);
const context = out => typeof out?.additionalContext === "string" ? out.additionalContext.trim() : "";

/** The secrets scrubText hides. Throws when they can't be read. */
function secretsOf(session) {
  const { spec } = session;
  const supplied = typeof spec.scrubSecrets === "function" ? spec.scrubSecrets() : spec.scrubSecrets;
  return [...(supplied ?? []), ...(session.mcpSse?.bridge.secrets() ?? []),
    ...(spec.inference?.providers ?? []).map(p => p.config?.apiKey), ...(session.mcpSecrets ?? [])];
}

/** PiSession.scrubSecrets and scrubText, without a tool bridge. Never return the original on a vault error. */
export function scrubText(session, text) {
  if (!text || typeof text !== "string") return text;
  try {
    return scrub(text, secretsOf(session));
  } catch {
    return "[Tool output withheld because secrets could not be checked.]";
  }
}

/**
 * How many characters of a live stream to hold back: the longest form a known secret can take in
 * text (credentials.mjs scrub: as it is, JSON-escaped, URL-encoded, base64), less one. Infinity
 * when the secrets can't be read, so nothing shows before the end (where scrubText withholds it).
 */
export function streamHold(session) {
  try {
    return holdFor(secretsOf(session));
  } catch {
    return Infinity;
  }
}

/**
 * How much live text to hold back so no secret in `secrets` is shown split: the longest way one is
 * written, less one. A saved record that is a JSON object (an OAuth sign-in) is listed whole too,
 * but its secret fields are listed on their own (workspace.mjs vaultSecrets), so the record itself
 * doesn't set the hold: holding kilobytes would stall the live reply. Every other value counts.
 */
export function holdFor(secrets) {
  let longest = 0;
  for (const secret of secrets) {
    if (typeof secret !== "string" || !secret || isJsonRecord(secret)) continue;
    longest = Math.max(longest, JSON.stringify(secret).length, encodeURIComponent(secret).length, Math.ceil(Buffer.byteLength(secret) / 3) * 4);
  }
  return Math.max(0, longest - 1);
}

function isJsonRecord(text) {
  if (text[0] !== "{") return false;
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** Keeps JSON details useful while removing secrets from nested text and keys. */
export function scrubDetails(session, details) {
  try {
    return JSON.parse(JSON.stringify(details), (_key, value) => {
      if (typeof value === "string") return scrubText(session, value);
      if (object(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrubText(session, k), v]));
      return value;
    });
  } catch { return {}; }
}

export class Gate {
  constructor(session) {
    this.session = session;
  }

  active(turn) {
    return !!turn && this.session.turn === turn && !turn.ended && !this.session.stopRequested && !this.session.closed;
  }

  matches(call) {
    const { turn, spec } = this.session;
    return this.active(turn) && permissionName(turn.lease) && call?.lease === turn.lease && call.sessionId === spec.sessionId;
  }

  // PiSession.runHook and hookBase. A failing decision hook gets an explicit fallback.
  async runHook(name, input, fallback = null) {
    const { spec } = this.session;
    try {
      return await spec.pluginHooks?.handlers?.[name]?.({ sessionId: spec.sessionId, timestamp: new Date(),
        workingDirectory: spec.folder, ...input }, { sessionId: spec.sessionId });
    } catch {
      return fallback;
    }
  }

  // PiSession.permission, preToolUse and approve. Provenance fields must come from the tool registry.
  async before(call) {
    const session = this.session;
    const { turn, spec } = session;
    const id = call?.toolCallId;
    if (!this.matches(call) || !spec.handlers?.permission || !permissionName(id) || !permissionName(call.toolName)) return false;
    const calls = turn.gateCalls ??= new Map();
    if (calls.has(id)) return false;
    calls.set(id, null);
    const given = spec.tools?.find(tool => tool.name === call.toolName);
    const source = call.sourceInfo;
    const entry = turn.toolRegistry?.get(call.toolName);
    const own = !!given && !entry?.server && !entry?.native && source?.source === "sdk" && source.path === `<sdk:${call.toolName}>`;
    const native = entry?.native === true && source?.source === entry.source && source?.path === entry.path;
    if (!own && resourceTools.has(call.toolName)) return false;
    // An unclassified package tool has no trusted approval metadata. Ask even in approve-all mode.
    const managed = !!((!own && !native && !entry?.server) || entry?.managed || given?.managed || given?.managedApprovalRequired || given?.managedSettingsEnabled || call.managed || call.managedApprovalRequired || call.managedSettingsEnabled);
    const sandboxEscape = !!(call.sandboxEscape || call.requestSandboxBypass || call.requestSandboxPermissive || call.sandboxPathGrant);
    const shown = entry?.server;
    const server = session.aliases?.get(shown) ?? shown;
    const name = entry?.tool ?? call.toolName;
    if (shown !== undefined) {
      if (source?.path !== "<inline:mcp>" || own || native || !permissionName(server) || !permissionName(entry.tool) || server === "botkins" || /^bkp_[a-z]{12}$/.test(server) ||
          !Object.hasOwn(spec.mcpServers ?? {}, server) || (session.mcpRecords && !isDeepStrictEqual(session.mcpRecords.get(shown), spec.mcpServers[server]))) return false;
    } else if (source?.path === "<inline:mcp>" || call.mcpServerName !== undefined || call.mcpToolName !== undefined || call.toolName.startsWith("mcp__")) return false;
    if (spec.sourcesOnly && (!own || !(spec.tools ?? []).some(tool => tool.name === name))) return false;
    if (call.input !== undefined && !object(call.input)) return false;

    const config = server && spec.mcpServers[server];
    const epoch = turn.gateEpoch;
    const admitted = () => epoch === turn.gateEpoch && this.matches(call) && turn === session.turn && session.spec === spec && (!server || (!spec.sourcesOnly && spec.mcpServers?.[server] === config &&
      (!session.mcpRecords || isDeepStrictEqual(session.mcpRecords.get(shown), config))));
    const toolName = server ? server + "-" + name : name;
    try {
      const original = structuredClone(call.input ?? {});
      const out = spec.pluginHooks?.handlers?.onPreToolUse && await this.runHook("onPreToolUse",
        { toolCallId: id, toolName, toolArgs: structuredClone(original) }, { permissionDecision: "deny", permissionDecisionReason: "A plugin's hook failed." });
      if (!admitted()) return false;
      if (out?.permissionDecision === "deny") return { deny: true, reason: out.permissionDecisionReason || "A plugin's hook didn't allow this." };
      const changed = object(out?.modifiedArgs);
      const input = changed ? structuredClone(out.modifiedArgs) : original;
      const ask = out?.permissionDecision === "ask";
      if (Object.hasOwn(input, "__proto__")) return false;
      if (!own || ask || managed || sandboxEscape) {
        const request = ask ? describeRequest({ kind: "hook", toolName: name, toolArgs: input, hookMessage: out.permissionDecisionReason }) :
          describeToolCall({ toolName: call.toolName, native, own, managed, sandboxEscape, registryServer: server, registryTool: entry?.tool, readOnly: entry?.readOnly === true, input }, { name, server, configured: !!server });
        if (ask) request.detail = displayValue({ toolName, input }, Infinity);
        // As on Pi (PiSession.permission): a hook's "ask", a managed call and a sandbox escape are
        // never remembered, and only a managed call skips every automatic approval. Interactions
        // decides the rest by the chat's approval mode, so "Approve all tools" means the same here.
        if (ask || managed || sandboxEscape) Object.assign(request, { managed, sandboxEscape, remember: null });
        const answer = await spec.handlers.permission(request);
        if (answer?.allow !== true || !admitted()) return false;
      }
      if (!changed && !isDeepStrictEqual(original, call.input ?? {})) return false;
      const proxied = needsDirectMcpProxy(config) || session.mcpProxied?.has(shown) || config?.type === "sse";
      if (proxied) turn.gateController ??= new AbortController();
      if (turn.gateController?.signal.aborted) return false;
      calls.set(id, { registeredName: call.toolName, toolName, name, own, server: shown, input: structuredClone(input), config, proxied });
      return changed ? { input } : true;
    } catch {
      return false;
    }
  }

  // Main-side handlers consume only the arguments approved for this exact tool and lease.
  takeCall(call) {
    if (!this.matches(call)) return false;
    const grant = this.session.turn.gateCalls?.get(call.toolCallId);
    if (!grant?.own || grant.name !== call.toolName || !isDeepStrictEqual(grant.input, call.input ?? {}) ||
        !this.session.spec.tools?.some(tool => tool.name === grant.name)) return false;
    grant.own = false;
    return true;
  }

  // PiSession.takeOAuthGrant and takeSseGrant share the same single-use reservation here.
  takeGrant(server, params, requestId) {
    const { turn, spec, aliases } = this.session;
    if (!this.active(turn) || spec.sourcesOnly || !turn.gateController || turn.gateController.signal.aborted) return null;
    const key = JSON.stringify([server, requestId]);
    const requests = turn.gateRequests ??= new Set();
    if (requestId !== undefined && requests.has(key)) return null;
    for (const grant of turn.gateCalls.values()) {
      if (!grant?.proxied || grant.server !== server || grant.name !== params?.name ||
        spec.mcpServers?.[aliases?.get(server) ?? server] !== grant.config || !isDeepStrictEqual(grant.input, params.arguments ?? {})) continue;
      grant.proxied = false;
      if (requestId !== undefined) requests.add(key);
      return turn.gateController.signal;
    }
    return null;
  }

  cancel(turn = this.session.turn) {
    if (!turn) return;
    turn.gateEpoch = (turn.gateEpoch ?? 0) + 1;
    turn.gateController?.abort();
    turn.gateController = null;
    for (const id of turn.gateCalls?.keys() ?? []) turn.gateCalls.set(id, null);
  }

  // PiSession.postToolUse. Keep images when replacing text, and scrub even an unapproved result.
  async after(call) {
    const { session } = this;
    const { turn } = session;
    const parts = call.content ?? [];
    const raw = parts.filter(p => p.type === "text").map(p => p.text).join("\n") || String(call.text ?? "");
    const text = scrubText(session, raw);
    const id = call.toolCallId;
    const grant = turn?.gateCalls?.get(id);
    let next = text;
    if (grant && this.matches(call) && grant.registeredName === call.toolName) {
      turn.gateCalls.set(id, null);
      const base = { toolCallId: id, toolName: grant.toolName, toolArgs: grant.input };
      const hook = call.isError ? "postToolUseFailure" : "postToolUse";
      const out = await this.runHook(call.isError ? "onPostToolUseFailure" : "onPostToolUse", { ...base, ...(call.isError ? { error: text } : { toolResult: { textResultForLlm: text, resultType: "success" } }) });
      if (!call.isError && typeof out?.modifiedResult === "string") next = out.modifiedResult;
      else if (!call.isError && typeof out?.modifiedResult?.textResultForLlm === "string") next = out.modifiedResult.textResultForLlm;
      if (context(out)) next += `\n\nTool ${JSON.stringify(grant.name)} ${call.isError ? "failed" : "succeeded"}. Additional guidance from ${hook} hooks:\n${context(out)}`;
    }
    next = scrubText(session, next);
    const details = call.details === undefined ? undefined : scrubDetails(session, call.details);
    if (next === raw && details === undefined) return null;
    return { content: next === raw ? parts : [{ type: "text", text: next }, ...parts.filter(p => p.type !== "text")], details, isError: !!call.isError };
  }

  // PiSession.userPromptSubmitted and lifecycle hooks, called directly by the session.
  async prompt(prompt) {
    const out = await this.runHook("onUserPromptSubmitted", { prompt });
    if (out?.decision === "block") return { block: true };
    const text = typeof out?.modifiedPrompt === "string" ? out.modifiedPrompt : prompt;
    return { prompt: text + (context(out) ? `\n\n<system_reminder>\n${context(out)}\n</system_reminder>` : "") };
  }
  async sessionStart(prompt) {
    if (this.started) return "";
    this.started = true;
    return context(await this.runHook("onSessionStart", { source: this.session.resumed ? "resume" : "new", initialPrompt: prompt }));
  }
  async sessionEnd(reason = "user_exit") {
    if (!this.started || this.ended) return;
    this.ended = true;
    await this.runHook("onSessionEnd", { reason });
  }
  async agentStop() {
    const turn = this.session.turn;
    if (!this.active(turn) || ["error", "aborted"].includes(turn.stopReason)) return null;
    // Pi asks at rounds zero through eight, inclusive.
    const round = turn.stopRound ?? 0;
    if (round > 8) return null;
    turn.stopRound = round + 1;
    const active = round > 0;
    const out = await this.runHook("onAgentStop", { stopReason: "end_turn", stopHookActive: active });
    return this.active(turn) && out?.decision === "block" ? (typeof out.reason === "string" && out.reason.trim() || "Continue.") : null;
  }
  async errorOccurred(message) {
    const error = scrubText(this.session, errorText(message)) || "The model request failed.";
    await this.runHook("onErrorOccurred", { error, errorContext: "model_call", recoverable: true });
    return /out of extra usage/i.test(error) ? error + EXTRA_USAGE : error;
  }
}
