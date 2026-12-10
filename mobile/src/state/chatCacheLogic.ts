// The chat cache's plain logic: which rows of a chat to write, what to keep in memory, and the limits.
// No React Native imports, so tests run it. chatCacheDb.ts runs the SQL and chatCache.ts ties it to
// the store.
//
// A message has no id of its own: the computer names it by its index in the chat, under the chat's
// fork (`activeFork`) and `layout` (which goes up when a message is taken out and every index after it
// moves). So a row is keyed by (scope, chat, index), and a chat's fork and layout are kept beside its
// rows: when either changes, or the chat has fewer messages than were written, every row of the chat
// is written again. Otherwise only the messages that changed are, found by object identity: the store
// keeps a message that didn't change as the same object (`mergeChat`), so a new message is one row.
import type { Message, Run } from "@/link/types";
import { serverIdsOf } from "./bootCacheLogic";
import type { AppState, ChatView } from "./store";

/** The database's schema. A database made by a newer version, or one that can't be read, is made anew. */
export const CHAT_CACHE_SCHEMA = 1;

export type ChatCacheLimits = {
  /** Messages kept of one chat: its newest. */
  chatMessages: number;
  /** Characters of message and run text kept of one chat (what reading it back costs). */
  chatBytes: number;
  /** Chats kept in all: the least recently opened go first. */
  cacheChats: number;
  /** Characters kept in all. */
  cacheBytes: number;
  /** A chat not opened for this long goes. */
  maxAgeMs: number;
};

/**
 * 300 messages is five pages the person loaded with "load earlier"; 768 K characters holds that for
 * all but chats full of tool cards. 600 chats and 64 M characters is half of a workspace of 1,200
 * chats, the half the person opened most recently, in less space than a few photos.
 */
export const CHAT_LIMITS: ChatCacheLimits = {
  chatMessages: 300,
  chatBytes: 768 * 1024,
  cacheChats: 600,
  cacheBytes: 64 * 1024 * 1024,
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
};

/** Messages read back for a chat being opened: the page the computer sends. Earlier ones are read by range. */
export const FIRST_READ = 60;
/** A chat's page is written once it has not changed for this long… */
export const SAVE_SETTLE_MS = 2_000;
/** …or after this long, whatever keeps changing. */
export const SAVE_MAX_WAIT_MS = 10_000;
/** A chat left this long holds only its newest page in memory. */
export const TRIM_AFTER_MS = 45_000;
/** A chat left this long is let go from memory: it comes back from the device. */
export const RELEASE_AFTER_MS = 3 * 60_000;
/** The chats opened last that stay in memory however long ago they were left. */
export const KEEP_RECENT = 4;

/** Which computers' chats a row belongs to: the topology (one computer, or unified view's set) and its primary. */
export type CacheScope = { key: string; servers: string[] };

/** `single:<id>|`, or `unified:<ids>|<primary>`: ids in unified view are scoped for that primary. */
export function cacheScopeOf(topology: { key: string; primaryId: string | null }): CacheScope {
  return { key: topology.key + "|" + (topology.primaryId ?? ""), servers: serverIdsOf(topology.key) };
}

/** What the device holds of one chat, apart from its rows. */
export type DiskChat = {
  fork: string;
  layout: number | null;
  /** The first and one past the last message index held. */
  lo: number;
  hi: number;
  total: number;
  savedAt: number;
};

/** What was last written of a chat in memory: the objects, so the next write is only what changed. */
export type Written = {
  disk: DiskChat | null;
  /** Messages before this index are not written: the chat is over its cap and they were cut. */
  floor: number;
  messages: Map<number, Message>;
  runs: Map<string, Run>;
  todos: unknown;
};

export type ChatWrite = {
  /** Remove every row of the chat first. */
  reset: boolean;
  head: DiskChat & { todos: string | null };
  messages: { idx: number; body: string }[];
  /** `at`: the last message index that names the run, so it goes when that message is cut. */
  runs: { id: string; at: number; body: string }[];
  next: Written;
};

const forkOf = (view: { activeFork?: string }) => view.activeFork ?? "";
const layoutOf = (view: { layout?: number }) => view.layout ?? null;

/** The runs a message names. */
export function runIdsOf(message: Message): string[] {
  const ids: string[] = [];
  if (message.runId) ids.push(message.runId);
  if (message.steeredRunId) ids.push(message.steeredRunId);
  if (message.proactiveRunId) ids.push(message.proactiveRunId);
  return ids;
}

/**
 * The rows to write for `view`, or null when the device already holds it. Each changed message is
 * made into text here, once. The side pane, loading flags and text being streamed are never kept.
 */
export function planChatWrite(written: Written, view: ChatView, now: number): ChatWrite | null {
  const disk = written.disk;
  const fork = forkOf(view);
  const layout = layoutOf(view);
  const end = view.from + view.messages.length;
  const reset = !disk || disk.fork !== fork || disk.layout !== layout || view.total < disk.total || view.from > disk.hi || end < disk.hi;
  const floor = reset ? 0 : written.floor;
  const known = reset ? new Map<number, Message>() : written.messages;
  const knownRuns = reset ? new Map<string, Run>() : written.runs;
  const messages: ChatWrite["messages"] = [];
  const nextMessages = new Map<number, Message>();
  const named = new Map<string, number>();
  for (let i = 0; i < view.messages.length; i++) {
    const idx = view.from + i;
    if (idx < floor) continue;
    const message = view.messages[i]!;
    nextMessages.set(idx, message);
    for (const id of runIdsOf(message)) named.set(id, idx);
    if (known.get(idx) !== message) messages.push({ idx, body: JSON.stringify(message) });
  }
  const runs: ChatWrite["runs"] = [];
  const nextRuns = new Map<string, Run>();
  for (const [id, at] of named) {
    const run = view.runs[id];
    if (!run) continue;
    nextRuns.set(id, run);
    if (knownRuns.get(id) !== run) runs.push({ id, at, body: JSON.stringify(run) });
  }
  const lo = reset ? Math.max(view.from, floor) : Math.min(disk!.lo, Math.max(view.from, floor));
  const todosChanged = reset || written.todos !== view.todos;
  const headChanged = reset || disk!.lo !== lo || disk!.hi !== end || disk!.total !== view.total;
  if (!messages.length && !runs.length && !todosChanged && !headChanged) return null;
  const head = { fork, layout, lo, hi: end, total: view.total, savedAt: now, todos: view.todos ? JSON.stringify(view.todos) : null };
  return {
    reset,
    head,
    messages,
    runs,
    next: { disk: { fork, layout, lo, hi: end, total: view.total, savedAt: now }, floor, messages: nextMessages, runs: nextRuns, todos: view.todos },
  };
}

/** The view a chat's rows make: the newest contiguous run of messages and the runs they name. */
export function viewFromRows(disk: DiskChat & { todos: string | null }, rows: { idx: number; body: string }[], runs: { run_id: string; body: string }[]): ChatView | null {
  // Only a run that ends at the chat's newest message held: a hole means rows were cut or lost.
  let start = rows.length;
  while (start > 0 && rows[start - 1]!.idx === (start === rows.length ? disk.hi - 1 : rows[start]!.idx - 1)) start--;
  const kept = rows.slice(start);
  if (!kept.length) return null;
  const messages = kept.map((row) => JSON.parse(row.body) as Message);
  const named = new Set(messages.flatMap(runIdsOf));
  const byId: Record<string, Run> = {};
  for (const run of runs) if (named.has(run.run_id)) byId[run.run_id] = JSON.parse(run.body) as Run;
  return {
    ...(disk.fork && { activeFork: disk.fork }),
    ...(disk.layout !== null && { layout: disk.layout }),
    from: kept[0]!.idx,
    total: disk.total,
    messages,
    runs: byId,
    ...(disk.todos && { todos: JSON.parse(disk.todos) as ChatView["todos"] }),
  };
}

type LiveState = Pick<AppState, "parts">;

/** A reply is being written in the chat: its page is not final, so it is not written yet. */
export function midReply(state: LiveState, chatId: string): boolean {
  const live = state.parts.live;
  return !!live && (live.active.includes(chatId) || chatId in live.streams);
}

/** The chat has something under way the person may come back to at once: it stays in memory. */
export function busyChat(state: LiveState, chatId: string, pending: ReadonlySet<string>): boolean {
  const live = state.parts.live;
  return midReply(state, chatId) || pending.has(chatId) || !!live?.queued[chatId]?.length || !!live?.requests.some((request) => request.chatId === chatId);
}

/** The newest `keep` messages of a view and the runs they name (what is held of a chat that was left). */
export function newestPage(view: ChatView, keep = FIRST_READ): ChatView {
  if (view.messages.length <= keep) return view;
  const messages = view.messages.slice(-keep);
  const named = new Set(messages.flatMap(runIdsOf));
  const runs: ChatView["runs"] = {};
  for (const [id, run] of Object.entries(view.runs)) if (named.has(id)) runs[id] = run;
  const { loadingEarlier: _loading, ...rest } = view;
  return { ...rest, from: view.from + view.messages.length - messages.length, messages, runs };
}

/**
 * What to do with the chats held in memory: trim those left `TRIM_AFTER_MS` ago to their newest page,
 * let go of those left `RELEASE_AFTER_MS` ago. Only a chat the device holds as it is in memory (written,
 * not waiting to be) is let go; `keep` and busy chats stay whatever.
 */
export function memoryPlan(input: {
  chats: Record<string, ChatView | undefined>;
  now: number;
  leftAt: ReadonlyMap<string, number>;
  keep: ReadonlySet<string>;
  saved: (chatId: string) => boolean;
  busy: (chatId: string) => boolean;
}): { trim: string[]; release: string[] } {
  const trim: string[] = [];
  const release: string[] = [];
  for (const [id, view] of Object.entries(input.chats)) {
    if (!view || input.keep.has(id) || input.busy(id) || !input.saved(id)) continue;
    const left = input.leftAt.get(id);
    if (left === undefined) continue;
    const idle = input.now - left;
    if (idle >= RELEASE_AFTER_MS) release.push(id);
    else if (idle >= TRIM_AFTER_MS && view.messages.length > FIRST_READ && !view.loadingEarlier) trim.push(id);
  }
  return { trim, release };
}
