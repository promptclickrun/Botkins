// The boot cache's plain logic: what of the last session the phone keeps on disk so the next cold
// start draws the real bot row, tab bar and Home chat on its first frame, before the link has
// synced. No React Native imports, so tests/boot-cache.test.ts runs it; bootCache.ts reads and
// writes the files.
//
// Only what is safe to show stale and holds no secret is kept: bots, chat summaries, meta,
// settings, spaces, sections, projects and open tasks, plus the Home chat's newest messages.
// Never `live` (streams, thinking, requests, typing: a cached spinner or approval would be a lie),
// `asks`, `credentials`, text streams, the owner's team (invites), or anything else.
import type { LinkResumeState, Pairing } from "@/link/client";
import type { BotTask, ChatSummary, Parts, TeamPart } from "@/link/types";
import { homeBots, homeChat, pickHomeBot } from "@/features/home/homeBot";
import type { ChatView, PhoneParts, QuietLive } from "./store";
import { buildUnifiedHostsStatus, mergeUnifiedParts, type UnifiedHostStatus } from "./unified";

export const BOOT_CACHE_VERSION = 1;
export const BOOT_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/**
 * The most a cache file holds, in characters of its text (what reading it at launch costs). Text
 * outside Latin letters takes more bytes on disk than this; the file is small either way.
 */
export const BOOT_CACHE_MAX_BYTES = 512 * 1024;
/** Messages kept of the Home chat. */
export const BOOT_CHAT_MESSAGES = 40;
/** Recently visited/active non-Home chats kept so re-opening them renders immediately. */
export const BOOT_RECENT_CHATS = 5;
export const BOOT_RECENT_CHAT_MESSAGES = 20;
/** Single recent chat byte cap so one large thread never crowds out other recent threads. */
export const BOOT_RECENT_CHAT_MAX_BYTES = 48 * 1024;
/** Finished tasks kept beside the open ones (the newest). */
const DONE_TASKS = 20;

export type CachedChat = { chatId: string; view: ChatView };

/** A screen may draw: the state is live (`synced`) or came from this cache (`hydrated`). Never a gate for writes. */
export const isReady = (state: { synced: boolean; hydrated: boolean }) => state.synced || state.hydrated;

/** The parts a cold start may draw from. */
export const CACHED_KEYS = ["bots", "chats", "meta", "settings", "spaces", "sections", "chatSections", "projects", "tasks", "team"] as const;
export type CachedKey = (typeof CACHED_KEYS)[number];
export type CachedParts = Partial<Pick<Parts, CachedKey>>;

/**
 * Subset of `CACHED_KEYS` whose cached value can match the host verbatim for incremental cold resume.
 * Never includes `meta` (re-establishes live capabilities and principal), `tasks` (trimmed/stripped),
 * `team` (stripped/omitted), `live`, `runs`, `asks`, `credentials`, or trimmed `chat:*` pages.
 */
export const RESUME_KEYS = ["bots", "chats", "settings", "spaces", "sections", "chatSections", "projects"] as const;
export type ResumeKey = (typeof RESUME_KEYS)[number];

/** Persisted per-host cold-resume checkpoint bound to one paired device and one host epoch. */
export type HostResumeCheckpoint = {
  epoch: string;
  deviceId: string;
  member?: true;
  /** True when `chats` came from a `chat-summary-deltas-v1` session (lean rows without `context`). */
  chatSummaryDeltas?: true;
  have: Partial<Record<ResumeKey, number>>;
};

export type HostResumeInput = {
  epoch: string;
  deviceId: string;
  member?: boolean;
  chatSummaryDeltas: boolean;
  versions: Record<string, number>;
};

/** One computer's slice. In unified mode its ids are already scoped for `primaryId`. */
export type CachedHost = { serverId: string; savedAt: number; parts: CachedParts; resume?: HostResumeCheckpoint };
export type BootCache = {
  v: typeof BOOT_CACHE_VERSION;
  savedAt: number;
  topology: string;
  /** Unified mode: the computer whose ids are unscoped. A cache made for another primary is not used. */
  primaryId: string | null;
  hosts: CachedHost[];
  /** The Home chat: its newest messages and only the runs they name. */
  activeChat?: CachedChat;
  /** Up to `BOOT_RECENT_CHATS` recently active/visited non-Home chats, newest first. */
  recentChats?: CachedChat[];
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

const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function validToken(value: unknown, maxLen: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLen && !CONTROL_RE.test(value);
}

function validResumePart(key: ResumeKey, value: unknown): boolean {
  if (key === "settings") return !!value && typeof value === "object" && !Array.isArray(value);
  if (!Array.isArray(value)) return false;
  if (key === "chats") {
    return value.every((row) => !!row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string" && (row as { id: string }).id.length > 0);
  }
  return true;
}

function cleanResumeCheckpoint(raw: unknown, parts: CachedParts): HostResumeCheckpoint | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const data = raw as Partial<HostResumeCheckpoint>;
  if (!validToken(data.epoch, 64) || !validToken(data.deviceId, 128)) return undefined;
  if (!data.have || typeof data.have !== "object" || Array.isArray(data.have)) return undefined;
  const have: Partial<Record<ResumeKey, number>> = {};
  for (const key of RESUME_KEYS) {
    const version = (data.have as Record<string, unknown>)[key];
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version <= 0) continue;
    if (!validResumePart(key, parts[key])) continue;
    have[key] = version;
  }
  if (!Object.keys(have).length) return undefined;
  return {
    epoch: data.epoch,
    deviceId: data.deviceId,
    ...(data.member === true && { member: true }),
    ...(data.chatSummaryDeltas === true && { chatSummaryDeltas: true }),
    have,
  };
}

function resumeForCache(
  input: HostResumeInput | null | undefined,
  parts: CachedParts,
  chatsModified: boolean,
): HostResumeCheckpoint | undefined {
  if (!input || !validToken(input.epoch, 64) || !validToken(input.deviceId, 128)) return undefined;
  if (!input.versions || typeof input.versions !== "object") return undefined;
  const have: Partial<Record<ResumeKey, number>> = {};
  for (const key of RESUME_KEYS) {
    if (key === "chats" && chatsModified) continue;
    const version = input.versions[key];
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version <= 0) continue;
    if (!validResumePart(key, parts[key])) continue;
    have[key] = version;
  }
  if (!Object.keys(have).length) return undefined;
  return {
    epoch: input.epoch,
    deviceId: input.deviceId,
    ...(input.member === true && { member: true }),
    ...(input.chatSummaryDeltas && { chatSummaryDeltas: true }),
    have,
  };
}

/** Whether a cached host slice belongs to this pairing's device identity and member/owner role. */
export function hostMatchesPairing(host: CachedHost, pairing: Pairing): boolean {
  if (host.serverId !== pairing.serverId) return false;
  if (!host.resume) return true;
  return Boolean(pairing.deviceId) && host.resume.deviceId === pairing.deviceId && Boolean(host.resume.member) === Boolean(pairing.member);
}

/**
 * Extracts a safe `LinkClient` cold-resume baseline from a cached host slice, or null when the
 * pairing identity/role does not match or no resumable part fits the requested projection.
 */
export function resumeStateOf(
  host: CachedHost | undefined,
  pairing: Pairing,
  options: { unified: boolean; primaryId: string | null; chatSummaryDeltas: boolean },
): LinkResumeState | null {
  const resume = host?.resume;
  if (!host || !resume || !hostMatchesPairing(host, pairing)) return null;
  const have: Record<string, number> = {};
  let chatRows: ChatSummary[] | undefined;
  for (const key of RESUME_KEYS) {
    const version = resume.have[key];
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version <= 0) continue;
    if (!validResumePart(key, host.parts[key])) continue;
    if (key === "chats") {
      if (Boolean(resume.chatSummaryDeltas) !== options.chatSummaryDeltas) continue;
      const rows = host.parts.chats!;
      if (options.chatSummaryDeltas) {
        if (options.unified) {
          // Primary unified host rows only add `hostId`/`hostName`; non-primary rows carry scoped IDs.
          if (pairing.serverId !== options.primaryId) continue;
          chatRows = rows.map(({ hostId: _hid, hostName: _hname, ...raw }) => raw);
        } else {
          chatRows = rows;
        }
      }
    }
    have[key] = version;
  }
  if (!Object.keys(have).length) return null;
  return {
    epoch: resume.epoch,
    have,
    ...(have.chats !== undefined && options.chatSummaryDeltas && { chatSummaryDeltas: true, chatRows }),
  };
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
    } else if (key === "chats") {
      // Outstanding decisions are live-only, just like requests and workflow approvals.
      out.chats = from.chats?.map(({ inboxActions: _actions, ...chat }) => chat);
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

// A cache's size is the length of its text. Counting bytes character by character in JavaScript
// took longer than writing the file: the phone's engine runs such a loop slowly, and it ran over
// the whole text once for every step of making a big cache fit.
const sizeOf = (text: string) => text.length;

function knownChatIdsOf(hosts: readonly CachedHost[]): Set<string> {
  const ids = new Set<string>();
  for (const host of hosts) {
    for (const chat of host.parts.chats ?? []) {
      if (typeof chat?.id === "string" && chat.id) ids.add(chat.id);
    }
  }
  return ids;
}

function isValidCachedChat(value: unknown): value is CachedChat {
  if (!value || typeof value !== "object") return false;
  const chat = value as Partial<CachedChat>;
  return (
    typeof chat.chatId === "string" &&
    !!chat.chatId &&
    !!chat.view &&
    Array.isArray(chat.view.messages) &&
    typeof chat.view.from === "number" &&
    !!chat.view.runs &&
    typeof chat.view.runs === "object"
  );
}

function trimRecentChat(chat: CachedChat, maxBytes = BOOT_RECENT_CHAT_MAX_BYTES): CachedChat | null {
  for (const keep of [BOOT_RECENT_CHAT_MESSAGES, 10, 5]) {
    const entry: CachedChat = { chatId: chat.chatId, view: trimChatView(chat.view, keep) };
    if (sizeOf(JSON.stringify(entry)) <= maxBytes) return entry;
  }
  return null;
}

function filterRecentChats(
  candidates: readonly CachedChat[],
  activeChatId: string | undefined,
  allowedIds: ReadonlySet<string>,
): CachedChat[] {
  const seen = new Set<string>();
  if (activeChatId) seen.add(activeChatId);
  const out: CachedChat[] = [];
  for (const candidate of candidates) {
    if (out.length >= BOOT_RECENT_CHATS) break;
    if (!isValidCachedChat(candidate) || seen.has(candidate.chatId)) continue;
    if (allowedIds.size > 0 && !allowedIds.has(candidate.chatId)) continue;
    const trimmed = trimRecentChat(candidate);
    if (!trimmed) continue;
    seen.add(candidate.chatId);
    out.push(trimmed);
  }
  return out;
}

/**
 * The text to write, at most `maxBytes` long, or null when it can't be made to fit. It shrinks by
 * whole rows only, never by cutting a field: a cached row may be shown in an editor, and a cut one
 * must never be written back.
 *
 * What goes first is what a first frame needs least. The chat pages are why a cold start opens on
 * real messages, and they are small; a list of a thousand chat rows is big, and the newest few
 * hundred fill every screen until the link brings the rest a moment later. So the lists are cut
 * first (older chats, finished tasks, then every task), then the oldest recent chats, then the Home chat's
 * messages. Projects and spaces go last: with the bots left, Home still opens.
 *
 * Each part is made into text once, and the file's text is put together from those parts, so a
 * step that drops one part doesn't write every other part again.
 */
export function serializeBootCache(cache: BootCache, maxBytes = BOOT_CACHE_MAX_BYTES): string | null {
  const head = '{"v":' + JSON.stringify(cache.v) + ',"savedAt":' + JSON.stringify(cache.savedAt) + ',"topology":' + JSON.stringify(cache.topology) + ',"primaryId":' + JSON.stringify(cache.primaryId ?? null);
  let hosts = JSON.stringify(cache.hosts);
  let active = cache.activeChat ? JSON.stringify(cache.activeChat) : "";
  const recents = (cache.recentChats ?? []).map((chat) => JSON.stringify(chat));
  const fitted = () => {
    const text = head + ',"hosts":' + hosts + (active && ',"activeChat":' + active) + (recents.length ? ',"recentChats":[' + recents.join(",") + "]" : "") + "}";
    return sizeOf(text) <= maxBytes ? text : null;
  };
  // Only the newest chats (archived ones first to go), and open tasks only.
  // A list left out here is asked for again: a checkpoint counts only for a part that is in the file (cleanResumeCheckpoint).
  const without = new Set<CachedKey>();
  const cutLists = (limit: number) => {
    hosts = JSON.stringify(
      cache.hosts.map((host) => {
        const chats = host.parts.chats;
        const tasks = host.parts.tasks?.filter((task) => task.status !== "done");
        const kept = chats && chats.length > limit / cache.hosts.length ? newestChats(chats, Math.max(10, Math.floor(limit / cache.hosts.length))) : chats;
        const truncatedChats = !!chats && !!kept && kept.length < chats.length;
        let resume = host.resume;
        if (truncatedChats && resume?.have.chats !== undefined) {
          const { chats: _dropped, ...restHave } = resume.have;
          resume = Object.keys(restHave).length ? { ...resume, have: restHave } : undefined;
        }
        const { resume: _prev, ...restHost } = host;
        return {
          ...restHost,
          ...(resume && { resume }),
          parts: Object.fromEntries(Object.entries({ ...host.parts, ...(kept && { chats: kept }), ...(tasks && { tasks }) }).filter(([key]) => !without.has(key as CachedKey))),
        };
      }),
    );
  };
  let text = fitted();
  if (text) return text;
  // 1. The lists: the newest 400 chats, then 200.
  for (const limit of [400, 200]) {
    cutLists(limit);
    if ((text = fitted())) return text;
  }
  // Open tasks alone can fill the file on a busy board.
  without.add("tasks");
  cutLists(200);
  if ((text = fitted())) return text;
  // 2. The oldest recent non-Home chats.
  while (recents.length) {
    recents.pop();
    if ((text = fitted())) return text;
  }
  // 3. Fewer messages of the Home chat.
  for (const keep of [20, 10]) {
    if (!cache.activeChat) break;
    active = JSON.stringify({ ...cache.activeChat, view: trimChatView(cache.activeChat.view, keep) });
    if ((text = fitted())) return text;
  }
  // 4. Fewer chats still, then no Home chat.
  for (const limit of [100, 50]) {
    cutLists(limit);
    if ((text = fitted())) return text;
  }
  if (active) {
    active = "";
    if ((text = fitted())) return text;
  }
  // 5. The other lists.
  for (const key of ["projects", "spaces"] as const) {
    without.add(key);
    cutLists(50);
    if ((text = fitted())) return text;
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
    ).map((host) => {
      const parts = partsForCache(host.parts);
      const resume = cleanResumeCheckpoint(host.resume, parts);
      return { serverId: host.serverId, savedAt: host.savedAt, parts, ...(resume && { resume }) };
    });
    if (!hosts.length) return null;
    const knownChats = knownChatIdsOf(hosts);
    const chat = data.activeChat;
    const activeChat =
      isValidCachedChat(chat) && (knownChats.size === 0 || knownChats.has(chat.chatId))
        ? { chatId: chat.chatId, view: trimChatView(chat.view) }
        : undefined;
    const recentChats = Array.isArray(data.recentChats)
      ? filterRecentChats(data.recentChats, activeChat?.chatId, knownChats)
      : [];
    return {
      v: BOOT_CACHE_VERSION,
      savedAt: data.savedAt,
      topology,
      primaryId: typeof data.primaryId === "string" ? data.primaryId : null,
      hosts,
      ...(activeChat && { activeChat }),
      ...(recentChats.length && { recentChats }),
    };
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
  live: { serverId: string; parts: Partial<Parts> | Record<string, unknown>; resume?: HostResumeInput | null }[];
  previous?: BootCache | null;
  activeChat?: CachedChat | null;
  recentChats?: readonly CachedChat[] | null;
}): BootCache | null {
  const ids = serverIdsOf(input.topology);
  const hosts: CachedHost[] = [];
  for (const id of ids) {
    const fresh = input.live.find((host) => host.serverId === id);
    if (fresh) {
      const rawChats = (fresh.parts as Partial<Parts>).chats;
      const chatsModified = Array.isArray(rawChats) && rawChats.some((chat) => !!chat && typeof chat === "object" && chat.inboxActions !== undefined);
      const parts = partsForCache(fresh.parts);
      const resume = resumeForCache(fresh.resume, parts, chatsModified);
      hosts.push({ serverId: id, savedAt: input.now, parts, ...(resume && { resume }) });
    } else {
      const old = input.previous?.primaryId === input.primaryId ? input.previous?.hosts.find((host) => host.serverId === id) : undefined;
      if (old) hosts.push(old);
    }
  }
  if (!hosts.length) return null;
  const knownChats = knownChatIdsOf(hosts);
  const activeChat =
    input.activeChat && (knownChats.size === 0 || knownChats.has(input.activeChat.chatId))
      ? { chatId: input.activeChat.chatId, view: trimChatView(input.activeChat.view) }
      : undefined;
  const prevSamePrimary = input.previous?.primaryId === input.primaryId ? input.previous : null;
  const mergedCandidates: CachedChat[] = [
    ...(input.recentChats ?? []),
    ...(prevSamePrimary?.activeChat ? [prevSamePrimary.activeChat] : []),
    ...(prevSamePrimary?.recentChats ?? []),
  ];
  const recentChats = filterRecentChats(mergedCandidates, activeChat?.chatId, knownChats);
  return {
    v: BOOT_CACHE_VERSION,
    savedAt: input.now,
    topology: input.topology,
    primaryId: input.primaryId,
    hosts,
    ...(activeChat && { activeChat }),
    ...(recentChats.length && { recentChats }),
  };
}

/** No turn running, nothing streaming, nothing asked: what a cached start shows until the link says otherwise. */
export const idleLive = (): QuietLive => ({ streams: {}, intents: {}, thinking: {}, speakers: {}, queued: {}, requests: [], active: [] });

/**
 * The chat the first tab shows (the `homeBot`'s Main or latest chat), as BotHome picks it, or
 * undefined. It is the chat whose newest page the cache keeps and the link is first asked for.
 */
export function homeChatIdOf(parts: Partial<Parts> | Partial<PhoneParts>, savedHomeBot: string | null | undefined, fixedPerson?: string): string | undefined {
  const bot = pickHomeBot(homeBots(parts.bots ?? []), savedHomeBot);
  if (!bot) return undefined;
  const main = parts.meta?.capabilities?.includes("main-chat-v1") ?? false;
  const you = parts.meta?.you;
  const fixed = bot.id === savedHomeBot ? fixedPerson : undefined;
  const want = homeChat(parts.chats ?? [], bot.id, !!fixed || main, fixed ?? (you?.kind === "member" ? you.memberId : "owner"));
  return "id" in want ? want.id : undefined;
}

export type ChatSummaryMark = { count: number; time: number; activeFork?: string };

/**
 * Picks up to `limit` recently active or unread chats whose live summary moved past what is
 * currently held in memory/cache, so a background push wake can prefetch just their deltas.
 */
export function staleBackgroundChats(input: {
  summaries: readonly ChatSummary[];
  heldChats: Record<string, ChatView | undefined>;
  marks: ReadonlyMap<string, ChatSummaryMark>;
  priorityIds: readonly string[];
  limit?: number;
}): string[] {
  const limit = input.limit ?? 3;
  if (limit <= 0 || !input.summaries.length) return [];
  const byId = new Map<string, ChatSummary>();
  for (const chat of input.summaries) byId.set(chat.id, chat);

  const isStale = (chat: ChatSummary, priority: boolean): boolean => {
    const view = input.heldChats[chat.id];
    const mark = input.marks.get(chat.id);
    // A chat let go from memory keeps its mark (the chat cache holds it on the device): only a change brings it.
    if (mark) return mark.count !== chat.count || mark.time !== chat.time || mark.activeFork !== chat.activeFork;
    if (!view) return chat.count > 0 && (priority || !!chat.unread);
    // Hydrated from disk (no live mark yet): compare message count, active fork, and latest message timestamp.
    if (view.total !== chat.count || view.activeFork !== chat.activeFork) return true;
    const lastCached = view.messages.at(-1)?.time ?? 0;
    const lastSummary = chat.last?.time ?? 0;
    return lastSummary > lastCached;
  };

  const picked: string[] = [];
  const seen = new Set<string>();
  const consider = (chat: ChatSummary | undefined, priority: boolean) => {
    if (!chat || seen.has(chat.id) || picked.length >= limit) return;
    seen.add(chat.id);
    if (isStale(chat, priority)) picked.push(chat.id);
  };

  for (const id of input.priorityIds) consider(byId.get(id), true);
  if (picked.length < limit) {
    const unread = input.summaries
      .filter((chat) => !chat.archived && !!chat.unread && !seen.has(chat.id))
      .sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
    for (const chat of unread) consider(chat, false);
  }
  return picked;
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
    if (!pairing || !hostMatchesPairing(host, pairing)) return [];
    return [{ pairing, host }];
  });
  if (!hosts.length) return null;
  const knownChats = knownChatIdsOf(hosts.map((entry) => entry.host));
  const chats: Record<string, ChatView | undefined> = {};
  if (cache.activeChat && (knownChats.size === 0 || knownChats.has(cache.activeChat.chatId))) {
    chats[cache.activeChat.chatId] = cache.activeChat.view;
  }
  for (const recent of cache.recentChats ?? []) {
    if (knownChats.size === 0 || knownChats.has(recent.chatId)) chats[recent.chatId] = recent.view;
  }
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
