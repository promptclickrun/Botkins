import test from "node:test";
import assert from "node:assert/strict";
import { BrowserTools } from "../desktop/link/browser.mjs";

function fixture() {
  const devices = ["live", "offline", "paused", "old", "member"].map(id => ({
    id, kind: "browser", name: `Browser ${id}`, memberId: id === "member" ? "m" : undefined,
    browser: { enabled: id !== "paused", tabViewV1: id !== "old" },
  }));
  const device = id => devices.find(d => d.id === id);
  const host = new BrowserTools({
    store: { data: { devices }, device, setBrowser(id, state) { device(id).browser = state; } },
    isLive: id => id !== "offline",
  });
  host.setState("live", { enabled: true, batchV1: true, tabViewV1: true });
  return host;
}

const frame = { action: "frame", tabId: 7 };
const input = { action: "input", tabId: 7, events: [{ type: "text", text: "private" }] };

test("tab control requires a live enabled owner extension by id and is never a public tool", async () => {
  const host = fixture();
  assert.deepEqual(host.listDevices().map(d => [d.id, d.tabViewV1, d.batchV1]), [["live", true, true], ["old", undefined, undefined]]);
  assert.ok(!host.tools().some(t => t.name === "screen.tab"));
  await assert.rejects(host.call("screen.tab", frame), /no browser tool/);
  for (const id of [undefined, "", "Browser live", "offline", "paused", "member", "old"]) {
    await assert.rejects(host.workingTab(id, frame), /Connect/);
  }
  for (const args of [null, { ...frame, action: "navigate" }, { ...frame, tabId: 0 }, { ...frame, tabId: 1.1 },
    { ...frame, tabId: "7" }, { ...input, events: null }, { ...input, events: Array(257) }]) {
    await assert.rejects(host.workingTab("live", args), /Invalid/);
  }
  assert.equal(host.pending.size, 0);
});

test("input has one stable sync id, no cached text and no replay after settlement", async () => {
  const host = fixture();
  const promise = host.workingTab("live", { ...input, other: "discard" });
  const [ask] = host.asksFor("live");
  assert.equal(ask.tool, "screen.tab");
  assert.deepEqual(ask.args, input);
  assert.deepEqual(host.asksFor("old"), []);
  let v = 0;
  const sync = () => host.view({ id: "live" }, new Map(), () => ++v).get("asks");
  const first = sync();
  assert.deepEqual(sync(), first);
  assert.deepEqual(JSON.parse(first.json), [ask]);
  assert.equal(host.views.get("live").has("asks"), false);
  assert.throws(() => host.answer("old", ask.id, { ok: true }));
  host.answer("live", ask.id, { ok: true, result: { ok: true, text: "private" } });
  assert.deepEqual(await promise, { ok: true });
  assert.equal(ask.args.events, undefined);
  assert.equal(sync().json, "[]");
  assert.throws(() => host.answer("live", ask.id, { ok: true }));
  for (const action of ["release", "back"]) {
    const next = host.workingTab("live", { ...input, action });
    const [request] = host.asksFor("live");
    assert.deepEqual(request.args, { action, tabId: 7 });
    host.answer("live", request.id, { ok: true, result: { ok: true, closed: true, text: "private" } });
    assert.deepEqual(await next, action === "back" ? { ok: true, closed: true } : { ok: true });
  }
});

test("only bounded JPEG envelopes and fixed errors reach the viewer", async () => {
  const host = fixture();
  const send = (args, answer) => {
    const p = host.workingTab("live", args);
    host.answer("live", host.asksFor("live")[0].id, answer);
    return p;
  };
  const jpeg = n => Buffer.concat([Buffer.from([255, 216, 255]), Buffer.alloc(n - 5), Buffer.from([255, 217])]).toString("base64");
  const max = Math.floor(1.3 * 1024 * 1024);
  const good = { width: 1280, height: 800, jpeg: jpeg(max) };
  assert.deepEqual(await send(frame, { ok: true, result: { ...good, title: "private" } }), good);
  for (const bad of [{ width: 0 }, { height: 0.1 }, { jpeg: jpeg(max + 1) }, { jpeg: "data:image/jpeg;base64," + jpeg(6) }, { jpeg: "/9j/!" }]) {
    await assert.rejects(send(frame, { ok: true, result: { ...good, ...bad } }), /tab request/);
  }
  await assert.rejects(send(input, { ok: false, error: "private" }), e => !e.message.includes("private"));
  await assert.rejects(send(input, { ok: true, result: {} }), /tab request/);
});

test("abort, capability loss and timeout clear pending input without retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = fixture();
  const controller = new AbortController();
  const p = host.workingTab("live", input, controller);
  const [ask] = host.asksFor("live");
  controller.abort();
  await assert.rejects(p, /Stopped/);
  assert.equal(ask.args.events, undefined);
  await assert.rejects(host.workingTab("live", input, controller), /Stopped/);
  const queue = Array.from({ length: 24 }, () => host.workingTab("live", input));
  await assert.rejects(host.workingTab("live", input), /Too many/);
  t.mock.timers.tick(8000);
  await Promise.all(queue.map(p => assert.rejects(p, /timed out/)));
  assert.equal(host.pending.size, 0);
  const last = host.workingTab("live", input);
  host.setState("live", { tabViewV1: "true" });
  await assert.rejects(last, /unavailable/);
  assert.equal(host.pending.size, 0);
});
