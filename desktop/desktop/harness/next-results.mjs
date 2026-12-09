// Tool results of the Botkins harness's Next engine, on their way to the model. The engine runs its
// own tools (read, shell, grep, file changes) and the person's MCP servers itself, and puts their
// results in its next model request. Every such request goes through the gateway, so the gateway
// is where those results get what the Standard engine's Gate gives them: secret scrubbing and the
// plugins' post-tool hooks. Each Next session registers its filter under its bridge name (which
// the request's route carries); a request with tool results and no filter is refused.

/** The text a result gets when its secrets couldn't be checked: never the original. */
export const WITHHELD = "[Tool output withheld because secrets could not be checked.]";

/** Each open Next session's result filter, by its bridge name: async ({ id, text }) -> text. */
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

/** The registry the app's Next engine and gateway share. */
export const resultFilters = new ResultFilters();

/** A request with tool results whose session can't check them. */
export class UncheckedResults extends Error {
  constructor() {
    super("The Botkins harness couldn't check this request's tool results, so it wasn't sent.");
  }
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
 * Runs every tool result of a Next request through its session's filter, in place. Throws
 * UncheckedResults when the request has results and no filter. A filter that fails withholds that
 * result (WITHHELD), never passing the original on.
 */
export async function filterResults(body, api, filter) {
  const found = results(body, api);
  if (!found.length) return 0;
  if (typeof filter !== "function") throw new UncheckedResults();
  for (let i = 0; i < found.length; i++) {
    const result = found[i];
    let text;
    try {
      text = await filter({ id: result.id, text: result.get(), isLast: i === found.length - 1 });
    } catch {
      text = WITHHELD;
    }
    result.set(typeof text === "string" ? text : WITHHELD);
  }
  return found.length;
}
