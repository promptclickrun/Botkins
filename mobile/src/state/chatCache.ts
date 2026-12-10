// The chat cache: every chat the person opened is kept on the device as rows (chatCacheDb.ts), so the
// next time it is opened, in this session or after a restart, it is shown at once and then brought up
// to date by the link. The plain logic is chatCacheLogic.ts; src/state/link.ts makes the one cache the
// app uses and tells it what the person does (opens a chat, leaves it, unpairs a computer).
//
// When rows are written: a chat's page that changed is written once it has settled (SAVE_SETTLE_MS,
// at most SAVE_MAX_WAIT_MS after the first change), when the chat is left, and when the app goes to
// the background. Never while a list is being scrolled (scrollGate.ts), never mid-reply, and only
// once the link has synced live: a page drawn from the boot cache is already on the device.
//
// What is removed: a chat the computer took away (deleted, or one the person was removed from:
// `onChatsGone`), a chat on the device that a live list no longer has (`prune`), and everything of a
// computer that was unpaired or that removed this phone (`forgetServer`). A removal reaches every
// scope the chat was kept under. One that didn't run (the app was closed first, the write failed) is
// made good: a failed one is tried again with the next write, a deleted chat goes with the next
// `prune`, and at launch every scope that names a computer no longer paired goes (`keepOnly`). A
// page being written when its chat is removed is not written after it, and nothing of a computer
// that removed this phone is written again.
//
// Memory: a chat left `TRIM_AFTER_MS` ago keeps only its newest page; one left `RELEASE_AFTER_MS` ago
// is let go, once the device holds it as it is. The chats link.ts names (`keep`: on screen, primed,
// the Home chat, the few opened last) and any chat with a reply, a queued message or a request under
// way stay.
import { type ChatDb, type Gone, type NativeSql, openChatDb } from "./chatCacheDb";
import {
  busyChat,
  CHAT_LIMITS,
  type CacheScope,
  type ChatCacheLimits,
  FIRST_READ,
  memoryPlan,
  midReply,
  newestPage,
  planChatWrite,
  SAVE_MAX_WAIT_MS,
  SAVE_SETTLE_MS,
  TRIM_AFTER_MS,
  type Written,
} from "./chatCacheLogic";
import { isListScrolling, whenScrollIdle } from "./scrollGate";
import { onChatsGone, pendingSends, useApp } from "./store";
import type { Message, Run } from "@/link/types";
import type { WriteItem } from "./chatCacheDb";

export type ChatCacheDeps = {
  /** The SQLite module and the folder for the database, or null on a build without it. Asked once. */
  native: () => NativeSql | null;
  now?: () => number;
  /** Chats that stay in memory however long ago they were left. */
  keep: () => Iterable<string>;
  /** The computer a chat belongs to (unified view scopes ids by computer). */
  hostOf: (chatId: string) => string;
  /** The computer's own id for a chat: the same in single and unified view, so a removal reaches both. */
  rawOf?: (chatId: string) => string;
  /** The computers the phone is paired with now, or null while that isn't known (the keychain is locked). */
  paired?: () => readonly string[] | null;
  /**
   * The computer's list of chats is live (it synced since launch). Only such a list says a chat is gone:
   * in unified view a computer still connecting shows its boot cache, which holds only its newest rows.
   */
  liveHost?: (host: string) => boolean;
  /** Lets go of chats in memory: link.ts runs `apply` knowing it is not a deletion. */
  release?: (apply: () => void) => void;
  limits?: ChatCacheLimits;
};

export type ChatCache = ReturnType<typeof createChatCache>;

const SWEEP_EVERY_MS = 30_000;
/** Chats planned between two turns of the event loop while a batch is made into text. */
const PLAN_SLICE = 6;
const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
/** A timer that doesn't keep a Node process (the tests) alive; on a phone it is a plain timer. */
function unref<T>(handle: T): T {
  if (typeof handle === "object" && handle && "unref" in handle) (handle as { unref?: () => void }).unref?.();
  return handle;
}

export function createChatCache(deps: ChatCacheDeps) {
  const now = deps.now ?? Date.now;
  const limits = deps.limits ?? CHAT_LIMITS;
  const release = deps.release ?? ((apply: () => void) => apply());
  const liveHost = deps.liveHost ?? (() => true);
  const rawOf = deps.rawOf ?? ((chatId: string) => chatId);
  const goneOf = (id: string, host = deps.hostOf(id)): Gone => ({ chatId: id, host, rawId: rawOf(id) });
  let native: NativeSql | null | undefined;
  const nativeOf = () => (native === undefined ? (native = deps.native()) : native);
  let opening: Promise<ChatDb | null> | null = null;
  const database = () => (opening ??= openChatDb(nativeOf()));

  let scope: CacheScope | null = null;
  /** Goes up with each change of scope: work begun for the last one is dropped. */
  let generation = 0;
  /** Chats whose page changed since it was written, and since when. */
  const dirty = new Map<string, number>();
  /** What was last written of each chat held in memory. */
  const written = new Map<string, Written>();
  /** The chats the device holds for this scope, and the computer of each. */
  let onDisk = new Map<string, string>();
  let indexed: Promise<void> | null = null;
  const restores = new Map<string, Promise<boolean>>();
  /** Goes up when a chat is removed: a write or a read begun before then is dropped. */
  const removals = new Map<string, number>();
  /** Computers that removed this phone, or were unpaired: nothing of theirs is written in this scope again. */
  const refused = new Set<string>();
  /** Removals whose write failed: tried again with the next write. */
  let owed: Gone[] = [];
  /** Scopes of computers no longer paired were looked for (once a launch, see ensureIndex). */
  let purged = false;
  const leftAt = new Map<string, number>();
  const openedAt = new Map<string, number>();
  /** True while the cache itself changes the store (a restore, a trim, a release): not a change to write. */
  let own = false;
  const quietly = (apply: () => void) => {
    own = true;
    try {
      apply();
    } finally {
      own = false;
    }
  };
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let sweepTimer: ReturnType<typeof setTimeout> | undefined;
  let flushing: Promise<void> = Promise.resolve();
  let pending: Promise<unknown> = Promise.resolve();
  const track = <T>(work: Promise<T>) => {
    pending = pending.then(() => work).catch(() => {});
    return work;
  };

  function clearTimers() {
    clearTimeout(flushTimer);
    clearTimeout(sweepTimer);
    flushTimer = sweepTimer = undefined;
  }

  function ensureIndex(): Promise<void> {
    if (!scope) return Promise.resolve();
    const at = scope;
    const g = generation;
    return (indexed ??= database()
      .then(async (db) => {
        if (!db) return undefined;
        // Once a launch: what is left of a computer that was unpaired while the app was closed, or
        // whose removal never ran, goes before anything of it can be read back.
        const paired = purged ? null : deps.paired?.() ?? null;
        if (paired) {
          purged = true;
          await db.keepOnly(paired).catch(() => {});
        }
        return db.index(at);
      })
      .then((index) => {
        if (!index || g !== generation) return;
        for (const [id, host] of index) if (!onDisk.has(id) && !removals.has(id)) onDisk.set(id, host);
      })
      .catch(() => {}));
  }

  /** The chats of another computer, or of none: nothing of the last scope is kept in memory. */
  function setScope(next: CacheScope | null) {
    if (next?.key === scope?.key) return;
    generation++;
    scope = next;
    clearTimers();
    dirty.clear();
    written.clear();
    onDisk = new Map();
    indexed = null;
    restores.clear();
    removals.clear();
    refused.clear();
    leftAt.clear();
    openedAt.clear();
  }

  // Only chats that aren't mid-reply count for when to write: a chat mid-reply waits for its end.
  function scheduleFlush() {
    if (!scope || !nativeOf()) return;
    const state = useApp.getState();
    let oldest = Infinity;
    for (const [id, since] of dirty) if (!midReply(state, id)) oldest = Math.min(oldest, since);
    clearTimeout(flushTimer);
    flushTimer = undefined;
    if (oldest === Infinity) return;
    const t = now();
    flushTimer = unref(setTimeout(() => {
      flushTimer = undefined;
      void flush();
    }, Math.max(0, Math.min(t + SAVE_SETTLE_MS, oldest + SAVE_MAX_WAIT_MS) - t)));
  }

  function scheduleSweep() {
    if (sweepTimer || !leftAt.size || !scope || !nativeOf()) return;
    sweepTimer = unref(setTimeout(() => {
      sweepTimer = undefined;
      sweep();
    }, Math.min(SWEEP_EVERY_MS, TRIM_AFTER_MS)));
  }

  /**
   * Writes the chats whose page changed (or only `only`). Waits while a list scrolls unless `force`
   * (the app is going to the background, where nothing scrolls). Calls run one after another.
   */
  function flush({ force = false, only }: { force?: boolean; only?: readonly string[] } = {}): Promise<void> {
    const work = flushing.then(() => writeDirty(force, only)).catch(() => {});
    flushing = work;
    return work;
  }

  async function writeDirty(force: boolean, only?: readonly string[]) {
    const at = scope;
    const g = generation;
    if (!at || (!dirty.size && !owed.length)) return;
    const db = await database();
    if (!db || g !== generation) return;
    await ensureIndex();
    // A removal that failed before is tried again first.
    if (owed.length) {
      const again = owed;
      owed = [];
      await db.removeChats(at, again).catch(() => {
        if (g === generation) owed.push(...again);
      });
      if (g !== generation) return;
    }
    const items: (WriteItem & { removal: number })[] = [];
    for (const id of [...dirty.keys()]) {
      if (only && !only.includes(id)) continue;
      if (!force && isListScrolling()) await whenScrollIdle();
      if (g !== generation) return;
      const state = useApp.getState();
      if (!state.chats[id] || refused.has(deps.hostOf(id))) {
        dirty.delete(id);
        continue;
      }
      if (midReply(state, id)) {
        dirty.set(id, now());
        continue;
      }
      dirty.delete(id);
      let held = written.get(id);
      if (!held) {
        // A chat the device may hold from before: its rows are not in memory, so its page is written whole once.
        const disk = await db.meta(at, id);
        if (g !== generation) return;
        held = { disk, floor: 0, messages: new Map(), runs: new Map(), todos: undefined };
      }
      const view = useApp.getState().chats[id];
      const plan = view && planChatWrite(held, view, now());
      if (!plan) continue;
      items.push({ chatId: id, host: deps.hostOf(id), rawId: rawOf(id), plan, openedAt: openedAt.get(id) ?? now(), removal: removals.get(id) ?? 0 });
      if (items.length % PLAN_SLICE === 0) await nextTurn();
    }
    if (g !== generation) return;
    // A chat removed while its page was being made into text (the awaits above) is not written after
    // its removal: nothing is awaited between this and the write, so the removal's delete, queued
    // first, stays the last word on it.
    const live = items.filter((item) => (removals.get(item.chatId) ?? 0) === item.removal && !refused.has(item.host));
    if (!live.length) return;
    let result;
    try {
      result = await db.write(at, live, limits, now());
    } catch (error) {
      // Not written: the pages are still to write, so they are not taken for saved (and let go).
      if (g === generation) for (const item of live) if (!dirty.has(item.chatId) && (removals.get(item.chatId) ?? 0) === item.removal) dirty.set(item.chatId, now());
      throw error;
    }
    if (g !== generation) return;
    for (const item of live) {
      if ((removals.get(item.chatId) ?? 0) !== item.removal) continue;
      if (result.dropped.includes(item.chatId)) {
        written.delete(item.chatId);
        onDisk.delete(item.chatId);
        continue;
      }
      const next = item.plan.next;
      const floor = result.floors.get(item.chatId);
      if (floor !== undefined) {
        next.floor = floor;
        if (next.disk) next.disk.lo = Math.max(next.disk.lo, floor);
        for (const idx of next.messages.keys()) if (idx < floor) next.messages.delete(idx);
      }
      written.set(item.chatId, next);
      onDisk.set(item.chatId, item.host);
    }
    for (const gone of result.evicted) {
      if (gone.scope !== at.key) continue;
      onDisk.delete(gone.chatId);
      written.delete(gone.chatId);
    }
    scheduleSweep();
  }

  /** Removes chats from the device (and what is known of them here), under every scope they were kept. */
  function remove(ids: readonly string[]) {
    if (!ids.length || !scope || !nativeOf()) return;
    const gone = ids.map((id) => goneOf(id, onDisk.get(id)));
    for (const id of ids) {
      dirty.delete(id);
      written.delete(id);
      onDisk.delete(id);
      leftAt.delete(id);
      removals.set(id, (removals.get(id) ?? 0) + 1);
    }
    const at = scope;
    const g = generation;
    void track(
      database()
        .then((db) => db?.removeChats(at, gone))
        .catch(() => {
          // Tried again with the next write; a deleted chat also goes with the next `prune`.
          if (g !== generation) return;
          owed.push(...gone);
          scheduleFlush();
        }),
    );
  }

  /** Chats on the device that a computer's live list no longer has go: deleted, or no longer the person's. */
  function prune(listed: ReadonlySet<string>, liveHosts: ReadonlySet<string>) {
    if (!scope || !nativeOf()) return;
    const g = generation;
    void track(ensureIndex().then(() => {
      if (g !== generation) return;
      remove([...onDisk].filter(([id, host]) => liveHosts.has(host) && !listed.has(id) && !useApp.getState().chats[id]).map(([id]) => id));
    }));
  }

  /** Forgets everything of one computer, in every scope that names it, and writes nothing of it again. */
  function forgetServer(serverId: string): Promise<void> {
    if (!nativeOf()) return Promise.resolve();
    refused.add(serverId);
    // Also a chat opened a moment ago that is not on the device yet: its page must not be written after this.
    for (const id of new Set([...onDisk.keys(), ...dirty.keys(), ...written.keys()])) {
      const host = onDisk.get(id) ?? deps.hostOf(id);
      if (host !== serverId && !scope?.servers.includes(serverId)) continue;
      onDisk.delete(id);
      written.delete(id);
      dirty.delete(id);
      removals.set(id, (removals.get(id) ?? 0) + 1);
    }
    return track(database().then((db) => db?.forgetServer(serverId)));
  }

  function listedLive(id: string): boolean {
    const state = useApp.getState();
    return !state.synced || !liveHost(deps.hostOf(id)) || !Array.isArray(state.parts.chats) || state.parts.chats.some((chat) => chat.id === id);
  }

  /**
   * Puts the device's copy of a chat in the store when the store doesn't hold it, before the computer
   * answers. True when the store holds the chat afterwards. A chat the live list no longer has is not
   * brought back. The store marks it in `fromDevice` until the computer's page arrives.
   */
  function restore(id: string): Promise<boolean> {
    if (useApp.getState().chats[id]) return Promise.resolve(true);
    if (!scope || !nativeOf()) return Promise.resolve(false);
    const running = restores.get(id);
    if (running) return running;
    const at = scope;
    const g = generation;
    const removal = removals.get(id) ?? 0;
    const work = (async () => {
      try {
        const db = await database();
        const stored = db ? await db.read(at, id, FIRST_READ) : null;
        if (g !== generation || (removals.get(id) ?? 0) !== removal) return false;
        if (!stored) {
          onDisk.delete(id);
          return !!useApp.getState().chats[id];
        }
        if (useApp.getState().chats[id]) return true;
        if (!listedLive(id)) return false;
        const { view, disk } = stored;
        written.set(id, {
          disk,
          floor: 0,
          messages: new Map(view.messages.map((message, at) => [view.from + at, message])),
          runs: new Map(Object.entries(view.runs)),
          todos: view.todos,
        });
        onDisk.set(id, deps.hostOf(id));
        quietly(() => useApp.setState((state) => (state.chats[id] ? {} : { chats: { ...state.chats, [id]: view }, fromDevice: { ...state.fromDevice, [id]: disk.savedAt } })));
        return true;
      } catch {
        return false;
      } finally {
        restores.delete(id);
      }
    })();
    restores.set(id, work);
    return work;
  }

  /** Earlier messages of a held chat from the device, when it has them as one run ending at `before`. */
  async function readEarlier(id: string, before: number, count: number): Promise<{ from: number; messages: Message[]; runs: Run[] } | null> {
    if (!scope || !nativeOf() || !onDisk.has(id)) return null;
    const at = scope;
    const g = generation;
    try {
      const db = await database();
      const found = db ? await db.readEarlier(at, id, before, count) : null;
      const view = useApp.getState().chats[id];
      if (!found || g !== generation || !view) return null;
      if (found.disk.fork !== (view.activeFork ?? "") || found.disk.layout !== (view.layout ?? null)) return null;
      return { from: found.from, messages: found.messages, runs: found.runs };
    } catch {
      return null;
    }
  }

  /** The person opened a chat: it is the last to be let go, from memory and from the device. */
  function opened(id: string) {
    if (!scope || !nativeOf()) return;
    const t = now();
    openedAt.set(id, t);
    leftAt.delete(id);
    const at = scope;
    // A chat the device doesn't hold yet takes this time when it is first written (`openedAt`).
    void track(database().then((db) => db?.touch(at, id, t)));
  }

  /** The person left a chat: it is written now (once no list scrolls), and may be let go later. */
  function left(id: string) {
    if (!scope || !nativeOf()) return;
    leftAt.set(id, now());
    if (dirty.has(id)) void flush({ only: [id] });
    scheduleSweep();
  }

  /** Trims and lets go of chats left long enough (see memoryPlan). */
  function sweep() {
    if (!scope || !nativeOf()) return;
    const state = useApp.getState();
    const keep = new Set(deps.keep());
    const t = now();
    for (const [id, view] of Object.entries(state.chats)) {
      if (!view) continue;
      if (keep.has(id)) leftAt.delete(id);
      else if (!leftAt.has(id)) leftAt.set(id, t);
    }
    for (const id of leftAt.keys()) if (!state.chats[id]) leftAt.delete(id);
    const sending = new Set(pendingSends.chatIds());
    const plan = memoryPlan({
      chats: state.chats,
      now: t,
      leftAt,
      keep,
      saved: (id) => onDisk.has(id) && written.has(id) && !dirty.has(id),
      busy: (id) => busyChat(state, id, sending),
    });
    if (plan.trim.length || plan.release.length) {
      release(() => quietly(() =>
        useApp.setState((current) => {
          const chats = { ...current.chats };
          const fromDevice = { ...current.fromDevice };
          for (const id of plan.trim) if (chats[id]) chats[id] = newestPage(chats[id]!);
          for (const id of plan.release) {
            delete chats[id];
            delete fromDevice[id];
          }
          return { chats, fromDevice };
        }),
      ));
      for (const id of plan.release) {
        written.delete(id);
        leftAt.delete(id);
      }
      for (const id of plan.trim) {
        const view = useApp.getState().chats[id];
        const held = written.get(id);
        if (view && held) for (const idx of held.messages.keys()) if (idx < view.from) held.messages.delete(idx);
      }
    }
    scheduleSweep();
  }

  /** Follows the store: marks changed pages, and hears of chats the computer took away. */
  function start(): () => void {
    // A computer still showing its boot cache doesn't say what is gone: `prune` asks again once its list is live.
    const stopGone = onChatsGone((ids) => remove(ids.filter((id) => liveHost(deps.hostOf(id)))));
    const stopStore = useApp.subscribe((state, prev) => {
      // The database is opened once the link has synced, after the first frame, so that the first chat
      // opened doesn't wait for it; never at launch.
      if (scope && state.synced && !prev.synced && nativeOf()) void ensureIndex();
      if (!scope || !state.synced || own) return;
      let changed = false;
      if (state.chats !== prev.chats) {
        for (const [id, view] of Object.entries(state.chats)) {
          if (!view || view === prev.chats[id]) continue;
          if (!dirty.has(id)) dirty.set(id, now());
          changed = true;
        }
      }
      if (changed || (dirty.size && state.parts.live !== prev.parts.live)) scheduleFlush();
    });
    return () => {
      stopGone();
      stopStore();
      clearTimers();
    };
  }

  return {
    setScope,
    start,
    flush,
    sweep,
    restore,
    /** A read of this chat from the device is under way: the link may ask the computer for a delta on it. */
    restoring: (id: string) => restores.has(id),
    /** The device holds this chat. */
    has: (id: string) => onDisk.has(id),
    readEarlier,
    opened,
    left,
    prune,
    remove,
    forgetServer,
    /** This build has SQLite: chats can be kept and let go. */
    available: () => !!nativeOf(),
    /** Resolves once every write, removal and read asked so far has finished. */
    async idle() {
      await flushing;
      await pending;
      const db = await (opening ?? Promise.resolve(null));
      await db?.idle();
    },
    async close() {
      clearTimers();
      await flushing;
      await pending;
      const db = await (opening ?? Promise.resolve(null));
      opening = null;
      await db?.close();
    },
  };
}
