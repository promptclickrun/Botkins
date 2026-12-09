// The Botkins harness's Next engine reaches Botkins' tools through a bridge named per session
// (`botkins-<hash>`), so the engine sends tool names such as `botkins-3f9a..._note_add`. A name
// that differs per chat changes the start of every request, and the model's prompt cache misses
// on each new chat. The gateway sends the model one stable name instead (`botkins_note_add`, as on
// the Standard engine) and gives the engine back its own name in the answer, so the engine still
// calls its bridge. The session's bridge name comes in the route: /next/b/<bridge>/<route>.

/** The name every session's bridge tools have toward the model. */
export const STABLE_BRIDGE = "botkins";

/** A session's bridge name, as the engine names it (opencode/index.mjs BRIDGE_PREFIX + 16 hex). */
export const BRIDGE_NAME = /^botkins-[0-9a-f]{16}$/;

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Renames `<from>_` to `<to>_` wherever a tool name can be: every string in the request. */
function renameStrings(value, from, to) {
  const pattern = new RegExp("\\b" + escape(from) + "_", "g");
  const walk = (item) => {
    if (typeof item === "string") return item.includes(from + "_") ? item.replace(pattern, to + "_") : item;
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]));
    return item;
  };
  return walk(value);
}

/** The request as the model gets it: the session's bridge name is the stable one everywhere. */
export function toModelNames(body, bridge) {
  if (!bridge || !BRIDGE_NAME.test(bridge)) return body;
  return renameStrings(body, bridge, STABLE_BRIDGE);
}

/**
 * The answer as the engine gets it: renames the model's stable tool names back to the session's
 * bridge, chunk by chunk. A tool name is a JSON "name" field in every format (a chat tool call,
 * a Responses function call, a Messages tool_use block), so only that field is renamed, never the
 * model's own words. A name can be split across two chunks, so the last few characters wait for
 * the next chunk. Returns { push(chunk), flush() }.
 */
export function engineNamer(bridge) {
  const field = new RegExp('("name"\\s*:\\s*")' + escape(STABLE_BRIDGE) + "_", "g");
  const hold = 40;
  const decoder = new TextDecoder();
  let carry = "";
  const rename = (text) => text.replace(field, "$1" + bridge + "_");
  return {
    push(chunk) {
      const text = carry + (typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }));
      const cut = Math.max(0, text.length - hold);
      carry = text.slice(cut);
      return rename(text.slice(0, cut));
    },
    flush() {
      const text = carry + decoder.decode();
      carry = "";
      return rename(text);
    },
  };
}

/**
 * Makes everything a route writes to `response` go through `engineNamer`. Every gateway route
 * answers through writeHead, write and end (directly or by piping), so this covers them all. The
 * length of a renamed body changes, so a content-length is left for Node to work out.
 */
export function renameAnswer(response, bridge) {
  const namer = engineNamer(bridge);
  const { writeHead, write, end } = response;
  response.writeHead = function (status, ...rest) {
    const headers = rest.find((item) => item && typeof item === "object");
    if (headers) for (const key of Object.keys(headers)) if (key.toLowerCase() === "content-length") delete headers[key];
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

/** Splits /next/b/<bridge>/<route> into { bridge, path }; any other /next path has no bridge. */
export function bridgeRoute(path) {
  const match = /^\/b\/([^/]+)(\/.*)$/.exec(path);
  if (!match) return { bridge: null, path };
  if (!BRIDGE_NAME.test(match[1])) return { bridge: null, path: null };
  return { bridge: match[1], path: match[2] };
}
