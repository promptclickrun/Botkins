import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LinkHost as DesktopHost } from "../desktop/link/server.mjs";
import { LinkHost as PortableHost } from "../../mobile/link-host/server.mjs";

const chat = (id, extra = {}) => ({ id, botId: "b", title: "Chat " + id, time: 1000, messages: [{ role: "user", text: "hi " + id }], ...extra });
const context = (current) => ({ current, limit: 200_000, updatedAt: current });

for (const [name, Host] of [["desktop", DesktopHost], ["portable", PortableHost]]) {
  test(name + " sends changed chat rows without context, and context alone for a watched chat", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "botkins-chat-deltas-"));
    const state = { bots: [{ id: "b", name: "B" }], chats: Array.from({ length: 40 }, (_, i) => chat("c" + i, { context: context(i + 1) })), runs: [] };
    const host = new Host({ dir, backend: { snapshot: () => state, info: () => ({}), subscribe: () => () => {} }, relay: false });
    t.after(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });
    const device = host.store.addDevice({ name: "Test", platform: "ios", publicKey: Buffer.alloc(32) });
    const phone = { deviceId: device.id };
    const legacy = { deviceId: device.id };
    const never = new Promise(() => {});
    const sync = (have, session = phone, options = { chatSummaries: "delta" }) => {
      const raw = host.sync(session, { epoch: host.epoch, watch: ["c0"], have, ...options }, never);
      return raw.text ? JSON.parse(raw.text) : raw;
    };

    let news = sync({});
    assert.ok(news.parts.meta.capabilities.includes("chat-summary-deltas-v1"));
    assert.equal(news.parts.chats.length, 40);
    assert.ok(news.parts.chats.every((row) => !("context" in row)), "no row carries its context");
    assert.deepEqual(news.parts["context:c0"], context(1), "the watched chat's context comes alone");
    assert.ok(!Object.keys(news.parts).some((key) => key.startsWith("context:") && key !== "context:c0"), "only a watched chat's");
    const old = sync({}, legacy, {});
    assert.deepEqual(old.parts.chats.find((row) => row.id === "c5").context, context(6), "an older client keeps context in the row");
    assert.equal(old.parts["context:c0"], undefined, "and is never sent the context part");

    // A model call in the watched chat: only its context part, no list.
    state.chats[0].context = context(500);
    host.changed();
    const before = news.v;
    news = sync(before);
    assert.equal(news.parts.chats, undefined);
    assert.deepEqual(news.parts["context:c0"], context(500));
    assert.notEqual(news.v.chats, before.chats, "the list moved to a new version without being sent");
    // A model call in a chat nobody watches sends nothing to this client at all; an older one gets the whole list.
    state.chats[7].context = context(700);
    host.changed();
    const quietV = news.v;
    const quiet = sync(quietV);
    assert.equal(quiet.parts?.chats, undefined);
    assert.equal(Object.keys(quiet.parts ?? {}).filter((key) => key !== "quietLive").length, 0);
    news = quiet.v ? quiet : news;
    assert.equal(sync(old.v, legacy, {}).parts.chats.length, 40);

    // One row changes: one row is sent, against the version the client acknowledged.
    state.chats[3] = { ...state.chats[3], title: "Renamed", messages: [...state.chats[3].messages, { role: "assistant", text: "Done" }] };
    host.changed();
    const acked = news.v;
    news = sync(acked);
    assert.equal(news.parts.chats.patch, "chats");
    assert.equal(news.parts.chats.base, acked.chats);
    assert.deepEqual(news.parts.chats.set.map((row) => row.id), ["c3"]);
    assert.equal(news.parts.chats.set[0].title, "Renamed");
    assert.equal(news.parts.chats.set[0].context, undefined);
    assert.equal(news.parts.chats.order, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(news.parts.chats)) < 400);

    // Removal and a move: remove and order, no set.
    const moved = state.chats.splice(10, 1)[0];
    state.chats.splice(2, 1);
    state.chats.unshift(moved);
    host.changed();
    const beforeMove = news.v;
    news = sync(beforeMove);
    assert.deepEqual(news.parts.chats.remove, ["c2"]);
    assert.deepEqual(news.parts.chats.order, state.chats.map((row) => row.id));
    assert.equal(news.parts.chats.set, undefined);

    // The answer was lost: the client still holds the older version, so it is sent the whole list.
    const replay = sync(beforeMove);
    assert.ok(Array.isArray(replay.parts.chats));
    assert.deepEqual(replay.parts.chats.map((row) => row.id), state.chats.map((row) => row.id));
    // A client with no base (a fresh start) gets the whole list too.
    assert.ok(Array.isArray(sync({}, { deviceId: device.id }).parts.chats));

    // A new chat at the top is an upsert and an order.
    state.chats.unshift(chat("new", { context: context(9) }));
    host.changed();
    news = sync(replay.v);
    assert.deepEqual(news.parts.chats.set.map((row) => row.id), ["new"]);
    assert.equal(news.parts.chats.order[0], "new");

    // Turning deltas off again: the next answer is whole rows with context.
    state.chats[0].title = "Again";
    host.changed();
    const off = sync(news.v, phone, {});
    assert.ok(Array.isArray(off.parts.chats));
    assert.deepEqual(off.parts.chats[0].context, context(9));
    assert.equal(phone.chatSummaryBases, undefined);
  });

  test(name + " cuts a member's chat rows and contexts before they are diffed", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "botkins-chat-deltas-"));
    const state = { bots: [{ id: "b", name: "B" }], chats: [chat("mine", { createdBy: "m_sam", context: context(1) }), chat("owner", { context: context(2) })], runs: [] };
    const host = new Host({ dir, backend: { snapshot: () => state, info: () => ({}), subscribe: () => () => {} }, relay: false });
    t.after(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });
    host.store.set({ team: { roles: [{ id: "r", name: "Chat", perms: { agents: ["view", "chat"] }, bots: "all" }], groups: [{ id: "g", name: "G", roleId: "r" }], members: [{ id: "m_sam", name: "Sam", groupId: "g", joinedAt: 1 }], invites: [], requests: [], chats: {}, views: {} } });
    const device = host.store.addDevice({ name: "Sam", platform: "ios", publicKey: Buffer.alloc(32), memberId: "m_sam" });
    const sam = { deviceId: device.id };
    const never = new Promise(() => {});
    const sync = (have, watch) => {
      const raw = host.sync(sam, { epoch: host.epoch, watch, have, chatSummaries: "delta" }, never);
      return raw.text ? JSON.parse(raw.text) : raw;
    };
    let news = sync({}, ["mine", "owner"]);
    assert.deepEqual(news.parts.chats.map((row) => row.id), ["mine"]);
    assert.deepEqual(news.parts["context:mine"], context(1));
    assert.equal(news.parts["context:owner"], null, "another person's chat's context is never sent");
    state.chats[1].title = "Owner renamed";
    state.chats[1].context = context(99);
    host.changed();
    news = sync(news.v, ["mine", "owner"]);
    assert.equal(news.parts?.chats, undefined, "a change in a chat the member can't see is no change to them");
    assert.ok(!JSON.stringify(news.parts ?? {}).includes("Owner renamed"));
  });
}
