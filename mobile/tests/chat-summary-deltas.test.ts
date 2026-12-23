import { waitingItems } from "../src/features/home/briefActivity";
// The chat list as changed rows ("chat-summary-deltas-v1"): a real LinkClient against a real LinkHost.
// The phone holds the whole list, applies patches against the version it acknowledged, asks again
// from nothing when a base doesn't match, and reads a watched chat's context apart from its row.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { LinkClient, type LinkOptions, pair } from "../src/link/client";
import type { ChatSummary, Parts } from "../src/link/types";
import { applyParts, chatContext, useApp } from "../src/state/store";
import { mergeUnifiedParts, scopeId, scopePartsForHost } from "../src/state/unified";
import { computerPart } from "../src/state/widgetData";
import { withInboxActions } from "../../desktop/desktop/inbox-actions.mjs";
import { inboxDecisions } from "../../desktop/src/inboxQueue";

const load = createRequire(__filename);
load.extensions[".webp"] = (module, file) => { module.exports = file; };
const { watchSnapshotOf } = load("../src/features/watch/model") as typeof import("../src/features/watch/model");

async function until(check: () => boolean) {
  const end = Date.now() + 4000;
  while (!check()) {
    assert.ok(Date.now() < end, "timed out waiting for link");
    await sleep(5);
  }
}

async function setup(t: TestContext) {
  const backend = new MockBackend();
  const dir = mkdtempSync(join(tmpdir(), "botkins-chat-deltas-"));
  const link = new LinkHost({ backend, relay: false, port: 0, dir });
  await link.setEnabled(true);
  const clients: LinkClient[] = [];
  useApp.setState({ parts: {}, chats: {}, running: {}, texts: {}, contexts: {}, synced: false });
  t.after(async () => {
    for (const client of clients) client.stop();
    await link.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  // Every `chats` and `context:*` value as it came over the wire, before the client expanded it.
  const wire: unknown[] = [];
  let corrupt = false;
  const news = link.news.bind(link);
  link.news = (...args: Parameters<typeof link.news>) => {
    const result = news(...args);
    if (typeof result?.text !== "string") return result;
    const message = JSON.parse(result.text);
    if ("chats" in message.parts) wire.push(message.parts.chats);
    if (corrupt && message.parts.chats?.patch === "chats") {
      corrupt = false;
      message.parts.chats.base = -1;
      result.text = JSON.stringify(message);
    }
    return result;
  };
  async function phone(more: Partial<LinkOptions> = {}) {
    const paired = await pair(fetch, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "phone", platform: "ios" });
    const client = new LinkClient(paired, { fetch, streamAppends: true, onParts: applyParts, onState() {}, ...more });
    clients.push(client);
    return client;
  }
  return { backend, link, phone, wire, corruptNext: () => (corrupt = true) };
}

const chats = () => useApp.getState().parts.chats ?? [];

test("goal controls reach a paired phone without a new chat message", async t => {
  const { phone } = await setup(t);
  const client = await phone({ chatSummaryDeltas: true });
  client.start();
  const id = await client.call<string>("mainChat", "bot-mira");
  const row = () => chats().find(c => c.id === id);
  await until(() => !!row()?.canGoal);
  await client.call("changeChatGoal", id, { action: "start", title: "Check links", description: "Open the project.", links: ["https://example.org/"] });
  await until(() => row()?.chatGoal?.status === "active");
  assert.deepEqual(row()?.chatGoal?.links, ["https://example.org/"]);
  const expected = row()!.chatGoal!.revision;
  await client.call("changeChatGoal", id, { action: "pause", expected });
  await until(() => row()?.chatGoal?.status === "paused");
  await assert.rejects(client.call("changeChatGoal", id, { action: "stop", expected }), /changed/);
  await client.call("changeChatGoal", id, { action: "stop", expected: row()!.chatGoal!.revision });
  await until(() => !row()?.chatGoal);
});

test("Main canvas clear and restore sync without a message or context change", async t => {
  const { backend, phone } = await setup(t);
  const client = await phone({ chatSummaryDeltas: true });
  client.start();
  const id = await client.call<string>("mainChat", "bot-mira");
  const main = backend.state.chats.find(c => c.id === id);
  main.messages.push({ role: "user", text: "Keep this", time: Date.now() });
  backend.changed();
  client.watch([id]);
  const row = () => chats().find(c => c.id === id);
  await until(() => row()?.canvasClear === null && !!useApp.getState().chats[id]);
  const count = main.messages.length;
  await client.call("changeMainFork", id, "clear");
  await until(() => row()?.canvasClear?.before === count);
  assert.equal(useApp.getState().chats[id].messages.at(-1)?.text, "Keep this");
  await client.call("changeMainFork", id, "show");
  await until(() => row()?.canvasClear === null);
  assert.equal(main.messages.length, count);
});

test("resolving a card in an unwatched thread clears the phone on a summary-only delta", async t => {
  const { backend, phone, wire } = await setup(t);
  const snapshot = backend.snapshot.bind(backend);
  backend.snapshot = () => {
    const state = snapshot();
    return { ...state, chats: withInboxActions(state.chats, state.runs) };
  };
  const chat = backend.state.chats.find(c => !c.botIds && !c.createdBy && !c.panelId);
  const card = { id: "one", state: "open", needsYou: true, dispatch: { prompt: "must not travel in the summary" } };
  chat.messages.push({ role: "assistant", text: "", time: Date.now(), actionCard: card });
  backend.changed();
  const client = await phone({ chatSummaryDeltas: true });
  client.start();
  const count = () => waitingItems({ chats: chats().filter(c => c.id === chat.id) }).length;
  const desktop = () => inboxDecisions({ chats: backend.snapshot().chats.filter(c => c.id === chat.id) }).size;
  await until(() => count() === 1);
  assert.equal(desktop(), 1);
  assert.doesNotMatch(JSON.stringify(wire), /must not travel/);
  card.state = "dismissed";
  backend.changed();
  assert.equal(desktop(), 0);
  await until(() => count() === 0);
  assert.equal(wire.at(-1).patch, "chats");
  assert.equal(wire.at(-1).set[0].id, chat.id);
});

test("the phone applies chat row patches, keeps unchanged rows, and recovers from a base it doesn't hold", async (t) => {
  const { backend, phone, wire, corruptNext } = await setup(t);
  const state = backend.state;
  const first = state.chats.find((chat: { botIds?: string[] }) => !chat.botIds);
  first.context = { current: 1000, limit: 100_000, updatedAt: 1 };
  backend.changed();
  const client = await phone({ chatSummaryDeltas: true });
  client.watch([first.id]);
  client.start();
  await until(() => chats().length === state.chats.length && !!useApp.getState().contexts[first.id]);
  assert.ok(Array.isArray(wire[0]), "the first list is whole");
  assert.ok(chats().every((row) => !("context" in row)), "rows come without context");
  assert.deepEqual(chatContext(useApp.getState(), chats().find((row) => row.id === first.id)), first.context);

  // A model call: the context changes, no list is sent, and every row stays the same object.
  const held = chats();
  const sent = wire.length;
  first.context = { current: 5000, limit: 100_000, updatedAt: 2, cache: { status: "warm", ttlObserved: "5m", expiresAt: 300_000 } };
  backend.changed();
  await until(() => useApp.getState().contexts[first.id]?.current === 5000);
  first.context = { ...first.context, cache: { ...first.context.cache, expiresAt: 540_000 } };
  backend.changed();
  await until(() => chatContext(useApp.getState(), held.find(row => row.id === first.id))?.cache?.expiresAt === 540_000);
  assert.equal(wire.length, sent, "no chat list went over the wire");
  assert.strictEqual(chats(), held);

  // One row changes: a patch with one row, and the other rows are the objects held before.
  const other = state.chats[state.chats.length - 1];
  other.title = "Renamed on the computer";
  backend.changed();
  await until(() => chats().find((row) => row.id === other.id)?.title === "Renamed on the computer");
  const patch = wire.at(-1) as { patch: string; set: ChatSummary[] };
  assert.equal(patch.patch, "chats");
  assert.deepEqual(patch.set.map((row) => row.id), [other.id]);
  for (const row of chats()) if (row.id !== other.id) assert.strictEqual(row, held.find((one) => one.id === row.id));

  // A removal and a move.
  const removed = state.chats.splice(1, 1)[0];
  state.chats.unshift(state.chats.pop());
  backend.changed();
  await until(() => !chats().some((row) => row.id === removed.id));
  assert.deepEqual(chats().map((row) => row.id), state.chats.map((row: { id: string }) => row.id));

  // A patch against a version the phone doesn't hold: it asks again from nothing and gets the whole list.
  corruptNext();
  state.chats[0].title = "After a lost answer";
  state.chats[0].time = Date.now();
  backend.changed();
  await until(() => chats()[0]?.title === "After a lost answer");
  assert.ok(Array.isArray(wire.at(-1)), "the client recovered with a whole list");
  assert.deepEqual(chats().map((row) => row.id), state.chats.map((row: { id: string }) => row.id));

  // Widgets and the Watch read the list the phone put together.
  const s = useApp.getState();
  const look = () => ({ head: "tinker", palette: "original", eyes: "oval" });
  const widget = computerPart({ name: "Host", bots: s.parts.bots ?? [], chats: s.parts.chats ?? [], runs: s.parts.runs ?? [], live: s.parts.live, models: [], look, now: Date.now() } as never);
  const top = state.chats[0];
  const own = !top.botIds && !top.panelId && !top.archived && !top.schedules?.some((one: { routine?: boolean }) => one.routine) && !s.parts.bots?.find((bot) => bot.id === top.botId)?.hidden;
  if (own) assert.ok(widget.chats[top.botId]?.some((row: { title: string }) => row.title === "After a lost answer"), "the widget shows the patched row");
  else assert.ok(widget.bots.length > 0, "the widget is made from the expanded list");
  const watched = state.chats.find((one: { botIds?: string[]; botId: string }) => !one.botIds && !s.parts.bots?.find((bot) => bot.id === one.botId)?.hidden);
  const watch = watchSnapshotOf({ state: { ...s, pairing: { serverId: "h", name: "Host", serverKey: "", secretKey: "", deviceId: "d", hosts: [] }, link: "online" } as never, revision: 1, chatId: watched.id });
  assert.equal(watch.chat?.id, watched.id, "the Watch finds its chat in the expanded list");
  assert.equal(watch.chat?.title, watched.title);
});

test("a phone asking for chat deltas reads whole rows and their context from an older computer", async (t) => {
  const { backend, link, phone, wire } = await setup(t);
  const meta = link.meta.bind(link);
  link.meta = () => { const value = meta(); return { ...value, capabilities: value.capabilities.filter((name: string) => name !== "chat-summary-deltas-v1") }; };
  const sync = link.sync.bind(link);
  const asked: unknown[] = [];
  link.sync = (session: unknown, args: Record<string, unknown>, ...rest: unknown[]) => {
    asked.push(args.chatSummaries);
    const { chatSummaries: _gone, ...legacy } = args;
    return (sync as (...a: unknown[]) => unknown)(session, legacy, ...rest);
  };
  const chat = backend.state.chats[0];
  chat.context = { current: 10, limit: 100, updatedAt: 1 };
  backend.changed();
  const client = await phone({ chatSummaryDeltas: true });
  client.watch([chat.id]);
  client.start();
  await until(() => chats().length > 0 && asked.length > 1);
  assert.equal(asked[0], "delta");
  assert.equal(asked[1], undefined, "the phone stops asking once the computer said it can't");
  assert.deepEqual(chatContext(useApp.getState(), chats().find((row) => row.id === chat.id)), chat.context, "context read from the row");
  chat.context = { current: 50, limit: 100, updatedAt: 2 };
  backend.changed();
  await until(() => chatContext(useApp.getState(), chats().find((row) => row.id === chat.id))?.current === 50);
  assert.ok(wire.every(Array.isArray), "only whole lists");
});

test("a phone without the option is sent whole rows with their context by a new computer", async (t) => {
  const { backend, phone, wire } = await setup(t);
  const chat = backend.state.chats[0];
  chat.context = { current: 7, limit: 100, updatedAt: 1 };
  backend.changed();
  const client = await phone();
  client.watch([chat.id]);
  client.start();
  await until(() => chats().length > 0);
  assert.deepEqual(chats().find((row) => row.id === chat.id)?.context, chat.context);
  assert.deepEqual(useApp.getState().contexts, {});
  chat.title = "Changed";
  backend.changed();
  await until(() => chats().find((row) => row.id === chat.id)?.title === "Changed");
  assert.ok(wire.every(Array.isArray));
});

test("unified mode scopes a second computer's context part with its chat", () => {
  const primary = "host-a";
  const scoped = scopePartsForHost({ chats: [{ id: "c1", botId: "b1", title: "T", time: 1, count: 0 }], "context:c1": { current: 3, limit: 10 } }, "host-b", "B", primary);
  const id = scopeId("host-b", "c1");
  assert.deepEqual(scoped["context:" + id], { current: 3, limit: 10 });
  assert.equal((scoped.chats as ChatSummary[])[0]!.id, id);
  // The primary computer's ids are its own.
  const own = scopePartsForHost({ "context:c1": { current: 4, limit: 10 } }, primary, "A", primary);
  assert.deepEqual(own["context:c1"], { current: 4, limit: 10 });
  // The merged list is made from each computer's expanded rows, as before.
  const merged = mergeUnifiedParts([
    { pairing: { serverId: primary } as never, link: "online", synced: true, parts: { chats: [{ id: "c0", botId: "b", title: "A", time: 2, count: 0 }] } as Partial<Parts>, chats: {}, running: {}, texts: {} },
    { pairing: { serverId: "host-b" } as never, link: "online", synced: true, parts: { chats: scoped.chats } as Partial<Parts>, chats: {}, running: {}, texts: {} },
  ], primary, primary);
  assert.deepEqual(merged.chats!.map((row) => row.id), ["c0", id]);
  useApp.setState({ contexts: {} });
  applyParts({ ["context:" + id]: { current: 3, limit: 10 } });
  assert.deepEqual(chatContext(useApp.getState(), merged.chats![1]), { current: 3, limit: 10 });
  applyParts({ ["context:" + id]: null });
  assert.equal(useApp.getState().contexts[id], undefined);
});
