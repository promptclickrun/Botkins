// The boot cache (src/state/bootCacheLogic.ts): what a cold start draws before the link syncs, what
// is never kept, how a bad file is ignored, and unified mode keeping a still-connecting computer's
// cached bots in place while a faster one syncs live.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pairing } from "../src/link/client";
import type { Message, Parts, Run } from "../src/link/types";
import {
  BOOT_CACHE_MAX_AGE_MS,
  BOOT_CACHE_MAX_BYTES,
  BOOT_CACHE_VERSION,
  BOOT_RECENT_CHAT_MESSAGES,
  BOOT_RECENT_CHATS,
  type BootCache,
  buildBootCache,
  fileNameOf,
  filesNaming,
  homeChatIdOf,
  hydrationOf,
  isReady,
  parseBootCache,
  partsForCache,
  serializeBootCache,
  staleBackgroundChats,
  topologyKey,
  topologyOfFile,
  trimChatView,
} from "../src/state/bootCacheLogic";
import type { ChatView } from "../src/state/store";
import { isUsableHost, mergeUnifiedParts, scopePartsForHost, type PooledHostSnapshot } from "../src/state/unified";

const NOW = 1_800_000_000_000;
const pairing = (serverId: string, name = serverId): Pairing => ({ serverId, name, hosts: [], serverKey: "k", clientKey: "c", secretKey: "s" }) as unknown as Pairing;

function hostParts(tag: string, extra: Partial<Parts> = {}): Partial<Parts> {
  return {
    meta: { app: "Botkins", version: "1", platform: "darwin", name: "Host " + tag, serverId: tag, protocol: 1, capabilities: ["main-chat-v1", "spaces-v1"] },
    settings: { model: { provider: "x", id: "y" }, appearance: {}, approval: "ask", clarify: [], clarificationInstructions: "", foldTools: true, showThinking: true, notifications: { replies: true, routines: true, requests: true, quietHours: { enabled: false, from: "", to: "" } } } as unknown as Parts["settings"],
    bots: [{ id: "bot-" + tag, name: "Bot " + tag, role: "Helper", instructions: "", face: "a" } as unknown as Parts["bots"][number]],
    chats: [{ id: "chat-" + tag, botId: "bot-" + tag, title: "Chat " + tag, time: 100, count: 3, main: true }],
    spaces: [{ id: "space-" + tag, name: "Space " + tag, builtin: "today", mine: true, count: 1 } as unknown as NonNullable<Parts["spaces"]>[number]],
    sections: [],
    projects: [],
    tasks: [
      { id: "t-open-" + tag, title: "Open", body: "", botId: null, priority: "normal", status: "ready", createdBy: "owner", createdAt: 1, updatedAt: 1, history: [{ at: 1 } as never] },
      { id: "t-arch-" + tag, title: "Old", body: "", botId: null, priority: "normal", status: "archived", createdBy: "owner", createdAt: 1, updatedAt: 1 },
    ],
    live: {
      streams: { ["chat-" + tag]: "partial reply" },
      intents: {},
      thinking: { ["chat-" + tag]: "hmm" },
      speakers: {},
      typing: { ["chat-" + tag]: [{ id: "p", name: "Pat" }] },
      queued: {},
      requests: [{ id: "req-" + tag, chatId: "chat-" + tag, botId: "bot-" + tag, kind: "permission", title: "Allow" } as never],
      active: ["chat-" + tag],
    },
    asks: [{ id: "ask-1" } as never],
    credentials: [{ id: "cred-1", name: "GitHub" } as never],
    runs: [{ id: "r1" } as never],
    ...extra,
  };
}

function view(count: number, chatId = "chat-a"): ChatView {
  const messages: Message[] = [];
  const runs: Record<string, Run> = {};
  for (let i = 0; i < count; i++) {
    const runId = "run-" + i;
    messages.push({ role: i % 2 ? "assistant" : "user", text: "message " + i, time: i, ...(i % 2 ? { runId } : {}) } as Message);
    if (i % 2) runs[runId] = { id: runId, chatId, status: "Done" } as unknown as Run;
  }
  runs["run-orphan"] = { id: "run-orphan", chatId, status: "Done" } as unknown as Run;
  return { from: 100, total: 100 + count, messages, runs, loadingEarlier: true, pane: { active: null, panels: [] } as never };
}

const singleCache = (): BootCache =>
  buildBootCache({ topology: topologyKey({ unified: false, serverId: "a" }), primaryId: null, now: NOW, live: [{ serverId: "a", parts: hostParts("a") }], activeChat: { chatId: "chat-a", view: view(80) } })!;

test("a cache round-trips through its file text", () => {
  const cache = singleCache();
  const text = serializeBootCache(cache)!;
  const back = parseBootCache(text, "single:a", NOW + 1000);
  assert.ok(back);
  assert.equal(back.v, BOOT_CACHE_VERSION);
  assert.deepEqual(back.hosts[0]!.parts.bots, cache.hosts[0]!.parts.bots);
  assert.deepEqual(back.hosts[0]!.parts.chats, cache.hosts[0]!.parts.chats);
  assert.equal(back.activeChat?.chatId, "chat-a");
  assert.equal(back.activeChat?.view.messages.length, 40);
});

test("live, requests, typing, asks, credentials and runs are never kept", () => {
  const kept = partsForCache(hostParts("a"));
  for (const key of ["live", "asks", "credentials", "runs"]) assert.ok(!(key in kept), key + " was kept");
  const text = serializeBootCache(singleCache())!;
  for (const word of ["partial reply", "hmm", "req-a", "Pat", "ask-1", "cred-1", "GitHub"]) assert.ok(!text.includes(word), word + " reached the file");
});

test("an owner's team (invites) is not kept, a member's own role is", () => {
  const owner = partsForCache(hostParts("a", { team: { name: "T", roles: [], groups: [], members: [], invites: [{ code: "SECRET" } as never], requests: [] } }));
  assert.equal(owner.team, undefined);
  const member = partsForCache(hostParts("a", { team: { me: { memberId: "m1", name: "Sam", group: { id: "g", name: "G" }, role: { name: "R", perms: { agents: ["view", "chat"] } as never, bots: "all" }, devices: [{ id: "d" } as never] }, team: { name: "T" } } }));
  assert.ok(member.team && "me" in member.team);
  assert.equal((member.team.me as { devices?: unknown }).devices, undefined);
});

test("tasks keep open ones for the tab's count, drop archived ones and their history", () => {
  const tasks = partsForCache(hostParts("a")).tasks!;
  assert.deepEqual(tasks.map((task) => task.id), ["t-open-a"]);
  assert.equal(tasks[0]!.history, undefined);
});

test("the Home chat keeps its newest 40 messages and only the runs they name", () => {
  const trimmed = trimChatView(view(80));
  assert.equal(trimmed.messages.length, 40);
  assert.equal(trimmed.messages[0]!.text, "message 40");
  assert.equal(trimmed.from, 140);
  assert.equal(trimmed.total, 180);
  assert.ok(!("run-orphan" in trimmed.runs));
  assert.ok(!("run-1" in trimmed.runs));
  assert.ok("run-79" in trimmed.runs);
  assert.equal(trimmed.loadingEarlier, undefined);
  assert.equal(trimmed.pane, undefined);
});

test("a cache over the size cap drops whole rows until it fits, or isn't written", () => {
  const big = "x".repeat(2000);
  const chats = Array.from({ length: 600 }, (_, i) => ({ id: "c" + i, botId: "bot-a", title: big, time: i, count: 1 }));
  const cache = buildBootCache({ topology: "single:a", primaryId: null, now: NOW, live: [{ serverId: "a", parts: hostParts("a", { chats }) }], activeChat: { chatId: "c599", view: view(80) } })!;
  const text = serializeBootCache(cache, 512 * 1024);
  assert.ok(text);
  assert.ok(text.length <= 512 * 1024);
  const back = parseBootCache(text, "single:a", NOW)!;
  // The newest chats are kept whole.
  assert.ok(back.hosts[0]!.parts.chats!.some((chat) => chat.id === "c599" && chat.title === big));
  assert.equal(serializeBootCache(cache, 1000), null);
});

test("corrupt, stale, future, wrong-version and other-topology files are ignored without throwing", () => {
  const good = serializeBootCache(singleCache())!;
  assert.equal(parseBootCache("{not json", "single:a", NOW), null);
  assert.equal(parseBootCache("null", "single:a", NOW), null);
  assert.equal(parseBootCache("", "single:a", NOW), null);
  assert.equal(parseBootCache(good, "single:a", NOW + BOOT_CACHE_MAX_AGE_MS + 1), null);
  assert.equal(parseBootCache(good, "single:a", NOW - 10 * 60_000), null);
  assert.equal(parseBootCache(JSON.stringify({ ...JSON.parse(good), v: 2 }), "single:a", NOW), null);
  assert.equal(parseBootCache(good, "single:b", NOW), null);
  assert.equal(parseBootCache(JSON.stringify({ ...JSON.parse(good), hosts: "nope" }), "single:a", NOW), null);
  // A slice for a computer the key doesn't name is dropped.
  const foreign = JSON.parse(good);
  foreign.hosts[0].serverId = "zzz";
  assert.equal(parseBootCache(JSON.stringify(foreign), "single:a", NOW), null);
  // A tampered file still never brings back `live`.
  const tampered = JSON.parse(good);
  tampered.hosts[0].parts.live = { requests: [{ id: "x" }] };
  assert.equal("live" in parseBootCache(JSON.stringify(tampered), "single:a", NOW)!.hosts[0]!.parts, false);
});

test("topology keys keep computers and modes apart, and survive as file names", () => {
  assert.equal(topologyKey({ unified: false, serverId: "a" }), "single:a");
  assert.equal(topologyKey({ unified: true, serverIds: ["b", "a", "b"] }), "unified:a,b");
  assert.notEqual(topologyKey({ unified: true, serverIds: ["a", "b"] }), topologyKey({ unified: true, serverIds: ["a", "b", "c"] }));
  for (const key of ["single:a", "unified:a,b", "single:../../etc/x", "single:ünï"]) {
    const name = fileNameOf(key);
    assert.match(name, /^[A-Za-z0-9_-]+\.json$/);
    assert.equal(topologyOfFile(name), key);
  }
  const files = ["single:a", "single:b", "unified:a,b", "unified:b,c"].map(fileNameOf);
  assert.deepEqual(filesNaming("a", files).map(topologyOfFile), ["single:a", "unified:a,b"]);
  assert.deepEqual(filesNaming("c", [...files, "junk.txt"]).map(topologyOfFile), ["unified:b,c"]);
});

test("a computer that hasn't synced since launch keeps its earlier slice when the cache is saved again", () => {
  const first = buildBootCache({ topology: "unified:a,b", primaryId: "a", now: NOW, live: [{ serverId: "a", parts: hostParts("a") }, { serverId: "b", parts: hostParts("b") }] })!;
  const next = buildBootCache({ topology: "unified:a,b", primaryId: "a", now: NOW + 5000, live: [{ serverId: "a", parts: hostParts("a") }], previous: first })!;
  assert.deepEqual(next.hosts.map((host) => [host.serverId, host.savedAt]), [["a", NOW + 5000], ["b", NOW]]);
  // Another primary scopes ids differently: its slices are not reused.
  const other = buildBootCache({ topology: "unified:a,b", primaryId: "b", now: NOW + 5000, live: [{ serverId: "a", parts: hostParts("a") }], previous: first })!;
  assert.deepEqual(other.hosts.map((host) => host.serverId), ["a"]);
});

test("hydrating one computer draws its parts with nothing running", () => {
  const patch = hydrationOf(singleCache(), { pairings: [pairing("a")], primaryId: null, settingsHost: null, excluded: [] })!;
  assert.equal(patch.hydrated, true);
  assert.equal(patch.unified, false);
  assert.deepEqual(patch.parts.bots!.map((bot) => bot.id), ["bot-a"]);
  assert.deepEqual(patch.parts.live!.active, []);
  assert.deepEqual(patch.parts.live!.requests, []);
  assert.equal(patch.chats["chat-a"]!.messages.length, 40);
  assert.equal(hydrationOf(singleCache(), { pairings: [pairing("b")], primaryId: null, settingsHost: null, excluded: [] }), null);
});

test("the Home chat is the home bot's Main chat", () => {
  const parts = hostParts("a", { bots: [{ id: "alfie", name: "Alfie" } as never, { id: "gordie", name: "Gordie" } as never], chats: [{ id: "m-alfie", botId: "alfie", title: "Main", time: 1, count: 1, main: true }, { id: "m-gordie", botId: "gordie", title: "Main", time: 2, count: 1, main: true }] });
  assert.equal(homeChatIdOf(parts, "gordie"), "m-gordie");
  assert.equal(homeChatIdOf(parts, null), "m-alfie");
  assert.equal(homeChatIdOf({}, null), undefined);
});

// Unified mode: Mac Studio is fast on the LAN, Cloud is slow. Cloud holds the Home bot.
const scoped = (id: string, primary: string, parts: Partial<Parts>) => scopePartsForHost(parts as Record<string, unknown>, id, "Host " + id, primary) as Partial<Parts>;
function unifiedCache(): BootCache {
  return buildBootCache({
    topology: topologyKey({ unified: true, serverIds: ["cloud", "mac"] }),
    primaryId: "cloud",
    now: NOW,
    live: [
      { serverId: "cloud", parts: scoped("cloud", "cloud", hostParts("cloud", { bots: [{ id: "alfie", name: "Alfie" } as never] })) },
      { serverId: "mac", parts: scoped("mac", "cloud", hostParts("mac")) },
    ],
  })!;
}

test("unified hydration restores every computer's bots at once", () => {
  const patch = hydrationOf(unifiedCache(), { pairings: [pairing("cloud"), pairing("mac")], primaryId: "cloud", settingsHost: null, excluded: [] })!;
  assert.equal(patch.unified, true);
  assert.deepEqual(patch.parts.bots!.map((bot) => bot.name).sort(), ["Alfie", "Bot mac"]);
  assert.deepEqual(patch.unifiedHosts.map((host) => host.state), ["connecting", "connecting"]);
  assert.deepEqual(patch.parts.live!.requests, []);
});

test("a fast computer syncing live never takes a still-connecting computer's cached bots away", () => {
  const cache = unifiedCache();
  const slice = (id: string) => cache.hosts.find((host) => host.serverId === id)!.parts as Partial<Parts>;
  const host = (id: string, over: Partial<PooledHostSnapshot>): PooledHostSnapshot => ({ pairing: pairing(id), link: "connecting", synced: false, cached: true, parts: slice(id), chats: {}, running: {}, texts: {}, ...over });
  const macLive = scoped("mac", "cloud", hostParts("mac", { bots: [{ id: "bot-mac", name: "Bot mac (live)" } as never] }));
  // Mac syncs live first; Cloud still connects with its cache.
  const partial = mergeUnifiedParts([host("cloud", {}), host("mac", { link: "online", synced: true, cached: false, parts: macLive })], "cloud", null);
  assert.deepEqual(partial.bots!.map((bot) => bot.name).sort(), ["Alfie", "Bot mac (live)"]);
  // Mac's live requests show; Cloud's cached slice brings none.
  assert.deepEqual(partial.live!.requests.map((request) => request.id), [macLive.live!.requests[0]!.id]);
  // Settings come from the computer that synced live, not the cache.
  assert.equal(partial.meta?.name, "Host mac");
  // Cloud offline for a while: its cached bots stay (no jarring switch); revoked: they go.
  assert.ok(mergeUnifiedParts([host("cloud", { link: "offline" }), host("mac", { link: "online", synced: true, cached: false, parts: macLive })], "cloud", null).bots!.some((bot) => bot.name === "Alfie"));
  assert.ok(!mergeUnifiedParts([host("cloud", { link: "revoked" }), host("mac", { link: "online", synced: true, cached: false, parts: macLive })], "cloud", null).bots!.some((bot) => bot.name === "Alfie"));
  // Without a cache the old rule holds: only synced computers count.
  assert.ok(!mergeUnifiedParts([host("cloud", { cached: false }), host("mac", { link: "online", synced: true, cached: false, parts: macLive })], "cloud", null).bots!.some((bot) => bot.name === "Alfie"));
  assert.equal(isUsableHost({ synced: false, cached: true, link: "connecting" }), true);
  assert.equal(isUsableHost({ synced: false, cached: false, link: "connecting" }), false);
});

test("hydrated is for drawing; synced stays live only", () => {
  assert.equal(isReady({ synced: false, hydrated: false }), false);
  assert.equal(isReady({ synced: false, hydrated: true }), true);
  assert.equal(isReady({ synced: true, hydrated: false }), true);
  // The patch never claims live state: the store's `synced` (settings sync, widgets) is left alone.
  const patch = hydrationOf(singleCache(), { pairings: [pairing("a")], primaryId: null, settingsHost: null, excluded: [] })!;
  assert.ok(!("synced" in patch));
});

test("the store: a hydrated start draws without `synced`, the first live sync replaces the cache in place", async () => {
  const { applyParts, useApp } = await import("../src/state/store");
  const patch = hydrationOf(singleCache(), { pairings: [pairing("a")], primaryId: null, settingsHost: null, excluded: [] })!;
  useApp.setState({ ...patch, synced: false, link: "connecting" });
  assert.equal(isReady(useApp.getState()), true);
  assert.equal(useApp.getState().synced, false);
  // Unified mode's merge of caches alone is drawn, not counted as live.
  applyParts({ bots: patch.parts.bots }, { live: false });
  assert.equal(useApp.getState().synced, false);
  // The live sync: a part only the cache had (spaces) goes, the bots row stays the same objects when unchanged.
  const bots = useApp.getState().parts.bots;
  const { spaces: _spaces, ...live } = hostParts("a");
  applyParts(live as Record<string, unknown>);
  const state = useApp.getState();
  assert.equal(state.synced, true);
  assert.equal(state.parts.spaces, undefined);
  assert.equal(state.parts.bots, bots);
  assert.deepEqual(state.parts.live!.active, ["chat-a"]);
  useApp.setState({ synced: false, hydrated: false, parts: {}, chats: {} });
});

test("a workspace of over a thousand chats still opens on its Home chat and recent chats: the list is cut first", () => {
  // About 430 characters a row, as a real list's rows are: the list alone is over the cap.
  const chats = Array.from({ length: 1300 }, (_, i) => ({
    id: i === 0 ? "chat-a" : "c" + i,
    botId: "bot-a",
    title: "A thread about something with a fairly long title, number " + i,
    time: 1000 + i,
    count: 30,
    last: { text: "x".repeat(260), time: 1000 + i },
    ...(i === 0 ? { main: true } : {}),
  }));
  const recentChats = Array.from({ length: BOOT_RECENT_CHATS }, (_, i) => ({ chatId: "c" + (1299 - i), view: view(30, "c" + (1299 - i)) }));
  const cache = buildBootCache({
    topology: "single:a",
    primaryId: null,
    now: NOW,
    live: [{ serverId: "a", parts: hostParts("a", { chats: chats as never }) }],
    activeChat: { chatId: "chat-a", view: view(50, "chat-a") },
    recentChats,
  })!;
  assert.ok(JSON.stringify(cache).length > BOOT_CACHE_MAX_BYTES, "too big to write whole");
  const text = serializeBootCache(cache)!;
  assert.ok(text.length <= BOOT_CACHE_MAX_BYTES);
  const back = parseBootCache(text, "single:a", NOW)!;
  // The chat pages are what a cold start opens on: they are kept whole, and the list gives way.
  assert.equal(back.activeChat?.view.messages.length, 40, "the Home chat's page is whole");
  assert.deepEqual(back.recentChats?.map((chat) => chat.chatId), recentChats.map((chat) => chat.chatId), "every recent chat's page is kept");
  const kept = back.hosts[0]!.parts.chats!;
  assert.equal(kept.length, 400, "the newest 400 rows");
  assert.ok(kept.some((chat) => chat.id === "chat-a"), "the Main chat's row stays");
  assert.ok(recentChats.every((recent) => kept.some((chat) => chat.id === recent.chatId)), "and the recent chats' rows, which are the newest");
  assert.ok(!kept.some((chat) => chat.id === "c1"), "the oldest rows are the ones left out");
  // What was written is the cache's own data, as JSON.stringify would write it.
  assert.deepEqual(JSON.parse(text).activeChat, JSON.parse(JSON.stringify(cache.activeChat)));
});

test("recent non-Home chats persist, hydrate, respect caps, and evict deleted or revoked chats", async () => {
  const chats = Array.from({ length: 8 }, (_, i) => ({
    id: i === 0 ? "chat-a" : "recent-" + i,
    botId: "bot-a",
    title: "Thread " + i,
    time: 1000 + i,
    count: 30,
    ...(i === 0 ? { main: true } : {}),
  }));
  const recentChats = [
    ...Array.from({ length: 7 }, (_, i) => ({ chatId: "recent-" + (i + 1), view: view(30, "recent-" + (i + 1)) })),
    { chatId: "deleted-chat", view: view(5, "deleted-chat") },
  ];
  const cache = buildBootCache({
    topology: "single:a",
    primaryId: null,
    now: NOW,
    live: [{ serverId: "a", parts: hostParts("a", { chats }) }],
    activeChat: { chatId: "chat-a", view: view(50, "chat-a") },
    recentChats,
  })!;
  assert.equal(cache.recentChats?.length, BOOT_RECENT_CHATS, "capped at BOOT_RECENT_CHATS");
  assert.ok(cache.recentChats!.every((c) => c.view.messages.length === BOOT_RECENT_CHAT_MESSAGES));
  assert.ok(!cache.recentChats!.some((c) => c.chatId === "deleted-chat"), "unlisted chat is never persisted");

  const text = serializeBootCache(cache)!;
  const parsed = parseBootCache(text, "single:a", NOW + 1000)!;
  assert.deepEqual(parsed.recentChats?.map((c) => c.chatId), cache.recentChats?.map((c) => c.chatId));

  // Tampering a deleted/revoked chat into recentChats is rejected on parse and hydration.
  const tampered = JSON.parse(text);
  tampered.recentChats.push({ chatId: "revoked-chat", view: view(5, "revoked-chat") });
  const cleaned = parseBootCache(JSON.stringify(tampered), "single:a", NOW + 1000)!;
  assert.ok(!cleaned.recentChats?.some((c) => c.chatId === "revoked-chat"));

  const patch = hydrationOf(parsed, { pairings: [pairing("a")], primaryId: null, settingsHost: null, excluded: [] })!;
  assert.equal(patch.chats["chat-a"]?.messages.length, 40);
  assert.equal(patch.chats["recent-1"]?.messages.length, BOOT_RECENT_CHAT_MESSAGES);

  // Live sync drops hydrated chats that disappeared from the authorized chats list.
  const { applyParts, useApp } = await import("../src/state/store");
  useApp.setState({ ...patch, synced: false, link: "connecting" });
  applyParts(hostParts("a", { chats: [chats[0]!, chats[1]!] }) as Record<string, unknown>);
  assert.ok(useApp.getState().chats["chat-a"], "listed Home chat stays");
  assert.ok(useApp.getState().chats["recent-1"], "listed recent chat stays");
  assert.equal(useApp.getState().chats["recent-2"], undefined, "unlisted recent chat is evicted");
  useApp.setState({ synced: false, hydrated: false, parts: {}, chats: {} });
});

test("staleBackgroundChats picks only changed priority and unread chats up to limit", () => {
  const summaries = [
    { id: "c-open", botId: "b", title: "Open", time: 500, count: 12 },
    { id: "c-same", botId: "b", title: "Same", time: 400, count: 10 },
    { id: "c-unread-new", botId: "b", title: "Unread New", time: 600, count: 4, unread: true },
    { id: "c-unread-old", botId: "b", title: "Unread Old", time: 300, count: 2, unread: true },
    { id: "c-archived", botId: "b", title: "Archived", time: 900, count: 9, unread: true, archived: true },
  ];
  const heldChats = {
    "c-open": view(10, "c-open"),
    "c-same": view(10, "c-same"),
  };
  const marks = new Map([
    ["c-open", { count: 10, time: 450 }],
    ["c-same", { count: 10, time: 400 }],
  ]);
  const stale = staleBackgroundChats({
    summaries,
    heldChats,
    marks,
    priorityIds: ["c-open", "c-same"],
    limit: 2,
  });
  assert.deepEqual(stale, ["c-open", "c-unread-new"]);
});

