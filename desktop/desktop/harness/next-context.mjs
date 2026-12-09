// The conversation the Botkins harness's Next engine sends, fitted the way the Standard engine fits
// its own before each model request: only the newest images (capImages, the Standard engine's
// `context` hook) and stale tool output cleared (planMicroCompaction, the Standard engine's
// micro-compaction). The engine keeps the whole conversation; only what is sent is changed, in the
// gateway, for the three formats its /next routes carry (Anthropic Messages, OpenAI Chat
// Completions and Responses). Tool output is cleared before images are counted.
//
// Both stay cache-safe as on Standard: each session (by its bridge name) remembers which images it
// left out and which tool results it cleared, so every later request carries the same prefix until
// the next batch.
import { createHash } from "node:crypto";
import { capImages, createImageCapState, IMAGE_LEFT_OUT, MAX_IMAGES } from "../providers/pi/extension-shared.mjs";
import { microCompactionOptionsForWindow, planMicroCompaction } from "../providers/botkins/micro-compaction.mjs";

/** The most sessions whose state is kept; the least recently used goes first. */
const MAX_SESSIONS = 256;

/**
 * Each Next session's fitting state, by its bridge name: the images it left out, the tool results
 * it cleared (call id -> stub), when it last reached the model, and its settings
 * ({ cacheRetention, compaction, contextWindow }), set when the session opens.
 */
export class NextContexts {
  constructor({ max = MAX_SESSIONS } = {}) {
    this.byBridge = new Map();
    this.max = max;
  }
  /** The bridge's state, made on first use. Null without a bridge. */
  state(bridge) {
    if (!bridge) return null;
    let state = this.byBridge.get(bridge);
    if (state) this.byBridge.delete(bridge);
    else state = { images: createImageCapState(), cleared: new Map(), settings: null, lastAt: 0, resultsAtSweep: null };
    this.byBridge.set(bridge, state);
    while (this.byBridge.size > this.max) this.byBridge.delete(this.byBridge.keys().next().value);
    return state;
  }
  set(bridge, settings) {
    const state = this.state(bridge);
    if (state) state.settings = { ...settings };
  }
  get(bridge) {
    return this.byBridge.get(bridge);
  }
  delete(bridge) {
    this.byBridge.delete(bridge);
  }
}

/** The registry the app's Botkins harness and gateway share. */
export const nextContexts = new NextContexts();

const list = (value) => (Array.isArray(value) ? value : []);
const IMAGE_TYPE = { messages: "image", chat: "image_url", responses: "input_image" };
const TEXT_TYPE = { messages: "text", chat: "text", responses: "input_text" };

/** A text part in the request's own format, keeping a cache marker the replaced part had. */
function textPart(api, text, replaced) {
  return { type: TEXT_TYPE[api], text, ...(replaced?.cache_control && { cache_control: replaced.cache_control }) };
}

/** Every content list that can hold an image, in order: [{ content, toolCallId? }]. */
function holders(body, api) {
  const out = [];
  const add = (content, toolCallId) => {
    if (Array.isArray(content)) out.push({ content, ...(toolCallId && { toolCallId: String(toolCallId) }) });
  };
  if (api === "messages") {
    for (const message of list(body.messages)) {
      add(message?.content);
      for (const block of list(message?.content)) if (block?.type === "tool_result") add(block.content, block.tool_use_id);
    }
  } else if (api === "responses") {
    for (const item of list(body.input)) {
      if (item?.type === "function_call_output") add(item.output, item.call_id);
      else add(item?.content);
    }
  } else {
    for (const message of list(body.messages)) {
      add(message?.content, message?.role === "tool" ? message.tool_call_id : undefined);
    }
  }
  return out;
}

/**
 * Leaves out older images past the Standard engine's limit (capImages, MAX_IMAGES), in place.
 * With a session's `state`, images are left out in batches and stay left out, as on Standard.
 * Returns how many images were left out of this request.
 */
export function capNextImages(body, api, state = null) {
  const image = IMAGE_TYPE[api];
  if (!image || !body || typeof body !== "object") return 0;
  const found = holders(body, api);
  // Each image is known by its tool call, or by what its message holds: never by its place, which
  // moves when the engine compacts the conversation.
  const seen = new Map();
  const messages = found.map(({ content, toolCallId }) => {
    let key = toolCallId;
    if (!key) {
      // The engine moves its cache marks from request to request: they are no part of the key.
      const hash = createHash("sha256").update(JSON.stringify(content, (name, value) => (name === "cache_control" ? undefined : value))).digest("hex").slice(0, 16);
      const n = (seen.get(hash) ?? 0) + 1;
      seen.set(hash, n);
      key = "m:" + hash + ":" + n;
    }
    return { role: "toolResult", toolCallId: key, content: content.map((part) => (part?.type === image ? { type: "image" } : part)) };
  });
  const capped = capImages(messages, MAX_IMAGES, { state });
  if (!capped) return 0;
  let left = 0;
  for (let i = 0; i < messages.length; i++) {
    for (let j = 0; j < messages[i].content.length; j++) {
      if (messages[i].content[j]?.type !== "image" || capped[i].content[j]?.type === "image") continue;
      found[i].content[j] = textPart(api, IMAGE_LEFT_OUT, found[i].content[j]);
      left++;
    }
  }
  return left;
}

/** Text and images of a content value, as Pi's messages hold them (for the size estimate). */
function piContent(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return list(content).flatMap((part) => {
    if (part?.type === "image" || part?.type === "image_url" || part?.type === "input_image") return [{ type: "image" }];
    if (typeof part?.text === "string") return [{ type: "text", text: part.text }];
    return [];
  });
}

function parseArgs(value) {
  if (value && typeof value === "object") return value;
  try {
    const parsed = JSON.parse(String(value ?? ""));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** The engine's `read` names its file `filePath`; the planner reads `path`. */
function callArgs(args) {
  return typeof args?.filePath === "string" && args.path === undefined ? { ...args, path: args.filePath } : args;
}

/**
 * The request as the Standard engine's projected context entries (planMicroCompaction's input),
 * and each tool result by its call id: { msg, set(stub) } to clear it in the request.
 */
function conversation(body, api) {
  const entries = [];
  const results = new Map();
  const names = new Map();
  let n = 0;
  const push = (msg) => entries.push({ sourceEntry: { id: "m" + n++, type: "other" }, messages: [msg] });
  const call = (id, name, args) => {
    names.set(String(id), name);
    return { type: "toolCall", id: String(id), name, arguments: callArgs(parseArgs(args)) };
  };
  const result = (id, content, set) => {
    const key = String(id ?? "");
    if (!key) return;
    const msg = { role: "toolResult", toolCallId: key, toolName: names.get(key), content: piContent(content) };
    entries.push({ sourceEntry: { id: key, type: "message" }, messages: [msg] });
    results.set(key, { msg, set });
  };
  const assistant = (content) => {
    if (typeof content === "string") return [{ type: "text", text: content }];
    return list(content).flatMap((part) => {
      if (part?.type === "tool_use") return [call(part.id, part.name, part.input)];
      if (part?.type === "thinking" && typeof part.thinking === "string") return [{ type: "thinking", thinking: part.thinking }];
      if (typeof part?.text === "string") return [{ type: "text", text: part.text }];
      return [];
    });
  };
  if (api === "messages") {
    const system = typeof body.system === "string" ? body.system : list(body.system).map((part) => part?.text ?? "").join("\n");
    if (system) push({ role: "user", content: system });
    for (const message of list(body.messages)) {
      if (message?.role === "assistant") {
        push({ role: "assistant", content: assistant(message.content) });
        continue;
      }
      const own = typeof message?.content === "string" ? message.content : list(message?.content).filter((part) => part?.type !== "tool_result");
      push({ role: "user", content: piContent(own) });
      for (const block of list(message?.content)) {
        if (block?.type !== "tool_result") continue;
        result(block.tool_use_id, block.content, (stub) => {
          const content = block.content;
          block.content = typeof content === "string" ? stub : [textPart(api, stub, list(content).findLast((part) => part?.cache_control))];
        });
      }
    }
  } else if (api === "responses") {
    if (typeof body.instructions === "string" && body.instructions) push({ role: "user", content: body.instructions });
    for (const item of list(body.input)) {
      if (item?.type === "function_call") push({ role: "assistant", content: [call(item.call_id, item.name, item.arguments)] });
      else if (item?.type === "function_call_output") {
        result(item.call_id, item.output, (stub) => {
          item.output = typeof item.output === "string" ? stub : [textPart(api, stub)];
        });
      } else if (item?.type === "reasoning") push({ role: "assistant", content: list(item.summary).map((part) => ({ type: "thinking", thinking: String(part?.text ?? "") })) });
      else if (item?.role === "assistant") push({ role: "assistant", content: assistant(item.content) });
      else push({ role: "user", content: piContent(item?.content) });
    }
  } else {
    for (const message of list(body.messages)) {
      if (message?.role === "assistant") {
        push({ role: "assistant", content: [...assistant(message.content), ...list(message.tool_calls).map((each) => call(each?.id, each?.function?.name, each?.function?.arguments))] });
      } else if (message?.role === "tool") {
        result(message.tool_call_id, message.content, (stub) => {
          message.content = typeof message.content === "string" ? stub : [textPart(api, stub)];
        });
      } else push({ role: "user", content: piContent(message?.content) });
    }
  }
  return { entries, results };
}

/**
 * Clears stale tool output the way the Standard engine's micro-compaction does, in place: results
 * the session cleared before are cleared again (the cached prefix holds), and when the cache is
 * cold or the conversation is past its trigger, planMicroCompaction picks the next batch. Without a
 * session's state nothing is cleared: a sweep that isn't remembered would bust the cache each time.
 * Returns { reapplied, cleared, reason }.
 */
export function compactNextResults(body, api, state, { cacheRetention = "short", now = Date.now() } = {}) {
  if (!state || !body || typeof body !== "object") return { reapplied: 0, cleared: 0, reason: null };
  const { entries, results } = conversation(body, api);
  let reapplied = 0;
  for (const [id, stub] of state.cleared) {
    const found = results.get(id);
    if (!found) continue;
    found.set(stub);
    found.msg.content = [{ type: "text", text: stub }];
    reapplied++;
  }
  // Fewer results than at the last sweep: the engine compacted or the chat was rebuilt. The prefix is
  // new (its cache cold), so it may be swept at once, as a fresh session.
  if (state.resultsAtSweep !== null && results.size < state.resultsAtSweep) state.resultsAtSweep = null;
  const settings = state.settings ?? {};
  const options = Number.isFinite(settings.contextWindow) && settings.contextWindow > 0 ? microCompactionOptionsForWindow(settings.contextWindow, settings.compaction ?? {}) : {};
  const plan = planMicroCompaction({
    contextEntries: entries,
    idleMs: state.lastAt > 0 ? Math.max(0, now - state.lastAt) : 0,
    cacheRetention,
    turnsSinceLastSweep: state.resultsAtSweep === null ? Infinity : results.size - state.resultsAtSweep,
    options,
  });
  for (const draft of plan.drafts) {
    const stub = draft.replacement.content[0].text;
    state.cleared.set(draft.targetId, stub);
    results.get(draft.targetId)?.set(stub);
  }
  if (plan.drafts.length) state.resultsAtSweep = results.size;
  return { reapplied, cleared: plan.drafts.length, reason: plan.reason };
}

/**
 * Fits one Next request as the Standard engine fits its own: stale tool output cleared first (the
 * session's earlier stubs, then any new batch), then only the newest of the images left. A cleared
 * result's images are gone, so they never count toward the limit or move the cached prefix, as on
 * Standard, whose cap sees the conversation with its context edits applied. `state` is the
 * session's (NextContexts.state), or null without a bridge.
 */
export function fitNextRequest(body, api, state, { cacheRetention = "short", now = Date.now() } = {}) {
  const compacted = compactNextResults(body, api, state, { cacheRetention, now });
  const imagesLeftOut = capNextImages(body, api, state?.images ?? null);
  if (state) state.lastAt = now;
  return { ...compacted, imagesLeftOut };
}
