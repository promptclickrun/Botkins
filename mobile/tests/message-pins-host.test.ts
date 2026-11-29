// LinkHost dispatch/projection coverage for private message pins. The desktop mirror runs the same
// MessagePins parity cases; this test also exercises the real pairing and RPC wire, including null optionals.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { OWNER } from "../link-host/team.mjs";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import type { ChatSummary } from "../src/link/types";

const real = fetch as unknown as FetchLike;
const folders: string[] = [];
const clients: LinkClient[] = [];
after(async () => {
  for (const client of clients) client.stop();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

test("LinkHost serves private pins, sends empty arrays, and keeps them out of chat state", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-message-pins-")));
  folders.push(dir);
  const backend = new MockBackend({ speed: 0.01 });
  const link = new LinkHost({ dir, backend, port: 0, extraHosts: ["127.0.0.1"], relay: false });
  await link.setEnabled(true);
  const parts: Record<string, any> = {};
  const pairing = await pair(real, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "Owner phone", platform: "ios" });
  const client = new LinkClient(pairing, { fetch: real, onState() {}, onParts: (next) => void Object.assign(parts, next) });
  clients.push(client);
  client.start();
  const until = async (check: () => unknown, what: string) => {
    for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(check(), what);
  };
  try {
    assert.ok(link.meta().capabilities.includes("message-pins-v1"));
    const botId = backend.state.bots[0]!.id;
    const chatId = await client.call<string>("createChat", botId);
    const source = backend.state.chats.find((chat) => chat.id === chatId)!;
    source.messages.push({ role: "user", text: "Wire pin", time: 77 });
    const messageIndex = source.messages.length - 1;
    link.changed();
    await until(() => (parts.chats as ChatSummary[] | undefined)?.some((chat) => chat.id === chatId), "the new chat is listed");
    assert.deepEqual((parts.chats as ChatSummary[]).find((chat) => chat.id === chatId)!.messagePins, []);

    await client.call("link.chats.setMessagePin", chatId, messageIndex, true, null, null);
    await until(() => (parts.chats as ChatSummary[]).find((chat) => chat.id === chatId)?.messagePins?.length === 1, "the pin is projected");
    const projected = (parts.chats as ChatSummary[]).find((chat) => chat.id === chatId)!;
    assert.equal(projected.messagePins![0]!.preview, "Wire pin");
    assert.equal(projected.messagePins![0]!.fork, undefined, "ordinary chats retain a forkless identity");
    assert.equal(link.messagePinsFor(OWNER, chatId)[0]!.preview, "Wire pin");
    assert.equal((backend.state.chats.find((chat) => chat.id === chatId) as any).messagePins, undefined, "the chat is not mutated");
    assert.deepEqual(link.store.data.team.views[OWNER].messagePins[chatId].map((pin: any) => pin.preview), ["Wire pin"]);

    source.messages.length = 0;
    link.changed();
    await client.call("link.chats.setMessagePin", chatId, messageIndex, false, null, null);
    await until(() => (parts.chats as ChatSummary[]).find((chat) => chat.id === chatId)?.messagePins?.length === 0, "the deleted message pin is removed");
  } finally {
    await link.stop();
  }
});
