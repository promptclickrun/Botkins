// A direct follow ("sync-stream-v1", Battery 4): a phone on the computer's own network or tailnet calls
// "link.follow" once and reads pushed sealed parts from one streamed HTTP answer, instead of a new
// "link.sync" for every change. Here: the real host's HTTP stream, the phone's frame reader, fallback to
// polling, an older phone with this host and the reverse, a wake after the background, a switch between
// direct and relay mid-turn, and the 250 ms text pace on every route.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LinkHost, streamFrame } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import { STREAM_FORMAT, STREAM_HEADER, STREAM_TYPE, StreamUnavailable, streamFetch } from "../src/link/stream";
import { useApp } from "../src/state/store";
import { settle, setup } from "./smooth-link";

const nodeFetch = fetch as unknown as FetchLike;

async function until(check: () => boolean, what = "the link") {
  const end = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < end, "timed out waiting for " + what);
    await sleep(5);
  }
}

/** A real host on loopback and a real phone over Node's own fetch: the HTTP stream end to end. */
async function overHttp(t: TestContext, { phoneStreams = true, hostStreams = true } = {}) {
  const backend = new MockBackend();
  const dir = mkdtempSync(join(tmpdir(), "botkins-stream-"));
  const link = new LinkHost({ backend, relay: false, port: 0, dir });
  if (!hostStreams) {
    // A computer from before: no capability, and a follow off the relay is refused.
    const meta = link.meta.bind(link);
    link.meta = () => { const value = meta(); return { ...value, capabilities: value.capabilities.filter((name: string) => name !== "sync-stream-v1") }; };
    const serve = link.serve.bind(link);
    link.serve = (request: Parameters<typeof serve>[0]) => serve({ ...request, push: request.via === "relay" ? request.push : undefined });
  }
  await link.setEnabled(true);
  const paired = await pair(nodeFetch, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "phone", platform: "ios" });
  const seen = { follows: 0, syncs: 0, streamAsks: 0, parts: [] as Record<string, unknown>[] };
  const sync = link.sync.bind(link);
  link.sync = (...args: Parameters<typeof sync>) => {
    if (args[4]) seen.follows++;
    else seen.syncs++;
    return sync(...args);
  };
  const counted: FetchLike = (url, init) => {
    if (init?.headers?.[STREAM_HEADER]) seen.streamAsks++;
    return nodeFetch(url, init);
  };
  const fetcher = phoneStreams ? streamFetch(counted) : counted;
  useApp.setState({ parts: {}, texts: {}, chats: {}, running: {}, synced: false });
  const client = new LinkClient(paired, { fetch: fetcher, probeMs: 60_000, streamAppends: true, onState() {}, onParts: (parts) => seen.parts.push(parts) });
  t.after(async () => {
    client.stop();
    await link.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return { backend, link, client, seen };
}

test("a direct phone follows on one streamed answer and gets each change pushed on it", async (t) => {
  const { backend, client, seen } = await overHttp(t);
  client.start();
  await until(() => seen.follows === 1, "the follow");
  const chat = backend.state.chats[0];
  const before = seen.syncs;
  for (let n = 0; n < 5; n++) {
    chat.title = "Renamed " + n;
    backend.changed();
    await until(() => seen.parts.some((parts) => (parts.chats as { title: string }[] | undefined)?.some((row) => row.title === "Renamed " + n)), "change " + n);
  }
  assert.equal(seen.follows, 1, "one follow carried every change");
  assert.equal(seen.syncs, before, "no poll after the follow started");
});

test("an older phone with this host keeps long-polling, and is never streamed to", async (t) => {
  const { backend, client, seen } = await overHttp(t, { phoneStreams: false });
  client.start();
  await until(() => seen.syncs >= 1);
  const chat = backend.state.chats[0];
  chat.title = "Seen by an old phone";
  backend.changed();
  await until(() => seen.parts.some((parts) => (parts.chats as { title: string }[] | undefined)?.some((row) => row.title === chat.title)));
  assert.equal(seen.follows, 0);
  assert.equal(seen.streamAsks, 0);
  assert.ok(seen.syncs >= 2);
});

test("this phone with an older host keeps long-polling: it asks for a stream only when the host names it", async (t) => {
  const { backend, client, seen } = await overHttp(t, { hostStreams: false });
  client.start();
  await until(() => seen.syncs >= 1);
  const chat = backend.state.chats[0];
  chat.title = "Seen from an old host";
  backend.changed();
  await until(() => seen.parts.some((parts) => (parts.chats as { title: string }[] | undefined)?.some((row) => row.title === chat.title)));
  assert.equal(seen.follows, 0);
  assert.equal(seen.streamAsks, 0);
});

test("a follow on a direct address without a stream is still refused", async (t) => {
  const { link } = await overHttp(t);
  const session = [...link.sessions.values()][0];
  assert.equal(session, undefined, "no session yet");
  // The dispatcher's own rule: a follow with nothing to push on fails, whatever the route.
  await assert.rejects(link.dispatch({ syncSeq: 0 } as never, { m: "link.follow", a: [{}] }, Promise.resolve(), "http", undefined, 1), /needs a relay socket or a stream/);
});

test("the stream reader: frames split anywhere, the answer ends it, a plain answer means poll", async () => {
  const parts = [new Uint8Array([1, 2, 3]), new Uint8Array(70_000).fill(9)];
  const answer = Buffer.concat([Buffer.from([0, 200]), Buffer.from('{"ok":1}')]);
  const bytes = Buffer.concat([...parts.map((part) => streamFrame(0x07, Buffer.from(part))), streamFrame(0x02, answer)]);
  // Hand the bytes over in odd slices, so a frame's head and body cross reads.
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += 7919) chunks.push(bytes.subarray(at, at + 7919));
  const streamed: FetchLike = async (_url, init) => {
    assert.equal(init?.headers?.[STREAM_HEADER], STREAM_FORMAT);
    assert.equal(init?.onPart, undefined, "the wrapped fetch never sees onPart");
    return new Response(new ReadableStream({ start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); } }), { headers: { "content-type": STREAM_TYPE } });
  };
  const got: Uint8Array[] = [];
  const response = await streamFetch(streamed)("http://10.0.0.2:47620/botkins/v1/rpc", { method: "POST", onPart: (part) => got.push(part) });
  assert.deepEqual(got.map((part) => part.length), [3, 70_000]);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: 1 });

  const plain: FetchLike = async () => new Response('{"x":1}', { headers: { "content-type": "application/octet-stream" } });
  await assert.rejects(streamFetch(plain)("http://10.0.0.2:47620/botkins/v1/rpc", { method: "POST", onPart() {} }), StreamUnavailable);
  const cut: FetchLike = async () => new Response(new ReadableStream({ start(c) { c.enqueue(streamFrame(0x07, Buffer.from([1]))); c.close(); } }), { headers: { "content-type": STREAM_TYPE } });
  await assert.rejects(streamFetch(cut)("http://10.0.0.2:47620/botkins/v1/rpc", { method: "POST", onPart() {} }), /ended early/);
  // Anything else passes through untouched.
  let asked = false;
  const other: FetchLike = async (_url, init) => {
    asked = !init?.headers?.[STREAM_HEADER];
    return new Response("{}");
  };
  await streamFetch(other)("http://10.0.0.2:47620/botkins/v1/rpc", { method: "POST" });
  assert.ok(asked);
});

test("a direct stream that stalls falls back to polling, and the turn's text still arrives", async (t) => {
  const { backend, wire, client, start, advance, mine } = await setup(t, false, { textStreaming: () => "live" });
  client.watch([mine.id]);
  await start();
  await advance(300);
  assert.equal(wire.follows, 1);
  // The channel accepts nothing: the computer's pump waits on it, so the phone hears nothing.
  wire.stall = true;
  const syncsBefore = wire.syncs;
  backend.state.streams[mine.id] = "words after the stall";
  backend.changed();
  // The follow's 40 s deadline passes with nothing heard; the phone gives the stream up.
  for (let n = 0; n < 45; n++) await advance(1000);
  wire.stall = false;
  for (let n = 0; n < 4; n++) await advance(1000);
  await advance(16);
  assert.ok(wire.syncs > syncsBefore, "the phone polls after the stalled stream");
  assert.equal(wire.follows, 1, "and does not follow again on this path for a while");
  assert.equal(useApp.getState().texts[mine.id]?.stream, "words after the stall");
  assert.equal(client.state, "online");
});

test("a stream refused by something on the way falls back to polling at once", async (t) => {
  const { wire, client, start, advance, backend, mine } = await setup(t, false, { textStreaming: () => "live" });
  // Stand in for a proxy that answers plainly: the follow comes back as a plain answer.
  const fetcher = (client as unknown as { options: { fetch: FetchLike } }).options.fetch;
  const real = fetcher.bind(null);
  let refused = 0;
  Object.assign(client as unknown as { options: { fetch: FetchLike } }).options.fetch = Object.assign(async (url: string, init: Parameters<FetchLike>[1]) => {
    if (init?.onPart) {
      refused++;
      throw new StreamUnavailable();
    }
    return real(url, init);
  }, { supportsStream: true });
  client.watch([mine.id]);
  await start();
  backend.state.streams[mine.id] = "polled words";
  backend.changed();
  await advance(300);
  await advance(16);
  assert.equal(refused, 1, "tried once, then polled");
  assert.equal(wire.follows, 0);
  assert.equal(useApp.getState().texts[mine.id]?.stream, "polled words");
});

test("after the background a direct phone proves the path with a quick poll, then follows again", async (t) => {
  const { backend, wire, client, start, advance, mine } = await setup(t);
  client.watch([mine.id]);
  await start();
  await advance(300);
  assert.equal(wire.follows, 1);
  client.rest();
  await settle();
  backend.state.streams[mine.id] = "written while away";
  backend.changed();
  await advance(10_000);
  assert.equal(wire.follows, 1, "nothing followed at rest");
  const syncs = wire.syncs;
  client.wake();
  await advance(300);
  await advance(16);
  assert.equal(wire.syncs, syncs + 1, "one quick poll proved the path");
  assert.equal(wire.follows, 2, "then the follow started again");
  assert.equal(useApp.getState().texts[mine.id]?.stream, "written while away");
  assert.equal(client.state, "online");
});

test("a dead direct path after a wake is given up within the four-second check", async (t) => {
  const { wire, states, client, start, advance } = await setup(t);
  await start();
  await advance(300);
  client.rest();
  await settle();
  wire.dead = true;
  client.wake();
  await settle();
  await advance(4000);
  assert.ok(states.includes("connecting"));
  wire.dead = false;
  client.wake("retry");
  await advance(4000);
  await advance(2000);
  assert.equal(client.state, "online");
});

test("a turn keeps streaming when the phone moves from direct to relay and back", async (t) => {
  const { backend, wire, client, start, advance, mine } = await setup(t, false, { textStreaming: () => "live" }, { both: true });
  client.watch([mine.id]);
  await start();
  backend.state.streams[mine.id] = "one";
  backend.changed();
  await advance(300);
  await advance(16);
  assert.equal(client.route, "direct");
  assert.equal(useApp.getState().texts[mine.id]?.stream, "one");
  // The phone leaves the network: the direct address stops answering, and the relay takes over.
  wire.directDown = true;
  (client as unknown as { session: unknown }).session = null;
  client.wake("network");
  await advance(5000);
  backend.state.streams[mine.id] += " two";
  backend.changed();
  await advance(300);
  await advance(16);
  assert.equal(client.route, "relay");
  assert.equal(useApp.getState().texts[mine.id]?.stream, "one two");
  // Back home: the probe finds the direct address, and the follow moves to it.
  wire.directDown = false;
  const follows = wire.follows;
  await advance(60_000);
  backend.state.streams[mine.id] += " three";
  backend.changed();
  await advance(300);
  await advance(16);
  assert.equal(client.route, "direct");
  assert.ok(wire.follows > follows, "a new follow on the direct path");
  assert.equal(useApp.getState().texts[mine.id]?.stream, "one two three");
});

for (const [name, relay, stream] of [["direct, polled", false, false], ["direct, streamed", false, true], ["relay", true, true]] as const) {
  test(`streamed text reaches a ${name} phone no more often than it paints (250 ms)`, async (t) => {
    const { backend, additions, client, start, advance, mine } = await setup(t, relay, { textStreaming: () => "live" }, { stream });
    client.watch([mine.id]);
    await start();
    await advance(1000);
    const before = additions.length;
    backend.state.streams[mine.id] = "";
    for (let ms = 0; ms < 10_000; ms += 50) {
      backend.state.streams[mine.id] += "w ";
      backend.changed();
      await advance(50);
    }
    const sent = additions.length - before;
    t.diagnostic(`${sent} text deliveries in 10 s`);
    assert.ok(sent <= 41 && sent >= 30, `${sent} deliveries`);
  });
}

test("a stream whose phone stops reading is closed at its buffer cap or after it stays stuck, and parts are never queued", async () => {
  const { EventEmitter } = await import("node:events");
  const { STREAM_MAX_BUFFERED, STREAM_STUCK_MS } = await import("../link-host/server.mjs");
  const link = new LinkHost({ backend: new MockBackend(), relay: false, port: 0, dir: mkdtempSync(join(tmpdir(), "botkins-bp-")) });
  const fake = () => Object.assign(new EventEmitter(), {
    destroyed: false, writableNeedDrain: false, writableLength: 0, headersSent: false, writes: 0,
    writeHead() { this.headersSent = true; }, flushHeaders() {},
    write(chunk: Buffer) { this.writes++; this.writableLength += chunk.length; this.writableNeedDrain = this.writableLength > 16_384; return !this.writableNeedDrain; },
    destroy() { this.destroyed = true; this.emit("close"); },
  });
  // One huge write over the cap closes the stream at once.
  const big = fake();
  const push = link.streamPush(big);
  push.send(Buffer.alloc(STREAM_MAX_BUFFERED + 1));
  assert.equal(big.destroyed, true);
  assert.equal(push.closed.aborted, true, "the follow ends, so the phone opens a new one");
  // A backed-up stream under the cap is not written to again: ready() says no, so the pump waits.
  const slow = fake();
  const slowPush = link.streamPush(slow);
  slowPush.send(Buffer.alloc(32_000));
  const now = Date.now;
  try {
    let clock = now();
    Date.now = () => clock;
    assert.equal(slowPush.ready(), false);
    assert.equal(slow.destroyed, false);
    clock += STREAM_STUCK_MS - 1;
    assert.equal(slowPush.ready(), false);
    assert.equal(slow.destroyed, false, "still within the stuck window");
    clock += 1;
    assert.equal(slowPush.ready(), false);
    assert.equal(slow.destroyed, true, "closed once it stays stuck");
  } finally {
    Date.now = now;
  }
  assert.equal(slow.writes, 1, "nothing was queued behind the stuck write");
  // A stream that drains is ready again and its stuck clock starts over.
  const ok = fake();
  const okPush = link.streamPush(ok);
  okPush.send(Buffer.alloc(32_000));
  assert.equal(okPush.ready(), false);
  ok.writableLength = 0;
  ok.writableNeedDrain = false;
  assert.equal(okPush.ready(), true);
  assert.equal(ok.destroyed, false);
  await link.stop();
});

test("a phone holds a version only after its parts were applied: a failed apply asks for a whole snapshot next", async (t) => {
  const { backend, client, seen } = await overHttp(t);
  let fail = false;
  const options = (client as unknown as { options: { onParts: (parts: Record<string, unknown>) => void } }).options;
  const keep = options.onParts;
  options.onParts = (parts) => {
    if (fail && parts.chats) {
      fail = false;
      throw new Error("the store could not take this snapshot");
    }
    keep(parts);
  };
  const have = () => (client as unknown as { have: Record<string, number> }).have;
  client.start();
  await until(() => seen.follows >= 1 && have().chats !== undefined, "the first snapshot");
  const held = have().chats;
  const chat = backend.state.chats[0];
  fail = true;
  chat.title = "Lost while applying";
  backend.changed();
  await until(() => !fail, "the failed apply");
  assert.notEqual(have().chats, held + 1, "the failed version is not kept as held");
  // The next sync starts from nothing, so the whole list comes again, with the change in it.
  await until(() => seen.parts.some((parts) => Array.isArray(parts.chats) && (parts.chats as { title: string }[]).some((row) => row.title === "Lost while applying")), "the resent list");
  assert.ok(have().chats !== undefined, "and its version is held once applied");
});
