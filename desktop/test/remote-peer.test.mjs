// Remote desktop WebRTC peer transport integration test: RemoteHosts + desktop/remote/peer-node.mjs
// (real pure-JS werift) + compiled desktop/remote/link-client.mjs + LinkHost over an in-memory relay.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { liveContextFor } from "../desktop/live-context.mjs";
import { LinkHost, PEER_CAPABILITY } from "../desktop/link/index.mjs";
import { REMOTE_HOSTS, RemoteHosts } from "../desktop/remotehosts.mjs";
import * as lib from "../desktop/remote/link-client.mjs";
import { nodePeerOptions } from "../desktop/remote/peer-node.mjs";

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 12_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what);
    await tick(15);
  }
}

/** Minimal in-memory v2 Botkins relay socket (matches mobile/tests/fake-relay.ts). */
function makeRelay() {
  const rooms = new Map();
  const passed = [];
  const hex = (bytes) => Buffer.from(bytes).toString("hex");

  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url, protocols = []) {
      this.url = url;
      this.protocols = Array.isArray(protocols) ? protocols : [protocols];
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.binaryType = "arraybuffer";
      this.protocol = "";
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      const match = /\/v1\/(host|room)\/([A-Za-z0-9_-]+)/.exec(url);
      this.role = match?.[1] ?? "unknown";
      this.room = match?.[2] ?? "";
      this.conn = randomBytes(8);
      this.from = randomBytes(8);
      setTimeout(() => {
        if (this.readyState !== 0) return;
        if (this.role === "host" && this.protocols.includes("botkins.host.v3")) {
          this.readyState = 3;
          this.onclose?.({ code: 1002, reason: "v2-only" });
          return;
        }
        let room = rooms.get(this.room);
        if (!room) {
          room = { host: null, phones: new Map() };
          rooms.set(this.room, room);
        }
        if (this.role === "host") {
          this.protocol = "botkins.host.v2";
          room.host = this;
        } else {
          this.protocol = "botkins.phone.v1";
          room.phones.set(hex(this.conn), this);
        }
        this.readyState = 1;
        this.onopen?.({});
      }, 0).unref?.();
    }
    send(data) {
      if (this.readyState !== 1) return;
      if (typeof data === "string") {
        if (data === "ping") queueMicrotask(() => this.onmessage?.({ data: "pong" }));
        return;
      }
      const bytes = Buffer.isBuffer(data) ? data : data instanceof Uint8Array ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data);
      passed.push(Buffer.from(bytes));
      const room = rooms.get(this.room);
      if (!room) return;
      if (this.role === "room") {
        if (!room.host || room.host.readyState !== 1) {
          const id = bytes.subarray(1, 5);
          queueMicrotask(() => this.deliver(Buffer.concat([Buffer.from([0x03]), id])));
          return;
        }
        const framed = Buffer.concat([this.conn, this.from, bytes]);
        queueMicrotask(() => room.host?.deliver(framed));
      } else {
        if (bytes.length < 9) return;
        const target = room.phones.get(hex(bytes.subarray(0, 8)));
        const body = bytes.subarray(8);
        if (target?.readyState === 1) queueMicrotask(() => target.deliver(body));
      }
    }
    deliver(bytes) {
      if (this.readyState !== 1) return;
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      this.onmessage?.({ data: ab });
    }
    close(code = 1000, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      const room = rooms.get(this.room);
      if (room) {
        if (this.role === "host" && room.host === this) {
          room.host = null;
          for (const phone of room.phones.values()) queueMicrotask(() => phone.deliver(Buffer.from([0x05])));
        } else if (this.role === "room") {
          room.phones.delete(hex(this.conn));
          if (room.host?.readyState === 1) {
            const left = Buffer.concat([this.conn, this.from, Buffer.from([0x04])]);
            queueMicrotask(() => room.host?.deliver(left));
          }
        }
      }
      this.onclose?.({ code, reason });
    }
  }
  return { WebSocket: FakeSocket, passed };
}

test("RemoteHosts upgrades relay session to real werift WebRTC DataChannel, bypasses relay, falls back on drop, and cleans up", async (t) => {
  const relay = makeRelay();
  const listeners = new Set();
  const ws = new Workspace(tempDir(t), fakeClient().client, () => listeners.forEach((fn) => fn()));
  const handlers = {
    createChat: (botId) => ws.createChat(botId),
    renameChat: (id, title) => ((ws.chat(id).title = title), ws.save()),
  };
  const link = new LinkHost({
    dir: join(tempDir(t), "link"),
    port: 0,
    extraHosts: ["127.0.0.1"],
    relay: { url: "https://relay.test", WebSocket: relay.WebSocket },
    peer: { gatherMs: 120, handshakeMs: 10_000 },
    backend: {
      info: () => ({ app: "botkins", version: "9.9.9", platform: process.platform }),
      capabilities: [REMOTE_HOSTS],
      liveContext: (args) => liveContextFor(ws, args),
      snapshot: () => ws.snapshot(),
      call: (method, args) => handlers[method](...args),
      subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    },
  });
  const remote = new RemoteHosts({
    file: join(tempDir(t), "remote-hosts.json"),
    lib,
    fetch: () => Promise.reject(new TypeError("offline")),
    WebSocket: relay.WebSocket,
    peer: nodePeerOptions({ fromEnv: false, gatherMs: 120, handshakeMs: 10_000, pingMs: 0, retryMs: 60_000 }),
    device: { name: "Laptop", platform: process.platform },
  });
  t.after(async () => {
    remote.stopAll();
    await link.stop();
  });

  await link.start();
  await link.setEnabled(true);
  link.setRelay({ enabled: true });
  await until(() => link.status().relay.connected, "host relay connected");

  const paired = await remote.pair({ link: link.startPairing().url });
  remote.use(paired.id);

  await until(() => remote.inUse()?.state === "online", "remote desktop online");
  assert.ok(remote.inUse().capabilities.includes(PEER_CAPABILITY), "desktop sees peer-v1 capability");
  await until(() => remote.inUse()?.transport === "peer", "remote desktop upgraded to WebRTC DataChannel");
  assert.equal(remote.inUse().route, "relay", "peer never masquerades as direct LAN route");
  assert.equal(link.peer.activeCount, 1);

  await tick(100);
  const relayBefore = relay.passed.length;

  // Remote workspace RPC + live snapshot update flow over WebRTC DataChannel with zero relay bytes.
  const botId = ws.state.bots[0].id;
  const chatId = await remote.call("createChat", [botId]);
  await remote.call("renameChat", [chatId, "Peer Desktop Chat"]);
  await until(() => remote.snapshot().chats.some((c) => c.id === chatId && c.title === "Peer Desktop Chat"), "remote chat synced over peer");
  assert.equal(relay.passed.length, relayBefore, "remote desktop RPC and sync bypassed relay");

  // Drop peer on host -> RemoteHosts falls back cleanly to relay and keeps working.
  await link.peer.closeAll();
  await until(() => remote.inUse()?.transport === "relay", "remote desktop fell back to relay");
  await remote.call("renameChat", [chatId, "Relay Fallback Chat"]);
  await until(() => remote.snapshot().chats.some((c) => c.id === chatId && c.title === "Relay Fallback Chat"), "remote chat synced after relay fallback");

  // Clean shutdown tears down peer cleanly.
  remote.stopAll();
  assert.equal(link.peer.activeCount, 0);
});

test("RemoteHosts prefers direct LAN over peer when LAN is reachable", async (t) => {
  const relay = makeRelay();
  const listeners = new Set();
  const ws = new Workspace(tempDir(t), fakeClient().client, () => listeners.forEach((fn) => fn()));
  const link = new LinkHost({
    dir: join(tempDir(t), "link"),
    port: 0,
    extraHosts: ["127.0.0.1"],
    relay: { url: "https://relay.test", WebSocket: relay.WebSocket },
    peer: { gatherMs: 120, handshakeMs: 10_000 },
    backend: {
      info: () => ({ app: "botkins", version: "9.9.9", platform: process.platform }),
      capabilities: [REMOTE_HOSTS],
      liveContext: (args) => liveContextFor(ws, args),
      snapshot: () => ws.snapshot(),
      call: () => null,
      subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    },
  });
  const remote = new RemoteHosts({
    file: join(tempDir(t), "remote-hosts.json"),
    lib,
    fetch: globalThis.fetch,
    WebSocket: relay.WebSocket,
    peer: nodePeerOptions({ fromEnv: false, gatherMs: 120, pingMs: 0 }),
    device: { name: "Laptop", platform: process.platform },
  });
  t.after(async () => {
    remote.stopAll();
    await link.stop();
  });

  await link.start();
  await link.setEnabled(true);
  link.setRelay({ enabled: true });
  await until(() => link.status().relay.connected, "host relay connected");

  const paired = await remote.pair({ link: link.startPairing().url });
  remote.use(paired.id);

  await until(() => remote.inUse()?.state === "online", "direct desktop online");
  await tick(200);
  assert.equal(remote.inUse().route, "direct");
  assert.equal(remote.inUse().transport, "direct");
  assert.equal(link.peer.activeCount, 0, "direct LAN never opened a peer connection");
});
