// The Worker's HTTP route and the relay entrypoint, with fake limiters and a fake Analytics Engine.
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { ingestRelay, worker } from "../src/handler.ts";
import { validateBatch } from "../src/validate.ts";
import { networkPrefix } from "../src/network.ts";

const OBJECT = "3f2b8c1e-9d4a-4e6b-8a1c-5d7e9f0a1b2c";
const DEVICE = "7a1d5c2e-0b3f-4c8d-9e6a-2f4b6d8a0c1e";
const CLIENT_IP = "203.0.113.77";

function env(change = {}) {
  const points = [];
  return {
    points,
    env: { ANALYTICS: { writeDataPoint: (point) => points.push(point) }, IP_HASH_KEY: "test-only-key", ...change },
  };
}
const batch = (change = {}) => ({
  version: 1,
  source: "desktop",
  object: OBJECT,
  device: DEVICE,
  context: { appVersion: "0.17.50", os: "macos", osVersion: "26.1", arch: "arm64", deviceClass: "desktop", channel: "release" },
  events: [{ name: "app.opened", t: Date.now(), p: { coldStart: true } }],
  ...change,
});
const post = (body, headers = {}, path = "/v1/batch") =>
  new Request("https://telemetry.example" + path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": CLIENT_IP, ...headers }, body: typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body) });

test("a good batch is accepted and stored without the address", async () => {
  const { env: e, points } = env();
  const response = await worker.fetch(post(batch()), e);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: 1, dropped: 0 });
  assert.equal(points.length, 1);
  const text = JSON.stringify(points);
  assert.ok(!text.includes(CLIENT_IP));
  assert.equal(points[0].blobs[0], "desktop");
  assert.equal(points[0].blobs[1], "app.opened");
  assert.equal(points[0].blobs[2], OBJECT);
  assert.equal(points[0].blobs[3], DEVICE);
});

test("gzip bodies are read", async () => {
  const { env: e } = env();
  const response = await worker.fetch(post(gzipSync(JSON.stringify(batch())), { "content-encoding": "gzip" }), e);
  assert.equal(response.status, 202);
});

test("unknown sources, bad ids and unknown envelope keys reject the whole batch", async () => {
  for (const bad of [batch({ source: "relay" }), batch({ source: "nope" }), batch({ object: "x" }), batch({ device: "3F2B8C1E-9D4A-4E6B-8A1C-5D7E9F0A1B2C" }), batch({ email: "a@b.c" }), batch({ events: [] }), batch({ version: 2 })]) {
    const response = await worker.fetch(post(bad), env().env);
    assert.equal(response.status, 400, JSON.stringify(bad).slice(0, 80));
  }
});

test("unknown events, unknown keys, free text and stale times are dropped", () => {
  const now = Date.now();
  const result = validateBatch(
    batch({
      context: { appVersion: "0.17.50", os: "macos", hostname: "test-host", osVersion: "Sonoma beta" },
      events: [
        { name: "app.opened", t: now, p: { coldStart: true, prompt: "my secret" } },
        { name: "chat.text", t: now, p: { text: "hello" } },
        { name: "error", t: now, p: { code: "Disk full at /Users/alice" } },
        { name: "error", t: now, p: { code: "arbitrary_private_code" } },
        { name: "error", t: now, p: { code: "enospc", stage: "save" } },
        { name: "feature.used", t: now, p: { feature: "something_else" } },
        { name: "feature.used", t: now, p: { feature: "chat_sent" } },
        { name: "turn.completed", t: now, p: { harness: "private-harness", durationMs: 1200, outcome: "ok" } },
        { name: "turn.completed", t: now, p: { durationMs: -1 } },
        { name: "session.ended", t: now - 8 * 86_400_000, p: { durationMs: 5 } },
        { name: "session.ended", t: now + 2 * 3_600_000, p: { durationMs: 5 } },
      ],
    }),
    now,
  );
  assert.ok(result.ok);
  const names = result.batch.events.map((event) => event.name);
  assert.deepEqual(names, ["app.opened", "error", "feature.used", "turn.completed", "turn.completed"]);
  assert.deepEqual(result.batch.context, { appVersion: "0.17.50", os: "macos" });
  assert.deepEqual(result.batch.events[0].properties, { coldStart: "true" });
  assert.deepEqual(result.batch.events[3].properties, { outcome: "ok" });
  assert.deepEqual(result.batch.events[3].measurements, { durationMs: 1200 });
  assert.deepEqual(result.batch.events[4].measurements, {});
  assert.ok(!JSON.stringify(result.batch).includes("secret"));
  assert.ok(!JSON.stringify(result.batch).includes("/Users"));
  assert.ok(result.batch.dropped >= 10);
});

test("frames pass only as { b, o } tuples", () => {
  const now = Date.now();
  const ok = { b: "A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D", o: 1024 };
  const result = validateBatch(
    batch({
      source: "mobile",
      context: {},
      events: [
        { name: "crash", t: now, p: { kind: "native", signal: 11, frames: [ok] } },
        { name: "hang", t: now, p: { kind: "native", durationMs: 2500, frames: [{ ...ok, n: "PrivateBinary" }] } },
        { name: "hang", t: now, p: { kind: "native", frames: [{ ...ok, extra: 1 }] } },
      ],
    }),
    now,
  );
  assert.ok(result.ok);
  assert.equal(result.batch.events.length, 3);
  assert.equal(result.batch.events[0].properties.frames, JSON.stringify([{ ...ok, b: ok.b.toLowerCase() }]));
  assert.equal(result.batch.events[1].properties.frames, undefined);
  assert.equal(result.batch.events[2].properties.frames, undefined);
});

test("oversized and mis-typed bodies are refused", async () => {
  const big = JSON.stringify(batch({ pad: "x".repeat(70_000) }));
  assert.equal((await worker.fetch(post(big), env().env)).status, 413);
  const bomb = gzipSync(JSON.stringify({ ...batch(), pad: "y".repeat(400_000) }));
  assert.ok(bomb.length < 65_536);
  assert.equal((await worker.fetch(post(bomb, { "content-encoding": "gzip" }), env().env)).status, 413);
  assert.equal((await worker.fetch(post(batch(), { "content-type": "text/plain" }), env().env)).status, 415);
  assert.equal((await worker.fetch(post(batch(), { "content-encoding": "br" }), env().env)).status, 415);
  assert.equal((await worker.fetch(post("{not json"), env().env)).status, 400);
  assert.equal((await worker.fetch(post(batch(), {}, "/other"), env().env)).status, 404);
  assert.equal((await worker.fetch(new Request("https://telemetry.example/v1/batch"), env().env)).status, 404);
});

test("rate limits answer 429 with Retry-After, and the network key is a hash, not the address", async () => {
  const keys = [];
  const deny = { limit: async ({ key }) => (keys.push(key), { success: false }) };
  const net = await worker.fetch(post(batch()), env({ RL_NET: deny }).env);
  assert.equal(net.status, 429);
  assert.equal(net.headers.get("retry-after"), "60");
  assert.match(keys[0], /^net:[0-9a-f]{32}$/);
  assert.ok(!keys[0].includes(CLIENT_IP));
  const id = await worker.fetch(post(batch()), env({ RL_ID: deny }).env);
  assert.equal(id.status, 429);
  assert.equal(keys[1], "id:" + DEVICE);
});

test("IPv6 networks are keyed by their /64", () => {
  assert.equal(networkPrefix("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(networkPrefix("::ffff:203.0.113.9"), "203.0.113.9");
});

test("without storage the Worker still accepts and drops", async () => {
  const response = await worker.fetch(post(batch()), { IP_HASH_KEY: "k" });
  assert.equal(response.status, 202);
  const bare = await worker.fetch(post(batch()), {});
  assert.equal(bare.status, 202);
});

test("relay events come in only through the entrypoint, and only relay's own", () => {
  const { env: e, points } = env();
  const now = Date.now();
  assert.equal(ingestRelay(e, [{ name: "feedback.sent", t: now, p: { result: "created", status: 201, source: "app" } }, { name: "app.opened", t: now }, "junk"]), 1);
  assert.equal(points.length, 1);
  assert.equal(points[0].blobs[0], "relay");
  assert.equal(ingestRelay(e, "nope"), 0);
});
