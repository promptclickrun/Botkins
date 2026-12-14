import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { BrowserController, TabLockRegistry, wipeAskSecrets } from "../src/browser-controller.mjs";

// SOI, SOF0 (1280 x 640), EOI. The CSS viewport is intentionally larger.
const jpeg = Buffer.from("ffd8ffc0000b080280050001011100ffd9", "hex").toString("base64");
function fixture(t) {
  const settings = { enabled: true, mode: "group", pausedTabIds: [] };
  const tab = { id: 17, url: "https://example.test/", active: false, groupId: 4 };
  const top = { frameId: 0, documentId: "A", url: tab.url };
  const session = {}, calls = [], locks = new TabLockRegistry();
  const state = { settings, tab, top, session, calls, locks, jpeg, safe: true };
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  globalThis.chrome = {
    storage: { session: {
      get: async k => ({ [k]: session[k] }), set: async v => Object.assign(session, v), remove: async k => delete session[k],
    } },
    tabs: { get: async id => { assert.equal(id, 17); return tab; } },
    tabGroups: { query: async () => [{ id: 4 }] },
    webNavigation: { getFrame: async () => top, getAllFrames: async () => [top, { frameId: 1, documentId: "child" }] },
    scripting: { executeScript: async ({ target, world, func }) => {
      assert.deepEqual(target, { tabId: 17, allFrames: true });
      assert.equal(world, "ISOLATED");
      assert.equal(func.name, "clearForHandBack");
      const document = { querySelectorAll: selector => selector === "*" ? [] : [{ value: state.safe ? "" : "private" }] };
      const result = runInNewContext(`(${func})()`, { document });
      return [{ ...top, result: true }, { documentId: "child", result }];
    } },
    debugger: {
      attach: async target => { assert.deepEqual(target, { tabId: 17 }); state.attached = true; },
      detach: async () => { state.attached = false; },
      sendCommand: async (target, method, params) => {
        assert.equal(state.attached, true);
        assert.deepEqual(target, { tabId: 17 });
        calls.push({ method, params });
        if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 1600, clientHeight: 800, pageX: 10, pageY: 400 } };
        if (method === "Page.captureScreenshot") { state.duringCapture?.(); return { data: state.jpeg }; }
        if (state.fail) throw new Error(JSON.stringify(params));
      },
    },
  };
  state.make = (serverId, lockRegistry = locks) => new BrowserController({ getSettings: async () => settings, serverId, lockRegistry });
  state.controller = state.make("host");
  state.ask = (action, events, signal) => state.controller.viewTab({ tabId: 17, action, events }, signal);
  return state;
}

test("private asks only capture the pinned background viewport and never upload it", async t => {
  const f = fixture(t);
  await assert.rejects(f.controller.run("screen.tab", { action: "frame", tabId: 17 }), /Unsupported/);
  for (const tabId of [undefined, null, 0, -1, "17", 1.5, 18]) await assert.rejects(f.controller.viewTab({ tabId, action: "frame" }));
  await assert.rejects(f.ask("Runtime.evaluate"));
  assert.deepEqual(await f.ask("frame"), { jpeg, width: 1280, height: 640 });
  assert.deepEqual(f.calls.map(c => c.method), ["Page.getLayoutMetrics", "Page.captureScreenshot"]);
  assert.deepEqual(f.calls[1].params.clip, { x: 10, y: 400, width: 1600, height: 800, scale: 0.8 });
  assert.equal(f.calls[1].params.captureBeyondViewport, false);
  assert.deepEqual(f.session, {});
  assert.equal(f.attached, false);
  f.jpeg = jpeg + "A".repeat(1400000);
  await assert.rejects(f.ask("frame"));
  f.jpeg = jpeg;
  f.duringCapture = () => { f.top.documentId = "B"; };
  await assert.rejects(f.ask("frame"));
  await assert.rejects(f.ask("input", [{ type: "click", x: 0, y: 0 }]));
  assert.equal(f.attached, false);
});

test("handback distinguishes a closed tab from a protected or unavailable tab", async t => {
  const f = fixture(t);
  await f.ask("frame");
  await f.ask("input", []);
  f.tab.pendingUrl = "https://example.test/next";
  chrome.tabs.query = async () => [f.tab];
  await assert.rejects(f.ask("back"));
  assert.ok(f.session["botkinsTabControl:17"]);
  chrome.tabs.get = async () => { throw Error("gone"); };
  chrome.tabs.query = async () => [];
  assert.deepEqual(await f.ask("back"), { ok: true, closed: true });
  assert.deepEqual(f.session, {});
  assert.equal(f.locks.views.has(17), false);
});

test("disabled, paused, restricted, secret and payment tabs fail before capture", async t => {
  const f = fixture(t);
  for (const [object, patch] of [[f.settings, { enabled: false }], [f.settings, { pausedTabIds: [17] }],
    [f.tab, { incognito: true }], [f.tab, { groupId: 5 }], [f.tab, { pendingUrl: "chrome://settings" }], [f.tab, { url: "chrome://settings" }]]) {
    const original = { ...object };
    Object.assign(object, patch);
    await assert.rejects(f.ask("frame"));
    for (const k of Object.keys(patch)) delete object[k];
    Object.assign(object, original);
  }
  for (const paymentToken of [false, true]) {
    f.locks.secretTabs.set(17, { origin: "https://example.test", paymentToken });
    await assert.rejects(f.ask("frame"));
  }
  assert.deepEqual(f.calls, []);
});

test("control drains existing operations and excludes queued asks across hosts until safe handback", async t => {
  const f = fixture(t), other = f.make("other");
  const args = { tabId: 17 };
  await f.ask("frame");
  let finish;
  const drain = new Promise(resolve => { finish = resolve; });
  const old = f.locks.withTabLock(17, () => drain);
  const take = f.ask("input", []);
  const queued = assert.rejects(f.locks.withTabLock(17, () => assert.fail()), /owner controls/);
  assert.deepEqual(f.session, {});
  finish();
  await Promise.all([old, take, queued]);
  await assert.rejects(other.viewTab({ ...args, action: "frame" }));
  await assert.rejects(other.runPaymentInspect(args), /owner controls/);
  await assert.rejects(f.controller.run("browser_snapshot", args), /owner controls/);
  await assert.rejects(f.make("host", new TabLockRegistry()).run("browser_eval", args), /owner controls/);
  f.controller.tabRefs.set(17, new Map());
  other.tabRefs.set(17, new Map());
  await f.ask("release");
  f.safe = false;
  await assert.rejects(f.ask("back"));
  await assert.rejects(other.run("browser_wait", args), /owner controls/);
  f.safe = true;
  const back = f.ask("back");
  const stale = assert.rejects(f.locks.withTabLock(17, () => assert.fail()), /owner controls/);
  assert.deepEqual(await back, { ok: true });
  await stale;
  assert.equal(f.controller.tabRefs.has(17) || other.tabRefs.has(17), false);
  assert.deepEqual(f.session, {});
  await f.locks.withTabLock(17, () => {});
});

test("normalized input uses CSS pixels, releases drags and scrubs text even on protocol failure", async t => {
  const f = fixture(t);
  await assert.rejects(f.ask("input", []));
  await f.ask("frame");
  await assert.rejects(f.ask("input", [{ type: "text", text: "private" }, { type: "evaluate" }]));
  await assert.rejects(f.ask("input", [{ type: "text", text: "private" }], AbortSignal.abort()));
  assert.equal(f.calls.length, 2);
  const events = [{ type: "key", key: "enter" }, { type: "scroll", x: 0, y: 0, dx: 1, dy: 23 },
    { type: "down", x: 0.5, y: 0.25 }, { type: "move", x: 1, y: 1 }];
  assert.deepEqual(await f.ask("input", events), { ok: true });
  assert.deepEqual(events, []);
  await f.ask("release");
  assert.deepEqual(f.calls.slice(2).map(c => c.params.type), ["keyDown", "keyUp", "mouseWheel", "mousePressed", "mouseMoved", "mouseReleased"]);
  assert.equal(f.calls[5].params.x, 800);
  assert.equal(f.calls[5].params.y, 200);
  assert.equal(f.calls.at(-1).params.y, 799);
  await f.ask("frame");
  f.fail = true;
  const text = [{ type: "text", text: "private" }];
  await assert.rejects(f.ask("input", text), e => !e.message.includes("private"));
  assert.deepEqual(text, []);
  assert.equal(f.attached, false);
  assert.ok(!JSON.stringify([f.session, ...f.locks.views]).includes("private"));
  const duplicate = { tool: "screen.tab", args: { events: [{ type: "text", text: "private" }] } };
  wipeAskSecrets(duplicate);
  assert.deepEqual(duplicate.args, {});
});
