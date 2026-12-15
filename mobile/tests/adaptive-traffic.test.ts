// Focused tests for Link traffic prioritization, backpressure, latest screen frames,
// adaptive reply pacing and route-aware transfer chunking.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MockBackend } from "../link-host/mock-backend.mjs";
import {
  adaptiveReplyPaceMs,
  CHUNK_DIRECT_MS,
  CHUNK_LIVE_MS,
  CHUNK_PRESSURE_DIRECT_MS,
  CHUNK_PRESSURE_RELAY_MS,
} from "../link-host/parts.mjs";
import {
  BULK_AGE_MS,
  newRelayKey,
  OUTBOUND_PUMP_MS,
  OUTBOUND_WATER,
  RelayHost,
  RelayLink,
} from "../link-host/relay.mjs";
import { Screen as HostScreen } from "../link-host/screen.mjs";
import { LinkHost } from "../link-host/server.mjs";
import { Screen as DesktopScreen } from "../../desktop/desktop/link/screen.mjs";
import { LinkClient, pair } from "../src/link/client";
import { parsePairingUrl } from "../src/link/pairing";
import {
  classifyRequestPriority,
  isRelayHost,
  makeRelayHost,
  nextTransferChunkBytes,
  PHONE_BULK_BODY_BYTES,
  PHONE_MAX_BULK_IN_FLIGHT,
  PHONE_OUTBOUND_WATER,
  PRIORITY_HEADER,
  relayFetch,
  relayPressure,
  transferYieldMs,
  type RelaySocket,
} from "../src/link/relay";
import { runScreenFeed, screenFeedDelayMs } from "../src/features/remote/screenFeed";
import { FakeRelay } from "./fake-relay";
import { setup as setupSmooth } from "./smooth-link";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeClock(start = 10_000) {
  let now = start;
  let nextId = 1;
  const scheduled = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      scheduled.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id: number) {
      scheduled.delete(id);
    },
    random: () => 0.5,
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let soonest: [number, { at: number; fn: () => void }] | null = null;
        for (const entry of scheduled) {
          if (entry[1].at <= target && (!soonest || entry[1].at < soonest[1].at)) soonest = entry;
        }
        if (!soonest) break;
        scheduled.delete(soonest[0]);
        now = soonest[1].at;
        soonest[1].fn();
      }
      now = target;
    },
  };
}

function makeHostFrame(connByte: number, id: number, route = 4, body = "") {
  const conn = Buffer.alloc(8, connByte);
  const from = Buffer.alloc(8, 0xaa);
  const bodyBytes = Buffer.from(body, "utf8");
  const head = Buffer.alloc(7);
  head[0] = 0x01;
  head.writeUInt32BE(id, 1);
  head[5] = route;
  head[6] = 0;
  return Buffer.concat([conn, from, head, bodyBytes]);
}

function makeGoneFrame(connByte: number) {
  return Buffer.concat([Buffer.alloc(8, connByte), Buffer.alloc(8, 0xaa), Buffer.from([0x04])]);
}

function makeAckFrame(connByte: number, id: number) {
  const tail = Buffer.alloc(5);
  tail[0] = 0x06;
  tail.writeUInt32BE(id, 1);
  return Buffer.concat([Buffer.alloc(8, connByte), Buffer.alloc(8, 0xaa), tail]);
}

function answerId(frame: Buffer | string) {
  return Buffer.isBuffer(frame) && frame.length >= 15 && frame[8] === 0x02 ? frame.readUInt32BE(9) : null;
}

class StubHostSocket {
  static instances: StubHostSocket[] = [];
  url: string;
  protocols: string[];
  binaryType = "";
  bufferedAmount = 0;
  sent: (Buffer | string)[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
    StubHostSocket.instances.push(this);
  }
  open() {
    this.onopen?.();
  }
  feed(data: unknown) {
    this.onmessage?.({ data });
  }
  send(data: Buffer | string) {
    this.sent.push(Buffer.isBuffer(data) ? Buffer.from(data) : data);
  }
  close(code = 1000) {
    this.onclose?.({ code });
  }
}

async function flushMicrotasks(n = 6) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

// ── 1. Host Relay Outbound Priority Scheduling, Backpressure & Failover ──────────────────────────

test("RelayHost prioritizes interactive commands over queued bulk and screen frames, respects hysteresis, and never drops commands", async () => {
  StubHostSocket.instances = [];
  const clock = fakeClock();
  const responses: Record<number, { status: number; body: Buffer; priority?: string }> = {
    1: { status: 200, body: Buffer.alloc(200 * 1024, 0x61), priority: "bulk" },
    2: { status: 200, body: Buffer.alloc(80 * 1024, 0x62), priority: "screen" },
    3: { status: 200, body: Buffer.from('{"ok":true}'), priority: "interactive" },
    4: { status: 200, body: Buffer.alloc(180 * 1024, 0x63), priority: "bulk" },
  };
  let serveIndex = 0;
  const ids = [1, 2, 3, 4];
  const host = new RelayHost({
    url: "https://relay.example.com",
    key: newRelayKey(),
    WebSocket: StubHostSocket as unknown as typeof WebSocket,
    timers: clock,
    serve: async () => responses[ids[serveIndex++]!]!,
  });
  host.start();
  const active = StubHostSocket.instances[0]!;
  active.open();
  // Simulate a congested outbound socket above the bulk and screen watermarks, below interactive.
  active.bufferedAmount = OUTBOUND_WATER.screen + 16 * 1024;
  active.feed(makeHostFrame(1, 1));
  active.feed(makeHostFrame(1, 2));
  active.feed(makeHostFrame(1, 3));
  active.feed(makeHostFrame(1, 4));
  await flushMicrotasks();

  // Interactive command (id 3) bypasses both queued bulk and screen frames immediately.
  assert.deepEqual(active.sent.map(answerId), [3]);
  assert.equal(host.pressure().congested, true);
  assert.ok(host.pressure().queuedFrames === 3);

  // Hysteresis: draining to 96 KiB (still above low water 64 KiB) keeps paused bulk/screen held.
  active.bufferedAmount = OUTBOUND_WATER.low + 32 * 1024;
  clock.advance(OUTBOUND_PUMP_MS);
  assert.deepEqual(active.sent.map(answerId), [3]);

  // Draining to low water releases screen (2) first, then bulk (1, 4) in FIFO order.
  active.bufferedAmount = OUTBOUND_WATER.low;
  clock.advance(OUTBOUND_PUMP_MS);
  assert.deepEqual(active.sent.map(answerId), [3, 2, 1, 4]);
  assert.equal(host.pressure().queuedFrames, 0);
  host.stop();
});

test("RelayHost prevents bulk starvation under continuous screen frames without letting bulk beat interactive", async () => {
  StubHostSocket.instances = [];
  const clock = fakeClock();
  const host = new RelayHost({
    url: "https://relay.example.com",
    key: newRelayKey(),
    WebSocket: StubHostSocket as unknown as typeof WebSocket,
    timers: clock,
    serve: async ({ body }) => {
      const tag = body.toString("utf8");
      return { status: 200, body: Buffer.from(tag), priority: tag };
    },
  });
  host.start();
  const active = StubHostSocket.instances[0]!;
  active.open();

  // Hold everything by saturating the buffer past interactive water first.
  active.bufferedAmount = OUTBOUND_WATER.interactive + 1024;
  active.feed(makeHostFrame(1, 10, 4, "bulk"));
  active.feed(makeHostFrame(1, 11, 4, "screen"));
  await flushMicrotasks();
  assert.deepEqual(active.sent.map(answerId), []);

  // Age the queued bulk frame past BULK_AGE_MS, then also enqueue a fresh interactive command.
  clock.advance(BULK_AGE_MS + 50);
  active.feed(makeHostFrame(1, 12, 4, "interactive"));
  await flushMicrotasks();

  // Release socket backpressure: interactive (12) still wins first, then aged bulk (10) beats screen (11).
  active.bufferedAmount = 0;
  clock.advance(OUTBOUND_PUMP_MS);
  assert.deepEqual(active.sent.map(answerId), [12, 10, 11]);
  host.stop();
});

test("exhausting the outbound queue promotes standby and recovers an unacknowledged reply", async () => {
  StubHostSocket.instances = [];
  const clock = fakeClock();
  const host = new RelayHost({ url: "https://relay.example.com", key: newRelayKey(), WebSocket: StubHostSocket as unknown as typeof WebSocket, timers: clock,
    serve: async () => ({ status: 200, body: Buffer.from("cached reply") }) });
  try {
    host.start();
    const active = StubHostSocket.instances[0]!;
    active.open();
    clock.advance(1);
    const standby = StubHostSocket.instances[1]!;
    standby.open();
    active.feed(makeHostFrame(1, 500, 4, "interactive"));
    await flushMicrotasks();
    assert.deepEqual(active.sent.map(answerId), [500]);
    active.bufferedAmount = OUTBOUND_WATER.interactive + 1;
    for (let i = 0; i <= 256; i++) host.answer(active, Buffer.alloc(8), i, 200, Buffer.from("test"));
    clock.advance(OUTBOUND_PUMP_MS * 2);
    assert.equal(standby.sent.length, 257);
    assert.equal(standby.sent.map(answerId).filter(id => id === 500).length, 1);
    assert.equal(host.pressure().queuedFrames, 0);
  } finally {
    host.stop();
  }
});

test("RelayHost drops queued frames for a departed phone (0x04), retargets queued frames on v3 standby promotion, and tracks RTT", async () => {
  StubHostSocket.instances = [];
  const clock = fakeClock();
  const host = new RelayHost({
    url: "https://relay.example.com",
    key: newRelayKey(),
    WebSocket: StubHostSocket as unknown as typeof WebSocket,
    timers: clock,
    serve: async ({ body }) => ({ status: 200, body, priority: "bulk" }),
  });
  host.start();
  const active = StubHostSocket.instances[0]!;
  active.open();
  clock.advance(1);
  const standby = StubHostSocket.instances[1]!;
  standby.open();

  // Measure RTT via v3 0x06 answer ack.
  active.feed(makeHostFrame(1, 1, 4, "fast"));
  await flushMicrotasks();
  clock.advance(420);
  active.feed(makeAckFrame(1, 1));
  assert.equal(host.pressure().rttMs, 420);
  assert.ok(host.pressure().level > 0.4, "elevated RTT raises transport pressure");

  // Queue one bulk answer for conn 1 and one for conn 2 under backpressure.
  active.bufferedAmount = OUTBOUND_WATER.bulk + 1024;
  active.feed(makeHostFrame(1, 2, 4, "stay"));
  active.feed(makeHostFrame(2, 3, 4, "leave"));
  await flushMicrotasks();
  assert.equal(host.pressure().queuedFrames, 2);

  // Conn 2 leaves while queued: its frame is discarded immediately.
  active.feed(makeGoneFrame(2));
  assert.equal(host.pressure().queuedFrames, 1);

  // Active socket drops: standby promotes and receives conn 1's queued frame (id 2), never conn 2's (id 3).
  active.close(1006);
  await flushMicrotasks();
  assert.deepEqual(standby.sent.map(answerId), [2]);
  host.stop();
});

test("RelayLink (v2) schedules interactive ahead of bulk and measures ping/pong RTT", async () => {
  StubHostSocket.instances = [];
  const clock = fakeClock();
  const link = new RelayLink({
    url: "https://relay.example.com",
    key: newRelayKey(),
    WebSocket: StubHostSocket as unknown as typeof WebSocket,
    timers: clock,
    serve: async ({ body }) => {
      const kind = body.toString("utf8");
      return { status: 200, body: Buffer.from(kind), priority: kind };
    },
  });
  link.start();
  const socket = StubHostSocket.instances[0]!;
  socket.open();
  socket.bufferedAmount = OUTBOUND_WATER.bulk + 1024;
  socket.feed(makeHostFrame(1, 1, 4, "bulk"));
  socket.feed(makeHostFrame(1, 2, 4, "interactive"));
  await flushMicrotasks();
  assert.deepEqual(socket.sent.map(answerId), [2]);
  socket.bufferedAmount = 0;
  clock.advance(OUTBOUND_PUMP_MS);
  assert.deepEqual(socket.sent.map(answerId), [2, 1]);

  // Ping fires 25s after open (we already advanced OUTBOUND_PUMP_MS), pong 350ms later updates RTT.
  clock.advance(25_000 - OUTBOUND_PUMP_MS);
  assert.equal(socket.sent.at(-1), "ping");
  clock.advance(350);
  socket.feed("pong");
  assert.equal(link.pressure().rttMs, 350);
  link.stop();
});

// ── 2. Phone Relay Priority Scheduling, Backpressure & Headroom ──────────────────────────────────

class ControlledPhoneSocket implements RelaySocket {
  static instances: ControlledPhoneSocket[] = [];
  binaryType = "arraybuffer";
  readyState = 0;
  bufferedAmount = 0;
  sent: (string | Uint8Array)[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(public url: string, public protocols?: string | string[]) {
    ControlledPhoneSocket.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  send(data: string | Uint8Array) {
    this.sent.push(typeof data === "string" ? data : new Uint8Array(data));
  }
  close() {
    this.readyState = 3;
    this.onclose?.({});
  }
  answer(id: number, status = 200, body = "{}") {
    const payload = new TextEncoder().encode(body);
    const frame = new Uint8Array(7 + payload.length);
    frame[0] = 0x02;
    const view = new DataView(frame.buffer);
    view.setUint32(1, id);
    view.setUint16(5, status);
    frame.set(payload, 7);
    this.onmessage?.({ data: frame });
  }
}

function phoneSentIds(socket: ControlledPhoneSocket) {
  return socket.sent
    .filter((item): item is Uint8Array => item instanceof Uint8Array && item[0] === 0x01)
    .map((frame) => new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1));
}

test("phone relayFetch sends interactive commands ahead of queued bulk frames on open, under backpressure, and under bulk concurrency cap", async () => {
  ControlledPhoneSocket.instances = [];
  const entry = makeRelayHost("A".repeat(43), "relay.example.com");
  const fetcher = relayFetch(
    () => { throw new Error("unexpected direct fetch"); },
    { WebSocket: ControlledPhoneSocket as unknown as typeof WebSocket, idleMs: 60_000, pingMs: 60_000 },
  );
  const rpcUrl = `http://${entry}/botkins/v1/rpc`;
  const big = new Uint8Array(PHONE_BULK_BODY_BYTES + 1024);
  const small = new Uint8Array(64);

  // Queue 3 bulk requests and 1 interactive request BEFORE the socket opens.
  const b0 = fetcher(rpcUrl, { method: "POST", body: big });
  const b1 = fetcher(rpcUrl, { method: "POST", body: big });
  const abortMe = new AbortController();
  const b2 = fetcher(rpcUrl, { method: "POST", body: big, signal: abortMe.signal });
  const cmd = fetcher(rpcUrl, { method: "POST", body: small });

  // Abort b2 while still queued: it must reject immediately and never hit the wire.
  abortMe.abort();
  await assert.rejects(b2, (err: Error) => err.name === "AbortError");

  const socket = ControlledPhoneSocket.instances[0]!;
  socket.open();

  // On open, interactive cmd (id 3) transmits FIRST, followed by bulk b0 (0) and b1 (1) up to PHONE_MAX_BULK_IN_FLIGHT.
  assert.equal(PHONE_MAX_BULK_IN_FLIGHT, 2);
  assert.deepEqual(phoneSentIds(socket), [3, 0, 1]);

  // Queue another bulk (id 4) while 2 bulk are already in flight, PLUS another interactive (id 5) under backpressure.
  socket.bufferedAmount = PHONE_OUTBOUND_WATER.bulk + 4096;
  const b3 = fetcher(rpcUrl, { method: "POST", body: big });
  const cmd2 = fetcher(rpcUrl, { method: "POST", body: small });
  assert.deepEqual(phoneSentIds(socket), [3, 0, 1, 5], "interactive cmd2 jumps ahead of queued bulk b3");
  assert.equal(fetcher.pressure(entry).congested, true);
  assert.equal(relayPressure(entry).queuedFrames, 1);

  // Completing in-flight bulk and draining buffer flushes b3 automatically.
  socket.bufferedAmount = 0;
  socket.answer(3);
  socket.answer(5);
  socket.answer(0);
  socket.answer(1);
  await Promise.all([cmd, cmd2, b0, b1]);
  assert.deepEqual(phoneSentIds(socket), [3, 0, 1, 5, 4]);
  socket.answer(4);
  await b3;

  // Explicit priority header overrides small body size (e.g. screen/bulk tagged callers).
  assert.equal(classifyRequestPriority({ route: "rpc", bodyBytes: 120, priority: "screen" }), "screen");
  assert.equal(classifyRequestPriority({ route: "rpc", bodyBytes: 120, hasOnPart: true }), "stream");
  assert.equal(classifyRequestPriority({ route: "hello", bodyBytes: 0, priority: undefined }), "interactive");
  const tagged = fetcher(rpcUrl, { method: "POST", body: small, headers: { [PRIORITY_HEADER]: "bulk" } });
  const lastId = phoneSentIds(socket).at(-1)!;
  socket.answer(lastId);
  await tagged;

  // Check RTT tracking via check() ping -> pong.
  fetcher.check(3000, entry);
  assert.equal(socket.sent.at(-1), "ping");
  await sleep(15);
  socket.onmessage?.({ data: "pong" });
  assert.ok((fetcher.pressure(entry).rttMs ?? -1) >= 0);

  fetcher.rest({ force: true });
});

// ── 3. Adaptive Reply Pacing (Healthy Direct 100-150ms, Healthy Relay 150-250ms, Slower Under Pressure) ──

test("adaptiveReplyPaceMs keeps healthy direct in 100-150ms, healthy relay in 150-250ms, and slows monotonically under pressure", () => {
  const healthyDirect = adaptiveReplyPaceMs({ via: "http", pressure: 0 });
  const healthyRelay = adaptiveReplyPaceMs({ via: "relay", pressure: 0 });
  assert.ok(healthyDirect >= 100 && healthyDirect <= 150, `healthy direct ${healthyDirect}ms`);
  assert.ok(healthyRelay >= 150 && healthyRelay <= 250, `healthy relay ${healthyRelay}ms`);
  assert.equal(healthyDirect, CHUNK_DIRECT_MS);
  assert.equal(healthyRelay, CHUNK_LIVE_MS);

  const midDirect = adaptiveReplyPaceMs({ via: "http", pressure: 0.5 });
  const maxDirect = adaptiveReplyPaceMs({ via: "http", pressure: 1 });
  const midRelay = adaptiveReplyPaceMs({ via: "relay", pressure: 0.5 });
  const maxRelay = adaptiveReplyPaceMs({ via: "relay", pressure: 1 });
  assert.ok(healthyDirect < midDirect && midDirect < maxDirect);
  assert.equal(maxDirect, CHUNK_PRESSURE_DIRECT_MS);
  assert.ok(healthyRelay < midRelay && midRelay < maxRelay);
  assert.equal(maxRelay, CHUNK_PRESSURE_RELAY_MS);
});

test("LinkHost dynamically slows reply pacing mid-follow under relay congestion and bulk load, then recovers when healthy", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-adaptive-pace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const relay = new FakeRelay();
  const backend = new MockBackend();
  const link = new LinkHost({
    backend,
    dir,
    port: 0,
    searchPath: [],
    relay: { url: "https://relay.example.com", WebSocket: relay.WebSocket as unknown as typeof WebSocket },
  });
  await link.setEnabled(true);
  link.setRelay({ enabled: true });
  t.after(() => link.stop());
  for (let i = 0; i < 40 && !link.status().relay.connected; i++) await sleep(20);
  const relayEntry = link.hosts().find(isRelayHost)!;
  const invite = parsePairingUrl(link.startPairing().url)!;
  const fetcher = relayFetch(
    () => Promise.reject(new Error("direct off")),
    { WebSocket: relay.WebSocket as unknown as typeof WebSocket, idleMs: 200, pingMs: 60_000 },
  );
  t.after(() => fetcher.rest({ force: true }));
  const paired = await pair(fetcher, invite, { name: "Phone", platform: "ios" });
  const chatId = backend.state.chats[0]!.id;
  const deliveredAt: number[] = [];
  const client = new LinkClient(paired, {
    fetch: fetcher,
    textStreaming: () => "chunks",
    onParts(parts) {
      if (parts["text:" + chatId]) deliveredAt.push(Date.now());
    },
    onState() {},
  });
  t.after(() => client.stop());
  client.watch([chatId]);
  client.start();

  // Wait for relay follow to settle.
  for (let i = 0; i < 40 && !link.sessions.size; i++) await sleep(20);
  const [session] = link.sessions.values();
  assert.ok(session);
  const room = relayEntry.slice("relay!".length, relayEntry.indexOf("@"));
  const hostSocket = relay.hostOf(room)!;

  // Healthy relay pace is in [150, 250] ms.
  assert.equal(link.replyPaceMs("relay", session), CHUNK_LIVE_MS);

  // Under moderate relay socket backpressure (below stream pause limit, above bulk limit), pace stretches significantly.
  hostSocket.bufferedAmount = OUTBOUND_WATER.bulk + 32 * 1024;
  const pressuredMs = link.replyPaceMs("relay", session);
  assert.ok(pressuredMs > CHUNK_LIVE_MS + 100, `expected slowed relay pace under buffer pressure, got ${pressuredMs}ms`);

  // Under active bulk transfer on the session, both direct and relay pacing slow down.
  hostSocket.bufferedAmount = 0;
  session.bulkInFlight = 1;
  const directUnderBulk = link.replyPaceMs("http", session);
  const relayUnderBulk = link.replyPaceMs("relay", session);
  assert.ok(directUnderBulk > CHUNK_DIRECT_MS + 50, `direct under bulk ${directUnderBulk}ms`);
  assert.ok(relayUnderBulk > CHUNK_LIVE_MS + 100, `relay under bulk ${relayUnderBulk}ms`);

  // Clearing pressure restores healthy pacing immediately.
  session.bulkInFlight = 0;
  session.lastBulkAt = 0;
  assert.equal(link.replyPaceMs("http", session), CHUNK_DIRECT_MS);
  assert.equal(link.replyPaceMs("relay", session), CHUNK_LIVE_MS);

  // End-to-end RPC priority through LinkHost -> RelayHost -> FakeRelay -> LinkClient:
  // a bulk artifacts.read response waits behind socket backpressure while an interactive call completes first.
  const bulkPayload = Buffer.alloc(160 * 1024, 0x7a).toString("base64");
  (backend.handlers as Record<string, (...args: unknown[]) => unknown>)["artifacts.read"] = async (id: string) => ({
    artifact: { id, botId: "b1", path: "/tmp/big.bin", name: "big.bin", kind: "file", mime: "application/octet-stream", size: 160 * 1024, time: 0, source: "tool" },
    offset: 0,
    nextOffset: null,
    data: bulkPayload,
  });
  hostSocket.bufferedAmount = OUTBOUND_WATER.bulk + 16 * 1024;
  const order: string[] = [];
  const bulkCall = client.call("artifacts.read", "a1", { offset: 0, length: 160 * 1024 }).then((res) => {
    order.push("bulk");
    return res;
  });
  await sleep(30);
  const interactiveCall = client.call("createChat", backend.state.bots[0]!.id).then((res) => {
    order.push("interactive");
    return res;
  });
  await interactiveCall;
  assert.deepEqual(order, ["interactive"], "interactive RPC completed before queued bulk response");
  // Drain the host socket: queued bulk transfer completes cleanly without being dropped.
  hostSocket.bufferedAmount = 0;
  const chunk = await bulkCall as { data: string };
  assert.equal(chunk.data, bulkPayload);
  assert.deepEqual(order, ["interactive", "bulk"]);
});

test("LinkHost stretches live reply delivery intervals under relay pressure while keeping first words immediate", async (t: TestContext) => {
  const { backend, mine, additions, client, start, advance, link } = await setupSmooth(t, true, {
    textStreaming: () => "chunks",
  });
  client.watch([mine.id]);
  await start();
  let pressureLevel = 0;
  (link as unknown as { relayLink: { pressure: () => { level: number; congested: boolean }; stop: () => void } | null }).relayLink = {
    pressure: () => ({ level: pressureLevel, congested: pressureLevel >= 0.5 }),
    stop: () => {},
  };
  t.after(() => {
    (link as unknown as { relayLink: unknown }).relayLink = null;
  });

  // First reply words go out on the first pump without waiting for a full chunk interval.
  backend.state.streams[mine.id] = "Start ";
  backend.changed();
  await advance(100);
  const healthyStart = additions.length;
  assert.ok(healthyStart >= 1, "first reply words go out immediately");

  // Healthy relay: 2 seconds of tokens delivers ~10 batches (~200 ms each).
  for (let ms = 0; ms < 2000; ms += 50) {
    backend.state.streams[mine.id] += "a ";
    backend.changed();
    await advance(50);
  }
  const healthyCount = additions.length - healthyStart;
  assert.ok(healthyCount >= 8 && healthyCount <= 12, `expected ~10 healthy relay batches in 2s, got ${healthyCount}`);

  // Pressured relay: same 2 seconds delivers significantly fewer batches, then recovers once clear.
  pressureLevel = 0.75;
  const pressuredStart = additions.length;
  for (let ms = 0; ms < 2000; ms += 50) {
    backend.state.streams[mine.id] += "b ";
    backend.changed();
    await advance(50);
  }
  const pressuredCount = additions.length - pressuredStart;
  pressureLevel = 0;
  assert.ok(pressuredCount >= 2 && pressuredCount <= 5, `expected slowed pressured batches in 2s, got ${pressuredCount}`);
  assert.ok(pressuredCount < healthyCount - 3, `pressured (${pressuredCount}) should be slower than healthy (${healthyCount})`);
});

// ── 4. Latest Screen Frames & Backpressure-Aware Capture ─────────────────────────────────────────

const tinyJpeg = (tag: number) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, tag, 0xff, 0xd9]);

for (const [label, ScreenClass] of [["link-host", HostScreen], ["desktop", DesktopScreen]] as const) {
  test(`${label} Screen supersedes stale in-flight frame requests per viewer and skips stale unchanged frames under congestion`, async () => {
    let frameTag = 1;
    let congested = false;
    let level = 0;
    const seenSizes: { maxWidth: number; quality: number }[] = [];
    const screen = new ScreenClass({
      dirs: [],
      mode: () => "view",
      paired: () => true,
      pressure: () => ({ level, congested }),
      adapter: () => ({
        displays: async () => [{ id: "1", label: "Main", width: 1440, height: 900, primary: true }],
        capture: async ({ maxWidth, quality }: { maxWidth: number; quality: number }) => {
          seenSizes.push({ maxWidth, quality });
          return { jpeg: tinyJpeg(frameTag), width: maxWidth, height: Math.round(maxWidth * 0.625) };
        },
      }),
    });

    // Initial healthy frame captures at full requested size/quality.
    const first = await screen.frame("phone-1", { maxWidth: 1280, quality: 75 }, undefined, "relay");
    assert.ok(first.jpeg);
    assert.deepEqual(seenSizes.at(-1), { maxWidth: 1280, quality: 75 });

    // Start an unchanged long-poll for phone-1, then supersede it with a newer frame request from phone-1.
    const staleWait = screen.frame("phone-1", { maxWidth: 1280, quality: 75, after: first.seq }, undefined, "relay");
    await sleep(30);
    frameTag = 2;
    const fresh = await screen.frame("phone-1", { maxWidth: 1280, quality: 75, after: first.seq, wait: false }, undefined, "relay");
    const superseded = await staleWait;
    assert.ok(fresh.jpeg, "newer request receives the latest JPEG");
    assert.equal(superseded.jpeg, undefined, "superseded request sends no stale JPEG");
    assert.equal(superseded.seq, first.seq);

    // Under sustained congestion, an incremental frame (`after` set) skips capture and returns unchanged.
    const capturesBefore = seenSizes.length;
    congested = true;
    level = 0.85;
    const skipped = await screen.frame("phone-1", { maxWidth: 1280, quality: 75, after: fresh.seq, wait: false }, undefined, "relay");
    assert.equal(skipped.jpeg, undefined);
    assert.equal(skipped.seq, fresh.seq);
    assert.equal(seenSizes.length, capturesBefore, "congested incremental poll must not capture a stale JPEG");

    // An initial frame (no `after`) still delivers under congestion, but at pressure-reduced width and quality.
    frameTag = 3;
    const initialUnderLoad = await screen.frame("phone-2", { maxWidth: 1280, quality: 75, wait: false }, undefined, "relay");
    assert.ok(initialUnderLoad.jpeg);
    assert.ok(seenSizes.at(-1)!.maxWidth <= 640);
    assert.ok(seenSizes.at(-1)!.quality <= 34);

    screen.dispose();
  });
}

test("phone screenFeedDelayMs stays at zero on healthy interactive feeds and adds breathing room under pressure or high RTT", async () => {
  assert.equal(screenFeedDelayMs({ hasImage: true, gapMs: 0, rttMs: 90, elapsedMs: 90, pressure: 0 }), 0);
  const underPressure = screenFeedDelayMs({ hasImage: true, gapMs: 0, rttMs: 120, elapsedMs: 120, pressure: 0.75 });
  const underSlowRtt = screenFeedDelayMs({ hasImage: true, gapMs: 0, rttMs: 850, elapsedMs: 850, pressure: 0 });
  assert.ok(underPressure >= 300 && underPressure <= 1200, `pressure delay ${underPressure}ms`);
  assert.ok(underSlowRtt >= 300 && underSlowRtt <= 1200, `slow rtt delay ${underSlowRtt}ms`);

  // Verify runScreenFeed respects pressure callback cleanly and stops on abort.
  const controller = new AbortController();
  let reads = 0;
  await runScreenFeed({
    signal: controller.signal,
    once: false,
    gapMs: 0,
    pressure: () => 0.5,
    read: async () => {
      reads++;
      if (reads >= 2) controller.abort();
      return { display: "1", seq: reads, width: 640, height: 400, jpeg: "AQ==" };
    },
    draw: async () => true,
    report: () => {},
  });
  assert.equal(reads, 2);
});

// ── 5. Adaptive File Transfer Chunking & Yield ───────────────────────────────────────────────────

test("adaptive transfer chunking uses smaller relay chunks, shrinks under pressure/slow RTT, and ramps up when healthy", () => {
  const relayUploadStart = nextTransferChunkBytes({ route: "relay", direction: "upload" });
  const directUploadStart = nextTransferChunkBytes({ route: "direct", direction: "upload" });
  assert.equal(relayUploadStart, 192 * 1024);
  assert.equal(directUploadStart, 768 * 1024);
  assert.ok(relayUploadStart < directUploadStart);

  // Slow or pressured relay upload shrinks toward 64 KiB and adds an inter-chunk yield.
  const shrunk = nextTransferChunkBytes({ current: relayUploadStart, route: "relay", direction: "upload", rttMs: 1100, pressure: 0.8 });
  assert.ok(shrunk < relayUploadStart && shrunk >= 64 * 1024);
  assert.ok(transferYieldMs({ route: "relay", rttMs: 1100, pressure: 0.8 }) >= 100);

  // Fast healthy relay download ramps gently up to 256 KiB with zero yield.
  let dl = nextTransferChunkBytes({ route: "relay", direction: "download" });
  assert.equal(dl, 128 * 1024);
  for (let i = 0; i < 6; i++) {
    dl = nextTransferChunkBytes({ current: dl, route: "relay", direction: "download", rttMs: 90, pressure: 0 });
  }
  assert.equal(dl, 256 * 1024);
  assert.equal(transferYieldMs({ route: "relay", rttMs: 90, pressure: 0 }), 0);
});
