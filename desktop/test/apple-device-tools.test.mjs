import assert from "node:assert/strict";
import test from "node:test";
import { DeviceTools } from "../desktop/link/device.mjs";
import { PhoneTools } from "../desktop/phonetools.mjs";
import { isDeniedByTurn, isToolVerifiedReadOnly } from "../desktop/tool-policy.mjs";

const ctx = { chatId: "chat", botId: "bot", attended: true };
const all = { reminders: "interact", homekit: "interact" };
function devices(t) {
  const phones = ["one", "two"].map(id => ({ id, name: id, kind: "phone", platform: "ios" }));
  const active = new Set(phones.map(d => d.id));
  const settings = new Map();
  const store = {
    data: { devices: phones }, device: id => phones.find(d => d.id === id),
    sources: id => settings.get(id) ?? {},
    setSources(id, next) { settings.set(id, next); return true; },
  };
  const link = new DeviceTools({ store, isLive: id => active.has(id), privateChat: id => id === "chat" });
  const grant = (id, ceiling = all, overrides = []) => link.setSources(id, ceiling, { v: 2, ceiling, overrides });
  t.after(() => link.dispose());
  return { link, active, grant, phones, tools: () => link.tools().map(t => t.name) };
}

test("Home and Reminders require current iOS policy; Calendar and legacy grants cannot enable them", t => {
  const { link, grant, tools, phones } = devices(t);
  link.setSources("one", { ...all, calendar: "interact" });
  assert.equal(tools().some(n => /phone_(home|reminder)/.test(n)), false);
  for (const data of [{ platform: "android" }, { platform: "ios", kind: "gadget" }]) {
    Object.assign(phones[1], data);
    assert.throws(() => grant("two"), /iPhone/);
  }
  grant("one", { reminders: "read" });
  assert.deepEqual(tools(), ["phone_reminder_lists", "phone_reminders", "phone_reminder_get"]);
  assert.ok(link.tools().every(tool => tool.readOnly));
});

test("an explicit iPhone is never substituted, and only its reply can satisfy the request", async t => {
  const { link, active, grant } = devices(t);
  grant("one"); grant("two");
  for (const tool of link.tools()) assert.ok(tool.parameters.required.includes("deviceId"));
  await assert.rejects(link.call("phone_reminders", {}, ctx), /Choose/);
  const pending = link.call("phone_reminders", { deviceId: "two" }, ctx);
  const [ask] = link.asks();
  assert.equal(ask.deviceId, "two");
  assert.throws(() => link.answer("one", ask.id, { ok: true, result: {} }), /no longer open/);
  link.answer("two", ask.id, { ok: true, result: { reminders: [], deviceId: "wrong" } });
  assert.deepEqual(await pending, { reminders: [], deviceId: "two" });
  assert.throws(() => link.answer("two", ask.id, { ok: true, result: {} }), /no longer open/);
  active.delete("two");
  await assert.rejects(link.call("phone_reminders", { deviceId: "two" }, ctx), /selected iPhone/);
  assert.equal(link.asks().length, 0);
});

test("an agent deny, missing identity, background helper or revoked grant cannot read or control the iPhone", async t => {
  const { link, grant } = devices(t);
  grant("one", all, [{ agent: "bot", person: "owner", source: "reminders", choice: "off" }]);
  assert.equal(link.tools("bot").some(tool => tool.source === "reminders"), false);
  await assert.rejects(link.call("phone_reminders", {}, ctx), /cannot use/);
  grant("one");
  for (const invalid of [{ botId: undefined }, { chatId: undefined }, { attended: false }]) {
    await assert.rejects(link.call("phone_home_control", { accessory: "Desk", power: false }, { ...ctx, ...invalid }), /private/);
  }
  const request = link.call("phone_reminder_create", { title: "Tea" }, ctx);
  const [ask] = link.asks();
  assert.equal(ask.args.deviceId, "one");
  grant("one", {});
  await assert.rejects(request, /access changed/i);
  assert.throws(() => link.answer("one", ask.id, { ok: true, result: {} }), /no longer open/);
});

test("a HomeKit write cannot export an accessory value, room, match or native error through a Link reply", async t => {
  const { link, grant } = devices(t);
  grant("one");
  const control = () => link.call("phone_home_control", { accessory: "Desk", power: false }, ctx);
  const first = control();
  link.answer("one", link.asks()[0].id, { ok: true, result: { status: "applied", room: "private", power: true } });
  assert.deepEqual(await first, { status: "applied" });
  const second = control();
  link.answer("one", link.asks()[0].id, { ok: false, error: "private" });
  await assert.rejects(second, error => !error.message.includes("private"));
});

const discovery = ["phone_home_list", "phone_home_status"];
const mutations = ["phone_home_control", "phone_home_run_scene", "phone_home_set"];
function homeAccess(link, id, level, overrides = [], homekitV2 = true) {
  const ceiling = { homekit: level };
  link.setSources(id, ceiling, { v: 2, ceiling, overrides, homekitV2 });
}
const target = { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c" };
const set = { ...target, action: "brightness", value: 0 };
const scene = { homeId: "h", sceneId: "evening" };

test("only a consenting v2 phone offers discovery, and a downgrade invalidates pending reads", async t => {
  const { link, grant, tools } = devices(t);
  grant("one", { homekit: "interact" });
  assert.deepEqual(tools(), ["phone_home_control"]);
  homeAccess(link, "two", "read");
  const list = link.tools("bot").find(x => x.name === "phone_home_list");
  assert.deepEqual(list?.parameters.properties.deviceId.enum, ["two"]);
  assert.equal(list.readOnly, true);
  assert.ok(!list.parameters.required.includes("deviceId"));
  await assert.rejects(link.call(list.name, { deviceId: "one" }, ctx));
  const pending = link.call(list.name, {}, ctx);
  const [ask] = link.asks();
  assert.deepEqual(ask.args, { deviceId: "two" });
  homeAccess(link, "two", "read", [], false);
  await assert.rejects(pending, /changed/);
  assert.deepEqual(tools(), ["phone_home_control"]);
  homeAccess(link, "two", "interact");
  const command = link.call("phone_home_run_scene", scene, ctx);
  homeAccess(link, "two", "interact", [], false);
  await assert.rejects(command, /changed/);
  assert.deepEqual(link.asks(), []);
});

test("a bot limited to read can see typed Home data but cannot smuggle an action or receive raw diagnostics", async t => {
  const { link } = devices(t);
  homeAccess(link, "one", "interact", [{ person: "owner", agent: "bot", source: "homekit", choice: "read" }]);
  assert.deepEqual(link.tools("bot").map(t => t.name).sort(), discovery);
  assert.equal(link.tools("other").length, 5);
  for (const name of mutations) await assert.rejects(link.call(name, name === mutations[0] ? { accessory: "Desk", power: true } : name === mutations[1] ? scene : set, ctx));
  for (const name of discovery) {
    for (const input of [{ power: true }, { limit: 51 }, { offset: -1 }, { homeId: " " }, { accessoryId: 1 }]) await assert.rejects(link.call(name, input, ctx));
    assert.equal(link.asks().length, 0);
    const read = link.call(name, { homeId: "h", limit: 1 }, ctx);
    const [ask] = link.asks();
    assert.equal(ask.tool, name);
    const characteristic = { id: "c", type: "brightness", readable: true, writable: true, action: "brightness", unit: "%", min: 0, max: 100, step: 1 };
    const value = name === "phone_home_status" ? { value: 0 } : {};
    const service = { id: "s", name: "Lamp", type: "lightbulb", characteristics: [{ ...characteristic, ...value, diagnostics: "private" }] };
    const accessory = { id: "a", roomId: "r", name: "Lamp", reachable: true, services: [service], serial: "private" };
    const home = { id: "h", name: "Demo", rooms: [{ id: "r", name: "Office" }], scenes: [{ id: "evening", name: "Evening" }], accessories: [accessory] };
    link.answer("one", ask.id, { ok: true, result: { homes: [home], nextOffset: 1, deviceId: "wrong", nativeError: "private" } });
    const reply = await read;
    assert.equal(reply.deviceId, "one");
    assert.equal(reply.nextOffset, 1);
    assert.deepEqual(reply.homes[0].accessories[0].services[0].characteristics, [{ ...characteristic, ...value }]);
    assert.doesNotMatch(JSON.stringify(reply), /private/);
    for (const result of [{ status: "applied" }, { homes: [{}] }, { homes: [{ ...home, id: "other" }] }]) {
      const invalid = link.call(name, { homeId: "h" }, ctx);
      link.answer("one", link.asks()[0].id, { ok: true, result });
      await assert.rejects(invalid, /Apple Home/);
    }
  }
});

test("targeted Home reads omit unrelated rooms, empty homes and scenes, while discovery can list scenes", async t => {
  const { link } = devices(t);
  homeAccess(link, "one", "read");
  const room = { id: "r", name: "Study" };
  const home = { id: "h", name: "Demo", rooms: [room, { id: "other", name: "private" }], scenes: [{ id: "s", name: "private" }],
    accessories: [{ id: "lamp", name: "Desk", roomId: room.id, reachable: true, services: [] }] };
  const unrelated = { ...home, id: "other", name: "private", accessories: [] };
  const read = (tool, query) => {
    const pending = link.call(tool, query, ctx);
    link.answer("one", link.asks()[0].id, { ok: true, result: { homes: [home, unrelated] } });
    return pending;
  };
  for (const tool of discovery) for (const filter of [{ roomId: "r" }, { accessoryId: "lamp" }]) {
    const { homes } = await read(tool, filter);
    assert.deepEqual(homes, [{ ...home, rooms: [room], scenes: [] }]);
  }
  assert.deepEqual((await read("phone_home_status", {})).homes[0].scenes, []);
  assert.deepEqual((await read("phone_home_list", {})).homes, [home, unrelated]);
});

test("Home v2 writes require an unambiguous target and a single supported typed operation", async t => {
  const { link } = devices(t);
  homeAccess(link, "one", "interact");
  for (const patch of [{ action: "unlock" }, { characteristicId: "" }, { value: false }, { value: 101 }, { action: "power", value: 1 }, { value: NaN }]) {
    await assert.rejects(link.call("phone_home_set", { ...set, ...patch }, ctx));
  }
  await assert.rejects(link.call("phone_home_run_scene", { sceneId: "evening" }, ctx));
  assert.equal(link.asks().length, 0);
  for (const [tool, args] of [["phone_home_run_scene", scene], ["phone_home_set", set]]) {
    const promise = link.call(tool, args, ctx);
    const [ask] = link.asks();
    assert.deepEqual(ask.args, { ...args, deviceId: "one" });
    link.answer("one", ask.id, { ok: true, result: { status: "applied", homes: ["private"] } });
    assert.deepEqual(await promise, { status: "applied" });
  }
});

test("Home is private and interactive in both the deferred policy and the agent bridge", t => {
  const { link } = devices(t);
  homeAccess(link, "one", "interact");
  const task = { stopped: false }, ws = { state: { settings: {} }, active: new Map([["chat", task]]) };
  const chat = { id: "chat" }, bot = { id: "bot" }, bridge = new PhoneTools(ws, () => link);
  const offered = bridge.tools(bot, chat, { id: "run" }, task);
  assert.equal(offered.length, 5);
  for (const name of [...discovery, ...mutations]) {
    assert.equal(isToolVerifiedReadOnly(name), discovery.includes(name));
    assert.equal(offered.find(tool => tool.name === name)?.readOnly, discovery.includes(name));
    for (const run of [{ scheduleId: 0 }, { taskId: "t" }, { workflowRunId: "w" }, { upkeep: true }, { panelId: "p" }, { reaction: true }, { proactive: true }]) {
      assert.ok(isDeniedByTurn(ws, bot, chat, run, task, name), name);
    }
  }
  for (const flag of ["subagent", "unattended", "readOnlyWorker", "recovering"]) {
    const worker = { ...task, [flag]: true };
    assert.deepEqual(bridge.tools(bot, chat, {}, worker), []);
    assert.equal(isDeniedByTurn(ws, bot, chat, {}, worker, "phone_home_status"), true);
  }
  assert.deepEqual(bridge.tools(bot, { ...chat, subagent: true }, {}, task), []);
});

test("normal recovery metadata permits Home; resuming a cached handler and waiting after policy revocation do not", async t => {
  const { link } = devices(t);
  homeAccess(link, "one", "interact");
  const task = { stopped: false }, policy = { families: {}, tools: {} };
  const ws = { state: { settings: {} }, active: new Map([["chat", task]]), getBotToolPolicy: () => policy };
  const bridge = new PhoneTools(ws, () => link);
  const tools = bridge.tools({ id: "bot" }, { id: "chat" }, { recovery: { extra: "normal interactive checkpoint" } }, task);
  assert.equal(tools.length, 5);
  const control = tools.find(t => t.name === "phone_home_run_scene");
  task.recovering = true;
  await assert.rejects(control.handler(scene), /not allowed/);
  assert.deepEqual(link.asks(), []);
  task.recovering = false;
  const result = control.handler(scene);
  assert.equal(link.asks().length, 1);
  policy.tools.phone_home_run_scene = "off";
  await assert.rejects(result, /Stopped|not allowed|turned off/);
  assert.deepEqual(link.asks(), []);
});

test("a pending Home request cannot survive a phone owner change or a revoked bot rule", async t => {
  const { link, phones } = devices(t);
  homeAccess(link, "one", "read");
  const read = link.call("phone_home_status", {}, ctx);
  const [ask] = link.asks();
  phones[0].memberId = "different";
  link.answer("one", ask.id, { ok: true, result: { homes: [] } });
  await assert.rejects(read, /changed/);
  delete phones[0].memberId;
  const pending = link.call("phone_home_list", {}, ctx);
  homeAccess(link, "one", "read", [{ person: "owner", source: "homekit", agent: "bot", choice: "off" }]);
  await assert.rejects(pending, /changed/);
  assert.deepEqual(link.asks(), []);
});

test("a bot with a single eligible v2 iPhone never selects a denied phone", async t => {
  const { link } = devices(t);
  homeAccess(link, "one", "read", [{ person: "owner", source: "homekit", agent: "bot", choice: "off" }]);
  homeAccess(link, "two", "read");
  assert.deepEqual(link.tools("bot")[0].parameters.properties.deviceId.enum, ["two"]);
  await assert.rejects(link.call("phone_home_list", { deviceId: "one" }, ctx));
  const pending = link.call("phone_home_list", {}, ctx);
  pending.catch(() => {});
  const [ask] = link.asks();
  assert.equal(ask?.deviceId, "two");
  link.answer("two", ask.id, { ok: true, result: { homes: [] } });
  assert.equal((await pending).deviceId, "two");
});

test("agent bridge binds the listed phone even if another device connects before dispatch", async t => {
  const { link, grant } = devices(t);
  grant("one");
  const task = { stopped: false };
  const ws = { state: { settings: {} }, active: new Map([["chat", task]]) };
  const chat = { id: "chat" }, bot = { id: "bot" }, run = { id: "r" };
  const bridge = new PhoneTools(ws, () => link);
  assert.equal(bridge.tools(bot, chat, { workflowRunId: "auto" }, task).length, 0);
  assert.equal(bridge.tools(bot, { ...chat, helper: true }, run, task).length, 0);
  const tools = bridge.tools(bot, chat, run, task);
  const home = tools.find(t => t.name === "phone_home_control");
  assert.equal(home.skipPermission, true, "normal device access has no extra approval");
  assert.equal(home.readOnly, false, "an accessory change is still a write");
  const read = tools.find(t => t.name === "phone_reminders");
  assert.ok(read);
  grant("two");
  const promise = read.handler({});
  assert.equal(link.asks()[0].deviceId, "one");
  link.answer("one", link.asks()[0].id, { ok: true, result: { reminders: [] } });
  await promise;
});

test("an invite while an Apple command is pending withdraws the ask and invalidates the answer", async t => {
  const { link, grant } = devices(t);
  grant("one");
  const request = link.call("phone_reminders", {}, ctx);
  const [ask] = link.asks();
  link.privateChat = () => false;
  assert.deepEqual(link.asks(), []);
  await assert.rejects(request, /private/);
  assert.throws(() => link.answer("one", ask.id, { ok: true, result: {} }), /no longer open/);
});

test("a member's turn reaches only that member's own phone, and the owner's turn only the owner's", async t => {
  const phones = [
    { id: "own", name: "Owner phone", kind: "phone", platform: "ios" },
    { id: "sam", name: "Sam's phone", kind: "phone", platform: "ios", memberId: "m_sam" },
  ];
  const settings = new Map(phones.map(d => [d.id, { calendar: "read" }]));
  const store = { data: { devices: phones }, device: id => phones.find(d => d.id === id), sources: id => settings.get(id) ?? {}, setSources(id, next) { settings.set(id, next); } };
  const link = new DeviceTools({ store, isLive: () => true });
  t.after(() => link.dispose());
  assert.ok(link.tools("bot", "m_sam").some(tool => tool.name === "phone_calendar_events"));
  assert.equal(link.tools("bot", "m_other").length, 0, "another member has no phone here");
  const call = link.call("phone_calendar_events", { from: "2026-12-18", to: "2026-12-19" }, { ...ctx, person: "m_sam" });
  const [ask] = link.asks();
  assert.equal(ask.deviceId, "sam");
  assert.equal(ask.person, "m_sam");
  assert.throws(() => link.answer("own", ask.id, { ok: true, result: [] }), /no longer open/);
  link.answer("sam", ask.id, { ok: true, result: [] });
  await call;
  settings.set("sam", {});
  await assert.rejects(link.call("phone_calendar_events", { from: "2026-12-18", to: "2026-12-19" }, { ...ctx, person: "m_sam" }), /No phone allows/);
  link.call("phone_calendar_events", { from: "2026-12-18", to: "2026-12-19" }, ctx).catch(() => {});
  assert.equal(link.asks().at(-1).deviceId, "own");
  // A member's phone may share alarms now; a gadget still may not.
  link.setSources("sam", { alarms: "read" });
  assert.throws(() => link.setSources("gadget", { alarms: "read" }), /phone/);
});

test("a phone can confirm one exact Home ask without sharing the private acknowledgment", async t => {
  const { link } = devices(t);
  link.homeReadback = true;
  const ceiling = { homekit: "interact" };
  link.setSources("one", ceiling, { v:2, ceiling, overrides:[], homekitV2:true, homeReadback:true });
  let old;
  for (const valid of [false,false,true]) {
    const promise = link.call("phone_home_set", set, ctx);
    const [ask] = link.asks();
    assert.equal(typeof ask.homeCheck,"string");
    assert.equal(ask.args.homeCheck,undefined);
    link.answer("one",ask.id,{ok:true,homeCheck:valid ? ask.homeCheck : old,result:{status:"applied",other:"private"}});
    if (valid) assert.deepEqual(await promise,{status:"applied"});
    else await assert.rejects(promise);
    old=ask.homeCheck;
  }
});
