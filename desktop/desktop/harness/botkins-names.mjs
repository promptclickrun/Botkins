// The Botkins harness reaches Botkins' tools through a bridge named per session
// (`botkins-<hash>`), so the engine sends tool names such as `botkins-3f9a..._note_add`. A name
// that differs per chat changes the start of every request, and the model's prompt cache misses
// on each new chat. The gateway sends the model one stable name instead (`botkins_note_add`, as on
// the Botkins legacy harness) and gives the engine back its own name in the answer, so the engine still
// calls its bridge. The session's bridge name comes in the route: /botkins/b/<bridge>/<route>.

/** The name every session's bridge tools have toward the model. */
export const STABLE_BRIDGE = "botkins";

/** A session's bridge name, as the engine names it (opencode/index.mjs BRIDGE_PREFIX + 16 hex). */
export const BRIDGE_NAME = /^botkins-[0-9a-f]{16}$/;

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Renames `<from>_` to `<to>_` wherever a tool name can be: every string in the request. */
function renameStrings(value, from, to, codeMode) {
  const pattern = new RegExp("\\b" + escape(from) + "_", "g");
  const walk = (item) => {
    if (typeof item === "string") return item.includes(from + "_") ? item.replace(pattern, to + "_") : item;
    if (!item || typeof item !== "object") return item;
    // Most of the conversation and tool schemas are identical from the
    // engine to the model. Only copy the paths leading to a renamed string.
    let copy;
    for (const key of Object.keys(item)) {
      const renamed = codeMode && key === "name" && item[key] === from + "_execute" ? "execute" : walk(item[key]);
      if (renamed === item[key]) continue;
      copy ??= Array.isArray(item) ? item.slice() : { ...item };
      copy[key] = renamed;
    }
    return copy ?? item;
  };
  return walk(value);
}

/** The request as the model gets it: the session's bridge name is the stable one everywhere. */
export function toModelNames(body, bridge, codeMode = false) {
  if (!bridge || !BRIDGE_NAME.test(bridge)) return body;
  return renameStrings(body, bridge, STABLE_BRIDGE, codeMode);
}

/**
 * The answer as the engine gets it, with the model's stable tool names given back as the session's
 * bridge names. The rewrite reads the protocol, never raw bytes:
 *   - An event stream is cut into whole events (a blank line ends one), however the network
 *     splits it; each event's JSON is parsed and only tool-name fields are renamed.
 *   - A chat completion's tool name can come in pieces over several deltas. The engine takes a
 *     tool's name from the first delta that has one, so the pieces are held and the whole name
 *     (renamed) goes out in the first of them; the other deltas go out as they were, without a name.
 *   - Any other answer (a JSON body, an error) is read whole and renamed the same way.
 * Model text is never touched: only a `name` that belongs to a tool call, a tool_use block or a
 * function call is. Returns { push(chunk) -> text, flush() -> text, type(contentType) }.
 */
export function engineNamer(bridge, codeMode = false, observe) {
  const rename = (name) => codeMode && name === "execute" ? bridge + "_execute" : (typeof name === "string" && name.startsWith(STABLE_BRIDGE + "_") ? bridge + "_" + name.slice(STABLE_BRIDGE.length + 1) : name);
  const decoder = new TextDecoder();
  let stream = null;
  let buffer = "";
  // Chat deltas held until a tool call's name is whole: { events: [{ lines, data }], calls: Map(key -> { first, name }) }.
  let held = null;

  /** Renames the tool names of one JSON message (any of the three APIs, whole or streamed). */
  const renameMessage = (data) => {
    for (const choice of Array.isArray(data?.choices) ? data.choices : []) {
      for (const call of choice?.message?.tool_calls ?? []) if (call?.function) call.function.name = rename(call.function.name);
    }
    if (data?.content_block?.type === "tool_use" || data?.content_block?.type === "server_tool_use") data.content_block.name = rename(data.content_block.name);
    for (const block of Array.isArray(data?.content) ? data.content : []) if (block?.type === "tool_use") block.name = rename(block.name);
    if (data?.item?.type === "function_call") data.item.name = rename(data.item.name);
    for (const list of [data?.output, data?.response?.output]) for (const item of Array.isArray(list) ? list : []) if (item?.type === "function_call") item.name = rename(item.name);
    if (typeof data?.type === "string" && data.type.startsWith("response.function_call") && typeof data.name === "string") data.name = rename(data.name);
    return data;
  };
  const serialize = (event) => event.lines.map((line) => (line === DATA ? "data: " + JSON.stringify(event.data) : line)).join("\n") + "\n\n";
  const DATA = Symbol("data");

  /** Gives out the held chat deltas: each held tool call's whole name, renamed, in its first delta. */
  const release = () => {
    if (!held) return "";
    for (const { first, name } of held.calls.values()) first.name = rename(name);
    const out = held.events.map((item) => (item.raw !== undefined ? item.raw + "\n\n" : serialize(item))).join("");
    held = null;
    return out;
  };
  const allComplete = () => held && [...held.calls.values()].every((call) => call.done);

  /** One whole event of a stream. */
  const onEvent = (text) => {
    const lines = text.split(/\r?\n/);
    const dataLines = lines.filter((line) => line.startsWith("data:"));
    // Comment/heartbeat SSE events (no data lines) must not flush split tool names prematurely.
    if (dataLines.length === 0) {
      if (held) {
        held.events.push({ raw: text });
        return "";
      }
      return text + "\n\n";
    }
    if (dataLines.length !== 1) {
      if (dataLines.length) observe?.(null);
      return release() + text + "\n\n";
    }
    let data;
    try {
      data = JSON.parse(dataLines[0].slice(5).trim());
    } catch {
      // The engine may understand a frame we cannot classify. Do not interrupt past it.
      observe?.(null);
      return release() + text + "\n\n";
    }
    observe?.(data);
    const event = { lines: lines.map((line) => (line === dataLines[0] ? DATA : line)), data };
    // Chat deltas that carry tool-call updates: track per-call name completeness so interleaved
    // parallel tool calls (or argument deltas for call B while call A's name is still arriving)
    // never release call A's name mid-word.
    const pieces = [];
    const argKeys = [];
    for (const [c, choice] of (Array.isArray(data?.choices) ? data.choices : []).entries()) {
      const delta = choice?.delta;
      for (const call of delta?.tool_calls ?? []) {
        const key = (choice.index ?? c) + ":" + (call.index ?? 0);
        if (typeof call?.function?.name === "string" && call.function.name.length > 0) pieces.push([key, call]);
        if (typeof call?.function?.arguments === "string" && call.function.arguments.length > 0) argKeys.push(key);
      }
    }
    const finishing = (data?.choices ?? []).some((choice) => choice?.finish_reason);
    if (pieces.length) {
      held ??= { events: [], calls: new Map() };
      for (const [key, call] of pieces) {
        const known = held.calls.get(key);
        // A delta with a new call id starts a new call at this index.
        if (!known || (call.id && known.id && call.id !== known.id)) {
          if (known) {
            known.first.name = rename(known.name);
            known.done = true;
          }
          held.calls.set(key, { first: call.function, name: call.function.name, id: call.id, done: false });
        } else {
          known.name += call.function.name;
          delete call.function.name;
        }
      }
      for (const key of argKeys) {
        const known = held.calls.get(key);
        if (known) known.done = true;
      }
      held.events.push(event);
      return finishing || allComplete() ? release() : "";
    }
    if (held) {
      renameMessage(event.data);
      held.events.push(event);
      for (const key of argKeys) {
        const known = held.calls.get(key);
        if (known) known.done = true;
      }
      // Every event waits, in order, while any call's name may still be partial: text, a usage chunk,
      // an empty choices list or another call's delta never release a name mid-word. The names go
      // out once every call has its arguments, when the stream finishes, or at its end.
      return finishing || allComplete() ? release() : "";
    }
    renameMessage(event.data);
    return serialize(event);
  };

  return {
    /** The answer's content type, given before its body. */
    type(contentType) {
      stream = /event-stream/i.test(String(contentType ?? ""));
    },
    push(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      if (!stream) return "";
      let out = "";
      for (let at = buffer.search(/\r?\n\r?\n/); at >= 0; at = buffer.search(/\r?\n\r?\n/)) {
        const end = buffer.slice(at).match(/^\r?\n\r?\n/)[0].length;
        out += onEvent(buffer.slice(0, at));
        buffer = buffer.slice(at + end);
      }
      return out;
    },
    flush() {
      buffer += decoder.decode();
      const rest = buffer;
      buffer = "";
      if (stream) return (rest.trim() ? onEvent(rest.replace(/\s+$/, "")) : rest) + release();
      try {
        const data = JSON.parse(rest);
        observe?.(data);
        return JSON.stringify(renameMessage(data));
      } catch {
        return rest;
      }
    },
  };
}

/**
 * Makes everything a route writes to `response` go through `engineNamer`. Every gateway route
 * answers through writeHead, write and end (directly or by piping), so this covers them all. The
 * length of a renamed body changes, so a content-length is left for Node to work out.
 */
export function renameAnswer(response, bridge, codeMode = false, observe) {
  const namer = engineNamer(bridge, codeMode, observe);
  const { writeHead, write, end } = response;
  response.writeHead = function (status, ...rest) {
    const headers = rest.find((item) => item && typeof item === "object");
    if (headers) {
      for (const key of Object.keys(headers)) if (key.toLowerCase() === "content-length") delete headers[key];
      namer.type(Object.entries(headers).find(([key]) => key.toLowerCase() === "content-type")?.[1]);
    }
    return writeHead.call(this, status, ...rest);
  };
  response.write = function (chunk, encoding, callback) {
    if (typeof encoding === "function") [callback, encoding] = [encoding, undefined];
    const text = namer.push(typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk);
    return text ? write.call(this, text, callback) : (callback && process.nextTick(callback), true);
  };
  response.end = function (chunk, encoding, callback) {
    if (typeof chunk === "function") [callback, chunk] = [chunk, undefined];
    else if (typeof encoding === "function") [callback, encoding] = [encoding, undefined];
    let text = chunk === undefined || chunk === null ? "" : namer.push(typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk);
    text += namer.flush();
    return text ? end.call(this, text, callback) : end.call(this, callback);
  };
  return response;
}

/** Splits /botkins/b/<bridge>/<route> into { bridge, path }; any other /botkins path has no bridge. */
export function bridgeRoute(path) {
  const match = /^\/b\/([^/]+)(\/.*)$/.exec(path);
  if (!match) return { bridge: null, path };
  if (!BRIDGE_NAME.test(match[1])) return { bridge: null, path: null };
  return { bridge: match[1], path: match[2] };
}
