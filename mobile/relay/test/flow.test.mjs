// Unit tests of the room's outbound flow (src/flow.ts): watermarks, wedged peers and heavy-session
// throttling, with a fake clock and fake sockets. Node reads the TypeScript directly.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  HEAVY_RATE_BPS,
  HEAVY_WINDOW_MS,
  HIGH_WATER,
  LOW_WATER,
  MAX_QUEUE_BYTES,
  RoomFlow,
  THROTTLE_RATE_BPS,
  WEDGED_CLOSE,
  WEDGED_REASON,
  WEDGE_MS,
} from "../src/flow.ts";

/** A socket whose buffer the test sets, and that records what was written. */
function harness(options, { grow = false } = {}) {
  const sockets = new Map();
  const wedged = [];
  const socket = (name) => {
    const s = { name, buffered: 0, open: true, sent: [] };
    sockets.set(name, s);
    return s;
  };
  const flow = new RoomFlow(
    {
      buffered: (s) => s.buffered,
      write: (s, data) => {
        if (!s.open) return false;
        s.sent.push(data);
        if (grow) s.buffered += data.length;
        return true;
      },
      wedged: (s) => wedged.push(s.name),
    },
    options,
  );
  return { flow, socket, wedged };
}

const frame = (n, fill = 0) => new Uint8Array(n).fill(fill);

describe("watermarks", () => {
  it("uses the fixed defaults: 4 MiB high, 1 MiB low, 60 s, close 4429", () => {
    assert.equal(HIGH_WATER, 4 * 1024 * 1024);
    assert.equal(LOW_WATER, 1024 * 1024);
    assert.equal(WEDGE_MS, 60_000);
    assert.equal(WEDGED_CLOSE, 4429);
    assert.equal(WEDGED_REASON, "wedged");
  });

  it("writes straight through below the high water mark", () => {
    const { flow, socket } = harness({ highWater: 100, lowWater: 20 });
    const a = socket("a");
    assert.equal(flow.send(a, frame(10), 0), true);
    assert.equal(a.sent.length, 1);
    assert.equal(flow.busy, false);
  });

  it("holds frames at the high mark and lets them go, in order, only at the low mark", () => {
    const { flow, socket } = harness({ highWater: 100, lowWater: 20 });
    const a = socket("a");
    a.buffered = 100;
    flow.send(a, frame(5, 1), 0);
    flow.send(a, frame(5, 2), 0);
    assert.equal(a.sent.length, 0);
    assert.equal(flow.queued(a), 10);
    assert.equal(flow.congested(a), true);
    a.buffered = 50; // below high, above low: still held (hysteresis)
    flow.pump(1_000);
    assert.equal(a.sent.length, 0);
    a.buffered = 20;
    flow.pump(2_000);
    assert.deepEqual(a.sent.map((f) => f[0]), [1, 2]);
    assert.equal(flow.busy, false);
  });

  it("keeps a new frame behind ones already waiting, even when the socket has room", () => {
    const { flow, socket } = harness({ highWater: 100, lowWater: 20 });
    const a = socket("a");
    a.buffered = 100;
    flow.send(a, frame(1, 1), 0);
    a.buffered = 0;
    flow.send(a, frame(1, 2), 1);
    assert.equal(a.sent.length, 0);
    flow.pump(2);
    assert.deepEqual(a.sent.map((f) => f[0]), [1, 2]);
  });

  it("does not hold one peer's frames for another's congestion", () => {
    const { flow, socket } = harness({ highWater: 100, lowWater: 20 });
    const a = socket("a");
    const b = socket("b");
    a.buffered = 200;
    flow.send(a, frame(1), 0);
    flow.send(b, frame(1), 0);
    assert.equal(a.sent.length, 0);
    assert.equal(b.sent.length, 1);
  });

  it("bounds each queue: going over it wedges the peer at once", () => {
    const { flow, socket, wedged } = harness({ highWater: 100, lowWater: 20, maxQueueBytes: 30 });
    const a = socket("a");
    a.buffered = 100;
    assert.equal(flow.send(a, frame(20), 0), true);
    assert.equal(flow.send(a, frame(20), 0), false);
    assert.deepEqual(wedged, ["a"]);
    assert.equal(flow.queued(a), 0);
    assert.equal(flow.totalQueued, 0);
  });

  it("bounds all of a room's queues together", () => {
    const { flow, socket, wedged } = harness({ highWater: 100, lowWater: 20, maxQueueBytes: 100, maxRoomQueueBytes: 50 });
    const a = socket("a");
    const b = socket("b");
    a.buffered = b.buffered = 100;
    flow.send(a, frame(40), 0);
    assert.equal(flow.send(b, frame(20), 0), false);
    assert.deepEqual(wedged, ["b"]);
    assert.equal(flow.totalQueued, 40);
  });

  it("the default per-socket queue holds the whole held-request replay and one largest frame", () => {
    assert.ok(MAX_QUEUE_BYTES >= 16 * 1024 * 1024 + 8 * 1024 * 1024);
  });

  it("takes a 15 MiB replay to a busy computer without wedging it", () => {
    const { flow, socket, wedged } = harness({}, { grow: true });
    const host = socket("host");
    for (let i = 0; i < 3; i++) assert.equal(flow.send(host, frame(5 * 1024 * 1024), 0, true), true);
    assert.deepEqual(wedged, []);
    assert.equal(host.sent.length, 1);
    host.buffered = 0;
    flow.pump(100);
    host.buffered = 0;
    flow.pump(200);
    assert.equal(host.sent.length, 3);
  });
});

describe("wedged peers", () => {
  it("closes a peer that stays above the high mark for 60 s", () => {
    const { flow, socket, wedged } = harness();
    const a = socket("a");
    a.buffered = HIGH_WATER;
    flow.send(a, frame(10), 0);
    flow.pump(WEDGE_MS - 1);
    assert.deepEqual(wedged, []);
    flow.pump(WEDGE_MS);
    assert.deepEqual(wedged, ["a"]);
    assert.equal(flow.busy, false);
  });

  it("closes a peer that took its last frame but never drains below the low mark", () => {
    const { flow, socket, wedged } = harness({ highWater: 100, lowWater: 20 }, { grow: true });
    const a = socket("a");
    a.buffered = 99;
    flow.send(a, frame(10), 0); // goes out, and leaves the buffer past high
    assert.equal(a.sent.length, 1);
    assert.equal(flow.congested(a), true);
    flow.pump(30_000);
    assert.deepEqual(wedged, []);
    flow.pump(60_000);
    assert.deepEqual(wedged, ["a"]);
  });

  it("forgives a peer that drains in time, and starts its clock again next time", () => {
    const { flow, socket, wedged } = harness({ highWater: 100, lowWater: 20 });
    const a = socket("a");
    a.buffered = 100;
    flow.send(a, frame(1), 0);
    a.buffered = 0;
    flow.pump(59_000);
    assert.equal(flow.busy, false);
    a.buffered = 100;
    flow.send(a, frame(1), 59_500);
    flow.pump(100_000);
    assert.deepEqual(wedged, []);
    flow.pump(119_500);
    assert.deepEqual(wedged, ["a"]);
  });

  it("drops a closed peer's queue without wedging it", () => {
    const { flow, socket, wedged } = harness({ highWater: 100, lowWater: 20 });
    const a = socket("a");
    a.buffered = 100;
    flow.send(a, frame(5), 0);
    flow.forget(a);
    flow.pump(WEDGE_MS * 2);
    assert.deepEqual(wedged, []);
    assert.equal(flow.totalQueued, 0);
  });
});

describe("heavy sessions", () => {
  // Small numbers with the same shape: 30 buckets over the window, heavy at 50, throttle at 20 (bits per second).
  const options = { heavyWindowMs: 30_000, heavyBuckets: 30, heavyRateBps: 50 * 8, throttleRateBps: 20 * 8, burst: 40 };

  it("uses the fixed defaults: 50 Mbps sustained over 30 min, then 20 Mbps", () => {
    assert.equal(HEAVY_RATE_BPS, 50_000_000);
    assert.equal(THROTTLE_RATE_BPS, 20_000_000);
    assert.equal(HEAVY_WINDOW_MS, 30 * 60 * 1000);
  });

  it("does not throttle a short burst far above the rate", () => {
    const { flow, socket } = harness(options);
    const a = socket("a");
    // 600 bytes at once is 20 B/s over a 30 s window: well under the heavy rate.
    for (let i = 0; i < 60; i++) flow.send(a, frame(10), 0);
    assert.equal(a.sent.length, 60);
    assert.equal(flow.meter.throttled, false);
  });

  it("throttles once the sustained window average reaches the heavy rate, to the bucket's rate", () => {
    const { flow, socket } = harness(options);
    const a = socket("a");
    // 50 B/s for the whole window.
    for (let t = 1_000; t <= 30_000; t += 1_000) flow.send(a, frame(50), t);
    assert.equal(a.sent.length, 30);
    flow.pump(30_000);
    assert.equal(flow.meter.throttled, true);
    // Now only 20 B/s get out: a 40 B burst, then about 20 more each second.
    const before = a.sent.length;
    for (let i = 0; i < 20; i++) flow.send(a, frame(10), 30_000);
    assert.equal(a.sent.length - before, 4);
    flow.pump(31_000);
    assert.equal(a.sent.length - before, 6);
    flow.pump(33_000);
    assert.equal(a.sent.length - before, 10);
  });

  it("lifts the throttle once the window average falls below the throttle rate", () => {
    const { flow, socket } = harness(options);
    const a = socket("a");
    for (let t = 1_000; t <= 30_000; t += 1_000) flow.send(a, frame(50), t);
    flow.pump(30_000);
    assert.equal(flow.meter.throttled, true);
    flow.pump(30_000 + 25_000); // most of the heavy minutes have left the window
    assert.equal(flow.meter.throttled, false);
  });

  it("never counts the room's own notices, and lets them through while throttled", () => {
    const { flow, socket } = harness(options);
    const a = socket("a");
    for (let t = 0; t < 30_000; t += 1_000) flow.send(a, frame(50), t, false);
    flow.pump(30_000);
    assert.equal(flow.meter.throttled, false);
  });

  it("resets the window and the queues when the session ends", () => {
    const { flow, socket } = harness(options);
    const a = socket("a");
    for (let t = 0; t < 30_000; t += 1_000) flow.send(a, frame(50), t);
    flow.pump(30_000);
    a.buffered = 1e9;
    flow.send(a, frame(1), 30_000);
    flow.reset();
    assert.equal(flow.meter.throttled, false);
    assert.equal(flow.meter.rate(30_000), 0);
    assert.equal(flow.busy, false);
  });

  it("keeps a fixed number of counters however long the room lives", () => {
    const { flow, socket } = harness(options);
    const a = socket("a");
    for (let t = 0; t < 10 * 30_000; t += 500) flow.send(a, frame(1), t);
    // Only the last window counts: 2 bytes a second.
    assert.ok(Math.abs(flow.meter.rate(300_000) - 2 * 8) < 2);
  });
});

describe("the room's use of the flow", () => {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const room = source.slice(source.indexOf("export class Room"), source.indexOf("\nfunction send("));
  // From the constructor on, less the room's own send methods: the flow's writer above it is the one place that touches a socket.
  const after = room.slice(room.indexOf("constructor(ctx: DurableObjectState")).replace(/  private (send|sendText)\(/g, "");

  it("sends every frame through the flow, never straight to a socket", () => {
    assert.doesNotMatch(after, /(?<![.\w])send\(/);
    assert.doesNotMatch(after, /(?<![.\w])sendText\(/);
    assert.match(room, /this\.flow\.send\(/);
  });

  it("closes a wedged peer through the room's own close path, which keeps v3 promotion and the reconnect window", () => {
    assert.match(room, /this\.end\(ws, WEDGED_CLOSE, WEDGED_REASON\)/);
    // end() promotes a standby or opens the reconnect window for any reason but "replaced".
    assert.match(room, /if \(side\?\.kind === "host" && !replacing\) await this\.hostEnded/);
    assert.notEqual(WEDGED_REASON, "replaced");
  });

  it("forgets a socket's flow when it ends, and the session's flow when the room is empty", () => {
    assert.match(room, /private async ended\(ws: WebSocket\): Promise<void> \{\n    this\.flow\.forget\(ws\);/);
    assert.equal((room.match(/this\.resetFlowIfIdle\(\);/g) ?? []).length, 2);
  });

  it("counts forwarded requests and answers toward the heavy window, and not the room's notices", () => {
    assert.match(room, /this\.send\(phone, bytes\.subarray\(8\), true\)/);
    assert.match(room, /this\.send\(host, prefixed\(side\.ids, bytes\), true\)/);
    assert.match(room, /this\.send\(host, prefixed\(unhex\(item\.ids\), item\.body\), true\)/);
    assert.match(room, /this\.send\(phone, Uint8Array\.of\(NOTICE_HOST_CLOSED\)\)/);
  });
});
