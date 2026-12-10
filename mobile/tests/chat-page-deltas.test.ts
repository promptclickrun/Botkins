// Incremental chat pages ("chat-page-deltas-v1"): a real LinkClient against a real LinkHost.
// Verifies delta appends, in-place edits, zero-byte re-opens across chat switches, store eviction
// recovery (`hasChatPage`), corrupted base fallback without looping, and older host compatibility.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { LinkClient, type LinkOptions, pair } from "../src/link/client";
import { applyParts, useApp } from "../src/state/store";

async function until(check: () => boolean, label = "condition") {
  const end = Date.now() + 4000;
  while (!check()) {
    assert.ok(Date.now() < end, "timed out waiting for " + label);
    await sleep(5);
  }
}

async function setup(t: TestContext) {
  const backend = new MockBackend();
  const dir = mkdtempSync(join(tmpdir(), "botkins-chat-page-deltas-"));
  const link = new LinkHost({ backend, relay: false, port: 0, dir });
  await link.setEnabled(true);
  const clients: LinkClient[] = [];
  useApp.setState({ parts: {}, chats: {}, running: {}, texts: {}, contexts: {}, synced: false });
  t.after(async () => {
    for (const client of clients) client.stop();
    await link.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const wire: Record<string, unknown[]> = {};
  let corruptChat: string | null = null;
  const news = link.news.bind(link);
  link.news = (...args: Parameters<typeof link.news>) => {
    const result = news(...args);
    if (typeof result?.text !== "string") return result;
    const message = JSON.parse(result.text);
    for (const [k, v] of Object.entries(message.parts ?? {})) {
      if (!k.startsWith("chat:")) continue;
      (wire[k] ??= []).push(v);
      if (corruptChat === k && v && typeof v === "object" && (v as { patch?: string }).patch === "chat") {
        corruptChat = null;
        (message.parts[k] as { base: number }).base = -1;
        result.text = JSON.stringify(message);
      }
    }
    return result;
  };
  async function phone(more: Partial<LinkOptions> = {}) {
    const paired = await pair(fetch, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "phone", platform: "ios" });
    const client = new LinkClient(paired, {
      fetch,
      streamAppends: true,
      lightSteps: true,
      chatPageDeltas: true,
      hasChatPage: (id) => !!useApp.getState().chats[id],
      onParts: applyParts,
      onState() {},
      ...more,
    });
    clients.push(client);
    return client;
  }
  return { backend, link, phone, wire, corruptNext: (chatId: string) => (corruptChat = "chat:" + chatId) };
}

test("LinkClient applies chat page deltas, preserves untouched references, does 0-byte re-opens, and recovers cleanly", async (t) => {
  const { backend, phone, wire, corruptNext } = await setup(t);
  const [first, second] = backend.state.chats;
  assert.ok(first && second);
  first.messages = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    text: "hello " + i,
    time: 1000 + i,
  }));
  backend.changed();

  const client = await phone();
  client.watch([first.id]);
  client.start();
  await until(() => useApp.getState().chats[first.id]?.messages.length === 20, "initial page");
  assert.equal((wire["chat:" + first.id]?.[0] as { patch?: string }).patch, undefined, "initial load is full page");

  // 1. Append a new message -> patch arrives and earlier message references are preserved.
  const beforeMsgs = useApp.getState().chats[first.id]!.messages;
  first.messages.push({ role: "user", text: "delta msg", time: 2000 });
  backend.changed();
  await until(() => useApp.getState().chats[first.id]?.messages.length === 21, "delta append");
  const lastWire = wire["chat:" + first.id]!.at(-1) as { patch?: string; append?: unknown[] };
  assert.equal(lastWire.patch, "chat");
  assert.equal(lastWire.append?.length, 1);
  const afterMsgs = useApp.getState().chats[first.id]!.messages;
  for (let i = 0; i < 20; i++) assert.strictEqual(afterMsgs[i], beforeMsgs[i], "untouched message keeps reference");

  // 2. Switch to second chat, then switch back to first unchanged -> zero bytes sent for chat:first!
  client.watch([second.id]);
  await until(() => !!useApp.getState().chats[second.id], "second chat");
  const countBeforeReturn = wire["chat:" + first.id]!.length;
  client.watch([first.id]);
  // Give follow loop a tick to sync with host.
  await sleep(120);
  assert.equal(wire["chat:" + first.id]!.length, countBeforeReturn, "re-opening unchanged chat sends zero bytes");

  // Now append while back on first -> diffs against the advanced version!
  first.messages.push({ role: "assistant", text: "after return", time: 2001 });
  backend.changed();
  await until(() => useApp.getState().chats[first.id]?.messages.length === 22, "delta after zero-byte return");
  assert.equal((wire["chat:" + first.id]!.at(-1) as { patch?: string }).patch, "chat");

  // 3. Switch away, append a message while away, switch back -> pulls ONLY the 1-message delta!
  client.watch([second.id]);
  await sleep(60);
  first.messages.push({ role: "user", text: "arrived while away", time: 2002 });
  backend.changed();
  await sleep(60);
  client.watch([first.id]);
  await until(() => useApp.getState().chats[first.id]?.messages.length === 23, "delta on return after away change");
  const awayPatch = wire["chat:" + first.id]!.at(-1) as { patch?: string; append?: Array<{ text: string }> };
  assert.equal(awayPatch.patch, "chat");
  assert.deepEqual(awayPatch.append?.map((m) => m.text), ["arrived while away"]);

  // 4. Eviction guard (`hasChatPage`): if store drops chat:first, re-watching fetches full page instead of stranding.
  client.watch([second.id]);
  await sleep(60);
  useApp.setState((s) => {
    const next = { ...s.chats };
    delete next[first.id];
    return { chats: next };
  });
  client.watch([first.id]);
  await until(() => useApp.getState().chats[first.id]?.messages.length === 23, "re-fetch after store eviction");
  assert.equal((wire["chat:" + first.id]!.at(-1) as { patch?: string }).patch, undefined, "evicted chat fetches full page");

  // 5. Corrupted base triggers clean full-page recovery without looping.
  corruptNext(first.id);
  first.messages.push({ role: "user", text: "after corrupt", time: 2003 });
  backend.changed();
  await until(() => useApp.getState().chats[first.id]?.messages.length === 24, "recovery after bad base");
  assert.equal((wire["chat:" + first.id]!.at(-1) as { patch?: string }).patch, undefined, "corrupt base recovered with full page");
});

test("a client with chatPageDeltas works seamlessly with an older host lacking chat-page-deltas-v1", async (t) => {
  const { backend, link, phone, wire } = await setup(t);
  const meta = link.meta.bind(link);
  link.meta = () => {
    const value = meta();
    return { ...value, capabilities: value.capabilities.filter((c: string) => c !== "chat-page-deltas-v1") };
  };
  const first = backend.state.chats[0];
  const client = await phone();
  client.watch([first.id]);
  client.start();
  await until(() => !!useApp.getState().chats[first.id], "initial legacy page");
  const before = useApp.getState().chats[first.id]!.messages.length;
  first.messages.push({ role: "user", text: "legacy follow-up", time: 9999 });
  backend.changed();
  await until(() => useApp.getState().chats[first.id]?.messages.length === before + 1, "legacy update");
  assert.equal((wire["chat:" + first.id]!.at(-1) as { patch?: string }).patch, undefined);
});

test("upgrading replyChats during an in-flight wake check does not abort or double-sync", async (t) => {
  const { backend, link, phone } = await setup(t);
  const first = backend.state.chats[0];
  let syncCalls = 0;
  const origSync = link.sync.bind(link);
  link.sync = (...args: Parameters<typeof link.sync>) => {
    syncCalls++;
    return origSync(...args);
  };
  const client = await phone();
  client.watch([first.id], undefined, []);
  client.start({ resting: true });
  // Simulate foreground wake: wakeCheck is active while watch already has [first.id] and replyChats upgrades to [first.id].
  client.wake();
  client.watch([first.id], undefined, [first.id]);
  await until(() => !!useApp.getState().chats[first.id], "wake check applied without abort");
  // Exactly 1 quick wake sync + 1 steady follow (not an aborted extra wake sync).
  assert.ok(syncCalls <= 2, "expected at most wake sync + follow, got " + syncCalls);
});

test("watching a missing chat in poll mode settles cleanly without hot-looping on null", async (t) => {
  const { link, phone } = await setup(t);
  let syncCalls = 0;
  const origSync = link.sync.bind(link);
  link.sync = (...args: Parameters<typeof link.sync>) => {
    syncCalls++;
    return origSync(...args);
  };
  const client = await phone();
  client.watch(["non-existent-chat"]);
  client.start();
  await sleep(300);
  assert.ok(syncCalls <= 3, "expected poll to park after receiving null, got " + syncCalls + " calls");
});
