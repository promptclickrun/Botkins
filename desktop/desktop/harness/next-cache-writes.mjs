// The 1-hour and 5-minute parts of an Anthropic Messages answer's cache writes, for the Botkins
// harness's Next engine. The engine keeps only the total (tokens.cache.write), so the gateway reads
// Anthropic's own split (usage.cache_creation) from the answer as it passes, from a JSON body or
// from an event stream (message_start, then message_delta), and reports it to the owning session.
// The answer itself is never held or changed: the tap reads a copy of each chunk.

const MAX_JSON = 16 * 1024 * 1024;

const count = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

/** Keep-alives have no engine step event. Read only counts from the gateway's already parsed answer. */
export function warmingUsage(api) {
  let complete = false;
  let failed = false;
  let readTokens = 0, writeTokens = 0, write1hTokens = 0, inputTokens = 0;
  return {
    observe(data) {
      if (!data || typeof data !== "object") return;
      if (data.error || data.type === "error" || data.type === "response.failed" || data.type === "response.incomplete") failed = true;
      if (api === "messages") {
        if (data.type === "message_stop" || (data.type === "message" && data.stop_reason)) complete = true;
        const usage = data.message?.usage ?? data.usage;
        if (!usage) return;
        readTokens = count(usage.cache_read_input_tokens ?? readTokens);
        inputTokens = count(usage.input_tokens ?? inputTokens);
        write1hTokens = count(usage.cache_creation?.ephemeral_1h_input_tokens ?? write1hTokens);
        writeTokens = Math.max(count(usage.cache_creation_input_tokens ?? writeTokens), write1hTokens + count(usage.cache_creation?.ephemeral_5m_input_tokens));
      } else {
        if (api === "responses") complete ||= data.type === "response.completed" || data.status === "completed";
        else complete ||= data.choices?.[0]?.finish_reason === "stop";
        const usage = data.response?.usage ?? data.usage;
        if (!usage) return;
        readTokens = count(usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens);
        inputTokens = Math.max(0, count(usage.input_tokens ?? usage.prompt_tokens) - readTokens);
      }
    },
    result() {
      return complete && !failed && (readTokens || writeTokens) ? { readTokens, writeTokens, write1hTokens, inputTokens } : null;
    },
  };
}

/** Reads an answer's chunks; calls report({ cacheWrite1h, cacheWrite5m }) once, when Anthropic said the split. */
export function cacheWriteReader(report) {
  const decoder = new TextDecoder();
  let stream = null;
  let buffer = "";
  let split = null;
  let done = false;
  let overflow = false;
  const take = (usage) => {
    const creation = usage?.cache_creation;
    if (!creation || typeof creation !== "object") return;
    const hour = creation.ephemeral_1h_input_tokens;
    const minutes = creation.ephemeral_5m_input_tokens;
    if (!Number.isFinite(hour) && !Number.isFinite(minutes)) return;
    split = { cacheWrite1h: count(hour), cacheWrite5m: count(minutes) };
  };
  const send = () => {
    if (done || !split) return;
    done = true;
    try {
      report(split);
    } catch {}
  };
  const onEvent = (block) => {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) return;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (event?.type === "message_start") take(event.message?.usage);
    else if (event?.type === "message_delta") {
      // The last usage of the message: reported now, before the engine reads this event.
      take(event.usage);
      send();
    }
  };
  return {
    type(contentType) {
      if (contentType !== undefined) stream = /event-stream/i.test(String(contentType));
    },
    push(chunk) {
      if (done || overflow) return;
      buffer += typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? decoder.decode(chunk, { stream: true }) : "";
      stream ??= /^\s*(event|data):/.test(buffer);
      if (!stream) {
        if (buffer.length > MAX_JSON) overflow = true;
        return;
      }
      for (let at = buffer.search(/\r?\n\r?\n/); at >= 0; at = buffer.search(/\r?\n\r?\n/)) {
        const end = buffer.slice(at).match(/^\r?\n\r?\n/)[0].length;
        onEvent(buffer.slice(0, at));
        buffer = buffer.slice(at + end);
      }
    },
    end() {
      if (done) return;
      if (!overflow) {
        buffer += decoder.decode();
        if (stream) {
          if (buffer.trim()) onEvent(buffer);
        } else {
          try {
            take(JSON.parse(buffer)?.usage);
          } catch {}
        }
      }
      buffer = "";
      send();
    },
  };
}

/**
 * Reads the cache-write split of what a route writes to `response` (writeHead, write and end, as
 * every gateway route answers), passing every chunk on as it came, at once.
 */
export function tapCacheWrites(response, report) {
  const reader = cacheWriteReader(report);
  const safe = (fn) => {
    try {
      fn();
    } catch {}
  };
  const { writeHead, write, end } = response;
  response.writeHead = function (status, ...rest) {
    const headers = rest.find((item) => item && typeof item === "object" && !Array.isArray(item));
    safe(() => reader.type(headers ? Object.entries(headers).find(([key]) => key.toLowerCase() === "content-type")?.[1] : undefined));
    return writeHead.call(this, status, ...rest);
  };
  response.write = function (chunk, ...rest) {
    safe(() => reader.push(chunk));
    return write.call(this, chunk, ...rest);
  };
  response.end = function (chunk, ...rest) {
    safe(() => {
      if (chunk !== undefined && chunk !== null && typeof chunk !== "function") reader.push(chunk);
      reader.end();
    });
    return end.call(this, chunk, ...rest);
  };
  return response;
}
