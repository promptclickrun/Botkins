// Plugin hooks, per-call cancellation and secret scrubbing for the Botkins harness,
// matching the Botkins legacy harness's Gate (providers/botkins/gate.mjs). On Botkins, Botkins' own tools
// run in this process on the tool bridge, so their calls are wrapped here; the engine's own tools
// (shell, file changes, MCP servers) ask permission first, and the pre-tool hook runs on that ask.
import { isDeepStrictEqual } from "node:util";
import { scrubText } from "../gate.mjs";
import { errorText, EXTRA_USAGE } from "../../shared/runtime.mjs";
import { describeRequest } from "../../copilot/permissions.mjs";
import { displayValue } from "../../../display.mjs";
import { WidgetProof, WidgetProofError } from "../../widget-proof.mjs";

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

/** Runs onSessionStart once per session (matching Gate.sessionStart). */
export async function sessionStartHook(session, prompt) {
  if (session.hookSessionStarted) return "";
  session.hookSessionStarted = true;
  return context(await runHook(session, "onSessionStart", { source: session.resumed ? "resume" : "new", initialPrompt: prompt }));
}

/** Runs onUserPromptSubmitted (matching Gate.prompt). */
export async function userPromptHook(session, prompt) {
  const out = await runHook(session, "onUserPromptSubmitted", { prompt });
  if (out?.decision === "block") return { block: true };
  const text = typeof out?.modifiedPrompt === "string" ? out.modifiedPrompt : prompt;
  return { prompt: text + (context(out) ? `\n\n<system_reminder>\n${context(out)}\n</system_reminder>` : "") };
}

/** Runs onErrorOccurred and formats the display error (matching Gate.errorOccurred). */
export async function errorOccurredHook(session, message) {
  const error = scrubText(session, errorText(message)) || "The model request failed.";
  await runHook(session, "onErrorOccurred", { error, errorContext: "model_call", recoverable: true });
  return /out of extra usage/i.test(error) ? error + EXTRA_USAGE : error;
}

/** Runs onSessionEnd once when a started session is disposed (matching Gate.sessionEnd). */
export async function sessionEndHook(session, reason = "user_exit") {
  if (!session.hookSessionStarted || session.hookSessionEnded) return;
  session.hookSessionEnded = true;
  await runHook(session, "onSessionEnd", { reason });
}

/** Runs onAgentStop (up to 9 rounds, matching Gate.agentStop). Returns continuation prompt or null. */
export async function agentStopHook(session) {
  const turn = session.turn;
  if (!turn || session.stopRequested || session.closed || turn.stopReason === "interrupted" || turn.stopReason === "error") return null;
  const round = turn.stopRound ?? 0;
  if (round > 8) return null;
  turn.stopRound = round + 1;
  const out = await runHook(session, "onAgentStop", { stopReason: "end_turn", stopHookActive: round > 0 });
  if (!session.turn || session.turn !== turn || session.stopRequested || session.closed) return null;
  return out?.decision === "block" ? ((typeof out.reason === "string" && out.reason.trim()) || "Continue.") : null;
}

/**
 * The pre-tool hook's answer for one call: { deny, reason } or { input } (the arguments to run with).
 * A hook that fails denies, as on Botkins legacy.
 */
export async function preToolUse(session, toolName, args, toolCallId = "") {
  if (!hasPreToolHook(session.spec)) return { input: args };
  const original = structuredClone(args ?? {});
  const out = await runHook(session, "onPreToolUse", { toolCallId: toolCallId || "", toolName, toolArgs: structuredClone(original) }, { permissionDecision: "deny", permissionDecisionReason: "A plugin's hook failed." });
  if (out?.permissionDecision === "deny") return { deny: true, reason: out.permissionDecisionReason || "A plugin's hook didn't allow this." };
  return { input: object(out?.modifiedArgs) ? structuredClone(out.modifiedArgs) : original, ask: out?.permissionDecision === "ask", reason: out?.permissionDecisionReason };
}

/**
 * The card for a plugin hook's "ask", as the Botkins legacy harness's Gate makes it: the plugin's words
 * on the card, and never remembered, so an earlier "Always allow" doesn't answer it.
 * `name` is the tool's own name, `hookName` the one hooks see ("server-tool" for an MCP tool).
 */
export function hookAskCard(name, input, reason, hookName = name) {
  const request = describeRequest({ kind: "hook", toolName: name, toolArgs: input, hookMessage: reason });
  return Object.assign(request, { detail: displayValue({ toolName: hookName, input }, Infinity), managed: false, sandboxEscape: false, remember: null });
}

/** The post-tool hook and secret scrubbing for one result's text. */
export async function postToolUse(session, toolName, args, text, isError, toolCallId = "") {
  let next = scrubText(session, text);
  const out = await runHook(session, isError ? "onPostToolUseFailure" : "onPostToolUse", { toolCallId: toolCallId || "", toolName, toolArgs: args, ...(isError ? { error: next } : { toolResult: { textResultForLlm: next, resultType: "success" } }) });
  if (!isError && typeof out?.modifiedResult === "string") next = out.modifiedResult;
  else if (!isError && typeof out?.modifiedResult?.textResultForLlm === "string") next = out.modifiedResult.textResultForLlm;
  if (context(out)) next += `\n\nTool ${JSON.stringify(toolName)} ${isError ? "failed" : "succeeded"}. Additional guidance from ${isError ? "postToolUseFailure" : "postToolUse"} hooks:\n${context(out)}`;
  return scrubText(session, next);
}

/** Finds an open bridge tool call matching `toolName` (and ideally `args`) from session.calls. */
function matchCallId(session, toolName, args) {
  const claimed = new Set([...(session.activeBridgeCalls ?? [])].map((entry) => entry.toolCallId).filter(Boolean));
  let fallback = null;
  for (const [id, call] of session.calls ?? []) {
    if (claimed.has(id) || session.tools?.get(id)?.done) continue;
    const [name] = session.toolName ? session.toolName(call.name) : [call.name];
    if (name !== toolName) continue;
    if (isDeepStrictEqual(call.input ?? {}, args ?? {})) return id;
    fallback = id;
  }
  return fallback;
}

/** Cancels one running Botkins bridge tool call so only that call fails and the turn continues. */
export function cancelBridgeTool(session, id, reason) {
  const active = session.activeBridgeCalls;
  if (!active?.size) return false;
  let target = [...active].find((entry) => entry.toolCallId === id);
  if (!target) {
    const rawName = session.calls?.get(id)?.name ?? session.tools?.get(id)?.name;
    if (rawName) {
      const [name] = session.toolName ? session.toolName(rawName) : [rawName];
      target = [...active].find((entry) => entry.toolName === name);
    }
  }
  if (!target) return false;
  active.delete(target);
  const err = new Error(reason);
  target.cancelled.reject(err);
  target.controller.abort(err);
  return true;
}

/** Aborts all currently running Botkins bridge tool calls (on Stop or session close). */
export function abortBridgeTools(session, reason = "Stopped by the user.") {
  const active = session.activeBridgeCalls;
  if (!active?.size) return;
  const err = new Error(reason);
  for (const entry of [...active]) {
    active.delete(entry);
    entry.cancelled.reject(err);
    entry.controller.abort(err);
  }
}

/** A Botkins tool whose calls go through pre/post hooks, per-call cancellation, and secret scrubbing. */
export function hookedTool(session, tool) {
  return {
    ...tool,
    handler: async (args, { toolCallId, signal } = {}) => {
      // Registered before the first wait, so Stop (abortBridgeTools) reaches a call still in its
      // hook or approval, and a second call of the same tool can't take this call's id.
      const turn = session.turn;
      const active = (session.activeBridgeCalls ??= new Set());
      const entry = {
        toolCallId: toolCallId ?? matchCallId(session, tool.name, args ?? {}),
        toolName: tool.name,
        input: args ?? {},
        controller: new AbortController(),
        cancelled: Promise.withResolvers(),
      };
      // Avoid unhandled rejection if cancel happens right as handler resolves.
      entry.cancelled.promise.catch(() => {});
      // Nested Code Mode calls also end when their program stops or leaves a promise behind.
      const abort = () => {
        entry.controller.abort(signal.reason);
        entry.cancelled.reject(signal.reason);
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      active.add(entry);
      // As the Botkins legacy harness's Gate rechecks `admitted()` after each wait.
      const admit = () => {
        if (entry.controller.signal.aborted) throw entry.controller.signal.reason;
        if (session.turn !== turn || session.stopRequested || session.closed) throw new Error("Stopped by the user.");
      };
      const wait = (promise) => Promise.race([promise, entry.cancelled.promise]);
      try {
        admit();
        const pre = await wait(preToolUse(session, tool.name, args ?? {}, entry.toolCallId ?? ""));
        admit();
        if (pre.deny) throw new Error(pre.reason);
        entry.input = pre.input;
        if (pre.ask) {
          const answer = await wait(session.spec.handlers?.permission?.(hookAskCard(tool.name, pre.input, pre.reason)));
          admit();
          if (answer?.allow !== true) throw new Error("The person didn't allow this.");
        }
        entry.toolCallId ||= matchCallId(session, tool.name, args ?? {});
        const resolvedId = entry.toolCallId ?? "";
        admit();
        const extra = { ...(resolvedId && { toolCallId: resolvedId }), signal: entry.controller.signal };
        let result;
        try {
          result = await Promise.race([tool.handler(pre.input, extra), entry.cancelled.promise]);
        } catch (error) {
          const message = await postToolUse(session, tool.name, pre.input, error?.message || "The tool failed.", true, resolvedId);
          if (error instanceof WidgetProofError && session.takesImages?.() !== false) throw error.withText(message);
          throw new Error(message);
        }
        // Keep image bytes out of text hooks and scrubbing. An image-incapable
        // session does not get the receipt needed to display an unseen draft.
        if (result instanceof WidgetProof) {
          if (session.takesImages?.() === false) throw new Error("A custom widget needs a model that can inspect its preview images.");
          return result.withText(await postToolUse(session, tool.name, pre.input, result.text, false, resolvedId));
        }
        // The bridge sends ordinary results as text (toolbridge.mjs content).
        const text = typeof result === "string" ? result : result == null ? "" : JSON.stringify(result);
        return postToolUse(session, tool.name, pre.input, text, false, resolvedId);
      } finally {
        signal?.removeEventListener("abort", abort);
        active.delete(entry);
        if (turn?.cancellingSteers) await turn.cancellingSteers;
      }
    },
  };
}
