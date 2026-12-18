import assert from "node:assert/strict";
import test from "node:test";
import { createRequire, Module } from "node:module";
const load = createRequire(import.meta.url);
const calls: unknown[] = [];
const app = { currentState: "active" };
const platform = { OS: "ios" };
let decide: ((handled: boolean) => void) | undefined;
const bridge = {
  status: async () => "undetermined",
  request: async () => { calls.push("permission"); return "granted"; },
  requestControl: (args: unknown) => { calls.push(args); return new Promise<boolean>(resolve => { decide = resolve; }); },
  cancel: (id: string) => { calls.push(id); decide?.(false); },
};
for (const [name, exports] of [["react-native", { Platform: platform, AppState: app }], ["expo-modules-core", { requireOptionalNativeModule: () => bridge }]] as const) {
  const entry = new Module(load.resolve(name));
  entry.exports = exports;
  entry.loaded = true;
  load.cache[entry.id] = entry;
}
const { homeAccess, requestHomeControl } = load("../src/device/home") as typeof import("../src/device/home");
const ctx = { deviceId: "p1", askId: "a", attended: true, isCurrent: () => true };
const action = { deviceId: "p1", accessory: "Lamp", room: "Studio", power: false };

test("permission check does not prompt; only a foreground explicit request can ask", async () => {
  assert.deepEqual(await homeAccess(), { state: "undetermined" });
  assert.deepEqual(calls, []);
  app.currentState = "background";
  await homeAccess(true);
  assert.deepEqual(calls, []);
  app.currentState = "active";
  assert.deepEqual(await homeAccess(true), { state: "granted" });
  assert.deepEqual(calls.splice(0), ["permission"]);
});

test("Home controls require current selected device, one safe action and exact target", async () => {
  for (const invalid of [{ deviceId: "p2" }, { accessory: "" }, { accessory: "A\nB" }, { power: "true" }, { brightness: 10 }, { power: undefined, brightness: -1 }, { power: undefined, brightness: 12.5 }, { unlock: true }]) {
    await assert.rejects(requestHomeControl({ ...action, ...invalid }, ctx));
  }
  for (const invalid of [{ attended: false }, { isCurrent: () => false }, { askId: undefined }]) await assert.rejects(requestHomeControl(action, { ...ctx, ...invalid }));
  platform.OS = "android";
  await assert.rejects(requestHomeControl(action, ctx));
  platform.OS = "ios";
  assert.deepEqual(calls, []);
  const first = requestHomeControl(action, ctx);
  decide?.(true);
  assert.deepEqual(await first, { status: "applied" });
  assert.deepEqual(calls.splice(0), [{ id: "a", accessory: "Lamp", room: "Studio", power: false }]);
  const abort = new AbortController();
  const second = requestHomeControl({ deviceId: "p1", accessory: "Desk", brightness: 0 }, { ...ctx, signal: abort.signal });
  abort.abort();
  await assert.rejects(second, /verify/);
  assert.deepEqual(calls, [{ id: "a", accessory: "Desk", brightness: 0 }, "a"]);
});
