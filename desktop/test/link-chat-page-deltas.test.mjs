import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LinkHost as DesktopHost } from "../desktop/link/server.mjs";
import { LinkHost as PortableHost } from "../../mobile/link-host/server.mjs";

const makeMessages = (count) =>
  Array.from({ length: count }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    text: "message-" + i + " " + "x".repeat(80),
    time: 1000 + i,
    ...(i % 2 ? { runId: "r" + i } : {}),
  }));

const makeRuns = (chatId, count) =>
  Array.from({ length: count }, (_, i) =>
    i % 2
      ? { id: "r" + i, chatId, status: "Completed", time: 1000 + i, steps: [{ id: "s" + i, name: "bash", status: "Done", input: "echo " + i, output: "ok" }] }
      : null,
  ).filter(Boolean);

for (const [name, Host] of [["desktop", DesktopHost], ["portable", PortableHost]]) {
  test(name + " sends incremental chat page patches, zero-byte re-watches, and structural fallbacks", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "botkins-chat-page-deltas-"));
    const msgs = makeMessages(60);
    const runs = makeRuns("c0", 60);
    const state = {
      bots: [{ id: "b", name: "B" }],
      chats: [
        { id: "c0", botId: "b", title: "Active", time: 2000, main: true, activeFork: "f1", messages: msgs },
        { id: "c1", botId: "b", title: "Other", time: 1500, messages: [{ role: "user", text: "hi" }] },
      ],
      runs,
    };
    const host = new Host({ dir, backend: { snapshot: () => state, info: () => ({}), subscribe: () => () => {} }, relay: false });
    t.after(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });
    const device = host.store.addDevice({ name: "Phone", platform: "ios", publicKey: Buffer.alloc(32) });
    const session = { deviceId: device.id };
    const never = new Promise(() => {});
    const sync = (have, watch = ["c0"], extra = {}) => {
      const raw = host.sync(session, { epoch: host.epoch, watch, have, steps: "light", chatPages: "delta", ...extra }, never);
      return raw.text ? JSON.parse(raw.text) : raw;
    };

    // 1. Initial watch seeds full 60-message page.
    let news = sync({});
    assert.ok(news.parts.meta.capabilities.includes("chat-page-deltas-v1"));
    assert.equal(news.parts["chat:c0"].messages.length, 60);
    assert.equal(news.parts["chat:c0"].from, 0);
    assert.equal(news.parts["chat:c0"].total, 60);
    const fullSize = Buffer.byteLength(JSON.stringify(news.parts["chat:c0"]));

    // 2. Append 2 messages + 1 finished run (window rolls from 0..60 -> 2..62).
    const ack1 = news.v;
    state.chats[0].messages.push(
      { role: "user", text: "new question", time: 3000 },
      { role: "assistant", text: "new reply", time: 3001, runId: "r61" },
    );
    state.runs.push({ id: "r61", chatId: "c0", status: "Completed", time: 3001, steps: [{ id: "s61", name: "read", status: "Done" }] });
    host.changed();
    news = sync(ack1);
    const patch = news.parts["chat:c0"];
    assert.equal(patch.patch, "chat");
    assert.equal(patch.base, ack1["chat:c0"]);
    assert.equal(patch.from, 2);
    assert.equal(patch.total, 62);
    assert.equal(patch.set, undefined);
    assert.equal(patch.append.length, 2);
    assert.deepEqual(patch.runs.set.map((r) => r.id), ["r61"]);
    assert.deepEqual(patch.runs.remove, ["r1"]);
    assert.ok(Buffer.byteLength(JSON.stringify(patch)) < fullSize / 4, "delta is much smaller than full 60-message page");

    // 3. In-place edit (reaction) on an earlier message in the window -> `set` only, no `append`.
    const ack2 = news.v;
    state.chats[0].messages[10] = { ...state.chats[0].messages[10], reactions: { "👍": ["owner"] } };
    host.changed();
    news = sync(ack2);
    const editPatch = news.parts["chat:c0"];
    assert.equal(editPatch.patch, "chat");
    assert.equal(editPatch.base, ack2["chat:c0"]);
    assert.equal(editPatch.append, undefined);
    assert.deepEqual(editPatch.set.map((entry) => entry.at), [10]);

    // 4. Switch to c1 (host drops chat:c0 from parts), then switch back to c0 unchanged -> zero bytes for chat:c0.
    const c0Version = news.v["chat:c0"];
    const onOther = sync(news.v, ["c1"]);
    assert.equal(onOther.parts["chat:c1"].id, "c1");
    const back = sync({ ...onOther.v, "chat:c0": c0Version }, ["c0"]);
    assert.equal(back.parts["chat:c0"], undefined, "unchanged re-watch sends zero bytes for chat:c0");
    assert.ok(back.v["chat:c0"] > c0Version, "host advances version after part rebuild");

    // Next append diffs cleanly against the advanced version!
    state.chats[0].messages.push({ role: "user", text: "after switch", time: 3002 });
    host.changed();
    news = sync(back.v, ["c0"]);
    assert.equal(news.parts["chat:c0"].patch, "chat");
    assert.equal(news.parts["chat:c0"].base, back.v["chat:c0"]);
    assert.equal(news.parts["chat:c0"].append.length, 1);

    // 5. Structural changes fall back to full page: activeFork change, layout bump, shrink, base mismatch.
    const ackBeforeFork = news.v;
    state.chats[0].activeFork = "f2";
    state.chats[0].messages = [{ role: "user", text: "fresh fork", time: 4000 }];
    host.changed();
    news = sync(ackBeforeFork, ["c0"]);
    assert.equal(news.parts["chat:c0"].patch, undefined, "fork switch sends full page");
    assert.equal(news.parts["chat:c0"].activeFork, "f2");
    assert.equal(news.parts["chat:c0"].messages.length, 1);

    // Layout bump falls back to full page even when total stays >=.
    const ackBeforeLayout = news.v;
    state.chats[0].layout = 1;
    state.chats[0].messages.push({ role: "assistant", text: "reordered", time: 4001 });
    host.changed();
    news = sync(ackBeforeLayout, ["c0"]);
    assert.equal(news.parts["chat:c0"].patch, undefined, "layout bump sends full page");
    assert.equal(news.parts["chat:c0"].layout, 1);

    // Stale base falls back to full page.
    state.chats[0].messages.push({ role: "user", text: "more", time: 4002 });
    host.changed();
    const stale = sync({ ...news.v, "chat:c0": 999999 }, ["c0"]);
    assert.equal(stale.parts["chat:c0"].patch, undefined, "mismatched base sends full page");
    assert.equal(stale.parts["chat:c0"].total, 3);
  });

  test(name + " isolates chat page baselines per principal and clears on revocation", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "botkins-chat-page-member-"));
    const state = {
      bots: [{ id: "b", name: "B" }],
      chats: [
        { id: "mine", botId: "b", title: "Mine", createdBy: "m_sam", time: 1000, messages: [{ role: "user", text: "hi" }] },
        { id: "secret", botId: "b", title: "Owner", time: 1000, messages: [{ role: "user", text: "private" }] },
      ],
      runs: [],
    };
    const host = new Host({ dir, backend: { snapshot: () => state, info: () => ({}), subscribe: () => () => {} }, relay: false });
    t.after(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });
    host.store.set({
      team: {
        roles: [{ id: "r", name: "Chat", perms: { agents: ["view", "chat"] }, bots: "all" }],
        groups: [{ id: "g", name: "G", roleId: "r" }],
        members: [{ id: "m_sam", name: "Sam", groupId: "g", joinedAt: 1 }],
        invites: [],
        requests: [],
        chats: {},
        views: {},
      },
    });
    const device = host.store.addDevice({ name: "Sam", platform: "ios", publicKey: Buffer.alloc(32), memberId: "m_sam" });
    const sam = { deviceId: device.id };
    const never = new Promise(() => {});
    const sync = (have, watch) => {
      const raw = host.sync(sam, { epoch: host.epoch, watch, have, steps: "light", chatPages: "delta" }, never);
      return raw.text ? JSON.parse(raw.text) : raw;
    };

    let news = sync({}, ["mine", "secret"]);
    assert.equal(news.parts["chat:mine"].messages.length, 1);
    assert.equal(news.parts["chat:secret"], null);

    // Revoke Sam's access by reassigning the chat's owner.
    state.chats[0].createdBy = "owner";
    host.changed();
    news = sync(news.v, ["mine"]);
    assert.equal(news.parts["chat:mine"], null, "revoked chat sends null and drops baseline");
  });
}
