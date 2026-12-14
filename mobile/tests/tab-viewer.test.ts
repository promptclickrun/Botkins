import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { tabViewer, type TabView, type TabStatus, type TabOptions } from "../../desktop/src/shared/tabViewer";

const status: TabStatus = { id: "test", tabId: 8, canControl: true, kind: "native", phase: "watch" };
const frame = { width: 900, height: 600, jpeg: "picture", seq: 1 };

test("extension is a local handoff only, with explicit hand back", async t => {
  const calls: [string, TabOptions][] = [];
  let view: TabView = { message: "" };
  const viewer = tabViewer(async (action, options) => {
    calls.push([action, options]);
    return { ...status, browser: "Studio", kind: "extension", ...(action === "take" && { phase: "control", lease: "fresh" }) };
  }, next => { view = next; });
  t.after(viewer.stop);
  await wait(0);
  assert.match(view.message, /tab 8 in Studio/);
  assert.ok(!view.picture);
  await viewer.take();
  await viewer.input({ type: "text", text: "fixture" });
  await viewer.back();
  viewer.stop();
  assert.deepEqual(calls, [["show", {}], ["take", { id: "test" }], ["back", { id: "test", lease: "fresh", confirmed: true }], ["stop", { id: "test" }]]);
});

test("one frame at a time, no stale lease or input replay, clear pictures on loss", async t => {
  let view: TabView = { message: "" };
  const reads: TabOptions[] = [];
  const reply = Promise.withResolvers<TabStatus>();
  const reading = Promise.withResolvers<void>();
  let sent = 0;
  const viewer = tabViewer(async (action, options) => {
    if (action === "show") return { ...status, frame };
    if (action === "frame") { reads.push(options); reading.resolve(); return reply.promise; }
    if (action === "take") return { ...status, phase: "control", lease: "live" };
    if (action === "input") { sent++; throw new Error("private argument"); }
    return status;
  }, next => { view = next; });
  t.after(viewer.stop);
  await reading.promise;
  await viewer.take();
  reply.resolve({ ...status, frame: { ...frame, jpeg: undefined } });
  await wait(0);
  assert.deepEqual(reads, [{ id: "test", after: 1 }]);
  assert.equal(view.controlling, true);
  assert.ok(view.picture);
  await Promise.all([viewer.input({ type: "text", text: "fixture" }), viewer.input({ type: "key", key: "enter" })]);
  assert.equal(sent, 1);
  assert.ok(view.disconnected && !view.picture);
  assert.doesNotMatch(JSON.stringify(view), /private argument|fixture|live/);
});
