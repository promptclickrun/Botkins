// The boot cache's plain logic: what of the last session the phone keeps on disk so the next cold
// start draws the real bot row, tab bar and Home chat on its first frame, before the link has
// synced. No React Native imports, so tests/boot-cache.test.ts runs it; bootCache.ts reads and
// writes the files.
//
// Only what is safe to show stale and holds no secret is kept: bots, chat summaries, meta,
// settings, spaces, sections, projects and open tasks, plus the Home chat's newest messages.
// Never `live` (streams, thinking, requests, typing: a cached spinner or approval would be a lie),
// `asks`, `credentials`, text streams, the owner's team (invites), or anything else.
import type { Pairing } from "@/link/client";
import type { BotTask, ChatSummary, Parts, TeamPart } from "@/link/types";
import { homeBots, homeChat, pickHomeBot } from "@/features/home/homeBot";
import type { ChatView, PhoneParts, QuietLive } from "./store";
import { buildUnifiedHostsStatus, mergeUnifiedParts, type UnifiedHostStatus } from "./unified";

export const BOOT_CACHE_VERSION = 1;
export const BOOT_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const BOOT_CACHE_MAX_BYTES = 512 * 1024;
/** Messages kept of the Home chat. */
export const BOOT_CHAT_MESSAGES = 40;
/** Finished tasks kept beside the open ones (the newest). */
const DONE_TASKS = 20;

/** A screen may draw: the state is live (`synced`) or came from this cache (`hydrated`). Never a gate for writes. */
export const isReady = (state: { synced: boolean; hydrated: boolean }) => state.synced || state.hydrated;

/** The parts a cold start may draw from. */
export const CACHED_KEYS = ["bots", "chats", "meta", "settings", "spaces", "sections", "chatSections", "projects", "tasks", "team"] as const;
export type CachedKey = (typeof CACHED_KEYS)[number];
export type CachedParts = Partial<Pick<Parts, CachedKey>>;

/** One computer's slice. In unified mode its ids are already scoped for `primaryId`. */
export type CachedHost = { serverId: string; savedAt: number; parts: CachedParts };
export type BootCache = {
  v: typeof BOOT_CACHE_VERSION;
  savedAt: number;
  topology: string;
  /** Unified mode: the computer whose ids are unscoped. A cache made for another primary is not used. */
  primaryId: string | null;
  hosts: CachedHost[];
  /** The Home chat: its newest messages and only the runs they name. */
  activeChat?: { chatId: string; view: ChatView };
};

/** `single:<serverId>`, or `unified:<the included serverIds, sorted>`. */
export function topologyKey(mode: { unified: false; serverId: string } | { unified: true; serverIds: readonly string[] }): string {
  return mode.unified ? "unified:" + [...new Set(mode.serverIds)].sort().join(",") : "single:" + mode.serverId;
}

/** The serverIds a topology key names. */
export function serverIdsOf(topology: string): string[] {
  if (topology.startsWith("single:")) return [topology.slice(7)];
  if (topology.startsWith("unified:")) return topology.slice(8).split(",").filter(Boolean);
  return [];
}

// A key to a file name and back: letters, digits and "-" as they are, anything else as `_` and four hex digits.
export function fileNameOf(topology: string): string {
  let out = "";
  for (const ch of topology) out += /[A-Za-z0-9-]/.test(ch) ? ch : "_" + ch.charCodeAt(0).toString(16).padStart(4, "0");
  return out + ".json";
}
export function topologyOfFile(name: string): string | null {
  if (!name.endsWith(".json")) return null;
  const body = name.slice(0, -5);
  let out = "";
  for (let i = 0; i < body.length; ) {
    if (body[i] === "_") {
      const hex = body.slice(i + 1, i + 5);
      if (!/^[0-9a-f]{4}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
    } else out += body[i++];
  }
  return out;
}

/** The cache files to delete when a computer is unpaired: every topology that names it. */
export function filesNaming(serverId: string, names: readonly string[]): string[] {
  return names.filter((name) => {
    const topology = topologyOfFile(name);
    return topology !== null && serverIdsOf(topology).includes(serverId);
  });
}

function teamForCache(team: TeamPart | undefined): TeamPart | undefined {
  // A member's own role decides what the first frame offers (can()). An owner's team holds invites: not kept.
  if (!team || !("me" in team)) return undefined;
  const { devices: _devices, ...me } = team.me;
  return { me, team: { name: team.team.name } };
}

function tasksForCache(tasks: BotTask[] | undefined): BotTask[] | undefined {
  if (!tasks) return undefined;
  const open = tasks.filter((task) => task.status !== "archived" && task.status !== "done");
  const done = tasks.filter((task) => task.status === "done").sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, DONE_TASKS);
  // History and notes are for a task's own page, which waits for the link.
  return [...open, ...done].map(({ history: _history, pendingNote: _note, ...task }) => task);
}

/** What of a computer's parts is kept: the allowed keys only, never `live`, `asks` or credentials. */
export function partsForCache(parts: Partial<Parts> | Record<string, unknown>): CachedParts {
  const from = parts as Partial<Parts>;
  const out: CachedParts = {};
  for (const key of CACHED_KEYS) {
    if (from[key] === undefined) continue;
    if (key === "tasks") {
      const tasks = tasksForCache(from.tasks);
      if (tasks) out.tasks = tasks;
    } else if (key === "team") {
      const team = teamForCache(from.team);
      if (team) out.team = team;
    } else (out as Record<string, unknown>)[key] = from[key];
  }
  return out;
}

/** The newest messages of a chat and the runs they name. Earlier pages, the side pane and loading flags are left out. */
export function trimChatView(view: ChatView, keep = BOOT_CHAT_MESSAGES): ChatView {
  const messages = view.messages.slice(-keep);
  const named = new Set<string>();
  for (const message of messages) {
    if (message.runId) named.add(message.runId);
    if (message.steeredRunId) named.add(message.steeredRunId);
    if (message.proactiveRunId) named.add(message.proactiveRunId);
  }
  const runs: ChatView["runs"] = {};
  for (const [id, run] of Object.entries(view.runs)) if (named.has(id)) runs[id] = run;
  return {
    ...(view.activeFork && { activeFork: view.activeFork }),
    from: view.from + view.messages.length - messages.length,
    total: view.total,
    messages,
    runs,
    ...(view.todos && { todos: view.todos }),
  };
}

const byteLength = (text: string) => {
  // UTF-8 length without TextEncoder (Hermes has it, but the size only has to be close).
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code >= 0xd800 && code < 0xdc00 ? (i++, 4) : 3;
  }
  return bytes;
};

/**
 * The text to write, under `maxBytes`, or null when it can't be made to fit. It shrinks by whole
 * rows only (fewer messages, then older chats and finished tasks), never by cutting a field: a
 * cached row may be shown in an editor, and a cut one must never be written back.
 */
export function serializeBootCache(cache: BootCache, maxBytes = BOOT_CACHE_MAX_BYTES): string | null {
  let next = cache;
  const fits = (value: BootCache) => {
    const text = JSON.stringify(value);
    return byteLength(text) <= maxBytes ? text : null;
  };
  let text = fits(next);
  if (text) return text;
  // 1. Fewer messages of the Home chat, then none.
  for (const keep of [20, 10, 0]) {
    if (!next.activeChat) break;
    next = keep ? { ...next, activeChat: { ...next.activeChat, view: trimChatView(next.activeChat.view, keep) } } : (({ activeChat: _a, ...rest }) => rest)(next);
    if ((text = fits(next))) return text;
  }
  // 2. Only the newest chats (archived ones first to go), and open tasks only.
  for (const limit of [400, 200, 100, 50]) {
    next = {
      ...next,
      hosts: next.hosts.map((host) => {
        const chats = host.parts.chats;
        const tasks = host.parts.tasks?.filter((task) => task.status !== "done");
        const kept = chats && chats.length > limit / next.hosts.length ? newestChats(chats, Math.max(10, Math.floor(limit / next.hosts.length))) : chats;
        return { ...host, parts: { ...host.parts, ...(kept && { chats: kept }), ...(tasks && { tasks }) } };
      }),
    };
    if ((text = fits(next))) return text;
  }
  return null;
}

function newestChats(chats: ChatSummary[], limit: number): ChatSummary[] {
  const keep = new Set(
    [...chats]
      .sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || Number(!!b.main) - Number(!!a.main) || Number(!!b.pinned) - Number(!!a.pinned) || (b.time ?? 0) - (a.time ?? 0))
      .slice(0, limit)
      .map((chat) => chat.id),
  );
  return chats.filter((chat) => keep.has(chat.id));
}

/**
 * A cache file read back, or null: corrupt JSON, another version, another topology, or older than
 * 14 days. A host slice older than 14 days is dropped on its own. Never throws.
 */
export function parseBootCache(text: string | null | undefined, topology: string, now = Date.now()): BootCache | null {
  if (!text) return null;
  try {
    const data = JSON.parse(text) as Partial<BootCache> | null;
    if (!data || typeof data !== "object" || data.v !== BOOT_CACHE_VERSION || data.topology !== topology) return null;
    if (typeof data.savedAt !== "number" || !(now - data.savedAt < BOOT_CACHE_MAX_AGE_MS) || data.savedAt > now + 60_000) return null;
    if (!Array.isArray(data.hosts)) return null;
    const allowed = new Set(serverIdsOf(topology));
    const hosts = data.hosts.filter(
      (host): host is CachedHost =>
        !!host && typeof host === "object" && typeof host.serverId === "string" && allowed.has(host.serverId) &&
        typeof host.savedAt === "number" && now - host.savedAt < BOOT_CACHE_MAX_AGE_MS &&
        !!host.parts && typeof host.parts === "object" && (host.parts.bots === undefined || Array.isArray(host.parts.bots)),
    ).map((host) => ({ ...host, parts: partsForCache(host.parts) }));
    if (!hosts.length) return null;
    const chat = data.activeChat;
    const activeChat =
      chat && typeof chat.chatId === "string" && chat.view && Array.isArray(chat.view.messages) && typeof chat.view.from === "number" && chat.view.runs && typeof chat.view.runs === "object"
        ? { chatId: chat.chatId, view: trimChatView(chat.view) }
        : undefined;
    return { v: BOOT_CACHE_VERSION, savedAt: data.savedAt, topology, primaryId: typeof data.primaryId === "string" ? data.primaryId : null, hosts, ...(activeChat && { activeChat }) };
  } catch {
    return null;
  }
}

/**
 * The next cache to write. Hosts that synced live give fresh slices; a host that hasn't synced
 * since this launch keeps its earlier slice (and its own savedAt, so it still ages out).
 */
export function buildBootCache(input: {
  topology: string;
  primaryId: string | null;
  now: number;
  live: { serverId: string; parts: Partial<Parts> | Record<string, unknown> }[];
  previous?: BootCache | null;
  activeChat?: { chatId: string; view: ChatView } | null;
}): BootCache | null {
  const ids = serverIdsOf(input.topology);
  const hosts: CachedHost[] = [];
  for (const id of ids) {
    const fresh = input.live.find((host) => host.serverId === id);
    if (fresh) hosts.push({ serverId: id, savedAt: input.now, parts: partsForCache(fresh.parts) });
    else {
      const old = input.previous?.primaryId === input.primaryId ? input.previous?.hosts.find((host) => host.serverId === id) : undefined;
      if (old) hosts.push(old);
    }
  }
  if (!hosts.length) return null;
  return {
    v: BOOT_CACHE_VERSION,
    savedAt: input.now,
    topology: input.topology,
    primaryId: input.primaryId,
    hosts,
    ...(input.activeChat && { activeChat: { chatId: input.activeChat.chatId, view: trimChatView(input.activeChat.view) } }),
  };
}

/** No turn running, nothing streaming, nothing asked: what a cached start shows until the link says otherwise. */
export const idleLive = (): QuietLive => ({ streams: {}, intents: {}, thinking: {}, speakers: {}, queued: {}, requests: [], active: [] });

/**
 * The chat the first tab shows (the `homeBot`'s Main or latest chat), as BotHome picks it, or
 * undefined. It is the chat whose newest page the cache keeps and the link is first asked for.
 */
export function homeChatIdOf(parts: Partial<Parts> | Partial<PhoneParts>, savedHomeBot: string | null | undefined): string | undefined {
  const bot = pickHomeBot(homeBots(parts.bots ?? []), savedHomeBot);
  if (!bot) return undefined;
  const main = parts.meta?.capabilities?.includes("main-chat-v1") ?? false;
  const you = parts.meta?.you;
  const want = homeChat(parts.chats ?? [], bot.id, main, you?.kind === "member" ? you.memberId : "owner");
  return "id" in want ? want.id : undefined;
}

export type Hydration = {
  hydrated: true;
  parts: Partial<PhoneParts>;
  chats: Record<string, ChatView | undefined>;
  unified: boolean;
  unifiedHosts: UnifiedHostStatus[];
};

/**
 * The store patch that draws a cache: one computer's parts, or every computer's merged as
 * unified mode merges them (each counted as connecting with its cache). Null when nothing in it
 * names a computer in use. `live` is idle and `synced` is not touched.
 */
export function hydrationOf(
  cache: BootCache,
  context: { pairings: readonly Pairing[]; primaryId: string | null; settingsHost: string | null; excluded: readonly string[] },
): Hydration | null {
  const hosts = cache.hosts.flatMap((host) => {
    const pairing = context.pairings.find((item) => item.serverId === host.serverId);
    return pairing ? [{ pairing, host }] : [];
  });
  if (!hosts.length) return null;
  const chats: Record<string, ChatView | undefined> = cache.activeChat ? { [cache.activeChat.chatId]: cache.activeChat.view } : {};
  const unified = cache.topology.startsWith("unified:");
  if (!unified) return { hydrated: true, parts: { ...hosts[0]!.host.parts, live: idleLive() }, chats, unified: false, unifiedHosts: [] };
  const snapshots = hosts.map(({ pairing, host }) => ({
    pairing,
    link: "connecting" as const,
    synced: false,
    cached: true,
    parts: host.parts as Partial<Parts>,
    chats: {},
    running: {},
    texts: {},
  }));
  const merged = mergeUnifiedParts(snapshots, context.primaryId, context.settingsHost);
  const pool = new Map(snapshots.map((snapshot) => [snapshot.pairing.serverId, snapshot]));
  return {
    hydrated: true,
    parts: { ...(merged as Partial<PhoneParts>), live: idleLive() },
    chats,
    unified: true,
    unifiedHosts: buildUnifiedHostsStatus([...context.pairings], context.primaryId, context.excluded, pool),
  };
}
