import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";
import { act, createElement } from "react";
import { mount, phoneModule } from "./render-phone";

const load = createRequire(__filename);
function standIn(path: string, exports: unknown) {
  const id = load.resolve(path);
  const replacement = new Module(id);
  replacement.exports = exports;
  replacement.loaded = true;
  load.cache[id] = replacement;
}

const relay = `relay!${"a".repeat(43)}@relay.botkins.app`;
const fields = { v: "1", s: "demo-host", k: "A".repeat(43), c: "ABCDEFGHJKLM", h: relay, n: "Hosted" };
const url = (changes = {}) => "botkins://pair?" + new URLSearchParams({ ...fields, ...changes });
const allocation = { workspaceId: "allocated", endToken: "private" };
const start = "https://demo.botkins.app/v1/start";
const end = "https://demo.botkins.app/v1/end";
const code = "OIL2-3456 abcd";
const normalized = "01123456ABCD";
const warning = "This demo runs on a hosted computer. Messages you send go to OpenRouter and its AI provider. Use sample information only.";
const agree = "Agree and start demo";

test("Welcome keeps its four choices and offers demo entry separately", async () => {
  const pushed: string[] = [];
  const { default: Welcome } = phoneModule("../src/features/pair/Welcome", {
    "react-native": { View: "View", ScrollView: "Scroll", StyleSheet: { hairlineWidth: 1 } },
    "@/ui/useShape": { useShape: () => ({ pose: "flat", fold: null, viewport: { width: 375, height: 812, insets: { top: 40, bottom: 30, left: 0, right: 0 } } }) },
    "react-native-reanimated": { View: "View", FadeIn: { duration() {} }, FadeInDown: { delay: () => ({ duration() {} }) } },
    "expo-image": { Image: "Image" }, "../../../assets/images/wordmark.png": 1, "../../../assets/images/wordmark-dark.png": 2,
    "expo-router": { router: { push: (path: string) => pushed.push(path) } },
    "lucide-react-native": { Plus: "Plus", QrCode: "QrCode", Users: "Users", UserRound: "UserRound" },
    "@/state/profile": { useProfile: () => null },
    "@/ui": { BotAvatar: "BotAvatar", T: "Text", Tap: "Tap", space: { xs: 4, md: 12, lg: 16, xl: 20 }, useTheme: () => ({ colors: {} }) },
    "@/features/face/tokens": { useFaceRoles: () => ({}), useFaceType: () => ({ title: {}, label: {} }) },
  });
  const view = await mount(createElement(Welcome));
  const taps = view.root.root.findAllByType("Tap");
  assert.equal(taps.length, 5);
  // The six Face characters stand where the painting was, and hold still.
  const faces = view.root.root.findAllByType("BotAvatar");
  assert.deepEqual(faces.map((face) => face.props.look.head), ["wisp", "dune", "ripple", "orbit", "mallow", "clover"]);
  assert.ok(faces.every((face) => face.props.still));
  assert.equal(taps[4].props.accessibilityRole, "link");
  assert.equal(taps[4].findByType("Text").props.children, "Try a demo with a code");
  assert.equal(taps[4].findByType("Text").props.center, true);
  for (const tap of taps) tap.props.onPress();
  assert.deepEqual(pushed, ["/pair/scan", "/join", "/setup", "/profile", "/demo"]);
  await view.unmount();
});

test("manual and native entry share consent; navigation, invalid input and cancellation never start a demo", async () => {
  const { redirectSystemPath } = load("../src/app/+native-intent");
  const requests: string[] = [];
  const profile = { loaded: true, session: null as object | null, attempt: null, busy: false };
  const useProfile = Object.assign((select: Function) => select(profile), { getState: () => profile });
  let params = {};
  let closed = 0;
  const navigation = { isFocused: () => true, addListener: () => () => {} };
  const { default: Demo } = phoneModule("../src/features/pair/Demo", {
    "expo-router": { useLocalSearchParams: () => params, useNavigation: () => navigation,
      router: { canGoBack: () => false, replace: () => { closed++; } } },
    "@/state/profile": { useProfile },
    "@/state/link": { startHostedDemo: async (value: string) => { requests.push(value); } },
    "@/ui": { Sheet: "Sheet", T: "Text", Button: "Button", Field: "Field", Loading: "Loading" },
  });
  const screen = () => mount(createElement(Demo));
  let view = await screen();
  const field = () => view.root.root.findByType("Field");
  const tap = (title: string) => view.root.root.findByProps({ title }).props.onPress();
  const consent = () => {
    assert.equal(view.root.root.findByType("Sheet").props.title, "Try Botkins");
    assert.ok(view.root.root.findByProps({ children: warning }));
    assert.deepEqual(view.root.root.findAllByType("Button").map(b => b.props.title), [agree, "Cancel"]);
  };
  for (const bad of ["123", "12345678901U", "1234567890!A", "1234567890123"]) {
    await act(() => field().props.onChangeText(bad));
    await act(() => field().props.onSubmitEditing());
    assert.ok(field().props.error);
  }
  await act(() => field().props.onChangeText(code));
  await act(() => tap("Continue"));
  consent();
  const stale = view.root.root.findByProps({ title: agree }).props.onPress;
  await act(() => tap("Cancel"));
  await act(() => stale());
  assert.equal(closed, 1);
  await view.unmount();
  assert.equal(redirectSystemPath({ path: "botkins://join?c=test", initial: true }), "botkins://join?c=test");
  for (const query of ["c=123", "c=%ZZ", `c=${normalized}&h=other`, `c=${normalized}&c=${normalized}`, `c=${normalized}#x`]) {
    const route = redirectSystemPath({ path: "botkins://demo?" + query, initial: false });
    assert.doesNotMatch(route, /[?&]c=/);
    params = Object.fromEntries(new URL(route, "https://example.invalid").searchParams);
    view = await screen();
    assert.ok(field().props.error);
    await view.unmount();
  }
  const route = redirectSystemPath({ path: "botkins://demo?c=" + encodeURIComponent(code), initial: true });
  assert.match(route, /^\/demo\?request=\d+$/);
  params = Object.fromEntries(new URL(route, "https://example.invalid").searchParams);
  view = await screen();
  consent();
  assert.deepEqual(requests, []);
  await act(async () => { tap(agree); tap(agree); });
  assert.deepEqual(requests, [normalized]);
  await view.unmount();
  view = await screen();
  assert.ok(field().props.error, "a consumed intent cannot be replayed");
  await view.unmount();
  profile.session = { profileId: "personal" };
  params = {};
  view = await screen();
  assert.deepEqual(view.root.root.findAllByType("Button").map(b => b.props.title), ["Cancel"]);
  await view.unmount();
});

// Exercise the real phone pairing, persistence, routing and device-answer paths without a VM.
function phone() {
  const saved = new Map([["botkins.person.v1", "Personal name"]]);
  const calls: { url: string; body: object }[] = [];
  const devices: object[] = [];
  const transports: string[] = [];
  const personal: string[] = [];
  const listeners: ((state: string) => void)[] = [];
  const app = { currentState: "active", addEventListener(_: string, callback: (state: string) => void) { listeners.push(callback); return { remove() {} }; } };
  const config = {
    response: { ...allocation, pairingUrl: url() } as unknown,
    startStatus: 200, status: 204, failSave: false, failPair: false,
    onSave() {}, beforePair: Promise.resolve(), beforeStart: Promise.resolve(),
  };
  const transport = async (path: string, init: RequestInit) => {
    if (path.startsWith("http://")) { transports.push(path); return new Response(); }
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(new Headers(init.headers).get("content-type"), "application/json");
    calls.push({ url: path, body: JSON.parse(String(init.body)) });
    if (path === end) return new Response(null, { status: config.status });
    await config.beforeStart;
    return Response.json(config.response, { status: config.startStatus });
  };
  standIn("react-native", { AppState: app, Platform: { OS: "ios" } });
  standIn("expo-network", { addNetworkStateListener() {} });
  standIn("expo-crypto", {});
  standIn("expo-device", { modelName: "Personal device" });
  standIn("expo/fetch", { fetch: transport });
  standIn("../modules/botkins-cipher", { nativeCipher: null });
  standIn("../src/state/nearby", { findNearby: () => personal.push("nearby") });
  standIn("../src/state/presence", { newPresenceKey: () => personal.push("presence"), removePresenceKey() {} });
  standIn("../src/state/bootCache", { readBootCache: () => null, writeBootCache: () => personal.push("cache") });
  standIn("../src/state/chatPrefs", { useChatPrefs: { subscribe() {}, getState: () => ({ textStreaming: false }) }, textMode: () => "whole" });
  standIn("../src/state/prefs", { usePrefs: { getState: () => ({ primaryHost: null }) }, loadPrefs: async () => {} });
  standIn("../src/state/keep", {
    readKept: async (key: string) => saved.get(key) ?? null,
    keep: async (key: string, value: string) => {
      if (config.failSave) throw new Error("keychain unavailable");
      saved.set(key, value);
      config.onSave();
    },
    forget: async (key: string) => { saved.delete(key); },
  });
  standIn("../src/device/run", { runDeviceTool: async () => { personal.push("device"); return { ok: true }; } });
  standIn("../src/features/alarms/phoneAlarms", { alarmAccess: async () => { personal.push("alarms"); return { state: "granted" }; } });
  standIn("../src/state/devicePrefs", { useDevicePrefs: { getState: () => ({ sources: { location: "read" } }), subscribe() {} }, loadDevicePrefs: async () => {} });
  standIn("../src/link/relay", { ...load("../src/link/relay"), relayFetch: () => Object.assign(transport, { check() {}, rest() {} }) });
  let session: import("../src/link/client").LinkOptions;
  const pairing = { serverId: fields.s, serverKey: fields.k, deviceId: "guest", secretKey: "B".repeat(43), name: "Computer", hosts: [relay, "lan:123"] };
  standIn("../src/link/client", {
    ...load("../src/link/client"),
    pair: async (_: unknown, target: object, device: object) => {
      devices.push(device);
      assert.deepEqual(target.hosts, [relay]);
      assert.equal(target.serverKey, fields.k);
      assert.equal(target.code, fields.c);
      await config.beforePair;
      if (config.failPair) throw new Error("private");
      return pairing;
    },
    LinkClient: class {
      constructor(_: unknown, options: typeof session) { session = options; }
      call(method: string) { personal.push(method); return Promise.resolve(); }
      watch() {} watchReasoning() {} start() {} stop() {} wake() {} rest() {}
    },
  });
  for (const path of ["link", "store", "device", "profile"]) delete load.cache[load.resolve("../src/state/" + path)];
  const link = load("../src/state/link") as typeof import("../src/state/link");
  const { useApp } = load("../src/state/store") as typeof import("../src/state/store");
  const profile = load("../src/state/profile") as typeof import("../src/state/profile");
  return { link, useApp, profile, calls, devices, saved, transports, personal, pairing, config, session: () => session,
    async boot() { await link.boot(); await profile.loadProfile(); },
    start: (current = () => true) => link.startHostedDemo(normalized, current),
    foreground() { for (const listener of listeners) listener("active"); },
  };
}

test("invalid codes and temporary service failures get distinct safe messages", async () => {
  const p = phone();
  await p.boot();
  for (const status of [403, 429, 503]) {
    p.config.startStatus = status;
    p.config.response = { error: "secret detail" };
    await assert.rejects(p.start(), error => {
      assert.match(error.message, status === 403 ? /code.*valid/ : /busy/);
      assert.doesNotMatch(error.message, /secret detail/);
      return true;
    });
  }
  assert.deepEqual(p.calls.map(c => c.url), [start, start, start]);
});

test("a demo rejects malformed responses and rolls back usable allocations, including mixed host lists", async () => {
  const p = phone();
  await p.boot();
  for (const response of [null, {}, { ...allocation, pairingUrl: url(), workspaceId: 123 }, { ...allocation, pairingUrl: url(), endToken: " " }]) {
    p.config.response = response;
    await assert.rejects(p.start());
    assert.deepEqual(p.calls.splice(0), [{ url: start, body: { code: normalized } }]);
  }
  for (const pairingUrl of [null, "https://example.invalid/", url({ k: "" }), url({ s: "" }), url({ v: "2" }), url({ c: "" }),
    url({ h: "localhost:123" }), url({ h: relay + ",bad/host!" }), url({ h: relay + ",192.168.1.1:1234" }),
    url({ h: relay + ".other" }), url({ h: relay + ":123" }), url({ h: relay + "," + relay }), url() + "&h=" + relay, url() + "#trailing"]) {
    p.config.response = { ...allocation, pairingUrl };
    await assert.rejects(p.start());
    assert.deepEqual(p.calls.splice(0), [{ url: start, body: { code: normalized } }, { url: end, body: allocation }]);
  }
  assert.equal(p.devices.length, 0);
  assert.equal(p.useApp.getState().pairing, null);
});

test("concurrent consent, losing focus during exchange or save, and pairing failures never activate a late guest", async () => {
  const p = phone();
  await p.boot();
  let current = true;
  const pending = Promise.withResolvers<void>();
  p.config.beforeStart = pending.promise;
  const job = p.start(() => current);
  await assert.rejects(p.start());
  current = false;
  pending.resolve();
  await assert.rejects(job);
  assert.equal(p.devices.length, 0);
  for (const failure of ["pair", "save", "stale"]) {
    current = true;
    p.config.failPair = failure === "pair";
    p.config.failSave = failure === "save";
    p.config.onSave = () => { current = false; };
    await assert.rejects(p.start(() => current), error => !String(error).includes("private"));
    assert.equal(p.useApp.getState().pairing, null);
    assert.deepEqual([...p.saved.keys()], ["botkins.person.v1"]);
  }
  assert.deepEqual(p.calls.map(call => call.url), [start, end, start, end, start, end, start, end]);
  const personal = { ...p.pairing, deviceId: "mine" };
  p.useApp.setState({ pairing: personal, pairings: [personal] });
  await assert.rejects(p.start());
  assert.equal(p.useApp.getState().pairing, personal);
  assert.equal(p.calls.length, 8);
});

test("a restored personal pairing always wins, including when the demo names the same server", async () => {
  const p = phone();
  const personal = { ...p.pairing, deviceId: "mine" };
  p.saved.set("botkins.computers.v1", JSON.stringify({ ids: [fields.s], current: fields.s }));
  p.saved.set("botkins.computer." + fields.s, JSON.stringify(personal));
  p.saved.set("botkins.hosted-demo.v1", JSON.stringify({ ...allocation, pairing: { ...p.pairing, hosts: [relay] }, lastUsedAt: Date.now() }));
  const before = new Map(p.saved);
  await p.boot();
  await assert.rejects(p.start());
  assert.deepEqual(p.useApp.getState().pairing, personal);
  assert.equal(p.useApp.getState().hostedDemo, false);
  assert.deepEqual(p.saved, before);
  assert.deepEqual(p.calls, []);
});

test("only a demo pairing resumes, stays relay-only, rejects phone tools, and ends after confirmation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = phone();
  await first.boot();
  await first.start();
  assert.deepEqual(first.devices, [{ name: "Demo phone", person: "Demo guest", platform: "ios" }]);
  const record = [...first.saved.entries()].find(([key]) => key !== "botkins.person.v1")!;
  assert.ok(record);
  assert.equal(first.saved.size, 2);
  assert.doesNotMatch(record[1], /01123456ABCD|ABCDEFGHJKLM|Personal|lan:123/);
  assert.doesNotMatch(JSON.stringify(first.useApp.getState()), /private/);
  const p = phone();
  p.saved.set(...record);
  await p.boot();
  const state = p.useApp.getState();
  assert.ok(state.hostedDemo);
  assert.deepEqual(state.pairing?.hosts, [relay]);
  assert.equal(state.pairings.length, 0);
  const session = p.session();
  session.onHosts?.(["lan:123"]);
  session.onUnreachable?.();
  await assert.rejects(session.fetch("http://lan:123/botkins/v1/hello"));
  await assert.rejects(session.fetch("http://" + relay + ".other/botkins/v1/session"));
  await assert.rejects(session.fetch("http://" + relay + "/botkins/v1/other"));
  await session.fetch("http://" + relay + "/botkins/v1/hello");
  assert.deepEqual(p.transports, ["http://" + relay + "/botkins/v1/hello"]);
  const device = load("../src/state/device");
  device.startDeviceAnswers();
  session.onState("online");
  p.useApp.setState({ parts: { meta: { capabilities: ["device-v1"] }, asks: [{ id: "a", tool: "location", deviceId: "guest", at: Date.now() }] } });
  assert.equal(await device.answerPendingAsks(), 0);
  await assert.rejects(p.link.callHost(fields.s, "link.device.geofence", {}));
  await assert.rejects(p.link.api["link.device.sources"]({ location: "read" }));
  assert.deepEqual(p.personal, []);
  p.config.status = 503;
  await assert.rejects(p.link.endHostedDemo(state.pairing));
  assert.ok(p.saved.has(record[0]));
  assert.equal(p.useApp.getState().pairing, state.pairing);
  assert.deepEqual(p.calls.splice(0), [{ url: end, body: allocation }]);
  p.config.status = 204;
  let actions: { text: string; onPress?(): void }[] = [];
  const { DemoBanner } = phoneModule("../src/features/pair/DemoBanner", {
    "react-native": { View: "View", Alert: { alert: (_: string, __: string, buttons: typeof actions) => { actions = buttons; } } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 44, left: 0, right: 0 }) },
    "@/state/store": { useApp: p.useApp }, "@/state/link": p.link,
    "@/ui": { T: "Text", Tap: "Tap", space: {}, useTheme: () => ({ colors: {} }) },
  });
  const view = await mount(createElement(DemoBanner));
  view.root.root.findByType("Tap").props.onPress();
  assert.deepEqual(actions.map(a => a.text), ["Cancel", "End demo"]);
  assert.deepEqual(p.calls, []);
  await act(async () => { await actions[1].onPress?.(); });
  assert.deepEqual(p.calls, [{ url: end, body: allocation }]);
  assert.equal(p.useApp.getState().pairing, null);
  assert.deepEqual([...p.saved.keys()], ["botkins.person.v1"]);
  await view.unmount();
});

test("an offline blip does not end a demo; revocation and 48 idle hours do, without clearing personal data", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const p = phone();
  await p.boot();
  await p.start();
  const old = p.session();
  old.onState("offline");
  assert.ok(p.useApp.getState().hostedDemo);
  old.onState("revoked");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.useApp.getState().pairing, null);
  await p.start();
  old.onState("revoked");
  p.session().onState("online");
  const day = 86400000;
  t.mock.timers.tick(day);
  p.link.noteDemoActivity();
  t.mock.timers.tick(day);
  p.foreground();
  assert.ok(p.useApp.getState().hostedDemo);
  t.mock.timers.tick(day);
  p.foreground();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.useApp.getState().pairing, null);
  assert.deepEqual([...p.saved.keys()], ["botkins.person.v1"]);
});

test("a personal notification answer still waiting for sync cannot be delivered to a newly opened demo", async () => {
  const sync = Promise.withResolvers<boolean>();
  const state = { hostedDemo: false, pairings: [], pairing: null };
  const sent: string[] = [];
  const answers = phoneModule("../src/state/answers", {
    "../../modules/botkins-activity": { Activities: {
      takeAnswers: async () => [{ id: "queued" }], answered: async () => sent.push("removed"),
    } },
    "./answerCall": { answerCall: () => ({ method: "respond", requestId: "id", answer: "personal" }) },
    "./store": { useApp: { getState: () => state } },
    "./link": { holdBackgroundLink: () => () => {}, restIfAway() {}, freshSync: () => sync.promise,
      api: { respond: async () => sent.push("delivered") } },
  });
  await answers.sendAnswers();
  state.hostedDemo = true;
  sync.resolve(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, []);
});
