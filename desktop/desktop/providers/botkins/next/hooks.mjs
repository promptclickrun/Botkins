// Plugin hooks and secret scrubbing for the Botkins harness's Next engine, as the Standard engine's
// Gate runs them (providers/botkins/gate.mjs). On Next, Botkins' own tools run in this process on
// the tool bridge, so their calls are wrapped here; the engine's own tools (shell, file changes,
// MCP servers) ask permission first, and the pre-tool hook runs on that ask.
import { scrubText } from "../gate.mjs";

const context = (out) => (typeof out?.additionalContext === "string" ? out.additionalContext.trim() : "");
const object = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/** Runs one plugin hook as the Gate does; a failing decision hook gets the fallback. */
export async function runHook(session, name, input, fallback = null) {
  const { spec } = session;
  try {
    return (await spec.pluginHooks?.handlers?.[name]?.({ sessionId: spec.sessionId, timestamp: new Date(), workingDirectory: spec.folder, ...input }, { sessionId: spec.sessionId })) ?? null;
  } catch {
    return fallback;
  }
}

/** True when a plugin hook must see every tool call before it runs. */
export function hasPreToolHook(spec) {
  return typeof spec?.pluginHooks?.handlers?.onPreToolUse === "function";
}

/**
 * The pre-tool hook's answer for one call: { deny, reason } or { input } (the arguments to run with).
 * A hook that fails denies, as on Standard.
 */
export async function preToolUse(session, toolName, args) {
  if (!hasPreToolHook(session.spec)) return { input: args };
  const original = structuredClone(args ?? {});
  const out = await runHook(session, "onPreToolUse", { toolCallId: "", toolName, toolArgs: structuredClone(original) }, { permissionDecision: "deny", permissionDecisionReason: "A plugin's hook failed." });
  if (out?.permissionDecision === "deny") return { deny: true, reason: out.permissionDecisionReason || "A plugin's hook didn't allow this." };
  return { input: object(out?.modifiedArgs) ? structuredClone(out.modifiedArgs) : original, ask: out?.permissionDecision === "ask", reason: out?.permissionDecisionReason };
}

/** The post-tool hook and secret scrubbing for one result's text. */
export async function postToolUse(session, toolName, args, text, isError) {
  let next = scrubText(session, text);
  const out = await runHook(session, isError ? "onPostToolUseFailure" : "onPostToolUse", { toolCallId: "", toolName, toolArgs: args, ...(isError ? { error: next } : { toolResult: { textResultForLlm: next, resultType: "success" } }) });
  if (!isError && typeof out?.modifiedResult === "string") next = out.modifiedResult;
  else if (!isError && typeof out?.modifiedResult?.textResultForLlm === "string") next = out.modifiedResult.textResultForLlm;
  if (context(out)) next += `\n\nTool ${JSON.stringify(toolName)} ${isError ? "failed" : "succeeded"}. Additional guidance from ${isError ? "postToolUseFailure" : "postToolUse"} hooks:\n${context(out)}`;
  return scrubText(session, next);
}

/** A Botkins tool whose calls go through the pre- and post-tool hooks, and whose results are scrubbed. */
export function hookedTool(session, tool) {
  return {
    ...tool,
    handler: async (args) => {
      const pre = await preToolUse(session, tool.name, args ?? {});
      if (pre.deny) throw new Error(pre.reason);
      if (pre.ask) {
        const answer = await session.spec.handlers?.permission?.({ kind: "hook", toolName: tool.name, title: "Allow " + tool.name + "?", label: tool.name, preview: pre.reason ?? "", detail: "", remember: null, readOnly: false, sandboxEscape: false, managed: false });
        if (answer?.allow !== true) throw new Error("The person didn't allow this.");
      }
      let result;
      try {
        result = await tool.handler(pre.input);
      } catch (error) {
        throw new Error(await postToolUse(session, tool.name, pre.input, error?.message || "The tool failed.", true));
      }
      // The bridge sends the model a result as text (toolbridge.mjs content): this is that text, scrubbed.
      const text = typeof result === "string" ? result : result == null ? "" : JSON.stringify(result);
      return postToolUse(session, tool.name, pre.input, text, false);
    },
  };
}
