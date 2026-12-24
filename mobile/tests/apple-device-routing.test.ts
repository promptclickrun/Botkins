// Exercise the app entry points with stand-ins for iOS, the paired host and the router.
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";
import { create } from "zustand";
import type { DeviceLevel } from "../src/link/types";

const load = createRequire(__filename);
function replaceModule(path: string, exports: unknown) {
  const id = load.resolve(path);
  const replacement = new Module(id);
  replacement.exports = exports;
  replacement.loaded = true;
  load.cache[id] = replacement;
}

test("the chat shortcut switches computers, opens latest or new, and rejects stale selections", async () => {
  const state = {
    pairing: { serverId: "home" },
    pairings: [{ serverId: "home" }, { serverId: "work" }],
    unified: false, synced: true, link: "online",
    parts: { bots: [{ id: "archived", hidden: true }, { id: "primary" }, { id: "other" }], chats: [{ id: "latest-primary", botId: "primary", time: 1 }] },
  };
  const opened: string[] = [];
  const signal = new AbortController().signal;
  replaceModule("react-native", { AppState: { currentState: "active" } });
  replaceModule("../src/state/store", { useApp: { getState: () => state } });
  replaceModule("../src/state/prefs", { usePrefs: { getState: () => ({ unifiedHosts: false }) } });
  replaceModule("../src/state/link", {
    prepareShortcutPairings: async () => {}, wakeShortcutHost: () => {},
    switchComputer: async (id: string) => { state.pairing.serverId = id; },
    bindBotHost: (id: string) => ({ hostId: state.pairing.serverId, isAlive: () => true, createChat: async () => "new-" + id }),
  });
  replaceModule("../src/features/open/opening", {
    showChat: (chat: string) => opened.push(state.pairing.serverId + "/" + chat),
  });
  const { startOpenShortcut } = load("../src/features/shortcuts/open") as typeof import("../src/features/shortcuts/open");
  await startOpenShortcut(undefined, undefined, "latest", signal);
  await startOpenShortcut("work", "other", "new", signal, "work");
  await assert.rejects(startOpenShortcut("home", "other", "new", signal, "work"), /selected computer/);
  await assert.rejects(startOpenShortcut("removed", undefined, "new", signal), /pair/);
  await assert.rejects(startOpenShortcut("work", "archived", "latest", signal), /available bot/);
  assert.deepEqual(opened, ["home/latest-primary", "work/new-other"]);
});

test("Apple Music tools enforce the device grant and bound the results of a multi-type search", async () => {
  const prefs = create(() => ({ sources: { music: "off" as DeviceLevel } }));
  let revision = 0;
  const controls: string[] = [];
  replaceModule("../src/state/devicePrefs", { loadDevicePrefs: async () => {}, useDevicePrefs: prefs });
  replaceModule("../modules/botkins-music", { BotkinsMusic: {
    setGrant: (next: number) => { revision = next; },
    authorization: async () => "authorized",
    canPlayCatalog: async () => true,
    search: async () => ["song", "song", "album", "album"].map((type, index) => ({
      type, id: String(index), title: "T".repeat(500), source: "catalog",
    })),
    control: async (action: string, grant: number) => {
      assert.equal(grant, revision);
      controls.push(action);
      return { state: "paused" };
    },
  } });
  const { musicTools } = load("../src/device/music") as typeof import("../src/device/music");
  await assert.rejects(musicTools.phone_music_search({ query: "track" }), /off on this phone/);
  prefs.setState({ sources: { music: "read" } });
  const result = await musicTools.phone_music_search({ query: "track", types: ["song", "album"], limit: 2 });
  assert.deepEqual(result.results.map(item => item.id), ["0", "2"]);
  assert.ok(result.results.every(item => item.title && item.title.length <= 200));
  await assert.rejects(musicTools.phone_music_control({ action: "pause" }), /read only/);
  prefs.setState({ sources: { music: "interact" } });
  await musicTools.phone_music_control({ action: "pause" });
  const allowedRevision = revision;
  prefs.setState({ sources: { music: "off" } });
  assert.ok(revision > allowedRevision);
  await assert.rejects(musicTools.phone_music_control({ action: "pause" }), /off on this phone/);
  assert.deepEqual(controls, ["pause"]);
});

test("alarm retries use one native UUID for the same instant, with verified list, cancellation and events", async () => {
  type Alarm = import("../src/features/alarms/phoneAlarms").PhoneAlarm;
  const prefs = create(() => ({ sources: { alarms: "interact" as DeviceLevel } }));
  const pending = new Map<string, Alarm>();
  const scheduled: string[] = [];
  let authorization = "undetermined";
  let supported = true;
  let requests = 0;
  let changed: (() => void) | undefined;
  let ignoreCancel = false;
  let ignoreSchedule = false;
  const native = {
    supported: async () => supported,
    authorization: async () => authorization,
    requestAuthorization: async () => { requests++; return authorization = "granted"; },
    list: async () => [...pending.values()],
    schedule: async (id: string, title: string, at: number) => {
      scheduled.push(id);
      const alarm = { id, title, at };
      if (!ignoreSchedule) pending.set(id, alarm);
      changed?.();
      return alarm;
    },
    cancel: async (id: string) => { if (!ignoreCancel) pending.delete(id); changed?.(); },
    addListener(name: string, fn: () => void) {
      assert.equal(name, "onAlarmsChanged");
      changed = fn;
      return { remove: () => { changed = undefined; } };
    },
  };
  replaceModule("expo-modules-core", { requireOptionalNativeModule: (name: string) => name === "BotkinsAlarms" ? native : null });
  replaceModule("../src/state/devicePrefs", { loadDevicePrefs: async () => {}, useDevicePrefs: prefs });
  const alarms = load("../src/features/alarms/phoneAlarms") as typeof import("../src/features/alarms/phoneAlarms");
  const { alarmTools } = load("../src/device/alarms") as typeof import("../src/device/alarms");
  const args = { deviceId: "phone", title: " Wake up ", at: "2099-01-02T07:00:00-06:00" };
  const context = { deviceId: "phone", isCurrent: () => true };
  const createAlarm = (at = args.at) => alarmTools.phone_alarm_create({ ...args, at }, context);
  await assert.rejects(alarms.listPhoneAlarms(), /not set up|isn't set up/);
  assert.equal(requests, 0);
  assert.deepEqual(await alarms.alarmAccess(true), { state: "granted" });
  assert.equal(requests, 1);
  for (const at of ["2099-01-02", "2099-01-02T07:00", "2099-02-29T08:00Z", "2099-01-02T24:00Z", "2099-01-02T07:00+25:00", "2020-01-01T00:00Z"]) {
    await assert.rejects(createAlarm(at), /future|offset/);
  }
  let events = 0;
  const stop = alarms.subscribePhoneAlarms(() => events++);
  const alarm = await createAlarm();
  assert.match(alarm.id, /^[\da-f]{8}-[\da-f]{4}-8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  assert.deepEqual(alarm, { id: alarm.id, title: "Wake up", at: Date.parse(args.at) });
  assert.deepEqual(await createAlarm("2099-01-02T13:00Z"), alarm);
  assert.deepEqual(scheduled, [alarm.id]);
  assert.equal(events, 1);
  stop();
  assert.deepEqual(await alarmTools.phone_alarm_list({ deviceId: "phone" }, context), { alarms: [alarm] });
  ignoreCancel = true;
  await assert.rejects(alarms.cancelPhoneAlarm(alarm.id), /confirm/);
  ignoreCancel = false;
  assert.deepEqual(await alarmTools.phone_alarm_cancel({ deviceId: "phone", id: alarm.id }, context), { id: alarm.id, cancelled: true });
  assert.equal(events, 1);
  assert.deepEqual(await alarms.listPhoneAlarms(), []);
  await assert.rejects(alarms.cancelPhoneAlarm(alarm.id), /not found/);
  ignoreSchedule = true;
  await assert.rejects(createAlarm(), /confirm/);
  assert.deepEqual(scheduled, [alarm.id, alarm.id]);
  ignoreSchedule = false;
  const other = await alarmTools.phone_alarm_create({ ...args, deviceId: "second" }, { ...context, deviceId: "second" });
  assert.notEqual(other.id, alarm.id);
  prefs.setState({ sources: { alarms: "read" } });
  await assert.rejects(createAlarm(), /no longer allows/);
  await assert.rejects(alarmTools.phone_alarm_list({ deviceId: "different" }, context), /selected phone/);
  prefs.setState({ sources: { alarms: "interact" } });
  await assert.rejects(alarmTools.phone_alarm_create(args, { ...context, isCurrent: () => false }), /selected phone/);
  assert.equal(scheduled.length, 3);
  authorization = "denied";
  await assert.rejects(createAlarm(), /Settings/);
  supported = false;
  await assert.rejects(alarms.listPhoneAlarms(), /aren't available/);
  assert.equal(requests, 1);
});

test("only the live owner pairing can answer an alarm ask, even when the title looks like a different host's ID", async () => {
  const pairing = { serverId: "one", deviceId: "phone", member: false };
  const args = { title: "rh~two~alarm", deviceId: "phone", at: "2099-02-02T07:00Z" };
  const ask = { tool: "phone_alarm_create", id: "ask", at: Date.now(), args, deviceId: "phone" };
  const meta = { capabilities: ["device-v1", "phone-alarms-v1"] };
  const useApp = create(() => ({ pairing, parts: { meta, asks: [ask] }, link: "online", synced: true, unified: false, unifiedHosts: [] as { id: string; state: string }[], settingsHostId: "two" }));
  const secondary = { ...ask, id: "rh~two~second", deviceId: "other", args: { ...args, deviceId: "other", title: "rh~one~alarm" } };
  const pool = [{ pairing: { deviceId: "other", serverId: "two" }, parts: { meta, asks: [secondary] }, synced: true, link: "online" }];
  const sent: unknown[][] = [];
  const actions: string[] = [];
  let foreground: (state: string) => void;
  let grant = "granted";
  const prefs = create(() => ({ sources: { alarms: "read" } }));
  replaceModule("react-native", { AppState: { currentState: "active", addEventListener(_: string, fn: typeof foreground) { foreground = fn; } } });
  replaceModule("../src/state/aiChoice", { appChoice: async () => "allow", onWithdrawal: () => () => {} });
  replaceModule("../src/state/store", { useApp });
  replaceModule("../src/features/alarms/phoneAlarms", { alarmAccess: async () => ({ state: grant }) });
  replaceModule("../src/state/link", {
    pooledEntries: () => useApp.getState().unified ? pool : [],
    callHost: async (...args: unknown[]) => { sent.push(args); },
  });
  replaceModule("../src/state/devicePrefs", { loadDevicePrefs: async () => {}, recordActivity() {}, useDevicePrefs: prefs });
  replaceModule("../src/device/run", {
    async runDeviceTool(tool: string, input: unknown, context: import("../src/device/run").RunContext) {
      if (context.isCurrent?.()) actions.push(tool);
      return { ok: true, result: input };
    },
  });
  const device = load("../src/state/device") as typeof import("../src/state/device");
  assert.equal(await device.answerPendingAsks(), 1);
  assert.deepEqual(sent, [["one", "link.device.answer", "ask", { ok: true, result: args }]]);
  for (const id of ["member", "stale", "old"]) {
    useApp.setState({ pairing: { ...pairing, member: id === "member" }, synced: id !== "stale", parts: { meta: id === "old" ? { capabilities: ["device-v1"] } : meta, asks: [{ ...ask, id }] } });
    assert.equal(await device.answerPendingAsks(), 0);
  }
  assert.deepEqual(actions, [ask.tool]);
  assert.equal(sent.length, 1);
  useApp.setState({ unified: true, parts: { meta, asks: [secondary] } });
  assert.equal(await device.answerPendingAsks(), 1);
  assert.deepEqual(sent[1], ["two", "link.device.answer", "second", { ok: true, result: secondary.args }]);
  // The other computer becomes the main one: the asks already run have new ids, and don't run again.
  useApp.setState({ pairing: { serverId: "two", deviceId: "other", member: false }, parts: { meta, asks: [{ ...secondary, id: "second" }] } });
  assert.equal(await device.answerPendingAsks(), 0);
  assert.equal(actions.length, 2);
  useApp.setState({ pairing, parts: { meta, asks: [secondary] } });
  device.startDeviceAnswers();
  await new Promise(setImmediate);
  assert.deepEqual(sent[2], ["two", "link.device.sources", { alarms: "read" }]);
  // The primary stays online and the merged ask array survives the secondary reconnect.
  const retry = { ...secondary, id: "rh~two~reconnected" };
  const host = pool[0]!;
  host.link = "offline";
  host.synced = false;
  host.parts.asks = [retry];
  useApp.setState({ unifiedHosts: [{ id: "two", state: "offline" }], parts: { meta, asks: [retry] } });
  host.link = "online";
  const online = () => useApp.setState({ unifiedHosts: [{ id: "two", state: "online" }] });
  online();
  await new Promise(setImmediate);
  assert.equal(sent.length, 3);
  host.synced = true;
  online();
  await new Promise(setImmediate);
  online();
  await new Promise(setImmediate);
  assert.equal(sent.length, 5);
  assert.deepEqual(sent.slice(3).find(row => row[1] === "link.device.answer"), ["two", "link.device.answer", "reconnected", { ok: true, result: secondary.args }]);
  assert.deepEqual(sent.slice(3).find(row => row[1] === "link.device.sources"), ["two", "link.device.sources", { alarms: "read" }]);
  grant = "denied";
  foreground!("active");
  await new Promise(setImmediate);
  assert.deepEqual(sent[5], ["two", "link.device.sources", {}]);
});

test("a Watch audio endpoint plays the first reply and accepts microphone frames only from its own session", async () => {
  const sent: string[] = [];
  const frames: string[] = [];
  const handlers = new Map<string, (event: unknown) => void>();
  replaceModule("../modules/botkins-watch", { WatchCompanion: {
    addListener(name: string, handler: (event: unknown) => void) {
      handlers.set(name, handler);
      return { remove: () => handlers.delete(name) };
    },
    voiceStarted: async () => {},
    voiceEnded: async () => {},
    play: (session: string, pcm: string) => sent.push(session + "/" + pcm),
    flush: (session: string) => sent.push(session + "/flush"),
  } });
  const { WatchAudioEndpoint } = load("../src/features/watch/audio") as typeof import("../src/features/watch/audio");
  const endpoint = new WatchAudioEndpoint("current");
  endpoint.addListener("frame", event => frames.push(event.data));
  await endpoint.start({ inputRate: 16000, outputRate: 24000 });
  endpoint.play("response");
  endpoint.flush();
  handlers.get("frame")?.({ sessionId: "old", data: "stale", level: 1 });
  handlers.get("frame")?.({ sessionId: "current", data: "speech", level: 1 });
  await endpoint.stop();
  endpoint.play("late");
  assert.deepEqual(sent, ["current/response", "current/flush"]);
  assert.deepEqual(frames, ["speech"]);
  assert.equal(handlers.size, 0);
});
