// The shell's connection (desktop/shell/ipc.mjs) against the rules of rust/crates/bk-ipc.
// The expected bytes are written out by hand from codec.rs and envelope.rs, not made by the code under test.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { Answer, FrameReader, MAX_FRAME, Peer, RpcError, decodeBody, encodeFrame, GONE_UNDER_WAY, NOT_CONNECTED } from "../desktop/shell/ipc.mjs";

const hex = (buffer) => Buffer.from(buffer).toString("hex");
const later = () => new Promise((resolve) => setImmediate(resolve));

// Two ends of a connection, each with the little a Peer needs of a socket.
function pair() {
  const make = () => {
    const end = new EventEmitter();
    end.written = [];
    end.destroyed = false;
    end.write = (chunk) => {
      if (end.destroyed) throw new Error("write after destroy");
      end.written.push(Buffer.from(chunk));
      if (end.other && !end.other.destroyed) setImmediate(() => end.other.emit("data", Buffer.from(chunk)));
      return true;
    };
    end.destroy = () => {
      if (end.destroyed) return;
      end.destroyed = true;
      setImmediate(() => {
        end.emit("close");
        if (end.other && !end.other.destroyed) {
          end.other.destroyed = true;
          end.other.emit("close");
        }
      });
    };
    return end;
  };
  const a = make();
  const b = make();
  a.other = b;
  b.other = a;
  return [a, b];
}

// --- the bytes -----------------------------------------------------------------------------

test("a request is a four-byte big-endian length and the JSON of the envelope", () => {
  const frame = encodeFrame({ kind: "request", id: 1, method: "a", params: null });
  // {"kind":"request","id":1,"method":"a","params":null} is 52 bytes: 0x34.
  assert.equal(hex(frame.subarray(0, 4)), "00000034");
  assert.equal(frame.subarray(4).toString(), '{"kind":"request","id":1,"method":"a","params":null}');
  assert.equal(frame.length, 4 + 52);
});

test("a reply and an event have the lengths their JSON has", () => {
  const reply = encodeFrame({ kind: "reply", id: 3, ok: true, value: 7 });
  assert.equal(hex(reply.subarray(0, 4)), "0000002b"); // 43
  assert.equal(reply.subarray(4).toString(), '{"kind":"reply","id":3,"ok":true,"value":7}');
  const event = encodeFrame({ kind: "event", id: 2, method: "shell.hot", params: { x: 1 } });
  assert.equal(hex(event.subarray(0, 4)), "0000003d"); // 61
});

test("a frame with bytes begins with a zero byte, the envelope's length, the envelope, then the bytes as they are", () => {
  const frame = encodeFrame({ kind: "reply", id: 3, ok: true, value: null }, Buffer.from([0xde, 0xad, 0xbe, 0xef]));
  const json = '{"kind":"reply","id":3,"ok":true,"value":null}'; // 46 bytes: 0x2e
  assert.equal(Buffer.byteLength(json), 46);
  const body = 1 + 4 + 46 + 4;
  assert.equal(hex(frame), "000000" + body.toString(16).padStart(2, "0") + "00" + "0000002e" + Buffer.from(json).toString("hex") + "deadbeef");
});

test("a frame with no bytes beside it is a plain JSON frame", () => {
  const frame = encodeFrame({ kind: "abort", id: 9 }, new Uint8Array(0));
  assert.equal(frame[4], "{".charCodeAt(0));
});

test("decoding gives back the envelope and the bytes, and refuses an envelope that lies about its length", () => {
  const body = Buffer.concat([Buffer.from([0, 0, 0, 0, 2]), Buffer.from("{}"), Buffer.from([1, 2, 3])]);
  const { envelope, bytes } = decodeBody(body);
  assert.deepEqual(envelope, {});
  assert.deepEqual([...bytes], [1, 2, 3]);
  assert.throws(() => decodeBody(Buffer.from([0, 0, 0, 0, 200, 0x7b, 0x7d])), /cut off/);
  assert.throws(() => decodeBody(Buffer.from([0, 0, 0])), /cut off/);
});

test("a typed array with an offset is sent as its own bytes only", () => {
  const whole = new Uint8Array([9, 9, 1, 2, 3, 9]);
  const frame = encodeFrame({ kind: "reply", id: 1, ok: true, value: null }, whole.subarray(2, 5));
  assert.deepEqual([...frame.subarray(frame.length - 3)], [1, 2, 3]);
});

test("the reader cuts frames out of chunks that split anywhere", () => {
  const one = encodeFrame({ kind: "event", id: 1, method: "a", params: 1 });
  const two = encodeFrame({ kind: "event", id: 2, method: "b", params: 2 });
  const all = Buffer.concat([one, two]);
  for (let cut = 1; cut < all.length; cut += 1) {
    const reader = new FrameReader();
    const got = [...reader.push(all.subarray(0, cut)), ...reader.push(all.subarray(cut))];
    assert.deepEqual(got.map((body) => decodeBody(body).envelope.id), [1, 2], `cut at ${cut}`);
  }
  const reader = new FrameReader();
  const bytewise = [];
  for (const byte of all) bytewise.push(...reader.push(Buffer.from([byte])));
  assert.equal(bytewise.length, 2);
});

test("a length over the limit is refused as soon as it is read", () => {
  const reader = new FrameReader(1000);
  assert.throws(() => reader.push(Buffer.from([0, 0, 0x04, 0x00])), RangeError);
  const big = new FrameReader();
  assert.throws(() => big.push(Buffer.from([0x08, 0x00, 0x00, 0x01])), /over the/);
  assert.equal(MAX_FRAME, 128 * 1024 * 1024);
});

test("an empty frame is a frame", () => {
  const reader = new FrameReader();
  assert.equal(reader.push(Buffer.from([0, 0, 0, 0])).length, 1);
});

// --- the peers ---------------------------------------------------------------------------

test("a request is answered with the value of the reply", async () => {
  const [a, b] = pair();
  const client = new Peer(a, {});
  new Peer(b, { request: async (method, params) => ({ method, params }) });
  assert.deepEqual(await client.request("x.y", { n: 1 }), { method: "x.y", params: { n: 1 } });
});

test("the first request has id 1, and requests and events share one counter", async () => {
  const [a, b] = pair();
  const client = new Peer(a, {});
  new Peer(b, { request: async () => null, event: async () => {} });
  const first = client.request("one");
  client.event("two", null);
  const third = client.request("three");
  await Promise.all([first, third]);
  const ids = a.written.map((frame) => decodeBody(frame.subarray(4)).envelope.id);
  assert.deepEqual(ids, [1, 2, 3]);
});

test("a missing value and a null value both read as null", async () => {
  const [a, b] = pair();
  const client = new Peer(a, {});
  new Peer(b, { request: async () => undefined });
  assert.equal(await client.request("x"), null);
});

test("a refusal carries its words, its code and its data", async () => {
  const [a, b] = pair();
  const client = new Peer(a, {});
  new Peer(b, {
    request: async () => {
      throw new RpcError("Not here.", "NOPE", { where: "there" });
    },
  });
  await assert.rejects(client.request("x"), (error) => error.message === "Not here." && error.code === "NOPE" && error.data.where === "there");
});

test("a handler that throws a plain error is refused with its message and no code", async () => {
  const [a, b] = pair();
  const client = new Peer(a, {});
  new Peer(b, {
    request: async () => {
      throw new Error("plain");
    },
  });
  await assert.rejects(client.request("x"), (error) => error.message === "plain" && error.code === undefined);
});

test("a peer with no request handler answers UNKNOWN_METHOD", async () => {
  const [a, b] = pair();
  const client = new Peer(a, {});
  new Peer(b, {});
  await assert.rejects(client.request("x"), (error) => error.code === "UNKNOWN_METHOD");
});

test("bytes go out with a request and come back with a reply", async () => {
  const [a, b] = pair();
  const client = new Peer(a, {});
  new Peer(b, { request: async (_method, _params, { bytes }) => new Answer({ got: bytes.length }, Buffer.from([...bytes].reverse())) });
  const answer = await client.request("flip", null, { bytes: Buffer.from([1, 2, 3]), withBytes: true });
  assert.deepEqual(answer.value, { got: 3 });
  assert.deepEqual([...answer.bytes], [3, 2, 1]);
  assert.equal(a.written[0][4], 0, "the request began with the zero byte");
});

test("events are handled one at a time, in order, and a reply waits for the events before it", async () => {
  const [a, b] = pair();
  const seen = [];
  const client = new Peer(a, {
    event: async (method) => {
      seen.push("start " + method);
      await later();
      await later();
      seen.push("end " + method);
    },
  });
  const server = new Peer(b, {
    request: async () => {
      server.event("first", null);
      server.event("second", null);
      return "done";
    },
  });
  void server;
  // The events were sent before the reply, so they are handled before the caller sees it.
  const value = await client.request("go");
  seen.push("reply " + value);
  await later();
  assert.deepEqual(seen, ["start first", "end first", "start second", "end second", "reply done"]);
});

test("a request's handler starts only after the events before it were handled", async () => {
  const [a, b] = pair();
  const seen = [];
  const host = new Peer(a, {});
  new Peer(b, {
    event: async (method) => {
      await later();
      seen.push("event " + method);
    },
    request: async (method) => {
      seen.push("request " + method);
      return null;
    },
  });
  host.event("e1", null);
  await host.request("r1");
  assert.deepEqual(seen, ["event e1", "request r1"]);
});

test("requests that were started run side by side", async () => {
  const [a, b] = pair();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const client = new Peer(a, {});
  new Peer(b, { request: async (method) => (method === "slow" ? gate.then(() => "slow done") : "fast done") });
  const slow = client.request("slow");
  assert.equal(await client.request("fast"), "fast done");
  release();
  assert.equal(await slow, "slow done");
});

test("an abort fires the signal of the request it names", async () => {
  const [a, b] = pair();
  let signal;
  const client = new Peer(a, {});
  new Peer(b, {
    request: (_m, _p, ctx) => {
      signal = ctx.signal;
      return new Promise(() => {});
    },
  });
  const controller = new AbortController();
  const waiting = client.request("long", null, { signal: controller.signal });
  await later();
  await later();
  controller.abort();
  await assert.rejects(waiting, (error) => error.code === "CANCELLED");
  await later();
  await later();
  assert.equal(signal.aborted, true);
  const kinds = a.written.map((frame) => decodeBody(frame.subarray(4)).envelope.kind);
  assert.deepEqual(kinds, ["request", "abort"]);
});

test("a signal that was already aborted sends nothing", async () => {
  const [a] = pair();
  const client = new Peer(a, {});
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(client.request("x", null, { signal: controller.signal }), (error) => error.code === "CANCELLED");
  assert.equal(a.written.length, 0);
});

test("a connection that ends fails what was under way with one plain sentence", async () => {
  const [a, b] = pair();
  const client = new Peer(a, {});
  new Peer(b, { request: () => new Promise(() => {}) });
  const waiting = client.request("long");
  await later();
  b.destroy();
  await assert.rejects(waiting, (error) => error.message === GONE_UNDER_WAY && error.code === "DISCONNECTED");
  await client.closed;
  assert.equal(client.isClosed, true);
});

test("a request that waits long is told of once, and goes on waiting", async () => {
  const waits = [];
  const answers = [];
  const [a, b] = pair();
  const left = new Peer(a);
  const right = new Peer(b, { request: (method) => new Promise((resolve) => answers.push(() => resolve(method))) });
  left.onSlow(30, (method) => waits.push(method));
  const slow = left.request("slow");
  const quick = left.request("quick");
  while (answers.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
  answers[1]();
  assert.equal(await quick, "quick");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(waits, ["slow"]);
  answers[0]();
  assert.equal(await slow, "slow");
  left.close();
  right.close();
});

test("a request on a closed connection says it is not connected", async () => {
  const [a] = pair();
  const client = new Peer(a, {});
  client.close();
  await assert.rejects(client.request("x"), (error) => error.message === NOT_CONNECTED && error.code === "DISCONNECTED");
  assert.equal(client.event("x", null), false);
});

test("a reply that arrived before the end is not lost to it", async () => {
  const [a, b] = pair();
  const client = new Peer(a, {});
  new Peer(b, {
    request: async () => {
      setImmediate(() => b.destroy());
      return "last words";
    },
  });
  assert.equal(await client.request("x"), "last words");
});

test("the closed handler is called once", async () => {
  const [a] = pair();
  let count = 0;
  const peer = new Peer(a, { closed: () => (count += 1) });
  peer.close();
  peer.close();
  await peer.closed;
  assert.equal(count, 1);
});

test("an envelope with id 0 closes the connection", async () => {
  const [a] = pair();
  const peer = new Peer(a, { request: async () => null });
  a.emit("data", encodeFrame({ kind: "request", id: 0, method: "x", params: null }));
  await peer.closed;
  assert.equal(peer.isClosed, true);
});

test("a request id that is still running closes the connection", async () => {
  const [a] = pair();
  const peer = new Peer(a, { request: () => new Promise(() => {}) });
  a.emit("data", encodeFrame({ kind: "request", id: 5, method: "x", params: null }));
  a.emit("data", encodeFrame({ kind: "request", id: 5, method: "x", params: null }));
  await peer.closed;
  assert.equal(peer.isClosed, true);
});

test("a frame that is not JSON, or has an unknown kind, closes the connection", async () => {
  for (const body of [Buffer.from("not json"), Buffer.from(JSON.stringify({ kind: "shout", id: 1 }))]) {
    const [a] = pair();
    const peer = new Peer(a, {});
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    a.emit("data", Buffer.concat([head, body]));
    await peer.closed;
    assert.equal(peer.isClosed, true);
  }
});

test("a frame over the limit closes the connection", async () => {
  const [a] = pair();
  const peer = new Peer(a, { max: 100 });
  a.emit("data", Buffer.from([0, 0, 1, 0]));
  await peer.closed;
  assert.equal(peer.isClosed, true);
});

test("an answer too large to send is refused with TOO_LARGE, not lost", async () => {
  const [a, b] = pair();
  const client = new Peer(a, {});
  new Peer(b, { max: 200, request: async () => new Answer(null, Buffer.alloc(500)) });
  await assert.rejects(client.request("big"), (error) => error.code === "TOO_LARGE");
});
