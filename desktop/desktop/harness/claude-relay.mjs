// Loopback HTTP relay for Claude Code's outbound API requests.
//
// Each Claude Code run points ANTHROPIC_BASE_URL at a per-run path on this server
// (http://127.0.0.1:<port>/r/<runId>). Headers, including Claude Code's own OAuth sign-in, pass
// through untouched, non-/v1/messages requests are proxied verbatim, and SSE responses stream
// through unbuffered. Only POST /v1/messages bodies are stabilized so prompt cache prefixes recur
// across consecutive calls, ported from NousResearch's claude-subscription-directsdk admission.py.
import { randomBytes } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { setRequestPrompt } from "./request-prompt.mjs";
import { requestToolSchema } from "../tool-schema-size.mjs";

export const DEFAULT_UPSTREAM = "https://api.anthropic.com";
export const LOOKBACK = 20;
export const MAX_BREAKPOINTS = 4;

const MAX_BODY = 64 * 1024 * 1024;
const UNCACHEABLE = new Set(["thinking", "redacted_thinking"]);
const PLAIN_TEXT_KEYS = new Set(["type", "text", "cache_control"]);
const DATE_LINE = /^(?:<system-reminder>\n)?Today's date is \d{4}-\d{2}-\d{2}\.(?:\n<\/system-reminder>)?$/;
const TOOL_REF_REMOVED_RE = /^\[Tool references removed\b/i;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

export class QueriedTurnMismatch extends Error {
  constructor(message) {
    super(message);
    this.name = "QueriedTurnMismatch";
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function plain(block) {
  if (!isPlainObject(block)) return block;
  const { cache_control: _cc, ...rest } = block;
  return rest;
}

function isPlainTextBlock(block) {
  if (!isPlainObject(block) || block.type !== "text" || typeof block.text !== "string") return false;
  for (const key of Object.keys(block)) if (!PLAIN_TEXT_KEYS.has(key)) return false;
  return true;
}

function isBareTextBlock(block) {
  if (!isPlainObject(block) || block.type !== "text" || typeof block.text !== "string") return false;
  const keys = Object.keys(block);
  return keys.length === 2 && Object.hasOwn(block, "type") && Object.hasOwn(block, "text");
}

function setDefaultMark(block, mark) {
  if (mark != null && isPlainObject(block) && !Object.hasOwn(block, "cache_control")) block.cache_control = structuredClone(mark);
}

function cmpPos(a, b) {
  return a[0] - b[0] || a[1] - b[1];
}

function decodePayload(payload) {
  const text = Buffer.isBuffer(payload) ? payload.toString("utf8") : payload;
  if (typeof text !== "string") return null;
  if (Buffer.isBuffer(payload) && text.includes("\ufffd")) {
    // Reject invalid UTF-8 byte sequences so unparseable binary payloads forward verbatim.
    if (!Buffer.from(text, "utf8").equals(payload)) return null;
  }
  return JSON.parse(text);
}

// Claude Code can send other requests on the run's route. Only measure the request
// containing the queried frame. Native reminders and cache markers can surround it.
function matchesMainRequest(payload, queried) {
  if (!Array.isArray(payload?.messages)) return false;
  const content = payload.messages.findLast((msg) => msg?.role === "user")?.content;
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(blocks) || !queried?.length) return undefined;
  const matches = (block, wanted) => wanted.type === "tool_result"
    ? block?.type === "tool_result" && block.tool_use_id === wanted.tool_use_id
    : isDeepStrictEqual(plain(block), plain(wanted));
  return blocks.some((_, i) => queried.every((wanted, j) => matches(blocks[i + j], wanted)));
}

function mainRequestSchema(wire, queried) {
  const payload = decodePayload(wire);
  return matchesMainRequest(payload, queried) ? requestToolSchema(payload.tools) : undefined;
}

function encodePayload(body, original) {
  const text = JSON.stringify(body);
  return Buffer.isBuffer(original) ? Buffer.from(text, "utf8") : text;
}

/** Counts every `cache_control` marker in `value`, including nested and top-level markers. */
export function breakpoints(value) {
  let count = 0;
  const pending = [value];
  while (pending.length) {
    const node = pending.pop();
    if (isPlainObject(node)) {
      if (Object.hasOwn(node, "cache_control")) count++;
      for (const [key, child] of Object.entries(node)) if (key !== "cache_control") pending.push(child);
    } else if (Array.isArray(node)) {
      for (const child of node) pending.push(child);
    }
  }
  return count;
}

/**
 * Restores a uniquely anchored tool-result frame without dropping protected content.
 * Strips only appended bare plain-text suffixes (such as Claude Code's account-email reminder
 * attached inside the last tool_result) and retains unambiguously mapped cache markers.
 * Throws QueriedTurnMismatch when a tool-result turn cannot be proved lossless.
 */
export function restoreQueriedTurn(payload, queried) {
  if (!Array.isArray(queried) || !queried.length) return payload;
  const strict = queried.some((block) => isPlainObject(block) && block.type === "tool_result");
  if (!strict) return payload;

  const unmatched = () => {
    throw new QueriedTurnMismatch("Native request does not uniquely match queried tool results");
  };

  const restoreContent = (sent, host) => {
    if (typeof host === "string" || typeof sent === "string") {
      const textOf = (value) => {
        if (typeof value === "string") return value;
        if (Array.isArray(value) && value.every(isBareTextBlock)) return value.map((block) => block.text).join("");
        return null;
      };
      const left = textOf(sent);
      const right = textOf(host);
      if (left === null || right === null || !left.startsWith(right)) return unmatched();
      return structuredClone(host);
    }
    if (Array.isArray(sent) && Array.isArray(host)) return restoreSequence(sent, host);
    if (!isDeepStrictEqual(sent, host)) return unmatched();
    return structuredClone(host);
  };

  const restoreBlock = (sent, host) => {
    if (!isPlainObject(sent) || !isPlainObject(host)) return unmatched();
    const restored = structuredClone(host);
    if (host.type === "tool_result") {
      const leftError = Object.hasOwn(sent, "is_error") ? sent.is_error : false;
      const rightError = Object.hasOwn(host, "is_error") ? host.is_error : false;
      if (typeof leftError !== "boolean" || typeof rightError !== "boolean" || leftError !== rightError) return unmatched();
      const withoutIgnored = (obj) => {
        const out = {};
        for (const [k, v] of Object.entries(obj)) if (k !== "content" && k !== "is_error" && k !== "cache_control") out[k] = v;
        return out;
      };
      if (!isDeepStrictEqual(withoutIgnored(sent), withoutIgnored(host))) return unmatched();
      if (Object.hasOwn(sent, "content") !== Object.hasOwn(host, "content")) return unmatched();
      if (Object.hasOwn(host, "content")) restored.content = restoreContent(sent.content, host.content);
    } else if (!isDeepStrictEqual(plain(sent), plain(host))) {
      return unmatched();
    }
    if (Object.hasOwn(sent, "cache_control")) {
      if (Object.hasOwn(host, "cache_control") && !isDeepStrictEqual(sent.cache_control, host.cache_control)) return unmatched();
      restored.cache_control = structuredClone(sent.cache_control);
    }
    return restored;
  };

  const restoreSequence = (sent, host) => {
    const restored = [];
    let i = 0;
    let j = 0;
    while (i < host.length) {
      if (j >= sent.length) return unmatched();
      if (isBareTextBlock(host[i]) && isBareTextBlock(sent[j])) {
        let hostEnd = i + 1;
        let sentEnd = j + 1;
        while (hostEnd < host.length && isBareTextBlock(host[hostEnd])) hostEnd++;
        while (sentEnd < sent.length && isBareTextBlock(sent[sentEnd])) sentEnd++;
        const original = host.slice(i, hostEnd).map((block) => block.text).join("");
        const actual = sent.slice(j, sentEnd).map((block) => block.text).join("");
        if (!(hostEnd === host.length ? actual.startsWith(original) : actual === original)) return unmatched();
        for (let k = i; k < hostEnd; k++) restored.push(structuredClone(host[k]));
        i = hostEnd;
        j = sentEnd;
      } else {
        restored.push(restoreBlock(sent[j], host[i]));
        i++;
        j++;
      }
    }
    for (let k = j; k < sent.length; k++) if (!isBareTextBlock(sent[k])) return unmatched();
    return restored;
  };

  try {
    const body = decodePayload(payload);
    if (!isPlainObject(body) || !Array.isArray(body.messages)) return unmatched();
    const messages = body.messages;
    let lastAssistant = -1;
    for (let i = 0; i < messages.length; i++) if (isPlainObject(messages[i]) && messages[i].role === "assistant") lastAssistant = i;
    const newest = lastAssistant + 1 < messages.length && isPlainObject(messages[lastAssistant + 1]) ? messages[lastAssistant + 1] : {};
    const native = newest.role === "user" ? newest.content : null;
    if (!Array.isArray(native)) return unmatched();

    const resultIds = queried.filter((block) => isPlainObject(block) && block.type === "tool_result").map((block) => block.tool_use_id);
    if (resultIds.some((id) => typeof id !== "string" || !id) || new Set(resultIds).size !== resultIds.length) return unmatched();

    const nativeIds = native.filter((block) => isPlainObject(block) && block.type === "tool_result").map((block) => block.tool_use_id);
    if (!isDeepStrictEqual(resultIds, nativeIds)) return unmatched();

    const restored = restoreSequence(native, queried);
    if (isDeepStrictEqual(native, restored)) return payload;
    newest.content = restored;
    return encodePayload(body, payload);
  } catch (error) {
    if (error instanceof QueriedTurnMismatch) throw error;
    return unmatched();
  }
}

/**
 * Keeps Claude Code's per-request context in the stable prefix that later calls replay:
 *  - Moves a trailing date-line system message (or the leading date block of a multi-block trailing
 *    system message) into the first earlier system (Environment) message, transferring any removed
 *    cache_control onto the previous message's last block with setdefault.
 *  - On non-opening turns, drops native-prepended plain-text blocks before an unambiguous match of
 *    the queried frame in the newest user turn, transferring any removed cache_control with setdefault.
 */
export function stableRequestContext(payload, queried) {
  try {
    const body = decodePayload(payload);
    if (!isPlainObject(body)) return payload;
    const messages = body.messages;
    if (!Array.isArray(messages) || !messages.every(isPlainObject)) return payload;
    for (const message of messages) {
      const content = message.content;
      if ((message.role !== "system" && message.role !== "user" && message.role !== "assistant") || (typeof content !== "string" && !Array.isArray(content))) return payload;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isPlainObject(block) || typeof block.type !== "string" || (block.type === "text" && typeof block.text !== "string")) return payload;
        }
      }
    }
    if (queried != null && (!Array.isArray(queried) || !queried.every(isPlainObject))) return payload;

    let changed = false;
    const last = messages.length ? messages[messages.length - 1] : {};
    const env = messages.slice(0, -1).find((m) => m.role === "system") ?? null;
    const content = last.content;
    const tail = typeof content === "string" ? { type: "text", text: content } : Array.isArray(content) && content.length === 1 ? content[0] : {};

    if (last.role === "system" && env !== null && tail.type === "text" && DATE_LINE.test(tail.text ?? "")) {
      const original = env.content;
      const line = "\n\n" + tail.text;
      const target = typeof original === "string" ? { type: "text", text: original } : original.length ? original[original.length - 1] : {};
      if (target.type === "text" && !target.text.endsWith(tail.text)) {
        if (typeof original === "string") env.content = original + line;
        else target.text += line;
        const mark = Object.hasOwn(tail, "cache_control") ? tail.cache_control : last.cache_control;
        messages.pop();
        const previous = messages[messages.length - 1]?.content;
        if (mark != null && Array.isArray(previous) && previous.length) setDefaultMark(previous[previous.length - 1], mark);
        changed = true;
      }
    } else if (
      last.role === "system" &&
      env !== null &&
      Array.isArray(content) &&
      content.length > 1 &&
      content[0].type === "text" &&
      DATE_LINE.test(content[0].text ?? "")
    ) {
      const dateBlock = content[0];
      const original = env.content;
      const target = typeof original === "string" ? { type: "text", text: original } : original.length ? original[original.length - 1] : {};
      if (target.type === "text" && !target.text.endsWith(dateBlock.text)) {
        if (typeof original === "string") env.content = original + "\n\n" + dateBlock.text;
        else target.text += "\n\n" + dateBlock.text;
        content.shift();
        const mark = dateBlock.cache_control;
        const previous = messages.length > 1 ? messages[messages.length - 2].content : null;
        if (mark != null && Array.isArray(previous) && previous.length) setDefaultMark(previous[previous.length - 1], mark);
        changed = true;
      }
    }

    let newest = {};
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        newest = messages[i];
        break;
      }
    }
    const blocks = newest.content;
    if (
      Array.isArray(queried) &&
      queried.length &&
      queried.some((block) => block.type !== "tool_result") &&
      Array.isArray(blocks) &&
      messages.some((m) => m.role === "assistant")
    ) {
      const frame = queried.map(plain);
      const hits = [];
      for (let i = 0; i <= blocks.length - frame.length; i++) {
        if (isDeepStrictEqual(blocks.slice(i, i + frame.length).map(plain), frame)) hits.push(i);
      }
      const k = hits.length === 1 ? hits[0] : null;
      if (k && blocks.slice(0, k).every(isPlainTextBlock)) {
        const mark = blocks.slice(0, k).find((block) => Object.hasOwn(block, "cache_control"))?.cache_control;
        blocks.splice(0, k);
        if (mark != null) setDefaultMark(blocks[0], mark);
        changed = true;
      }
    }

    return changed ? encodePayload(body, payload) : payload;
  } catch {
    return payload;
  }
}

/** Drops native-prepended plain-text blocks before the queried frame on the opening user turn. */
function frameFirst(messages, queried) {
  if (messages.some((m) => isPlainObject(m) && m.role === "assistant")) return false;
  const first = messages.find((m) => isPlainObject(m) && m.role === "user") ?? {};
  const content = first.content;
  if (!Array.isArray(content) || !Array.isArray(queried) || !queried.length || content.length <= queried.length) return false;
  const want = queried.map(plain);
  const starts = [];
  for (let k = 0; k <= content.length - queried.length; k++) {
    if (isDeepStrictEqual(content.slice(k, k + queried.length).map(plain), want)) starts.push(k);
  }
  if (starts.length !== 1 || starts[0] === 0) return false;
  const k = starts[0];
  if (!content.slice(0, k).every(isPlainTextBlock)) return false;
  const mark = content.slice(0, k).find((block) => Object.hasOwn(block, "cache_control"))?.cache_control;
  content.splice(0, k);
  if (mark != null) setDefaultMark(content[0], mark);
  return true;
}

function opensTurn(message) {
  if (!isPlainObject(message) || message.role !== "user") return false;
  const content = message.content;
  if (typeof content === "string") return true;
  if (!Array.isArray(content)) return false;
  return content.some((block) => !isPlainObject(block) || block.type !== "tool_result");
}

function keepTurnMark(body, messages, last, target) {
  let opening = null;
  for (let i = 0; i < last; i++) if (opensTurn(messages[i])) opening = i;
  if (opening === null) return false;

  let thought = null;
  for (let i = opening + 1; i <= last; i++) {
    const m = messages[i];
    if (isPlainObject(m) && m.role === "assistant" && Array.isArray(m.content) && m.content.some((b) => isPlainObject(b) && UNCACHEABLE.has(b.type))) {
      thought = i;
      break;
    }
  }
  if (thought === null) return false;

  let frame = opening;
  for (let i = thought - 1; i > opening; i--) {
    if (isPlainObject(messages[i]) && messages[i].role === "user") {
      frame = i;
      break;
    }
  }
  const content = messages[frame]?.content;
  if (!Array.isArray(content)) return false;

  let j = -1;
  for (let k = content.length - 1; k >= 0; k--) {
    if (isPlainObject(content[k]) && !UNCACHEABLE.has(content[k].type)) {
      j = k;
      break;
    }
  }
  if (j < 0 || Object.hasOwn(content[j], "cache_control") || cmpPos([frame, j], target) >= 0) return false;

  let span = 0;
  for (let i = frame; i < target[0]; i++) span += Array.isArray(messages[i]?.content) ? messages[i].content.length : 1;
  if (span - j + target[1] + 1 <= LOOKBACK) return false;

  const marks = [];
  for (let i = 0; i < messages.length; i++) {
    const c = messages[i]?.content;
    if (!Array.isArray(c)) continue;
    for (let k = 0; k < c.length; k++) {
      if (isPlainObject(c[k]) && Object.hasOwn(c[k], "cache_control")) marks.push([i, k, c[k]]);
    }
  }
  const later = marks.filter(([i, k]) => cmpPos([frame, j], [i, k]) < 0);
  if (!later.length) return false;

  if (breakpoints(body) < MAX_BREAKPOINTS) {
    content[j].cache_control = structuredClone(later[0][2].cache_control);
    return true;
  }
  const spare = later.find(([i, k]) => cmpPos([i, k], target) < 0)?.[2] ?? null;
  if (!spare || !Object.hasOwn(target[2], "cache_control")) return false;
  content[j].cache_control = spare.cache_control;
  delete spare.cache_control;
  return true;
}

/**
 * Strips prepended context on the opening turn, folds any message breakpoints after the stable
 * prefix onto the last cacheable stable block, and keeps a turn-start breakpoint after tool loops
 * longer than LOOKBACK while staying within MAX_BREAKPOINTS and leaving system/tools untouched.
 */
export function pinMessageBreakpoint(payload, queried) {
  if (!Array.isArray(queried) || !queried.length) return payload;
  try {
    const body = decodePayload(payload);
    if (!isPlainObject(body) || !Array.isArray(body.messages)) return payload;
    const messages = body.messages;
    const reordered = frameFirst(messages, queried);
    const blocks = [];
    for (let i = 0; i < messages.length; i++) {
      const c = messages[i]?.content;
      if (!Array.isArray(c)) continue;
      for (let j = 0; j < c.length; j++) blocks.push([i, j, c[j]]);
    }
    const marked = blocks.filter(([, , b]) => isPlainObject(b) && Object.hasOwn(b, "cache_control"));
    if (!marked.length && !reordered) return payload;

    let last = -1;
    for (let i = 0; i < messages.length; i++) if (isPlainObject(messages[i]) && messages[i].role === "assistant") last = i;

    const stable = blocks.filter(([i]) => i <= last);
    const newest = last + 1 < messages.length && isPlainObject(messages[last + 1]) ? messages[last + 1] : {};
    if (newest.role === "user" && Array.isArray(newest.content)) {
      const prefix = [];
      const limit = Math.min(newest.content.length, queried.length);
      for (let j = 0; j < limit; j++) {
        if (!isDeepStrictEqual(plain(newest.content[j]), plain(queried[j]))) break;
        prefix.push([last + 1, j, newest.content[j]]);
      }
      const rest = newest.content.slice(prefix.length);
      if (!(rest.length && isPlainObject(rest[0]) && rest[0].type === "tool_result")) stable.push(...prefix);
    }

    let target = null;
    for (let k = stable.length - 1; k >= 0; k--) {
      const b = stable[k][2];
      if (isPlainObject(b) && !UNCACHEABLE.has(b.type)) {
        target = stable[k];
        break;
      }
    }

    const after = target ? marked.filter(([i, j]) => cmpPos(target, [i, j]) < 0).map(([, , b]) => b) : [];
    const folded = target !== null && after.length > 0;
    if (folded) {
      const moved = after[0].cache_control;
      for (const b of after) delete b.cache_control;
      setDefaultMark(target[2], moved);
    }
    const turn = target !== null && keepTurnMark(body, messages, last, target);
    if (!reordered && !folded && !turn) return payload;
    return encodePayload(body, payload);
  } catch {
    return payload;
  }
}

/** Removes message `cache_control` marks while leaving `system` and `tools` marks untouched. */
export function dropMessageBreakpoints(payload) {
  try {
    const body = decodePayload(payload);
    if (!isPlainObject(body) || !Array.isArray(body.messages)) return payload;
    let dropped = false;
    for (const message of body.messages) {
      const content = message?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (isPlainObject(block) && Object.hasOwn(block, "cache_control")) {
          delete block.cache_control;
          dropped = true;
        }
      }
    }
    return dropped ? encodePayload(body, payload) : payload;
  } catch {
    return payload;
  }
}

function isToolRefPlaceholder(block) {
  return isPlainTextBlock(block) && TOOL_REF_REMOVED_RE.test(block.text.trim());
}

/**
 * Restores `{ type: "tool_reference", tool_name }` content blocks across all `tool_result` blocks
 * in `body.messages`. Claude Code replaces `tool_reference` blocks with plain placeholder text
 * (`[Tool references removed - tool search not enabled]`) when `ENABLE_TOOL_SEARCH=false`;
 * restoring them here keeps Anthropic's on-demand tool schema expansion working across every turn
 * without enabling Claude Code's built-in ToolSearch or changing earlier turns' cache prefix.
 */
export function restoreToolReferences(payload, toolReferences) {
  if (!toolReferences) return payload;
  const lookup = toolReferences instanceof Map ? toolReferences : isPlainObject(toolReferences) ? new Map(Object.entries(toolReferences)) : null;
  if (!lookup || !lookup.size) return payload;
  try {
    const body = decodePayload(payload);
    if (!isPlainObject(body) || !Array.isArray(body.messages)) return payload;
    let changed = false;
    for (const message of body.messages) {
      if (!isPlainObject(message) || message.role !== "user" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (!isPlainObject(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
        const expected = lookup.get(block.tool_use_id);
        if (!Array.isArray(expected) || !expected.length) continue;
        const expectedRefs = expected.filter((item) => isPlainObject(item) && item.type === "tool_reference");
        if (!expectedRefs.length) continue;

        const current = Array.isArray(block.content)
          ? block.content
          : typeof block.content === "string"
            ? [{ type: "text", text: block.content }]
            : null;
        if (!current) continue;

        // Already has pure expected tool_reference blocks in place: nothing to restore.
        if (
          current.length === expectedRefs.length &&
          current.every((item) => isPlainObject(item) && item.type === "tool_reference") &&
          isDeepStrictEqual(current.map(plain), expectedRefs.map(plain))
        ) {
          continue;
        }

        // Only replace when any non-reference items are text (Claude Code's placeholder or appended
        // text reminders). Anthropic forbids mixing `tool_reference` with text inside `tool_result`.
        let preservedMark = null;
        let canReplace = true;
        for (const item of current) {
          if (isPlainObject(item) && Object.hasOwn(item, "cache_control") && preservedMark == null) {
            preservedMark = item.cache_control;
          }
          if (isToolRefPlaceholder(item) || (isPlainObject(item) && item.type === "tool_reference") || isPlainTextBlock(item)) {
            continue;
          }
          canReplace = false;
          break;
        }
        if (!canReplace) continue;

        const restored = structuredClone(expectedRefs);
        if (preservedMark != null) setDefaultMark(restored[restored.length - 1], preservedMark);
        block.content = restored;
        changed = true;
      }
    }
    return changed ? encodePayload(body, payload) : payload;
  } catch {
    return payload;
  }
}

/**
 * Gives every ephemeral `cache_control` marker the time to live `ttl` ("1h"), where Anthropic puts
 * them: on the request itself, system blocks, tool definitions and message content blocks (a tool
 * result's own content included). Tool inputs and schemas are the model's and the app's data, left as they are.
 */
export function upgradeCacheTtl(payload, ttl) {
  if (!ttl) return payload;
  try {
    const body = decodePayload(payload);
    if (!isPlainObject(body)) return payload;
    let changed = false;
    const mark = (block) => {
      const current = isPlainObject(block) ? block.cache_control : null;
      if (isPlainObject(current) && current.type === "ephemeral" && current.ttl !== ttl) {
        block.cache_control = { ...current, ttl };
        changed = true;
      }
    };
    const blocks = (list) => {
      if (!Array.isArray(list)) return;
      for (const block of list) {
        mark(block);
        if (isPlainObject(block) && block.type === "tool_result") blocks(block.content);
      }
    };
    // The request's own top-level mark (Anthropic's automatic caching) is one too.
    mark(body);
    blocks(body.system);
    if (Array.isArray(body.tools)) body.tools.forEach(mark);
    if (Array.isArray(body.messages)) for (const message of body.messages) blocks(message?.content);
    return changed ? encodePayload(body, payload) : payload;
  } catch {
    return payload;
  }
}

/** Runs the full admission transform sequence on a POST /v1/messages body, failing open on errors. */
export function transformMessagesBody(payload, queried, { systemPrompt = null, oneShot = false, toolReferences = null, cacheTtl = null } = {}) {
  let out = payload;
  if (oneShot) out = dropMessageBreakpoints(out);
  if (toolReferences) out = restoreToolReferences(out, toolReferences);
  try {
    out = restoreQueriedTurn(out, queried);
  } catch (error) {
    if (!(error instanceof QueriedTurnMismatch)) throw error;
  }
  // A provider can add its own system text after accepting the session prompt.
  // Do not give the bot's instructions to unrelated SDK requests on the same route.
  if (systemPrompt) {
    let decoded;
    try { decoded = decodePayload(out); } catch { return out; }
    if (matchesMainRequest(decoded, queried)) {
      // Claude Code puts its own billing metadata and agent identification before the
      // supplied prompt. They belong to the CLI, and replacing the entire system array
      // strips them even when it already contains exactly the prompt we handed over.
      const system = decoded.system;
      const native = Array.isArray(system) && system[0]?.type === "text" &&
        typeof system[0].text === "string" && system[0].text.startsWith("x-anthropic-billing-header:");
      setRequestPrompt(decoded, "messages", systemPrompt);
      if (native) {
        // Accept only the native SDK identity and our exact prompt. Any extra
        // system text still gets replaced, even if it precedes the correct prompt.
        const identity = system.length === 3 && system[1]?.type === "text" &&
          system[1].text === "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
        if (identity && system[2]?.type === "text" && system[2].text === systemPrompt) decoded.system = system;
        else decoded.system.unshift(system[0]);
      }
      out = encodePayload(decoded, out);
    }
  }
  out = stableRequestContext(out, queried);
  out = pinMessageBreakpoint(out, queried);
  // The longer cache a Botkins session asked for (gateway.mjs), on the marks Claude Code really sends.
  if (cacheTtl) out = upgradeCacheTtl(out, cacheTtl);
  return out;
}

function resolveUpstream(raw) {
  const candidate = typeof raw === "string" && raw.trim() ? raw.trim() : DEFAULT_UPSTREAM;
  try {
    const url = new URL(candidate);
    if (url.protocol === "https:" || url.protocol === "http:") return url;
  } catch {
    // Fall back to default upstream.
  }
  return new URL(DEFAULT_UPSTREAM);
}

function proxyBypassed(hostname, port, noProxy) {
  if (!noProxy) return false;
  const host = hostname.toLowerCase();
  const hostPort = `${host}:${port}`;
  for (const raw of noProxy.split(/[\s,]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const clean = entry.startsWith(".") ? entry.slice(1) : entry;
    if (entry.includes(":")) {
      if (hostPort === clean) return true;
    } else if (host === clean || host.endsWith("." + clean)) {
      return true;
    }
  }
  return false;
}

function resolveProxy(upstream, env) {
  if (upstream.protocol !== "https:") return null;
  const noProxy = env?.no_proxy ?? env?.NO_PROXY ?? "";
  const targetPort = Number(upstream.port) || 443;
  if (proxyBypassed(upstream.hostname, targetPort, noProxy)) return null;
  const raw = env?.https_proxy || env?.HTTPS_PROXY || env?.http_proxy || env?.HTTP_PROXY || "";
  if (!raw) return null;
  try {
    const url = new URL(raw.includes("://") ? raw : "http://" + raw);
    if (url.protocol !== "http:" || !url.hostname) return null;
    const port = Number(url.port) || 80;
    const auth =
      url.username || url.password
        ? "Basic " + Buffer.from(decodeURIComponent(url.username) + ":" + decodeURIComponent(url.password)).toString("base64")
        : null;
    return { hostname: url.hostname, port, auth };
  } catch {
    return null;
  }
}

function forwardHeaders(incoming, upstream) {
  const out = {};
  for (const [key, value] of Object.entries(incoming)) {
    const lower = key.toLowerCase();
    if (lower === "host" || lower === "expect" || HOP_BY_HOP.has(lower)) continue;
    if (value !== undefined) out[key] = value;
  }
  out.host = upstream.host;
  return out;
}

function sendJsonError(response, status, type, message) {
  if (response.headersSent) return response.destroy();
  const body = JSON.stringify({ type: "error", error: { type, message } });
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
}

/**
 * Loopback HTTP relay shared by Claude Code runs.
 * Each run gets its own `/r/<runId>` path prefix so pre-spawned pooled runs can be bound to their
 * queried frame right before Claude Code sends its POST /v1/messages request.
 */
export class ClaudeRelay {
  constructor({ log = () => {}, env = process.env } = {}) {
    this.log = log;
    this.env = env;
    this.runs = new Map();
    this.server = null;
    this.listening = null;
    this.baseUrl = null;
  }

  /** Starts listening on 127.0.0.1 with an OS-chosen port. Resolves with the base URL. */
  start() {
    this.listening ??= new Promise((resolve, reject) => {
      const server = createServer((req, res) => void this.handle(req, res));
      server.on("error", reject);
      server.on("close", () => {
        if (this.server !== server) return;
        this.server = null;
        this.listening = null;
        this.baseUrl = null;
      });
      // A turn is never failed for being quiet.
      server.requestTimeout = 0;
      server.headersTimeout = 0;
      server.keepAliveTimeout = 0;
      server.listen(0, "127.0.0.1", () => {
        this.server = server;
        server.unref();
        this.baseUrl = "http://127.0.0.1:" + server.address().port;
        resolve(this.baseUrl);
      });
    }).catch((error) => {
      this.listening = null;
      throw error;
    });
    return this.listening;
  }

  /** Stops the relay and clears all registered run routes. */
  async stop() {
    this.runs.clear();
    const server = this.server;
    this.server = null;
    this.listening = null;
    this.baseUrl = null;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  /** Registers a per-run route pointing at `upstreamUrl` (or Anthropic's default endpoint). */
  openRun(upstreamUrl, runEnv = this.env) {
    if (!this.baseUrl) throw new Error("ClaudeRelay must be started before opening a run.");
    const runId = randomBytes(18).toString("base64url");
    this.runs.set(runId, { upstream: resolveUpstream(upstreamUrl), env: runEnv ?? this.env, queried: null, oneShot: false, toolReferences: null, cacheTtl: null });
    return { runId, url: `${this.baseUrl}/r/${runId}` };
  }

  /**
   * Sets the queried user frame (and optional tool_reference restoration map) for a registered run
   * before its request is sent. `cacheTtl` ("1h") upgrades the request's cache marks.
   */
  setQueried(runId, queried, { systemPrompt = null, oneShot = false, toolReferences = null, onDispatch = null, cacheTtl = null } = {}) {
    const entry = this.runs.get(runId);
    if (!entry) return;
    entry.queried = queried ?? null;
    entry.systemPrompt = systemPrompt;
    entry.onDispatch = onDispatch;
    entry.oneShot = Boolean(oneShot);
    entry.toolReferences = toolReferences ?? null;
    entry.cacheTtl = cacheTtl ?? null;
  }

  /** Unregisters a run route when its process ends. */
  release(runId) {
    if (runId) this.runs.delete(runId);
  }

  async handle(req, res) {
    try {
      if (req.headers.origin) return sendJsonError(res, 403, "permission_error", "Forbidden");
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const match = /^\/r\/([^/]+)(\/.*)?$/.exec(parsed.pathname);
      const entry = match ? this.runs.get(match[1]) : null;
      if (!entry) return sendJsonError(res, 404, "not_found_error", "Not found");

      const subPath = match[2] || "/";
      const upstream = entry.upstream;
      const basePath = upstream.pathname.replace(/\/+$/, "");
      const upstreamPath = basePath + subPath + parsed.search;
      const headers = forwardHeaders(req.headers, upstream);
      const isMessages = req.method === "POST" && subPath.replace(/\/+$/, "") === "/v1/messages";

      let body = null;
      let decodedBody;
      if (isMessages) {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_BODY) return sendJsonError(res, 413, "request_too_large", "The request is too large.");
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks);
        const encodingHeader = Object.keys(headers).find((k) => k.toLowerCase() === "content-encoding");
        const isGzip = encodingHeader && String(headers[encodingHeader]).trim().toLowerCase() === "gzip";
        if (isGzip) {
          let decompressed = null;
          try {
            decompressed = gunzipSync(raw, { maxOutputLength: MAX_BODY });
          } catch {
            decompressed = null;
          }
          if (decompressed) {
            const transformed = transformMessagesBody(decompressed, entry.queried, entry);
            decodedBody = transformed;
            if (transformed !== decompressed) {
              body = transformed;
              delete headers[encodingHeader];
            } else {
              body = raw;
            }
          } else {
            body = raw;
          }
        } else {
          body = transformMessagesBody(raw, entry.queried, entry);
          decodedBody = body;
        }
        for (const key of Object.keys(headers)) if (key.toLowerCase() === "content-length") delete headers[key];
        headers["content-length"] = String(body.length);
      }

      const proxy = resolveProxy(upstream, entry.env);
      const sendUpstream = (socket) => {
        const isHttps = upstream.protocol === "https:";
        const requestFn = isHttps ? httpsRequest : httpRequest;
        const options = {
          hostname: upstream.hostname,
          port: upstream.port ? Number(upstream.port) : isHttps ? 443 : 80,
          path: upstreamPath,
          method: req.method,
          headers,
          ...(socket && { agent: false, createConnection: () => socket }),
        };
        const upstreamReq = requestFn(options, (upstreamRes) => {
          const outHeaders = {};
          for (const [key, value] of Object.entries(upstreamRes.headers)) {
            if (HOP_BY_HOP.has(key.toLowerCase())) continue;
            if (value !== undefined) outHeaders[key] = value;
          }
          res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
          res.flushHeaders();
          upstreamRes.on("error", () => res.destroy());
          upstreamRes.on("aborted", () => res.destroy());
          upstreamRes.pipe(res);
        });
        upstreamReq.setTimeout(0);
        upstreamReq.on("error", (error) => {
          if (res.writableFinished || res.destroyed) return;
          this.log("claude-relay: upstream error: " + (error?.message ?? error));
          sendJsonError(res, 502, "api_error", "Couldn't reach upstream (" + (error?.code ?? error?.message ?? "error") + ").");
        });
        res.on("close", () => {
          if (!res.writableFinished) upstreamReq.destroy();
        });
        req.on("error", () => upstreamReq.destroy());
        if (isMessages) {
          const observer = entry.onDispatch;
          if (observer && decodedBody) upstreamReq.once("finish", () => {
            if (entry.onDispatch !== observer) return;
            try {
              const schema = mainRequestSchema(decodedBody, entry.queried);
              if (schema === undefined) return;
              entry.onDispatch = null;
              observer(schema);
            } catch {
              // Unreadable bodies pass through. Telemetry never affects a request.
            }
          });
          upstreamReq.end(body);
        } else {
          req.pipe(upstreamReq);
          req.resume();
        }
      };

      if (proxy) {
        if (!isMessages) req.pause();
        const targetPort = Number(upstream.port) || 443;
        const connectReq = httpRequest({
          hostname: proxy.hostname,
          port: proxy.port,
          method: "CONNECT",
          path: `${upstream.hostname}:${targetPort}`,
          headers: {
            host: `${upstream.hostname}:${targetPort}`,
            ...(proxy.auth && { "proxy-authorization": proxy.auth }),
          },
        });
        connectReq.on("connect", (connectRes, socket, head) => {
          if (connectRes.statusCode !== 200) {
            socket.destroy();
            sendJsonError(res, 502, "api_error", "Upstream proxy rejected CONNECT (" + connectRes.statusCode + ").");
            return;
          }
          if (head?.length) socket.unshift(head);
          const tlsSocket = tlsConnect({ socket, servername: upstream.hostname });
          sendUpstream(tlsSocket);
        });
        connectReq.on("error", (error) => {
          if (res.writableFinished || res.destroyed) return;
          this.log("claude-relay: proxy error: " + (error?.message ?? error));
          sendJsonError(res, 502, "api_error", "Couldn't reach upstream proxy (" + (error?.code ?? error?.message ?? "error") + ").");
        });
        res.on("close", () => {
          if (!res.writableFinished) connectReq.destroy();
        });
        connectReq.end();
      } else {
        sendUpstream(null);
      }
    } catch (error) {
      this.log("claude-relay: " + (error?.message ?? error));
      sendJsonError(res, 500, "api_error", "Claude relay failed: " + (error?.message ?? error));
    }
  }
}
