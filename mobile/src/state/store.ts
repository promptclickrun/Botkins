// What the phone knows about the computer right now. The link fills it (src/state/link.ts) and
// screens read it through the hooks in src/state/hooks.ts.
import { PendingSends } from "../../link-host/pending-sends";
import { create } from "zustand";
import type { LinkRoute, LinkState, Pairing } from "@/link/client";
import type { ChatContext, ChatDetail, Live, Message, ModelInfo, Parts, ProviderStatus, ReasoningView, Run, SkillInfo } from "@/link/types";
import type { UnifiedHostStatus } from "./unified";
import { FOLLOWING_CAP } from "../../../desktop/src/shared/following";

/** A chat's messages as loaded so far: a run of them ending at the newest. */
export type ChatView = {
  activeFork?: string;
  /** Goes up when a message was taken out of the chat: what is held by index from before is stale. */
  layout?: number;
  /** The index, in the whole chat, of the first message held. */
  from: number;
  total: number;
  messages: Message[];
  runs: Record<string, Run>;
  todos?: ChatDetail["todos"];
  /** The side pane a bot opened beside this chat ("side-pane-v1"). */
  pane?: ChatDetail["pane"];
  loadingEarlier?: boolean;
};

/** `action` is a way back the toast offers, such as Undo. */
export type Toast = { id: number; text: string; tone: "info" | "success" | "error"; action?: { label: string; run: () => void } };

export type QuietLive = Omit<Live, "streams" | "thinking"> & { streams: Record<string, boolean>; thinking: Record<string, boolean> };
export type PhoneParts = Omit<Parts, "live"> & { live: QuietLive };
type ChatText = { stream: string; thinking: string; answerId?: string; segmentId?: string };

export type AppState = {
  /** Saved choices and the pairing were read from the phone's storage. */
  booted: boolean;
  /** The computer in use. The phone follows one computer at a time. */
  pairing: Pairing | null;
  /** Wake and reconnect deltas establish the current requests before new ones may interrupt. */
  pendingBaselines?: readonly string[];
  /** A temporary guest, never a personal computer or a profile enrollment. */
  hostedDemo: boolean;
  /** Every computer this phone is paired with, in the order they were paired. */
  pairings: Pairing[];
  /** True when unified mode is on and at least two paired computers are included. */
  unified: boolean;
  /** Per-computer status while unified mode is enabled. */
  unifiedHosts: UnifiedHostStatus[];
  /** Active host-scoped Settings target (mirrors prefs.settingsHost so pure store consumers don't need to import expo-backed prefs). */
  settingsHostId: string | null;
  link: LinkState;
  /** How the phone reaches the computer right now: null while there is no session. */
  route: LinkRoute | null;
  /**
   * The first state arrived from the computer since the app started. Live data only: a gate that
   * writes to the computer or to the widgets waits for this, never for `hydrated`.
   */
  synced: boolean;
  /**
   * `parts` and `chats` came from the boot cache (src/state/bootCache.ts) and may be drawn before
   * the link syncs. A screen that only shows things waits for `synced || hydrated` (useReady).
   */
  hydrated: boolean;
  parts: Partial<PhoneParts>;
  texts: Record<string, ChatText | undefined>;
  chats: Record<string, ChatView | undefined>;
  /**
   * Chats whose page in `chats` came from the device (the chat cache, src/state/chatCache.ts, or the
   * boot cache) and that the computer has not sent in this session yet: the chat's id and when the
   * device's copy was saved. The entry goes as soon as the computer's page arrives. A screen can say
   * "from this phone" or hold an action that needs the live chat while it is here.
   */
  fromDevice: Record<string, number | undefined>;
  /** The turn a chat is working on right now. */
  running: Record<string, Run | null | undefined>;
  /**
   * A watched chat's context window, sent apart from its list row by a computer with
   * "chat-summary-deltas-v1" ("context:<id>"). Read it through `chatContext`: an older computer has it in the row.
   */
  contexts: Record<string, ChatContext | undefined>;
  /** Lists the computer is asked for (they aren't part of the synced state), paired with the host ID that supplied them. */
  models?: ModelInfo[];
  modelsHostId?: string | null;
  providers?: ProviderStatus[];
  providersHostId?: string | null;
  skills?: SkillInfo[];
  skillsHostId?: string | null;
  toast: Toast | null;
};

export const useApp = create<AppState>(() => ({
  booted: false,
  pairing: null,
  hostedDemo: false,
  pairings: [],
  unified: false,
  unifiedHosts: [],
  settingsHostId: null,
  link: "connecting",
  route: null,
  synced: false,
  hydrated: false,
  parts: {},
  texts: {},
  chats: {},
  fromDevice: {},
  running: {},
  contexts: {},
  toast: null,
}));

// What is kept about one computer outside this store (its wiki pages, its plans and limits). Each is
// emptied when the phone starts using another computer, so nothing of the last one is shown.
const resets = new Set<() => void>();
/** Registers a cache to empty when the computer in use changes. */
export const onComputerChange = (reset: () => void) => void resets.add(reset);
export function forgetComputer() {
  for (const reset of resets) reset();
}

// Who hears of chats the computer took away: deleted, or no longer the person's to see.
const goneListeners = new Set<(ids: string[]) => void>();
/**
 * Calls `listener` with the ids of chats the computer took away (a chat missing from a new live list,
 * or its page sent as null): deleted, or one the person was removed from. Not called for a chat the
 * phone let go of itself. Returns a function that stops it.
 */
export function onChatsGone(listener: (ids: string[]) => void) {
  goneListeners.add(listener);
  return () => void goneListeners.delete(listener);
}

export const pendingSends = new PendingSends<Message & { clientMessageId: string; stopOnSend?: boolean }>();
onComputerChange(() => pendingSends.clear());
useApp.subscribe((state, prev) => {
  if (state.chats === prev.chats && state.parts.live === prev.parts.live) return;
  for (const id of pendingSends.chatIds()) {
    const chat = state.chats[id];
    pendingSends.observe(id, chat?.from ?? 0, chat?.messages ?? [], state.parts.live?.queued[id] ?? []);
  }
});

/**
 * Joins a fresh page of a chat onto what is already loaded, keeping earlier pages.
 *
 * The computer sends a chat's page whole whenever anything in it changes: a reply lands, and all 60
 * messages and their runs come again as new objects. Each message and run that is the same as the
 * one held stays that object, so only the rows that changed are drawn again (66 of 90 rows were,
 * for one new reply); and the same page again is the chat as it is held, so nothing is.
 */
export function mergeChat(held: ChatView | undefined, next: ChatDetail): ChatView {
  const runs: Record<string, Run> = {};
  for (const run of next.runs) runs[run.id] = kept(held?.runs[run.id], run);
  const pane = kept(held?.pane, next.pane);
  const fresh: ChatView = { ...(next.activeFork && { activeFork: next.activeFork }), ...(next.layout !== undefined && { layout: next.layout }), from: next.from, total: next.total, messages: next.messages, runs, todos: kept(held?.todos, next.todos), ...(pane && { pane }) };
  // Earlier messages stay when the new page continues the same chat without a gap. A message taken out (a project
  // card moved to the end) shifts every index after it, so earlier pages held by index are dropped then.
  if (!held || next.activeFork !== held.activeFork || next.layout !== held.layout || next.from < held.from || next.from > held.from + held.messages.length || next.total < held.total) return fresh;
  const before = next.from - held.from;
  const nextSurfaceIds = new Set<string>();
  for (const message of next.messages) {
    if (!message.a2uiSurfaces?.length) continue;
    for (const surface of message.a2uiSurfaces) {
      if (surface?.surfaceId && !surface.deleted) nextSurfaceIds.add(surface.surfaceId);
    }
  }
  const earlier = held.messages.slice(0, before).map((message) => {
    if (!nextSurfaceIds.size || !message.a2uiSurfaces?.some((surface) => surface?.surfaceId && nextSurfaceIds.has(surface.surfaceId))) {
      return message;
    }
    const remaining = message.a2uiSurfaces.filter((surface) => !surface?.surfaceId || !nextSurfaceIds.has(surface.surfaceId));
    const updated: Message = { ...message };
    if (remaining.length) updated.a2uiSurfaces = remaining;
    else delete updated.a2uiSurfaces;
    if (updated.textFromCards && !remaining.length && !updated.actionCard && !updated.attachments?.length && !updated.mentions?.length) {
      updated.text = "[SILENT]";
      delete updated.textFromCards;
    }
    return updated;
  });
  const merged: ChatView = {
    ...fresh,
    from: held.from,
    messages: [...earlier, ...next.messages.map((message, index) => kept(held.messages[before + index], message))],
    runs: { ...held.runs, ...runs },
  };
  const same =
    merged.total === held.total && merged.todos === held.todos && merged.pane === held.pane &&
    merged.messages.length === held.messages.length && merged.messages.every((message, index) => message === held.messages[index]) &&
    Object.keys(merged.runs).length === Object.keys(held.runs).length && next.runs.every((run) => merged.runs[run.id] === held.runs[run.id]);
  return same ? held : merged;
}

/** Parsed JSON has no cycles. Compare map keys independently of insertion order. */
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" || Array.isArray(left) !== Array.isArray(right)) return false;
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
}

/** What was held, when what came says the same: whatever is drawn from it is then not drawn again. */
function kept<T>(held: T | undefined, next: T): T {
  return held !== undefined && sameValue(held, next) ? held : next;
}

/**
 * A list from the computer again. It comes whole whenever one row changes (the list of chats did with
 * every model call of any bot, while a chat's summary held its context; with "chat-summary-deltas-v1"
 * only the changed rows come and the link puts the list together), and every row was a new
 * object: every chat's row on Home and Chats, and the open chat's screen, were drawn again. A row
 * that didn't change stays the same object, and so does the list when none did. Rows are matched by
 * their `id`; a list of anything else is taken as it comes.
 */
function keptRows(held: unknown, next: unknown): unknown {
  if (held === next) return held;
  if (!Array.isArray(held) || !Array.isArray(next) || !held.length || !next.length) return next;
  const idOf = (row: unknown) => (row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string" ? (row as { id: string }).id : undefined);
  const byId = new Map<string, unknown>();
  for (const row of held) {
    const id = idOf(row);
    if (id !== undefined) byId.set(id, row);
  }
  if (!byId.size) return next;
  let same = held.length === next.length;
  const rows = next.map((row, index) => {
    const id = idOf(row);
    const now = id === undefined ? row : kept(byId.get(id), row);
    if (now !== held[index]) same = false;
    return now;
  });
  return same ? held : rows;
}

function normalizeLive(live: Live | QuietLive, previous?: QuietLive): QuietLive {
  const flags = (map: Record<string, string | boolean>) => Object.fromEntries(Object.entries(map).map(([id, text]) => [id, !!text]));
  const next = { ...live, streams: flags(live.streams), thinking: flags(live.thinking) };
  if (!previous) return next;
  const keys = Object.keys(next) as (keyof QuietLive)[];
  let changed = keys.length !== Object.keys(previous).length;
  for (const key of keys) {
    if (sameValue(next[key], previous[key])) Object.assign(next, { [key]: previous[key] });
    else changed = true;
  }
  return changed ? next : previous;
}

/**
 * Takes in the parts the computer sent. `live` false is for parts that are not the computer's word
 * yet (unified mode's merge while every computer still shows its boot cache): they are drawn, and
 * `synced` stays as it was. `keep` names hydrated part keys that the host verified unchanged on
 * an incremental cold resume (present in the host's live version map).
 */
export function applyParts(
  incoming: Record<string, unknown>,
  { live = true, keep }: { live?: boolean; keep?: ReadonlySet<string> } = {},
) {
  const gone: string[] = [];
  useApp.setState((state) => {
    let parts = state.parts;
    // The first live sync (it always carries `meta`) replaces the boot cache: keep only parts the
    // host sent or verified unchanged via a matching cold-resume checkpoint; anything else goes.
    if (live && !state.synced && state.hydrated && "meta" in incoming) {
      for (const key of Object.keys(parts)) {
        if (key in incoming || key === "live" || keep?.has(key)) continue;
        if (parts === state.parts) parts = { ...parts };
        delete (parts as Record<string, unknown>)[key];
      }
    }
    let texts = state.texts;
    const putText = (id: string, next: ChatText | null) => {
      const held = texts[id];
      if (held?.stream === next?.stream && held?.thinking === next?.thinking &&
          held?.answerId === next?.answerId && held?.segmentId === next?.segmentId) return;
      if (texts === state.texts) texts = Object.assign(Object.create(null), texts);
      if (next) texts[id] = next;
      else delete texts[id];
    };
    let chats = state.chats;
    let fromDevice = state.fromDevice;
    let running = state.running;
    let contexts = state.contexts;
    gone.length = 0;
    for (const [name, value] of Object.entries(incoming)) {
      if (name === "live") {
        const live = value as Live | QuietLive;
        const normalized = normalizeLive(live, parts.live);
        if (normalized !== parts.live) parts = { ...parts, live: normalized };
        for (const id of new Set([...Object.keys(texts), ...Object.keys(live.streams), ...Object.keys(live.thinking)])) {
          const stream = live.streams[id];
          const thinking = live.thinking[id];
          if (typeof stream === "string" || typeof thinking === "string") {
            putText(id, { stream: typeof stream === "string" ? stream : "", thinking: typeof thinking === "string" ? thinking : "" });
          } else if (!(id in live.streams) && !(id in live.thinking)) putText(id, null);
        }
      } else if (name.startsWith("text:")) {
        putText(name.slice(5), value as ChatText | null);
      } else if (name.startsWith("chat:")) {
        const id = name.slice(5);
        const merged = value ? mergeChat(chats[id], value as ChatDetail) : undefined;
        if (merged !== chats[id] || !(id in chats)) chats = { ...chats, [id]: merged };
        // The computer's page: the device's copy is no longer what is shown.
        if (fromDevice[id] !== undefined) {
          if (fromDevice === state.fromDevice) fromDevice = { ...fromDevice };
          delete fromDevice[id];
        }
        if (!value) gone.push(id);
      } else if (name.startsWith("run:")) {
        const id = name.slice(4);
        const nextRun = (value as Run | null) ?? null;
        if (!sameValue(running[id], nextRun)) running = { ...running, [id]: nextRun };
      } else if (name.startsWith("context:")) {
        const id = name.slice(8);
        const next = (value as ChatContext | null) ?? undefined;
        if (sameValue(contexts[id], next)) continue;
        contexts = { ...contexts };
        if (next) contexts[id] = next;
        else delete contexts[id];
      } else if (name.startsWith("reasoning:")) {
        const id = name.slice(10);
        const held = running[id];
        const view = value as ReasoningView | null;
        if (held && (!view || held.id === view.run)) {
          if (view) running = { ...running, [id]: { ...held, reasoning: view.items } };
          else if (held.status === "Working") running = { ...running, [id]: { ...held, reasoning: undefined } };
        }
      } else {
        const held = (parts as Record<string, unknown>)[name];
        const rows = keptRows(held, value);
        if (rows === held && held !== undefined) continue;
        if (parts === state.parts) parts = { ...parts };
        Object.assign(parts, { [name]: rows });
      }
    }
    // Rollback omits this private part rather than sending an empty list. Check the final batch,
    // including a late part delivered after the owner or capability changed.
    if (("meta" in incoming || "improvement" in incoming) && "improvement" in parts &&
        (state.unified || parts.meta?.you?.kind !== "owner" || !parts.meta.capabilities?.includes(FOLLOWING_CAP))) {
      if (parts === state.parts) parts = { ...parts };
      delete parts.improvement;
    }
    // Evict cached/loaded chat pages whose chat disappeared from the authorized live list (deleted or revoked).
    // Only when the list is new (or verified unchanged on the first live resumed sync): a list that
    // says what it said before takes no chat away, and in unified view the whole list comes with every
    // change of any computer, several times a second.
    const liveChats = Array.isArray(incoming.chats)
      ? (incoming.chats as Array<{ id?: unknown }>)
      : !state.synced && keep?.has("chats") && Array.isArray(parts.chats)
        ? (parts.chats as Array<{ id?: unknown }>)
        : null;
    if (live && liveChats && (state.synced ? parts.chats !== state.parts.chats : "meta" in incoming)) {
      const listed = new Set(liveChats.map((row) => row?.id).filter((id): id is string => typeof id === "string"));
      for (const id of Object.keys(chats)) {
        if (chats[id] === undefined || listed.has(id) || Object.hasOwn(incoming, "chat:" + id)) continue;
        if (chats === state.chats) chats = { ...chats };
        delete chats[id];
        gone.push(id);
        if (fromDevice[id] !== undefined) {
          if (fromDevice === state.fromDevice) fromDevice = { ...fromDevice };
          delete fromDevice[id];
        }
      }
    }
    const synced = state.synced || live;
    if (synced === state.synced && parts === state.parts && texts === state.texts && chats === state.chats && fromDevice === state.fromDevice && running === state.running && contexts === state.contexts) return state;
    return { parts, texts, chats, fromDevice, running, contexts, synced };
  });
  if (gone.length) for (const listener of goneListeners) listener([...gone]);
}

let toastId = 0;
export function showToast(text: string, tone: Toast["tone"] = "info", action?: Toast["action"]) {
  const id = ++toastId;
  useApp.setState({ toast: { id, text, tone, action } });
  setTimeout(() => useApp.getState().toast?.id === id && useApp.setState({ toast: null }), action ? 6000 : tone === "error" ? 4200 : 2400);
}

/** A chat's context window: on its own when the computer sends it apart ("chat-summary-deltas-v1"), else in the row. */
export function chatContext(state: Pick<AppState, "contexts">, chat: { id: string; context?: ChatContext } | undefined): ChatContext | undefined {
  return chat ? state.contexts[chat.id] ?? chat.context : undefined;
}
