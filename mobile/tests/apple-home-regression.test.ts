import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";
import { create } from "zustand";

const load = createRequire(import.meta.url);
function fake(path: string, exports: unknown) {
  const id = load.resolve(path);
  const mod = new Module(id);
  mod.exports = exports;
  mod.loaded = true;
  load.cache[id] = mod;
}

const readArgs = ["deviceId", "homeId", "roomId", "accessoryId", "offset", "limit"];
const calls: Array<{ kind: string; input: any }> = [];
const native: any = {
  status: async () => "granted",
  request: async () => "granted",
  requestControl: async (input: unknown) => { calls.push({ kind: "control", input }); return true; },
  cancel: (id: string) => { calls.push({ kind: "cancel", input: id }); },
  snapshot: async (input: any) => {
    calls.push({ kind: "snapshot", input });
    return {
      homes: [{
        id: "home-1", name: "Main Home",
        rooms: [{ id: "room-1", name: "Studio" }, { id: "room-2", name: "Kitchen" }],
        scenes: [{ id: "scene-night", name: "Good night" }],
        accessories: [{
          id: "acc-lamp-1", name: "Lamp", roomId: "room-1", reachable: true,
          services: [{
            id: "svc-light", name: "Light", type: "lightbulb",
            characteristics: [{
              id: "char-power", type: "power", readable: true, writable: true, action: "power",
              ...(input.live ? { value: false } : {}),
            }, {
              id: "char-brightness", type: "brightness", readable: true, writable: true, action: "brightness",
              unit: "%", min: 0, max: 100, step: 1, ...(input.live ? { value: 0 } : {}),
            }],
          }],
        }, {
          id: "acc-lamp-2", name: "Lamp", roomId: "room-2", reachable: true, services: [],
        }, {
          id: "acc-sensor", name: "Sensor", roomId: "room-1", reachable: false,
          services: [{
            id: "svc-temperature", name: "Temperature", type: "temperatureSensor",
            characteristics: [{ id: "char-temperature", type: "temperature", readable: true, writable: false,
              ...(input.live ? { error: "timeout" } : {}), unit: "C" }],
          }],
        }],
      }],
      nextOffset: 3,
    };
  },
  runScene: async (input: unknown) => { calls.push({ kind: "scene", input }); return true; },
  setValue: async (input: any) => {
    calls.push({ kind: "set", input });
    return input.characteristicId === "char-power" || input.characteristicId === "char-brightness";
  },
};

const app = { currentState: "active" };
const platform = { OS: "ios" };
fake("react-native", {
  AppState: { ...app, addEventListener: () => ({ remove() {} }) },
  Platform: platform,
  Alert: { alert: () => assert.fail("v2 discovery and synthetic tests must not prompt") },
});
fake("expo-modules-core", { requireOptionalNativeModule: (name: string) => name === "BotkinsHome" ? native : null });
for (const source of ["alarms", "calendar", "contacts", "health", "location", "mail", "music", "photos"]) {
  fake("../src/device/" + source, { [source + "Tools"]: {} });
}

const prefs = create<{
  loaded: boolean;
  sources: Record<string, "read" | "interact">;
  limits: any[];
  homekitV2: boolean;
}>(() => ({ loaded: true, sources: { homekit: "read" }, limits: [], homekitV2: true }));
fake("../src/state/devicePrefs", {
  useDevicePrefs: prefs,
  loadDevicePrefs: async () => {},
  recordActivity() {},
});
fake("../src/state/keep", { readKept: async () => JSON.stringify({ v: 2, app: "allow" }), keep: async () => {} });

const { PHONE_TOOLS, allows, argsOf, cleanSources } = load("../src/device/tools") as typeof import("../src/device/tools");
const { homeV2Available } = load("../src/device/home") as typeof import("../src/device/home");
const { runDeviceTool } = load("../src/device/run") as typeof import("../src/device/run");

function context(askId = "ask-1") {
  const controller = new AbortController();
  return {
    askId,
    deviceId: "iphone-1",
    host: "primary",
    agent: "bot",
    at: Date.now(),
    attended: true,
    isCurrent: () => !controller.signal.aborted,
    signal: controller.signal,
  };
}

function reset(level: "off" | "read" | "interact" = "read", v2 = true) {
  calls.length = 0;
  native.snapshot = async (input: any) => native.__snapshot(input);
  native.runScene = async (input: any) => {
    calls.push({ kind: "scene", input });
    return input.homeId === "home-1" && input.sceneId === "scene-night";
  };
  native.setValue = async (input: any) => {
    calls.push({ kind: "set", input });
    return input.characteristicId === "char-power" || input.characteristicId === "char-brightness";
  };
  prefs.setState({
    loaded: true,
    sources: level === "off" ? {} : { homekit: level },
    limits: [],
    homekitV2: v2,
  });
}
native.__snapshot = async (input: any) => {
  calls.push({ kind: "snapshot", input });
  return {
    homes: [{
      id: "home-1", name: "Main Home",
      rooms: [{ id: "room-1", name: "Studio" }], scenes: [{ id: "scene-night", name: "Good night" }],
      accessories: [{
        id: "acc-lamp-1", name: "Lamp", roomId: "room-1", reachable: true,
        services: [{ id: "svc-light", name: "Light", type: "lightbulb", characteristics: [{
          id: "char-power", type: "power", readable: true, writable: true, action: "power", ...(input.live ? { value: false } : {}),
        }, {
          id: "char-brightness", type: "brightness", readable: true, writable: true, action: "brightness",
          min: 0, max: 100, ...(input.live ? { value: 0 } : {}),
        }] }],
      }, {
        id: "acc-sensor", name: "Sensor", roomId: "room-1", reachable: false,
        services: [{ id: "svc-temperature", name: "Temperature", type: "temperatureSensor", characteristics: [{
          id: "char-temperature", type: "temperature", readable: true, writable: false,
          ...(input.live ? { error: "timeout" } : {}), unit: "C",
        }] }],
      }],
    }], nextOffset: 2,
  };
};
native.snapshot = (input: any) => native.__snapshot(input);

test("the phone catalog exposes Apple Home v2 at the shared read and interact levels without changing v1", () => {
  assert.deepEqual(argsOf("phone_home_list"), readArgs);
  assert.deepEqual(argsOf("phone_home_status"), readArgs);
  assert.deepEqual(argsOf("phone_home_run_scene"), ["deviceId", "homeId", "sceneId"]);
  assert.deepEqual(argsOf("phone_home_set"), [
    "deviceId", "homeId", "accessoryId", "serviceId", "characteristicId", "action", "value",
  ]);
  assert.equal(PHONE_TOOLS.phone_home_list.level, "read");
  assert.equal(PHONE_TOOLS.phone_home_status.level, "read");
  assert.equal(PHONE_TOOLS.phone_home_run_scene.level, "interact");
  assert.equal(PHONE_TOOLS.phone_home_set.level, "interact");
  assert.deepEqual(argsOf("phone_home_control"), ["deviceId", "accessory", "room", "home", "power", "brightness"]);
  assert.equal(PHONE_TOOLS.phone_home_control.level, "interact");
});

test("off, legacy opt-in and read-only permissions fail closed without native reads or writes", async () => {
  reset("off");
  assert.equal((await runDeviceTool("phone_home_list", { deviceId: "iphone-1" }, context())).ok, false);
  assert.deepEqual(calls, []);

  reset("read", false);
  assert.equal(homeV2Available(), true, "native capability is present independent of opt-in");
  assert.equal((await runDeviceTool("phone_home_status", { deviceId: "iphone-1" }, context())).ok, false);
  assert.deepEqual(calls, []);

  reset("read");
  assert.equal((await runDeviceTool("phone_home_run_scene", {
    deviceId: "iphone-1", homeId: "home-1", sceneId: "scene-night",
  }, context())).ok, false);
  assert.equal((await runDeviceTool("phone_home_set", {
    deviceId: "iphone-1", homeId: "home-1", accessoryId: "acc-lamp-1", serviceId: "svc-light",
    characteristicId: "char-power", action: "power", value: true,
  }, context())).ok, false);
  assert.deepEqual(calls, []);
  assert.equal(allows({ homekit: "read" }, "homekit", "read"), true);
  assert.equal(allows({ homekit: "read" }, "homekit", "interact"), false);
  assert.deepEqual(cleanSources({ homekit: "read" }), { homekit: "read" });
});

test("discovery is read-only and status preserves false, zero and unavailable without exposing errors", async () => {
  reset("read");
  for (const invalid of [
    { deviceId: "iphone-1", offset: -1 },
    { deviceId: "iphone-1", limit: 0 },
    { deviceId: "iphone-1", limit: 51 },
    { deviceId: "iphone-1", unknown: true },
  ]) {
    calls.length = 0;
    assert.equal((await runDeviceTool("phone_home_list", invalid, context())).ok, false);
    assert.deepEqual(calls, [], "malformed discovery reaches no native API");
  }
  const listed = await runDeviceTool("phone_home_list", {
    deviceId: "iphone-1", homeId: "home-1", roomId: "room-1", offset: 0, limit: 2,
  }, context("list-1"));
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  assert.equal(calls[0].kind, "snapshot");
  assert.deepEqual(calls[0].input, {
    id: "list-1", homeId: "home-1", roomId: "room-1", offset: 0, limit: 2, live: false,
  });
  const listCharacteristics = (listed.result as any).homes[0].accessories[0].services[0].characteristics;
  assert.ok(listCharacteristics.every((characteristic: any) => !("value" in characteristic)));
  assert.equal(calls.some(call => call.kind === "scene" || call.kind === "set" || call.kind === "control"), false);

  calls.length = 0;
  const status = await runDeviceTool("phone_home_status", { deviceId: "iphone-1", offset: 0, limit: 50 }, context("status-1"));
  assert.equal(status.ok, true);
  if (!status.ok) return;
  assert.equal(calls[0].input.live, true);
  const characteristics = (status.result as any).homes[0].accessories[0].services[0].characteristics;
  assert.equal(characteristics[0].value, false);
  assert.equal(characteristics[1].value, 0);
  const unavailable = (status.result as any).homes[0].accessories[1].services[0].characteristics[0];
  assert.equal("value" in unavailable, false);
  assert.equal(unavailable.error, "timeout");
});

test("v2 writes require exact IDs, a supported action and a successful native acknowledgement", async () => {
  reset("interact");
  for (const input of [
    { deviceId: "iphone-1", homeId: "home-1", sceneId: "missing-scene" },
    { deviceId: "iphone-1", homeId: "home-1", accessoryId: "acc-lamp-1", serviceId: "svc-light",
      characteristicId: "char-power", action: "lock", value: true },
    { deviceId: "iphone-1", homeId: "home-1", accessoryId: "acc-lamp-1", serviceId: "svc-light",
      characteristicId: "char-power", action: "lock", value: false },
    { deviceId: "iphone-1", homeId: "home-1", accessoryId: "acc-lamp-1", serviceId: "svc-light",
      characteristicId: "char-power", action: "unlock", value: true },
    { deviceId: "iphone-1", homeId: "home-1", accessoryId: "acc-lamp-1", serviceId: "svc-light",
      characteristicId: "char-brightness", action: "brightness", value: 101 },
  ]) {
    calls.length = 0;
    const tool = "sceneId" in input ? "phone_home_run_scene" : "phone_home_set";
    const result = await runDeviceTool(tool, input, context());
    assert.equal(result.ok, false);
    if (tool === "phone_home_set") assert.equal(calls.some(call => call.kind === "set"), false);
  }

  calls.length = 0;
  const scene = await runDeviceTool("phone_home_run_scene", {
    deviceId: "iphone-1", homeId: "home-1", sceneId: "scene-night",
  }, context("scene-1"));
  assert.deepEqual(scene, { ok: true, result: { status: "applied" } });
  assert.deepEqual(calls.map(call => call.kind), ["scene"]);

  calls.length = 0;
  const set = await runDeviceTool("phone_home_set", {
    deviceId: "iphone-1", homeId: "home-1", accessoryId: "acc-lamp-1", serviceId: "svc-light",
    characteristicId: "char-brightness", action: "brightness", value: 0,
  }, context("set-1"));
  assert.deepEqual(set, { ok: true, result: { status: "applied" } });
  assert.deepEqual(calls[0].input, {
    id: "set-1", homeId: "home-1", accessoryId: "acc-lamp-1", serviceId: "svc-light",
    characteristicId: "char-brightness", action: "brightness", value: 0,
  });
});

test("v1 control remains available without v2, while a missing native bridge disables v2", async () => {
  reset("interact", false);
  const v1 = await runDeviceTool("phone_home_control", {
    deviceId: "iphone-1", accessory: "Lamp", room: "Studio", power: false,
  }, context("legacy"));
  assert.deepEqual(v1, { ok: true, result: { status: "applied" } });
  assert.deepEqual(calls.map(call => call.kind), ["control"]);

  calls.length = 0;
  const snapshot = native.snapshot;
  const runScene = native.runScene;
  const setValue = native.setValue;
  native.snapshot = undefined;
  native.runScene = undefined;
  native.setValue = undefined;
  try {
    prefs.setState({ homekitV2: true, sources: { homekit: "interact" } });
    assert.equal(homeV2Available(), false);
    assert.equal((await runDeviceTool("phone_home_list", { deviceId: "iphone-1" }, context())).ok, false);
    assert.deepEqual(calls, []);
  } finally {
    native.snapshot = snapshot;
    native.runScene = runScene;
    native.setValue = setValue;
  }
});

test("the request pump executes a replayed scene ask once and a distinct ask once", async () => {
  reset("interact");
  const base = {
    pairing: { serverId: "primary", deviceId: "iphone-1" },
    link: "online", synced: true, unified: false, hostedDemo: false,
    parts: {
      meta: { capabilities: ["device-homekit-v1", "device-homekit-v2", "device-policy-v1"] },
      asks: [] as any[],
      chats: [{ id: "chat", invited: [] as string[] }],
      bots: [{ id: "bot", name: "Bot" }],
    },
  };
  const useApp = create<any>(() => base);
  const answers: any[] = [];
  fake("../src/state/store", { useApp });
  fake("../src/state/unified", { parseScopedId: () => null });
  fake("../src/state/link", {
    api: { "link.device.answer": async (...input: unknown[]) => answers.push(input) },
    callHost: async (_host: string, method: string, ...input: unknown[]) => { answers.push([method, ...input]); },
    pooledEntries: () => [], wake() {},
  });
  const { answerPendingAsks } = load("../src/state/device") as typeof import("../src/state/device");
  const ask = (id: string) => ({
    id, deviceId: "iphone-1", tool: "phone_home_run_scene",
    args: { deviceId: "iphone-1", homeId: "home-1", sceneId: "scene-night" },
    at: Date.now(), chatId: "chat", botId: "bot", attended: true,
  });
  const first = ask("scene-ask-1");
  useApp.setState({ parts: { ...base.parts, asks: [first] } });
  assert.equal(await answerPendingAsks(), 1);
  useApp.setState({ parts: { ...base.parts, asks: [first] } });
  assert.equal(await answerPendingAsks(), 0, "the same ask cannot execute twice");
  const second = ask("scene-ask-2");
  useApp.setState({ parts: { ...base.parts, asks: [second] } });
  assert.equal(await answerPendingAsks(), 1, "a distinct ask may run");

  assert.equal(calls.filter(call => call.kind === "scene").length, 2);
  assert.deepEqual(answers.map(answer => answer.at(-1)), [
    { ok: true, result: { status: "applied" } },
    { ok: true, result: { status: "applied" } },
  ]);
});
