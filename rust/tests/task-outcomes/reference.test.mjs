import test from "node:test";
import assert from "node:assert/strict";
import { createMeter, validateVolume, rateCard } from "./reference.mjs";

const body = (line) => ({ messages: [{ role: "user", content: line }], tools: [] });
const tokenizer = (s) => Uint8Array.from(Buffer.from(s));

test("the input replica includes tools and instructions while the record retains only integers and labels", () => {
  const meter = createMeter(tokenizer);
  const input = {
    instructions: "private directions",
    input: [{ role: "user", content: "private question" }],
    tools: [{ name: "private operation" }],
    model: "ignore",
  };
  const answer = { action: { name: "read", args: { path: "private file" } } };
  meter.request(input, true, answer);
  const rows = meter.record();
  assert.equal(rows[0].sent, Buffer.byteLength(JSON.stringify([input.instructions, input.tools, input.input])));
  assert.equal(rows[0].output, Buffer.byteLength(JSON.stringify([answer.action.name, answer.action.args])));
  assert(!JSON.stringify(rows).includes("private"));
  assert.deepEqual(rateCard(), { fresh: 8, cached: 0.4, output: 40 });
  const stats = validateVolume({ volume: rows, requests: 1, auxiliary: 0 });
  assert.equal(stats.full, stats.prefix);
  assert.equal(stats.full, 8 * rows[0].sent + 40 * rows[0].output);
});
test("reuse must be contiguous, long enough and local to the objective and lane", () => {
  const meter = createMeter(tokenizer);
  const submit = (s, main = true) => meter.request(body(s), main, { text: "ok" });
  const a = "x".repeat(1100),
    b = "y".repeat(1400);
  submit(a + "A");
  submit(a + "B", false);
  submit(b);
  submit(a + "C");
  submit(b);
  submit("z" + a);
  assert.deepEqual(
    meter.record().map((x) => x.cached),
    [0, 0, 0, 1024, 1408, 0],
  );
  const other = createMeter(tokenizer);
  other.request(body(b), true, { text: "reply" });
  assert.equal(other.record()[0].cached, 0);
  const stats = validateVolume({ volume: meter.record(), requests: 5, auxiliary: 1 });
  assert.equal(stats.cached, 1024 + 1408);
  assert.equal(stats.output, 12);
  assert.equal(stats.prefix, (stats.input - stats.cached) * 8 + stats.cached * 0.4 + 12 * 40);
});
test("a synthetic rejection cannot populate the prefix cache or lend a free generation", () => {
  const meter = createMeter(tokenizer);
  const sample = body("x".repeat(1350));
  meter.request(sample, true, null);
  meter.request(sample, true, { text: "ok" });
  const volume = meter.record();
  const row = { volume, rejected: 1, requests: 2, auxiliary: 0 };
  const stats = validateVolume(row);
  assert.equal(stats.cached, 0);
  assert.equal(stats.attempts, 2);
  assert.equal(stats.accepted, 1);
  assert.equal(stats.input, volume[1].sent);
  assert.equal(stats.sent, 2 * stats.input);
  for (const bad of [{ requests: 1 }, { auxiliary: 1 }, { rejected: 0 }, { volume: volume.slice(1) }])
    assert.throws(() => validateVolume({ ...row, ...bad }));
  for (const [i, change] of [
    [0, { output: 5 }],
    [1, { cached: 2048 }],
    [1, { cached: 1 }],
    [1, { cached: 1024 }],
    [1, { sent: -1 }],
    [1, { output: null }],
    [1, { payload: "extra" }],
  ]) {
    const copy = structuredClone(row);
    Object.assign(copy.volume[i], change);
    assert.throws(() => validateVolume(copy));
  }
});
test("never infer a price outside the declared bracket or from an incomplete payload", () => {
  const meter = createMeter(tokenizer);
  assert.throws(() => meter.request(body("x".repeat(272001)), true, { text: "ok" }));
  assert.throws(() => meter.request({}, true, { text: "ok" }));
  assert.throws(() => meter.request(body("x"), true, { text: null }));
  assert.throws(() => meter.request(body("x"), true, { parts: [{ text: "invalid" }] }));
});
