import { displayValue } from "../../display.mjs";
import { scrubDetails } from "./gate.mjs";
import { usageData } from "../provider.mjs";

/** Extracts the text shown for a message or a tool result. */
function textOf(parts) {
  return (parts ?? []).map(part => part.text ?? (part.type === "image" ? "[image]" : "")).filter(Boolean).join("\n");
}

/** Keeps one row per call and updates its label when the arguments arrive. */
function toolRow(session, id, toolName, args) {
  const turn = session.turn;
  turn.thinking = null;
  turn.gap = true;
  const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
  const name = match?.[2] ?? toolName;
  const server = session.aliases?.get(match?.[1]) ?? match?.[1];
  const key = args && Object.keys(args).length ? JSON.stringify(args) : "";
  const previous = turn.rows.get(id);
  if (previous && previous.name === name && (!key || previous.key === key)) return;
  turn.rows.set(id, { name, key });
  session.emit("tool.execution_start", { toolCallId: id, toolName: name, arguments: args ?? {}, ...(server && { mcpServerName: server, mcpToolName: name }) });
}

/** Ends the rows of calls that were stopped before they produced a result. */
export function stopRows(session) {
  for (const id of session.turn.rows.keys()) session.emit("tool.execution_complete", { toolCallId: id, success: false, stopped: true, error: { message: "Stopped" } });
  session.turn.rows.clear();
}

/** Translates a Pi session event into the events the workspace consumes. */
export function sessionEvent(session, event) {
  const turn = session.turn;
  if (event.type === "compaction_end") session.emit("session.compaction_complete", {});
  if (!turn) return;
  if (event.type === "message_update") {
    const update = event.assistantMessageEvent;
    if (update.delta && ["text_delta", "thinking_delta"].includes(update.type)) turn.firstTokenMs ??= Date.now() - turn.startedAt;
    if (update.type === "text_delta" && update.delta) {
      const deltaContent = (turn.gap && turn.text ? "\n\n" : "") + update.delta;
      turn.gap = false;
      turn.text += deltaContent;
      session.emit("assistant.message_delta", { deltaContent });
    } else if (update.type === "thinking_delta" && update.delta) {
      turn.thinking ??= "thought-" + Date.now();
      session.emit("assistant.reasoning_delta", { reasoningId: turn.thinking, deltaContent: update.delta });
    } else if (update.type === "toolcall_start") {
      const call = update.partial?.content?.[update.contentIndex];
      if (update.id || call?.id) toolRow(session, update.id ?? call.id, update.toolName ?? call?.name);
    } else if (update.type === "toolcall_end") toolRow(session, update.toolCall.id, update.toolCall.name, update.toolCall.arguments);
  } else if (event.type === "message_end" && event.message.role === "assistant") {
    const { content, stopReason, errorMessage, usage } = event.message;
    if (!turn.text && textOf(content)) session.emit("assistant.message_delta", { deltaContent: turn.text = textOf(content) });
    const error = session.scrubText(errorMessage);
    Object.assign(turn, { stopReason, error, thinking: null });
    if (stopReason === "error" && !session.stopRequested) turn.pending.push(session.gate.errorOccurred(error));
    if (usage) {
      session.emit("assistant.usage", usageData({ input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, model: session.model.model,
        ...(!turn.reportedUsage && turn.firstTokenMs != null && { firstTokenMs: turn.firstTokenMs }) }));
      turn.reportedUsage = true;
      const tokenLimit = session.agentSession.model?.contextWindow;
      const currentTokens = usage.contextTokens ?? usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
      if (tokenLimit && currentTokens) session.emit("session.usage_info", { currentTokens, tokenLimit });
    }
  } else if (event.type === "tool_execution_start") toolRow(session, event.toolCallId, event.toolName, event.args);
  else if (event.type === "tool_execution_update" || event.type === "tool_execution_end") {
    const result = event.result ?? event.partialResult;
    const output = session.scrubText(textOf(result?.content) || (result?.details ? displayValue(scrubDetails(session, result.details), 12000) : ""));
    if (event.type === "tool_execution_update") session.emit("tool.execution_partial_result", { toolCallId: event.toolCallId, partialOutput: output });
    else {
      turn.rows.delete(event.toolCallId);
      session.emit("tool.execution_complete", { toolCallId: event.toolCallId, success: !event.isError, ...(output && { result: { content: output } }), ...(event.isError && { error: { message: output || "Failed" } }) });
    }
  } else if (event.type === "turn_end" || event.type === "agent_end") stopRows(session);
}
