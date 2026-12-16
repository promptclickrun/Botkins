// The conversation the Botkins harness sends, fitted the way the Botkins legacy harness fits
// its own before each model request: only the newest images (capImages, the Botkins legacy harness's
// `context` hook) and stale tool output cleared (planMicroCompaction, the Botkins legacy harness's
// micro-compaction). The engine keeps the whole conversation; only what is sent is changed, in the
// gateway, for the three formats its /botkins routes carry (Anthropic Messages, OpenAI Chat
// Completions and Responses). Tool output is cleared before images are counted.
//
// Both stay cache-safe as on Botkins legacy: each session (by its bridge name) remembers which images it
// left out and which tool results it cleared, so every later request carries the same prefix until
// the next batch. The Botkins legacy harness keeps its cleared results in the session's own file; the
// engine here keeps none of this, so each session's state is kept in a file of its own in Botkins'
// data folder (BotkinsContexts `dir`). A restart of Botkins then sends the conversation as it was last
// sent: what was cleared stays cleared (the chat doesn't grow back), and the cached prefix holds.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capImages, createImageCapState, IMAGE_LEFT_OUT, MAX_IMAGES } from "../providers/shared/images.mjs";
import { microCompactionOptionsForWindow, planMicroCompaction } from "../providers/botkins/micro-compaction.mjs";

/** The most sessions whose state is held in memory; the least recently used goes first (its file stays). */
const MAX_SESSIONS = 256;
/** A session's file not written for this long is removed: the model's cache of that chat is long gone. */
export const KEPT_DAYS = 30;
/** How long the time of a session's last request waits to be written (it changes with every request). */
const TOUCH_MS = 30_000;
/** How long a new meter line waits to be written (one comes with every tool round). */
const SOON_MS = 10_000;
/** The most meter lines a session keeps; the oldest goes first (capabilities/meter.capability.mjs KEEP). */
const MAX_METER_LINES = 2000;
/** The most cleared results and left-out images a session's file holds; the oldest go first. */
const MAX_KEPT = 4000;
/** Lets go of a map's or set's oldest entries past `max` (both keep the order things were added in). */
function cap(kept, max) {
  for (const key of kept.keys()) {
    if (kept.size <= max) break;
    kept.delete(key);
  }
}
/**
 * Writes a file whole or not at all (a temporary file, then a rename), readable by this user only.
 * Not flushed to the disk as atomic-write.mjs does: this state is a hint that saves a cache, written
 * on the app's main thread many times an hour, and a flush costs milliseconds each time. A file
 * lost to a power cut costs one request's cache.
 */
function writeWhole(file, text) {
  const temp = file + "." + process.pid + ".tmp";
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
/** A bridge name that is safe as a file name ("botkins-<16 hex>"). */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

const fresh = () => ({ images: createImageCapState(), cleared: new Map(), meter: new Map(), settings: null, lastAt: 0, resultsAtSweep: null });
const pairs = (value) => (Array.isArray(value) ? value.filter((pair) => Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") : []);

/**
 * Each Botkins session's fitting state, by its bridge name: the images it left out, the tool results
 * it cleared (call id -> stub), the model meter's lines (call id -> line, BotkinsSession.filterResult),
 * when it last reached the model, and its settings ({ compaction, contextWindow, temporary }), set
 * when the session opens.
 *
 * With `dir`, each session's state is kept in `<dir>/<bridge>.json` and read back on first use, so
 * it outlives a restart of Botkins. A batch cleared or an image left out is written at once (they
 * are rare, and losing one would send the whole conversation differently); a new meter line within
 * ten seconds; the time of the last request at most every half minute; all of it by flush(). A
 * one-off session (settings.temporary) is never written.
 */
export class BotkinsContexts {
  constructor({ max = MAX_SESSIONS, dir = null } = {}) {
    this.byBridge = new Map();
    this.max = max;
    this.dir = null;
    // Sessions with something waiting to be written, each with the time it is due, and the one timer for them.
    this.touched = new Map();
    this.timer = null;
    this.dueAt = 0;
    // Whether a failed write was said already: once for a folder, not with every request.
    this.complained = false;
    if (dir) this.keepIn(dir);
  }
  /** Keeps the sessions' state in `dir` from now on (the app's data folder; set once, at start). */
  keepIn(dir) {
    this.dir = dir;
    this.complained = false;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // Not writable: write() says so, once, when something is to be kept.
    }
    this.sweep();
  }
  file(bridge) {
    return this.dir && FILE_NAME.test(String(bridge)) ? join(this.dir, bridge + ".json") : null;
  }
  /** A session's state as its file holds it, or null (no file, a damaged one, an older shape). */
  read(bridge) {
    const file = this.file(bridge);
    if (!file || !existsSync(file)) return null;
    try {
      const kept = JSON.parse(readFileSync(file, "utf8"));
      if (!kept || typeof kept !== "object" || kept.v !== 1) return null;
      const state = fresh();
      for (const key of Array.isArray(kept.images) ? kept.images : []) if (typeof key === "string") state.images.evicted.add(key);
      state.cleared = new Map(pairs(kept.cleared));
      state.meter = new Map(pairs(kept.meter));
      if (Number.isFinite(kept.lastAt) && kept.lastAt > 0) state.lastAt = kept.lastAt;
      if (Number.isInteger(kept.resultsAtSweep) && kept.resultsAtSweep >= 0) state.resultsAtSweep = kept.resultsAtSweep;
      return state;
    } catch {
      // A damaged file only costs one request's cache.
      return null;
    }
  }
  /** The bridge's state, read from its file or made on first use. Null without a bridge. */
  state(bridge) {
    if (!bridge) return null;
    let state = this.byBridge.get(bridge);
    if (state) this.byBridge.delete(bridge);
    else state = this.read(bridge) ?? fresh();
    this.byBridge.set(bridge, state);
    while (this.byBridge.size > this.max) {
      const oldest = this.byBridge.keys().next().value;
      // Let go from memory only: what waits to be written is written first.
      if (this.touched.delete(oldest)) this.write(oldest);
      this.byBridge.delete(oldest);
    }
    return state;
  }
  set(bridge, settings) {
    const state = this.state(bridge);
    if (state) state.settings = { ...settings };
  }
  get(bridge) {
    return this.byBridge.get(bridge);
  }
  /** Forgets a session, and removes its file: a deleted chat, or a one-off session that ended. */
  delete(bridge) {
    this.byBridge.delete(bridge);
    this.touched.delete(bridge);
    const file = this.file(bridge);
    if (!file) return;
    try {
      rmSync(file, { force: true });
    } catch {}
  }
  /**
   * Says a session's state was used for a request. `changed`: what is sent changed (written now);
   * otherwise only the time of its last request did (written within half a minute).
   */
  keep(bridge, changed = false) {
    const state = this.byBridge.get(bridge);
    if (!state || state.settings?.temporary || !this.file(bridge)) return;
    if (changed) {
      this.touched.delete(bridge);
      return void this.write(bridge);
    }
    this.later(bridge, TOUCH_MS);
  }
  /** Has a session's state written within `ms`, with whatever else is due by then. */
  later(bridge, ms) {
    const due = Date.now() + ms;
    this.touched.set(bridge, Math.min(this.touched.get(bridge) ?? Infinity, due));
    if (this.timer && this.dueAt <= due) return;
    clearTimeout(this.timer);
    this.dueAt = due;
    this.timer = setTimeout(() => this.flush(Date.now()), ms);
    this.timer.unref?.();
  }
  /** Writes what waits to be written: everything (the app is stopping), or what is due by `now`. */
  flush(now = Infinity) {
    clearTimeout(this.timer);
    this.timer = null;
    this.dueAt = 0;
    let next = Infinity;
    for (const [bridge, due] of [...this.touched]) {
      if (due > now) {
        next = Math.min(next, due);
        continue;
      }
      this.touched.delete(bridge);
      this.write(bridge);
    }
    if (next !== Infinity) {
      this.dueAt = next;
      this.timer = setTimeout(() => this.flush(Date.now()), Math.max(0, next - Date.now()));
      this.timer.unref?.();
    }
  }
  write(bridge) {
    const state = this.byBridge.get(bridge);
    const file = this.file(bridge);
    if (!state || !file || state.settings?.temporary) return;
    // The file holds what memory holds: past the limit the oldest go from both.
    cap(state.cleared, MAX_KEPT);
    cap(state.images.evicted, MAX_KEPT);
    const text = JSON.stringify({ v: 1, lastAt: state.lastAt, resultsAtSweep: state.resultsAtSweep, images: [...state.images.evicted], cleared: [...state.cleared], meter: [...state.meter] });
    try {
      try {
        writeWhole(file, text);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        // The folder went (a cleaned-up data folder): made again, once.
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        writeWhole(file, text);
      }
      this.complained = false;
    } catch (error) {
      // Not kept this time: the state in memory still serves this run.
      if (!this.complained) console.error("Botkins context: couldn't keep a chat's request state (" + (error?.message ?? error) + "). After a restart its chats start their next request anew.");
      this.complained = true;
    }
  }
  /** Removes the files no session wrote for `days`. Returns how many. */
  sweep(days = KEPT_DAYS, now = Date.now()) {
    if (!this.dir || !existsSync(this.dir)) return 0;
    let removed = 0;
    for (const name of readdirSync(this.dir)) {
      const file = join(this.dir, name);
      try {
        if (now - statSync(file).mtimeMs < days * 86400000) continue;
        rmSync(file, { force: true });
        removed++;
      } catch {
        // Gone already.
      }
    }
    return removed;
  }
  /**
   * The model meter's line for a tool result: the one it was first sent with, or `make()` kept as
   * that line (null: none is made). A line, once sent, goes with its result on every later request.
   */
  meterLine(bridge, id, make = null) {
    const state = this.state(bridge);
    if (!state || !id) return null;
    const kept = state.meter.get(id);
    if (kept || !make) return kept ?? null;
    const line = make();
    if (typeof line !== "string" || !line) return null;
    while (state.meter.size >= MAX_METER_LINES) state.meter.delete(state.meter.keys().next().value);
    state.meter.set(id, line);
    if (!state.settings?.temporary && this.file(bridge)) this.later(bridge, SOON_MS);
    return line;
  }
}

/** The registry the app's Botkins harness and gateway share. */
export const botkinsContexts = new BotkinsContexts();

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
 * Leaves out older images past the Botkins legacy harness's limit (capImages, MAX_IMAGES), in place.
 * With a session's `state`, images are left out in batches and stay left out, as on Botkins legacy.
 * Returns how many images were left out of this request.
 */
export function capBotkinsImages(body, api, state = null) {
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
 * The request as the Botkins legacy harness's projected context entries (planMicroCompaction's input),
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
 * Clears stale tool output the way the Botkins legacy harness's micro-compaction does, in place: results
 * the session cleared before are cleared again (the cached prefix holds), and when the cache is
 * cold or the conversation is past its trigger, planMicroCompaction picks the next batch. Without a
 * session's state nothing is cleared: a sweep that isn't remembered would bust the cache each time.
 * Returns { reapplied, cleared, reason }.
 */
export function compactBotkinsResults(body, api, state, { cacheRetention = "short", now = Date.now(), warming = false } = {}) {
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
  // At five minutes a short cache already looks cold. A keep-alive must
  // replay earlier edits without initiating a new sweep that loses the prefix.
  if (warming) return { reapplied, cleared: 0, reason: null };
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
 * Fits one Botkins request as the Botkins legacy harness fits its own: stale tool output cleared first (the
 * session's earlier stubs, then any new batch), then only the newest of the images left. A cleared
 * result's images are gone, so they never count toward the limit or move the cached prefix, as on
 * Botkins legacy, whose cap sees the conversation with its context edits applied. `state` is the
 * session's (BotkinsContexts.state), or null without a bridge. Returns { reapplied, cleared, reason,
 * imagesLeftOut, changed }.
 */
export function fitBotkinsRequest(body, api, state, { cacheRetention = "short", now = Date.now(), warming = false } = {}) {
  const mark = () => (state ? state.cleared.size + ":" + state.images.evicted.size + ":" + state.resultsAtSweep : "");
  const before = mark();
  const compacted = compactBotkinsResults(body, api, state, { cacheRetention, now, warming });
  const imagesLeftOut = capBotkinsImages(body, api, state?.images ?? null);
  if (state) state.lastAt = now;
  // `changed`: the session's state now says to send something other than before (BotkinsContexts.keep).
  return { ...compacted, imagesLeftOut, changed: mark() !== before };
}
