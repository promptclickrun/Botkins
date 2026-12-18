// Drive the real host catalogue -> private ask -> phone pump -> typed answer and back.
// No network, push, system permission requests, or live HomeKit data.
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";
import { create } from "zustand";
import { DeviceTools } from "../link-host/device.mjs";
import type { DeviceAsk, DeviceSources } from "../src/link/types";
import type { Limit } from "../src/state/devicePrefs";

const load = createRequire(__filename);
function fake(path: string, exports: unknown) {
  const id = load.resolve(path);
  const mod = new Module(id);
  mod.exports = exports;
  mod.loaded = true;
  load.cache[id] = mod;
}

test("Home discovery negotiates the selected iPhone, withdraws on background, and never dispatches a write", async t => {
  const phone = { kind: "phone", platform: "ios", id: "ios", name: "Demo" };
  const pairing = { serverId: "selected", deviceId: phone.id };
  const caps = ["device-v1", "device-policy-v1", "device-homekit-v1"];
  const state = create(() => ({ link: "online", synced: true, pairing, unified: false,
    parts: { meta: { capabilities: caps }, asks: [] as DeviceAsk[], chats: [{ id: "private", invited: [] }] },
  }));
  const prefs = create(() => ({ loaded: true, homekitV2: false, sources: { homekit: "interact" } as DeviceSources, limits: [] as Limit[] }));
  const events: unknown[] = [];
  const listeners = new Set<(next: string) => void>();
  const app = { currentState: "active", addEventListener(_: string, fn: (next: string) => void) {
    listeners.add(fn);
    return { remove() { listeners.delete(fn); } };
  } };
  const background = () => { app.currentState = "background"; for (const fn of listeners) fn(app.currentState); };
  const reads: boolean[] = [];
  let interrupt = false, writes = 0, statusChecks = 0;
  const write = async () => { writes++; return true; };
  const native = {
    status: async () => { statusChecks++; return "granted"; },
    request: async () => assert.fail("a tool must never request Home access"),
    requestControl: write, setValue: write, runScene: write, cancel() {},
    snapshot: async ({ live }: { live: boolean }) => {
      reads.push(live);
      if (interrupt) background();
      return { homes: [{ id: "demo", name: "Synthetic", rooms: [], scenes: [], accessories: [] }] };
    },
  };
  fake("react-native", { Platform: { OS: "ios" }, AppState: app });
  fake("expo-modules-core", { requireOptionalNativeModule: name => name === "BotkinsHome" ? native : null });
  for (const source of ["alarms", "calendar", "contacts", "health", "location", "mail", "music", "photos"]) {
    fake("../src/device/" + source, { [source + "Tools"]: {} });
  }
  fake("../src/features/alarms/phoneAlarms", {});
  fake("../src/state/keep", { readKept: async () => JSON.stringify({ v: 2, app: "allow" }) });
  fake("../src/state/devicePrefs", { useDevicePrefs: prefs, loadDevicePrefs: async () => {}, recordActivity: e => events.push(e) });
  fake("../src/state/store", { useApp: state });
  fake("../src/state/unified", { parseScopedId: () => null });
  let sources = {};
  const store = { data: { devices: [phone] }, device: () => phone, sources: () => sources, setSources: (_id, next) => { sources = next; } };
  const host = new DeviceTools({ store, isLive: () => true, privateChat: () => true,
    push: { wake: () => assert.fail("no push"), notify: () => assert.fail("no notification") },
  });
  t.after(() => host.dispose());
  let acknowledged: (() => void) | undefined;
  fake("../src/state/link", {
    pooledEntries: () => [], callHost: async (server, method, ...args) => {
      assert.equal(server, pairing.serverId);
      if (method === "link.device.answer") return host.answer(phone.id, ...args);
      assert.equal(method, "link.device.sources");
      host.setSources(phone.id, ...args);
      acknowledged?.();
    },
  });
  const { startDeviceAnswers, answerPendingAsks } = load("../src/state/device");
  const { HOME_ACTIONS } = load("../modules/botkins-home");
  const change = async (label: string, trigger: () => void) => {
    const synced = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No permission update: " + label)), 5000);
      acknowledged = () => { clearTimeout(timer); acknowledged = undefined; resolve(); };
    });
    trigger();
    await synced;
    await new Promise(setImmediate);
  };
  const offered = () => host.tools("bot").map(tool => tool.name).sort();
  await change("initial", startDeviceAnswers);
  assert.deepEqual(offered(), ["phone_home_control"]);
  await change("read on v1", () => prefs.setState({ sources: { homekit: "read" }, homekitV2: true }));
  assert.deepEqual(offered(), [], "old computer cannot use a read grant");
  await change("read on v2", () => state.setState(s => ({ parts: { ...s.parts, meta: { capabilities: [...caps, "device-homekit-v2"] } } })));
  assert.deepEqual(offered(), ["phone_home_list", "phone_home_status"]);
  await change("interact", () => prefs.setState({ sources: { homekit: "interact" } }));
  assert.deepEqual(host.tools("bot").find(tool => tool.name === "phone_home_set").parameters.properties.action.enum, [...HOME_ACTIONS]);
  await change("agent limit", () => prefs.setState({ limits: [{ agent: "bot", host: pairing.serverId, person: "owner", source: "homekit", choice: "read" }] }));
  assert.deepEqual(offered(), ["phone_home_list", "phone_home_status"]);
  const ask = (tool: string) => {
    const pending = host.call(tool, {}, { attended: true, chatId: "private", botId: "bot" });
    state.setState(s => ({ parts: { ...s.parts, asks: host.asks() } }));
    return pending;
  };
  for (const tool of offered()) {
    const result = await ask(tool);
    assert.equal(result.deviceId, phone.id);
    assert.equal(result.homes[0].name, "Synthetic");
    await answerPendingAsks();
  }
  assert.deepEqual(reads, [false, true]);
  assert.doesNotMatch(JSON.stringify(events), /Synthetic|homes|demo/);
  interrupt = true;
  let cancelled: Promise<void>;
  await change("background", () => { cancelled = assert.rejects(ask("phone_home_status"), /changed/); });
  await cancelled!;
  assert.deepEqual(offered(), []);
  const checks = statusChecks;
  assert.equal(await answerPendingAsks(), 0);
  assert.equal(statusChecks, checks);
  assert.equal(writes, 0);
});
