// Tool results of the Botkins harness, on their way to the model. The engine runs its
// own tools (read, shell, grep, file changes) and the person's MCP servers itself, and puts their
// results in its next model request. Every such request goes through the gateway, so the gateway
// is where those results get what the Botkins legacy harness's Gate gives them: secret scrubbing and the
// plugins' post-tool hooks. Each Botkins session registers its filter under its bridge name (which
// the request's route carries); a request with tool results and no filter is refused.

/** The text a result gets when its secrets couldn't be checked: never the original. */
export const WITHHELD = "[Tool output withheld because secrets could not be checked.]";

/** Each open Botkins session's result filter, by its bridge name: async ({ id, text }) -> text. */
export class ResultFilters {
  constructor() {
    this.byBridge = new Map();
  }
  set(bridge, filter) {
    this.byBridge.set(bridge, filter);
  }
  delete(bridge, filter) {
    if (!filter || this.byBridge.get(bridge) === filter) this.byBridge.delete(bridge);
  }
  get(bridge) {
    return this.byBridge.get(bridge);
  }
}

/** The registry the app's Botkins harness and gateway share. */
export const resultFilters = new ResultFilters();

/** A request with tool results whose session can't check them. */
export class UncheckedResults extends Error {
  constructor() {
    super("The Botkins harness couldn't check this request's tool results, so it wasn't sent.");
  }
}

function parsedArgs(value) {
  if (value && typeof value === "object") return value;
  try {
    const parsed = JSON.parse(String(value ?? ""));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Each tool call the request itself holds, by its id: { name, input }. Read from the request, not
 * from the session's events, so a result is filtered the same way on every request: after a
 * restart, and before the engine's event for the call has arrived.
 */
function calls(body, api) {
  const out = new Map();
  const add = (id, name, input) => {
    if (id && typeof name === "string") out.set(String(id), { name, input: parsedArgs(input) });
  };
  if (api === "messages") {
    for (const message of Array.isArray(body.messages) ? body.messages : []) {
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const part of message.content) if (part?.type === "tool_use") add(part.id, part.name, part.input);
    }
  } else if (api === "responses") {
    for (const item of Array.isArray(body.input) ? body.input : []) if (item?.type === "function_call") add(item.call_id, item.name, item.arguments);
  } else {
    for (const message of Array.isArray(body.messages) ? body.messages : []) {
      if (message?.role !== "assistant") continue;
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) add(call?.id, call?.function?.name, call?.function?.arguments);
    }
  }
  return out;
}

/** Every tool result in a request: [{ id, get(), set(text) }], for the chat, Responses and Messages formats. */
function results(body, api) {
  const out = [];
  const texts = (holder, key, id) => {
    const value = holder[key];
    if (typeof value === "string") out.push({ id, get: () => holder[key], set: (text) => (holder[key] = text) });
    else if (Array.isArray(value)) {
      for (const part of value) {
        if (typeof part?.text === "string") out.push({ id, get: () => part.text, set: (text) => (part.text = text) });
        else if (Array.isArray(part?.content)) texts(part, "content", id);
        else if (typeof part?.content === "string") out.push({ id, get: () => part.content, set: (text) => (part.content = text) });
      }
    }
  };
  if (api === "messages") {
    for (const message of Array.isArray(body.messages) ? body.messages : []) {
      for (const block of Array.isArray(message?.content) ? message.content : []) if (block?.type === "tool_result") texts(block, "content", block.tool_use_id);
    }
  } else if (api === "responses") {
    for (const item of Array.isArray(body.input) ? body.input : []) if (item?.type === "function_call_output") texts(item, "output", item.call_id);
  } else {
    for (const message of Array.isArray(body.messages) ? body.messages : []) if (message?.role === "tool") texts(message, "content", message.tool_call_id);
  }
  return out;
}

/**
 * Runs every tool result of a Botkins request through its session's filter, in place, with the call
 * the request holds for it ({ name, input }, or undefined). Throws UncheckedResults when the request
 * has results and no filter. A filter that fails withholds that result (WITHHELD), never passing the
 * original on.
 */
export async function filterResults(body, api, filter) {
  const found = results(body, api);
  if (!found.length) return 0;
  if (typeof filter !== "function") throw new UncheckedResults();
  const held = calls(body, api);
  for (let i = 0; i < found.length; i++) {
    const result = found[i];
    let text;
    try {
      text = await filter({ id: result.id, text: result.get(), isLast: i === found.length - 1, call: held.get(String(result.id ?? "")) });
    } catch {
      text = WITHHELD;
    }
    result.set(typeof text === "string" ? text : WITHHELD);
  }
  return found.length;
}
