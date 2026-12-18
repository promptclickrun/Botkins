import assert from "node:assert/strict";
import test from "node:test";
import { DeviceTools } from "../desktop/link/device.mjs";
import { PhoneTools } from "../desktop/phonetools.mjs";

const context = { chatId: "chat", botId: "bot", attended: true };
const v2Read = { v: 2, ceiling: { homekit: "read" }, overrides: [], homekitV2: true };
const v2Interact = { v: 2, ceiling: { homekit: "interact" }, overrides: [], homekitV2: true };

function fixture(t, count = 1) {
  const phones = Array.from({ length: count }, (_, index) => ({
    id: `iphone-${index + 1}`, name: `iPhone ${index + 1}`, kind: "phone", platform: "ios",
  }));
  const settings = new Map();
  const store = {
    data: { devices: phones },
    device: id => phones.find(phone => phone.id === id),
    sources: id => settings.get(id) ?? {},
    setSources(id, next) { settings.set(id, next); },
  };
  const link = new DeviceTools({ store, isLive: id => !!store.device(id), privateChat: () => true });
  t.after(() => link.dispose());
  return { link, store };
}

function grant(link, level, { phone = "iphone-1", v2 = true } = {}) {
  const policy = level === "read" ? v2Read : v2Interact;
  link.setSources(phone, { homekit: level }, v2 ? policy : { ...policy, homekitV2: false });
}

const toolNames = link => link.tools("bot").filter(tool => tool.source === "homekit").map(tool => tool.name).sort();

function inventory({ withState = false } = {}) {
  return {
    homes: [
      {
        id: "home-1", name: "Shared name",
        rooms: [{ id: "room-1", name: "Studio" }],
        scenes: [{ id: "scene-1", name: "Good night" }],
        accessories: [{
          id: "accessory-1", name: "Lamp", roomId: "room-1", reachable: true,
          services: [{
            id: "service-1", name: "Light", type: "lightbulb",
            characteristics: [{
              id: "power-1", type: "power", readable: true, writable: true, action: "power", unit: "bool",
              ...(withState && { value: false }), privateNativeId: "must-not-leave",
            }, {
              id: "brightness-1", type: "brightness", readable: true, writable: true, action: "brightness",
              unit: "%", min: 0, max: 100, step: 1, ...(withState && { value: 0 }),
            }],
            nativeDiagnostic: "must-not-leave",
          }],
        }, {
          id: "accessory-2", name: "Unavailable sensor", roomId: "room-1", reachable: false,
          services: [{
            id: "service-2", name: "Sensor", type: "temperatureSensor",
            characteristics: [{
              id: "temperature-1", type: "temperature", readable: true, writable: false, unit: "C",
              ...(withState && { error: "Temporarily unavailable" }),
            }],
          }],
        }],
      },
      {
        id: "home-2", name: "Shared name",
        rooms: [{ id: "room-2", name: "Studio" }], scenes: [],
        accessories: [{
          id: "accessory-3", name: "Lamp", roomId: "room-2", reachable: true, services: [],
        }],
      },
    ],
    ...(withState && { nextOffset: 2 }),
    privateNativeState: "must-not-leave",
  };
}

async function answer(link, name, args, result) {
  const pending = link.call(name, args, context);
  pending.catch(() => {});
  const [ask] = link.asks();
  assert.equal(ask.tool, name);
  assert.equal(ask.deviceId, "iphone-1");
  link.answer(ask.deviceId, ask.id, { ok: true, result });
  return { ask, result: await pending };
}

test("Home v2 is explicit: old grants remain control-only, and read cannot run scenes or set values", t => {
  const { link, store } = fixture(t);

  grant(link, "interact", { v2: false });
  assert.deepEqual(toolNames(link), ["phone_home_control"]);

  grant(link, "read");
  assert.equal(store.sources("iphone-1")._policy.homekitV2, true);
  assert.deepEqual(toolNames(link), ["phone_home_list", "phone_home_status"]);
  assert.ok(link.tools("bot").filter(tool => tool.source === "homekit").every(tool => tool.readOnly));

  grant(link, "interact");
  assert.deepEqual(toolNames(link), [
    "phone_home_control", "phone_home_list", "phone_home_run_scene", "phone_home_set", "phone_home_status",
  ]);

  link.setSources("iphone-1", {}, { v: 2, ceiling: {}, overrides: [], homekitV2: true });
  assert.deepEqual(toolNames(link), []);
});

test("v2 schemas bind one phone and enforce exact Home IDs, action capabilities and bounded pagination", t => {
  const { link } = fixture(t, 2);
  grant(link, "interact");
  grant(link, "interact", { phone: "iphone-2" });
  const byName = new Map(link.tools("bot").map(tool => [tool.name, tool]));

  for (const name of ["phone_home_list", "phone_home_status", "phone_home_run_scene", "phone_home_set"]) {
    const tool = byName.get(name);
    assert.ok(tool, name);
    assert.ok(tool.parameters.required.includes("deviceId"), name);
    assert.deepEqual(tool.parameters.properties.deviceId.enum, ["iphone-1", "iphone-2"]);
  }

  const list = byName.get("phone_home_list").parameters;
  assert.equal(list.properties.offset.minimum, 0);
  assert.equal(list.properties.limit.minimum, 1);
  assert.equal(list.properties.limit.maximum, 50);

  const scene = byName.get("phone_home_run_scene").parameters;
  assert.ok(scene.required.includes("homeId"));
  assert.ok(scene.required.includes("sceneId"));

  const set = byName.get("phone_home_set").parameters;
  for (const field of ["homeId", "accessoryId", "serviceId", "characteristicId", "action", "value"]) {
    assert.ok(set.required.includes(field), field);
  }
  assert.deepEqual(set.properties.action.enum, [
    "power", "brightness", "position", "speed", "hue", "saturation", "targetTemperature",
  ]);
});

test("read-only Home discovery is offered to normal turns without another approval", t => {
  const { link } = fixture(t);
  grant(link, "read");
  const ws = { state: { settings: {} }, active: new Map() };
  const task = { id: "turn", stopped: false };
  ws.active.set("chat", task);
  const bridge = new PhoneTools(ws, () => link);
  const tools = bridge.tools({ id: "bot" }, { id: "chat" }, { id: "run" }, task);
  const reads = tools.filter(tool => tool.name === "phone_home_list" || tool.name === "phone_home_status");
  assert.equal(reads.length, 2);
  assert.ok(reads.every(tool => tool.readOnly === true && tool.skipPermission === true));
  assert.match(reads.find(tool => tool.name === "phone_home_list").description, /discover|list/i);
});

test("discovery returns duplicate names by stable IDs and never exports live values or native diagnostics", async t => {
  const { link } = fixture(t);
  grant(link, "read");
  const raw = inventory({ withState: true });
  const { ask, result } = await answer(link, "phone_home_list", { offset: 0, limit: 50 }, raw);

  assert.deepEqual(ask.args, { offset: 0, limit: 50, deviceId: "iphone-1" });
  assert.deepEqual(result.homes.map(home => home.id), ["home-1", "home-2"]);
  assert.deepEqual(result.homes.map(home => home.name), ["Shared name", "Shared name"]);
  assert.equal(result.nextOffset, 2);
  assert.equal("privateNativeState" in result, false);
  for (const home of result.homes) {
    for (const accessory of home.accessories) {
      for (const service of accessory.services) {
        assert.equal("nativeDiagnostic" in service, false);
        for (const characteristic of service.characteristics) {
          assert.equal("value" in characteristic, false);
          if ("error" in characteristic) assert.ok(["unreachable", "unavailable", "timeout", "failed"].includes(characteristic.error));
          assert.equal("privateNativeId" in characteristic, false);
        }
      }
    }
  }
});

test("status preserves numeric zero and false, and represents unavailable readings without inventing values", async t => {
  const { link } = fixture(t);
  grant(link, "read");
  const { result } = await answer(link, "phone_home_status", { offset: 0, limit: 50 }, inventory({ withState: true }));
  const [power, brightness] = result.homes[0].accessories[0].services[0].characteristics;
  assert.equal(power.value, false);
  assert.equal(brightness.value, 0);
  const unavailable = result.homes[0].accessories[1].services[0].characteristics[0];
  assert.equal("value" in unavailable, false);
  assert.equal(unavailable.error, "unavailable");
  assert.equal(result.homes[0].accessories[1].reachable, false);
});

test("scene and capability writes return only acknowledgement and an answer can settle only once", async t => {
  const { link } = fixture(t);
  grant(link, "interact");

  const scene = link.call("phone_home_run_scene", { homeId: "home-1", sceneId: "scene-1" }, context);
  const sceneAsk = link.asks()[0];
  link.answer("iphone-1", sceneAsk.id, { ok: true, result: { status: "applied", scene: "private", value: 1 } });
  assert.deepEqual(await scene, { status: "applied" });
  assert.throws(() => link.answer("iphone-1", sceneAsk.id, { ok: true, result: { status: "applied" } }), /no longer open/);

  const set = link.call("phone_home_set", {
    homeId: "home-1", accessoryId: "accessory-1", serviceId: "service-1",
    characteristicId: "brightness-1", action: "brightness", value: 0,
  }, context);
  const setAsk = link.asks()[0];
  assert.equal(setAsk.args.value, 0);
  link.answer("iphone-1", setAsk.id, { ok: true, result: { status: "applied", accessory: "private" } });
  assert.deepEqual(await set, { status: "applied" });
});

test("Home discovery is unavailable during automatic turn recovery", t => {
  const { link } = fixture(t);
  grant(link, "read");
  const task = { id: "turn", stopped: false, recovering: true };
  const ws = { state: { settings: {} }, active: new Map([["chat", task]]) };
  const bridge = new PhoneTools(ws, () => link);
  assert.deepEqual(bridge.tools({ id: "bot" }, { id: "chat" }, { id: "run" }, task), []);
});

test("a queued Home read cannot return after its host tool policy is turned off", async t => {
  const { link } = fixture(t);
  grant(link, "read");
  const task = { id: "turn", stopped: false };
  const policy = { families: {}, tools: {} };
  const ws = {
    state: { settings: {} }, active: new Map([["chat", task]]),
    getBotToolPolicy: () => policy, getHostToolPolicy: () => ({ families: {} }),
  };
  const bridge = new PhoneTools(ws, () => link);
  const list = bridge.tools({ id: "bot" }, { id: "chat" }, { id: "run" }, task)
    .find(tool => tool.name === "phone_home_list");
  assert.ok(list);
  const pending = list.handler({ deviceId: "iphone-1" });
  pending.catch(() => {});
  const [ask] = link.asks();
  policy.tools.phone_home_list = "off";
  link.answer("iphone-1", ask.id, { ok: true, result: { homes: [] } });
  await assert.rejects(pending, /turned off|not allowed/i);
});
