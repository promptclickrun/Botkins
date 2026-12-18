import assert from "node:assert/strict";
import test from "node:test";
import { DeviceTools } from "../desktop/link/device.mjs";
import { PhoneTools } from "../desktop/phonetools.mjs";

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

test("HomeKit cannot export an accessory value, room, match or native error through a Link reply", async t => {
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
