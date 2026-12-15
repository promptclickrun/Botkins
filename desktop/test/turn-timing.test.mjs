import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PHASES, ordered, turnClock, writeTiming } from "../desktop/turn-timing.mjs";
import { PROTOCOL } from "../desktop/providers/botkins/ipc.mjs";
import { timingHooks } from "../desktop/providers/botkins/capabilities/timing.capability.mjs";

test("a turn's clock keeps the first time of each known phase, and a harness's phases on the same clock", () => {
  let now = 1000;
  const clock = turnClock(() => now);
  now = 1300; clock.mark("opened");
  now = 1400; clock.mark("opened");
  clock.mark("unknown");
  clock.merge({ host: 1350, request: 1500, response: 900, bogus: 1600, session: "x" });
  assert.deepEqual(clock.phases, { opened: 300, host: 350, request: 500 }, "a phase before the turn or not a time is left out");
  assert.deepEqual(Object.keys(ordered({ request: 1, opened: 2, host: 3 })), ["opened", "host", "request"]);
  assert.ok(PHASES.indexOf("sent") < PHASES.indexOf("firstToken"));
});

test("a turn's timing is one line in the day's file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "timing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const start = Date.UTC(2026, 11, 5, 6, 0, 0);
  writeTiming(dir, { start, run: "r1", phases: { opened: 12, firstToken: 900 } });
  writeTiming(dir, { start, run: "r2", phases: { opened: 5 } });
  const lines = readFileSync(join(dir, "turn-timing-2026-12-05.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.run), ["r1", "r2"]);
  writeTiming(null, { start, run: "r3", phases: {} });
});

test("the harness host may send only times, by phase name, in a timing event", () => {
  const check = PROTOCOL.event.check;
  const event = (data) => ({ id: "s", lease: "l", name: "turn.timing", data });
  assert.ok(check(event({ phases: { host: 1, request: 2 } })));
  assert.equal(check(event({ phases: { host: "soon" } })), false);
  assert.equal(check(event({ phases: { secret: 1 } })), false);
  assert.equal(check(event({})), false);
});

test("the harness marks a turn's first model request and first response once, and nothing outside a turn", async () => {
  const handlers = {};
  const emitted = [];
  const session = { turn: null, emit: (type, data) => emitted.push({ type, data }) };
  timingHooks({ on: (name, handler) => (handlers[name] = handler) }, session);
  await handlers.before_provider_request({});
  assert.equal(emitted.length, 0, "no turn, no timing");
  session.turn = {};
  await handlers.before_provider_request({});
  await handlers.after_provider_response({});
  await handlers.before_provider_request({});
  await handlers.after_provider_response({});
  assert.deepEqual(emitted.map((e) => Object.keys(e.data.phases)[0]), ["request", "response"]);
  assert.ok(emitted.every((e) => e.type === "turn.timing" && Number.isFinite(Object.values(e.data.phases)[0])));
  // The hooks change nothing in the request.
  assert.equal(await handlers.before_provider_request({ payload: { a: 1 } }), undefined);
});

test("Botkins turn.timing phases (host, session, request, response) merge into turnClock and persist to turn-timing-*.jsonl", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "timing-next-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.UTC(2026, 11, 9, 12, 0, 0);
  const clock = turnClock(() => now);
  now += 5; clock.mark("opened");
  now += 10; clock.mark("sent");
  // Botkins emits host -> session -> request -> response on its own timestamps; duplicate phases keep first.
  clock.merge({ host: now + 2 });
  clock.merge({ session: now + 8 });
  clock.merge({ request: now + 25 });
  clock.merge({ response: now + 425 });
  clock.merge({ request: now + 900, response: now + 1200 });
  now += 450; clock.mark("firstToken");
  const phases = ordered(clock.phases);
  assert.deepEqual(Object.keys(phases), ["opened", "sent", "host", "session", "request", "response", "firstToken"]);
  assert.deepEqual(phases, { opened: 5, sent: 15, host: 17, session: 23, request: 40, response: 440, firstToken: 465 });
  writeTiming(dir, { start: clock.start, run: "next-1", harness: "botkins", phases });
  const [written] = readFileSync(join(dir, "turn-timing-2026-12-09.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(written.phases, phases);
});
