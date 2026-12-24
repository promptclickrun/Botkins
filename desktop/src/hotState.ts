// The window's state is kept up to date from two kinds of message (desktop/window-push.mjs): the whole
// state when something that does not change every few milliseconds changed, and, while a bot streams, a
// small "hot" message with only what moves: the live text, thinking, requests and the running turns'
// steps. This puts a hot message onto the state the window has, keeping every object that did not change.
import type { Run, State, Step } from "./types";
import { applyList, positions, sameOrder, type ListChange } from "../shared/windowLists.mjs";

const plain = (value: object) => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * `next`, with every part of it that equals the same part of `prev` replaced by that very object.
 * Data that crossed from the main process is all new objects; this gives back the old ones for what
 * did not change, so `===` says what changed and React renders only that. Lists of things with an
 * `id` are matched by it (a chat added at the top moves the rest); other lists by place.
 */
export function share<T>(prev: unknown, next: T): T {
  if (prev === next || typeof next !== "object" || next === null || typeof prev !== "object" || prev === null) return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(prev)) return next;
    const keyed = typeof (next[0] as { id?: unknown } | undefined)?.id === "string" && typeof (prev[0] as { id?: unknown } | undefined)?.id === "string";
    const before = keyed ? new Map<string | undefined, unknown>(prev.map((item: { id?: string }) => [item?.id, item])) : null;
    const out = next.map((item, index) => share(before ? before.get((item as { id: string })?.id) : prev[index], item));
    return (out.length === prev.length && out.every((item, index) => item === prev[index]) ? prev : out) as T;
  }
  if (Array.isArray(prev) || !plain(next) || !plain(prev)) return next;
  const before = prev as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const keys = Object.keys(after);
  let same = keys.length === Object.keys(before).length;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = share(before[key], after[key]);
    out[key] = value;
    if (value !== before[key] || !Object.hasOwn(before, key)) same = false;
  }
  return (same ? prev : out) as T;
}

/**
 * A running turn's thinking block that grew (`from` is its text's length before, `add` what follows),
 * or a block that is new or changed otherwise (`entry`), at its place in `reasoning`.
 */
export type ThoughtPatch = { at: number; from?: number; add?: string; entry?: NonNullable<Run["reasoning"]>[number] };
/**
 * What changed of one running turn: its fields but the steps (whole), or only its thinking as
 * patches; the order of its steps, and the steps that changed.
 */
export type HotRun = { id: string; rest?: Record<string, unknown>; reasoning?: ThoughtPatch[]; order?: string[] | null; steps?: Step[] };
/**
 * A hot message. It applies to the whole state numbered `base` (every whole state carries its `seq`,
 * and a hot message does not change it), and to nothing else. `fields` holds the top-level fields that changed: null removes one.
 */
export type HotMessage = {
  base: number;
  seq: number;
  fields?: Record<string, unknown>;
  appends?: { name: "streams" | "thinking"; chat: string; from: number; add: string }[];
  runs?: HotRun[];
  patch?: { set?: Partial<State>; gone?: string[]; lists?: Partial<Record<"chats" | "runs", ListChange>> };
};

function mergeRun(prev: Run, patch: HotRun): Run | null {
  const { steps: prevSteps, ...prevRest } = prev;
  let rest = patch.rest ? share(prevRest, patch.rest as typeof prevRest) : prevRest;
  if (patch.reasoning?.length) {
    const list = [...(rest.reasoning ?? [])];
    for (const { at, from, add, entry } of patch.reasoning) {
      if (entry) list[at] = share(list[at], entry);
      else {
        const old = list[at];
        // A block the window does not have as it was: it missed a message, and asks for the whole state.
        if (!old || typeof old.text !== "string" || old.text.length !== from) return null;
        list[at] = { ...old, text: old.text + (add ?? "") };
      }
    }
    for (let i = 0; i < list.length; i++) if (!list[i]) return null;
    rest = { ...rest, reasoning: list };
  }
  let steps = prevSteps;
  if (patch.order !== undefined || patch.steps?.length) {
    if (patch.order === null) steps = undefined;
    else {
      const old = new Map((prevSteps ?? []).map((step) => [step.id, step]));
      const changed = new Map((patch.steps ?? []).map((step) => [step.id, step]));
      const list: Step[] = [];
      for (const id of patch.order ?? (prevSteps ?? []).map((step) => step.id)) {
        const step = changed.has(id) ? share(old.get(id), changed.get(id)!) : old.get(id);
        // A step the window never had: it missed a message, and asks for the whole state.
        if (!step) return null;
        list.push(step);
      }
      steps = prevSteps && list.length === prevSteps.length && list.every((step, index) => step === prevSteps[index]) ? prevSteps : list;
    }
  }
  if (rest === prevRest && steps === prevSteps) return prev;
  return steps === undefined ? (rest as Run) : { ...(rest as Run), steps };
}

/**
 * The state with a hot message applied; the same object when nothing changed. Null when the message
 * does not fit the state (a turn it names is not there): the caller asks for the whole state.
 */
export function applyHot(state: State, hot: HotMessage): State | null {
  if (hot.patch) {
    const { set, gone, lists } = hot.patch;
    const next = { ...state, ...set, seq: hot.seq };
    for (const key of gone ?? []) Reflect.deleteProperty(next, key);
    for (const key of ["chats", "runs"] as const) {
      const list = lists?.[key];
      if (!list) continue;
      const rows = applyList<State["chats"][number] | Run>(state[key], list);
      if (!rows) return null;
      Object.assign(next, { [key]: rows });
    }
    return next;
  }
  const next: Record<string, unknown> = { ...state };
  let changed = false;
  for (const [name, value] of Object.entries(hot.fields ?? {})) {
    if (value === null) {
      if (name in next) {
        delete next[name];
        changed = true;
      }
      continue;
    }
    const shared = share(next[name], value);
    if (shared !== next[name]) {
      next[name] = shared;
      changed = true;
    }
  }
  for (const { name, chat, from, add } of hot.appends ?? []) {
    let map = next[name] as Record<string, string>;
    if (!map || !Object.hasOwn(map, chat)) return null;
    const previous = map[chat];
    if (from !== 0 && previous.length !== from) return null;
    if (map === state[name]) map = { ...map };
    map[chat] = from === 0 ? add : previous + add;
    next[name] = map;
    changed = true;
  }
  if (hot.runs?.length) {
    let runs = state.runs;
    for (const patch of hot.runs) {
      const at = positions(runs).get(patch.id);
      if (at === undefined) return null;
      const merged = mergeRun(runs[at], patch);
      if (!merged) return null;
      if (merged !== runs[at]) {
        if (runs === state.runs) runs = sameOrder(runs, runs.slice());
        runs[at] = merged;
      }
    }
    if (runs !== state.runs) {
      next.runs = runs;
      changed = true;
    }
  }
  return changed ? (next as State) : state;
}

const hostOf = (state?: State) => (state?.remote?.unified ? "unified" : (state?.remote?.using?.id ?? "local"));
type Listener = () => void;

/** One IPC sequence for the window. The workspace reads activity (absent, empty, or writing);
 * only the live reply row reads the body. Both snapshots advance before either is published. */
export class WindowState {
  private current?: State;
  private lastWorkspace?: State;
  private seq = 0;
  private listeners = new Set<Listener>();
  private rows = new Map<string, Set<Listener>>();
  private live = new Map<string, Set<Listener>>();
  private liveSeen = new Map<string, number>();

  workspace = () => this.lastWorkspace;
  subscribe = (fn: Listener) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  text(host: string, chat: string) {
    return host === hostOf(this.current) ? this.current?.streams[chat] ?? "" : "";
  }
  /** Whether a streaming body is currently open (in-progress) for `chat` on `host`. */
  streaming(host: string, chat: string) {
    return host === hostOf(this.current) && this.current?.streams !== undefined && Object.hasOwn(this.current.streams, chat);
  }
  subscribeText(chat: string, fn: Listener) {
    const listeners = this.rows.get(chat) ?? new Set<Listener>();
    this.rows.set(chat, listeners);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
      if (!listeners.size) this.rows.delete(chat);
    };
  }

  whole(received: State, observe?: (next: State) => void) {
    if (received.seq !== undefined && received.seq < this.seq) return;
    const next = share(this.current, received);
    this.seq = received.seq ?? this.seq;
    this.publish(next, true, observe);
  }

  /** False when a delta was missed or does not fit: fetch a numbered full snapshot. */
  hot(hot: HotMessage, observeQueue?: (next: State) => void, observeState?: (next: State) => void): boolean {
    if (hot.seq <= this.seq) return true;
    const prev = this.current;
    if (!prev || prev.seq !== hot.base || hot.seq !== this.seq + 1) return false;
    const next = applyHot(prev, hot);
    if (!next) return false;
    this.seq = hot.seq;
    if (next === prev) return true;
    const live = liveChats(prev, next, hot);
    this.publish(next, !live, hot.patch ? observeState : next.queued !== prev.queued ? observeQueue : undefined, live ?? undefined);
    return true;
  }

  /**
   * Thinking that grew (`state.thinking` and the running turn's `reasoning`) is shown only in its
   * own chat, so it does not wake the whole window: `fn` hears of it for `chat` ("*" for every chat).
   * The workspace snapshot already holds it when the window draws for this or any other reason.
   */
  subscribeLive(chat: string, fn: Listener) {
    const listeners = this.live.get(chat) ?? new Set<Listener>();
    this.live.set(chat, listeners);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
      if (!listeners.size) this.live.delete(chat);
    };
  }
  /** A number that changes each time `chat`'s thinking does ("*": anyone's; "": never). */
  liveVersion(chat: string) {
    return chat ? (this.liveSeen.get(chat) ?? 0) : 0;
  }

  private publish(next: State, workspaceChanged: boolean, observe?: (next: State) => void, live?: LiveChange) {
    const prev = this.current;
    this.current = next;
    if (workspaceChanged || live?.thought.size) this.lastWorkspace = next;
    observe?.(next);
    if (workspaceChanged) for (const fn of this.listeners) fn();
    else if (live?.thought.size) {
      this.liveSeen.set("*", (this.liveSeen.get("*") ?? 0) + 1);
      for (const chat of live.thought) this.liveSeen.set(chat, (this.liveSeen.get(chat) ?? 0) + 1);
      for (const fn of this.live.get("*") ?? []) fn();
      for (const chat of live.thought) for (const fn of this.live.get(chat) ?? []) fn();
    }
    const switched = hostOf(prev) !== hostOf(next);
    if (!switched && prev?.streams === next.streams) return;
    for (const [id, listeners] of this.rows) {
      if (switched || prev?.streams[id] !== next.streams[id]) for (const fn of listeners) fn();
    }
  }
}

/** What a live-only hot message changed: the chats whose thinking did. */
type LiveChange = { thought: Set<string> };

const sameKeys = (a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined) => {
  const ka = Object.keys(a ?? {});
  return ka.length === Object.keys(b ?? {}).length && ka.every((id) => Object.hasOwn(b ?? {}, id));
};

/**
 * Whether a hot message changed only text that grows while a bot works, and in which chats: the
 * reply's text (as long as no reply started or ended, and none went from empty to written, which
 * moves an avatar), the thinking text, and a running turn's thinking (`reasoning`), nothing else of
 * it. Null when it changed anything else, which the whole window hears of.
 */
export function liveChats(prev: State, next: State, hot: HotMessage): LiveChange | null {
  if (hot.patch) return null;
  for (const key of Object.keys(hot.fields ?? {})) if (key !== "streams" && key !== "thinking") return null;
  const before = prev.streams, after = next.streams;
  if (before !== after && (!sameKeys(before, after) || Object.keys(before).some((id) => !!before[id] !== !!after[id]))) return null;
  const thought = new Set<string>();
  if (prev.thinking !== next.thinking) {
    const a = prev.thinking ?? {}, b = next.thinking ?? {};
    for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[id] !== b[id]) thought.add(id);
  }
  if (prev.runs !== next.runs) {
    if (prev.runs.length !== next.runs.length) return null;
    const touched = hot.runs?.map(run => positions(next.runs).get(run.id));
    for (const i of touched ?? next.runs.keys()) {
      if (i === undefined) return null;
      const a = prev.runs[i], b = next.runs[i];
      if (a === b) continue;
      if (a.id !== b.id || a.steps !== b.steps) return null;
      const keys = Object.keys(b) as (keyof Run)[];
      if (keys.length !== Object.keys(a).length || keys.some((key) => key !== "reasoning" && a[key] !== b[key])) return null;
      thought.add(b.chatId);
    }
  }
  return { thought };
}
