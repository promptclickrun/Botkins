import { EventEmitter } from "node:events";
import { load, run, write } from "../lib.mjs";

const { trackGeneration } = await load("harness/botkins-sessions.mjs");

// Which frames of an answer end the response's openness to steering.
const events = [
  undefined, null, 0, "", {}, { type: "content_block_delta" }, { type: "message_start" }, { type: "error" }, { type: "message_stop" }, { type: "message_delta" }, { type: "response.completed" }, { type: "response.incomplete" }, { type: "response.failed" },
  { type: "response.created" }, { type: "response.output_text.delta" }, { type: "response.function_call_arguments.delta" }, { type: "tool_call" }, { type: "recall" }, { type: "CALL" }, { type: "calls" },
  { error: { message: "x" } }, { error: "x" }, { error: null }, { error: 0 }, { error: "" }, { error: {} },
  { content_block: { type: "tool_use" } }, { content_block: { type: "server_tool_use" } }, { content_block: { type: "text" } }, { content_block: { type: "thinking" } }, { content_block: {} }, { content_block: null }, { content_block: { type: "mcp_tool_result" } },
  { item: { type: "function_call" } }, { item: { type: "custom_tool_call" } }, { item: { type: "message" } }, { item: { type: "reasoning" } }, { item: {} }, { item: null },
  { choices: [] }, { choices: [{}] }, { choices: [{ delta: { content: "x" } }] }, { choices: [{ finish_reason: "stop" }] }, { choices: [{ finish_reason: null }] }, { choices: [{ finish_reason: "" }] }, { choices: [{ delta: { tool_calls: [] } }] },
  { choices: [{ delta: { tool_calls: null } }] }, { choices: [{ delta: { function_call: { name: "x" } } }] }, { choices: [{ delta: { function_call: null } }] }, { choices: [null, { finish_reason: "length" }] }, { choices: [null] }, { choices: "x" }, { choices: {} },
  { choices: [{ delta: { role: "assistant" } }, { delta: { content: "" } }] }, { type: "message_stop", choices: [] },
];
const frames = events.map((event) => {
  const session = {};
  const response = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, cork() {}, uncork() {}, end() {} });
  const observe = trackGeneration(session, response);
  const outcome = run(() => observe(event));
  return { event: event === undefined ? { undefined: true } : event, steerable: session.generation !== undefined, ...(outcome.error ? { error: outcome.error } : {}) };
});
write("sessions-frames", frames);
