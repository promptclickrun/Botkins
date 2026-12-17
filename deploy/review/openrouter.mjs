const API = "https://openrouter.ai/api/v1";
const SSE = "text/event-stream";
const provider = {
  allow_fallbacks: false, require_parameters: true,
  max_price: { prompt: 0, completion: 0, request: 0, image: 0 },
};
// Omitting a plugin leaves its account default in effect.
const plugins = ["web", "file-parser"].map(id => ({ id, enabled: false }));

function unavailable() {
  return Response.json({ error: {
    type: "server_error", code: "review_unavailable", message: "Review chat is temporarily unavailable. Try again later.",
  } }, { status: 503 });
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} pricing */
function zeroPrice(pricing) {
  if (!record(pricing) || !Object.hasOwn(pricing, "prompt") || !Object.hasOwn(pricing, "completion")) return false;
  // Prices are decimal strings. Coercion accepts blanks, null and tiny nonzero amounts.
  return Object.entries(pricing).every(([key, value]) => {
    if (key === "discount") return value === 0;
    return typeof value === "string" && /^0(?:\.0+)?$/.test(value);
  });
}

/** @param {unknown} data @returns {string[]} */
function freeModels(data) {
  const seen = new Set(), models = new Set();
  if (!Array.isArray(data)) return [];
  for (const item of data) {
    const id = item?.id;
    if (typeof id !== "string" || !/^[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*:free$/.test(id)) continue;
    if (seen.has(id)) {
      models.delete(id);
      continue;
    }
    seen.add(id);
    const { supported_parameters, pricing } = item;
    if (Array.isArray(supported_parameters) && supported_parameters.includes("tools") && zeroPrice(pricing)) models.add(id);
  }
  return [...models];
}

/** @param {unknown} tool */
function localFunction(tool) {
  return record(tool) && tool.type === "function" && record(tool.function)
    && typeof tool.function.name === "string" && /^[\w-]+$/.test(tool.function.name);
}

/** @param {unknown} body */
function chatInput(body) {
  if (!record(body) || !Array.isArray(body.messages) || !body.messages.length) return null;
  const { tools, tool_choice } = body;
  if (tools !== undefined && (!Array.isArray(tools) || !tools.every(localFunction))) return null;
  if (tool_choice !== undefined && tool_choice !== "auto" && tool_choice !== "none" && tool_choice !== "required" && !localFunction(tool_choice)) return null;

  const messages = [];
  for (const message of body.messages) {
    if (!["system", "developer", "user", "assistant", "tool"].includes(message?.role)) return null;
    const { role, name, tool_calls, tool_call_id } = message;
    if (role === "tool" && (typeof tool_call_id !== "string" || !tool_call_id)) return null;
    if (tool_calls !== undefined && (role !== "assistant" || !Array.isArray(tool_calls) || !tool_calls.every(localFunction))) return null;
    let content = message.content;
    if (Array.isArray(content)) {
      if (!content.every(part => part?.type === "text" && typeof part.text === "string")) return null;
      content = content.map(part => ({ type: "text", text: part.text }));
    } else if (typeof content !== "string" && !(content == null && tool_calls?.length)) return null;
    messages.push({ role, name, content, tool_calls, tool_call_id });
  }
  return structuredClone({ messages, tools, tool_choice });
}

/**
 * @param {{ apiKey: string, fetch?: typeof fetch, requestBudget?: number }} options
 */
export function createReviewChat({ apiKey, requestBudget = 40, fetch: send = globalThis.fetch }) {
  if (typeof apiKey !== "string" || !apiKey.trim()) throw new TypeError("Review chat needs an apiKey.");
  if (!Number.isSafeInteger(requestBudget) || requestBudget < 0) throw new RangeError("requestBudget must be a nonnegative integer.");

  let day = -1, used = 0;
  // Free routes that refused a well-formed request (HTTP 400), such as tool-only models. Skipped for this process.
  const refused = new Set();
  function hasBudget() {
    const today = Math.floor(Date.now() / 86_400_000);
    if (today > day) {
      day = today;
      used = 0;
    }
    return used < requestBudget;
  }

  /** @param {unknown} request Parsed Chat Completions JSON. @param {{signal?: AbortSignal}} [options] */
  return async function chat(request, { signal } = {}) {
    signal?.throwIfAborted();
    if (!hasBudget()) return unavailable();
    const input = chatInput(request);
    if (!input) {
      return Response.json({ error: { type: "invalid_request_error", message: "Review chat accepts text messages and function tools only." } }, { status: 400 });
    }

    const deadline = AbortSignal.timeout(10_000);
    const discovery = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let catalog;
    try {
      const response = await send(API + "/models", { signal: discovery, redirect: "error", cache: "no-store" });
      if (response.status === 200) catalog = await response.json();
      else await response.body?.cancel();
    } catch {
      signal?.throwIfAborted();
      return unavailable();
    }

    signal?.throwIfAborted();
    for (const model of freeModels(catalog?.data).filter(id => !refused.has(id)).slice(0, 2)) {
      // Reserve synchronously after discovery. Concurrent calls and retries share this counter.
      if (!hasBudget()) break;
      used++;
      const body = JSON.stringify({ model, stream: true, provider, plugins, ...input });
      let answer;
      try {
        answer = await send(API + "/chat/completions", {
          method: "POST", signal, redirect: "error", body,
          headers: { authorization: "Bearer " + apiKey.trim(), "content-type": "application/json", accept: SSE },
        });
      } catch {
        signal?.throwIfAborted();
        continue;
      }
      const type = answer.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
      if (answer.status === 200 && type === SSE && answer.body) {
        return new Response(answer.body, { headers: { "content-type": SSE, "cache-control": "no-store" } });
      }
      try {
        await answer.body?.cancel();
      } catch {
        signal?.throwIfAborted();
        return unavailable();
      }
      signal?.throwIfAborted();
      // The input was validated above, so a 400 is this route refusing it: try another route, skip this one later.
      if (answer.status === 400) refused.add(model);
      else if (![404, 408, 429].includes(answer.status) && answer.status < 500) break;
    }
    return unavailable();
  };
}
