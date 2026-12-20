import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el, StrictMode } from "react";
import { mount, phoneModule } from "./render-phone";
import * as pairing from "../src/link/pairing";
import * as layout from "../src/ui/duoLayout";

const noop = () => {};
const views = (props: Record<string, unknown> = {}) => new Proxy(props, { get: (obj, key: string) => obj[key] ?? key });
const host = (id: string) => ({ id, name: id, capabilities: ["device-pairing-v1"] });
const code = (name: string) => ({ name, code: "ABCDEFGH1234", addresses: [], url: `test:${name}`, expiresAt: Date.now() + 60000 });

function harness() {
  const events: string[] = [];
  const size = { width: 466, height: 678 };
  const camera = { granted: true, canAskAgain: true };
  const app = { active: true };
  const nearby = { computers: [] as { id: string; name: string; host: string }[] };
  const refresh = async () => { events.push("refresh"); };
  const pending = Promise.withResolvers<{ name: string }>();
  const saved = Promise.withResolvers<string>();
  const imports: Record<string, unknown> = {
    "react-native": views({ Linking: { openSettings: async () => { events.push("settings"); } }, useWindowDimensions: () => ({ ...size }) }),
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ left: 0, right: 84, top: 0, bottom: 21 }) },
    "react-native-gesture-handler": views({ usePanGesture: noop }),
    "react-native-reanimated": { __esModule: true, default: views(), useSharedValue: () => ({ value: 0 }), useAnimatedStyle: noop, useReducedMotion: noop },
    "react-native-worklets": {}, "lucide-react-native": views(), "expo-clipboard": {},
    "expo-camera": { CameraView: "CameraView", useCameraPermissions: () => [camera, async () => { events.push("request"); }, refresh] },
    "expo-router": { useLocalSearchParams: () => ({}), router: { push: (path: string) => events.push(path), replace: (path: string) => events.push(path), canGoBack: () => true, back: () => events.push("back"), dismissTo: () => events.push("join") } },
    "@/ui": views({ useTheme: () => ({ colors: {} }), brand: {}, radius: {}, space: { sm: 8, md: 12, lg: 16, xl: 20 }, haptic: { tap: noop, success: noop, warn: noop } }),
    "@/ui/duoLayout": layout, "@/ui/useShape": { useShape: () => ({ duo: true, margins: {}, viewport: { ...size, insets: { left: 0, right: 84, top: 0, bottom: 21 } } }) },
    "@/ui/SwipeAway": { SwipeAway: ({ children }: { children: unknown }) => children },
    "@/link/client": { LinkError: Error }, "@/link/pairing": pairing, "@/link/relay": { isRelayHost: () => false },
    "@/state/useAppActive": { useAppActive: () => app.active }, "@/state/store": { showToast: () => events.push("toast") },
    "@/state/prefs": { startPath: noop, usePrefs: { getState: noop } }, "@/state/profile": { useProfile: { getState: () => ({}) } },
    "@/state/keep": { readKept: () => saved.promise, keep: async () => { events.push("save"); } },
    "@/state/nearby": { get canLookNearby() { return nearby.computers.length > 0; }, useNearby: () => ({ ...nearby }) },
    "@/state/link": { pairWith: () => { events.push("pair"); return pending.promise; } },
    "@/state/firstRun": { afterConnection: () => events.push("home") },
  };
  const load = (file: string) => phoneModule(`../src/features/pair/${file}`, imports);
  imports["./askName"] = load("askName.ts");
  imports["./usePairing"] = load("usePairing.ts");
  const sheet = (callHost: (id: string, method: string) => Promise<unknown>) => {
    const { PairDeviceSheet } = phoneModule("../src/features/settings/PairDeviceSheet.tsx", { ...imports, "@/state/link": { callHost } });
    return (ids: string[], initialHostId?: string) => el(StrictMode, {}, el(PairDeviceSheet, { visible: !!ids.length, hosts: ids.map(host), initialHostId, onClose: () => events.push("close") }));
  };
  return { events, size, app, nearby, camera, saved, pending, sheet, screen: (name: string) => load(name + ".tsx").default };
}

test("rotation preserves expanded help and one scan owns the name sheet through navigation", async t => {
  const { screen, events, size, pending, saved } = harness();
  const Scan = screen("Scan");
  const scan = await mount(el(Scan));
  t.after(scan.unmount);
  const help = () => scan.root.root.findByProps({ accessibilityLabel: "Where is the QR code?" });
  const camera = () => scan.root.root.findByType("CameraView").props;
  assert.equal(camera().style.width, 382);
  await act(async () => help().props.onPress());
  Object.assign(size, { width: 678, height: 466 });
  await act(async () => scan.root.update(el(Scan, { rotated: true })));
  assert.equal(help().props.accessibilityState.expanded, true);
  assert.ok(camera().style.width < 382);
  const read = camera().onBarcodeScanned;
  const key = "K".repeat(43);
  await act(async () => {
    for (const h of ["a", "a", "b"]) read({ data: `botkins://pair?h=${h}&k=${key}&c=ABCDEFGH` });
    read({ data: `botkins://join?c=1234567890&k=${key}` });
  });
  assert.deepEqual(events, ["/pair/name"]);
  const Name = screen("NameStep");
  const name = await mount(el(StrictMode, {}, el(Name)));
  t.after(name.unmount);
  const field = () => name.root.root.findByProps({ label: "Your name" });
  await act(async () => { field().props.onChangeText("Jo"); field().props.onChangeText(""); saved.resolve("Previous"); });
  assert.equal(field().props.value, "");
  await act(async () => field().props.onChangeText("Sam"));
  await act(async () => name.root.update(el(StrictMode, {}, el(Name, { rotated: true }))));
  assert.equal(field().props.value, "Sam");
  await act(async () => { field().props.onSubmitEditing(); name.root.root.findByProps({ title: "Continue" }).props.onPress(); });
  await act(async () => pending.resolve({ name: "a" }));
  assert.deepEqual(events, ["/pair/name", "save", "back", "pair", "toast", "home"]);
});

test("manual drafts survive rotation, close discards late success", async t => {
  const { screen, events, pending } = harness();
  const Manual = screen("Manual");
  const { root, unmount } = await mount(el(Manual));
  t.after(unmount);
  const field = (label: string) => root.root.findByProps({ label }).props;
  await act(async () => { field("Address").onChangeText("host"); field("Code").onChangeText("ABCDEFGH"); });
  await act(async () => root.update(el(Manual, { rotated: true })));
  assert.equal(field("Code").value, "ABCD-EFGH");
  await act(async () => { field("Code").onSubmitEditing(); root.root.findByProps({ title: "Pair" }).props.onPress(); });
  const name = await mount(el(screen("NameStep")));
  t.after(name.unmount);
  await act(async () => name.root.root.findByProps({ label: "Your name" }).props.onChangeText("Jo"));
  await act(async () => name.root.root.findByProps({ title: "Continue" }).props.onPress());
  await act(async () => { root.root.findByProps({ title: "Enter code" }).props.onClose(); pending.resolve({ name: "host" }); });
  assert.deepEqual(events, ["/pair/name", "save", "back", "pair", "back"]);
});

test("camera permission taps and manual fallback are single flight", async t => {
  const { screen, events, camera } = harness();
  camera.granted = false;
  const { root, unmount } = await mount(el(screen("Scan")));
  t.after(unmount);
  const request = root.root.findByProps({ action: "Continue" }).props.onAction;
  const manual = root.root.findByProps({ title: "Enter a code instead" }).props.onPress;
  await act(async () => { request(); request(); manual(); manual(); });
  assert.deepEqual(events, ["request", "/pair/manual"]);
});

test("rotation does not request permission again; returning from Settings refreshes once", async t => {
  const { screen, events, app, camera, size } = harness();
  camera.granted = false;
  camera.canAskAgain = false;
  const Scan = screen("Scan");
  const { root, unmount } = await mount(el(Scan));
  t.after(unmount);
  await act(async () => root.root.findByProps({ action: "Open Settings" }).props.onAction());
  Object.assign(size, { width: 678, height: 466 });
  await act(async () => root.update(el(Scan, { rotated: true })));
  assert.deepEqual(events, ["settings"]);
  for (const active of [false, true]) {
    app.active = active;
    await act(async () => root.update(el(Scan, { active })));
  }
  assert.deepEqual(events, ["settings", "refresh"]);
});

test("manual entry does not send a draft to a replacement computer with the same name", async t => {
  const { screen, events, nearby } = harness();
  const a = { id: "a", name: "Mac", host: "mac.local" };
  nearby.computers = [a, { id: "b", name: "PC", host: "pc.local" }];
  const Manual = screen("Manual");
  const { root, unmount } = await mount(el(Manual));
  t.after(unmount);
  await act(async () => {
    root.root.findByProps({ title: "Mac" }).props.onPress();
    root.root.findByProps({ label: "Code" }).props.onChangeText("ABCDEFGH");
  });
  nearby.computers = [{ ...a, id: "other" }];
  await act(async () => root.update(el(Manual, { rotated: true })));
  await act(async () => root.root.findByProps({ label: "Code" }).props.onSubmitEditing());
  assert.deepEqual(events, []);
  assert.equal(root.root.findByProps({ title: "Pair" }).props.disabled, true);
});

test("cancelling a name sends nothing; retiring the old sheet cannot answer the next scan", async t => {
  const { screen, events } = harness();
  const scan = await mount(el(screen("Scan")));
  t.after(scan.unmount);
  const read = (h: string) => scan.root.root.findByType("CameraView").props.onBarcodeScanned({ data: `botkins://pair?h=${h}&k=${"K".repeat(43)}&c=ABCDEFGH` });
  await act(async () => read("a"));
  const Name = screen("NameStep");
  const first = await mount(el(Name));
  await act(async () => first.root.root.findByType("Sheet").props.onClose());
  await act(async () => read("b"));
  const second = await mount(el(Name));
  t.after(second.unmount);
  await first.unmount();
  await act(async () => second.root.root.findByType("Field").props.onChangeText("Jo"));
  await act(async () => second.root.root.findByType("Field").props.onSubmitEditing());
  assert.deepEqual(events, ["/pair/name", "back", "/pair/name", "save", "back", "pair"]);
});

test("one code across strict replay, rotation and host list churn; stale host cannot replace it", async t => {
  const { sheet, size } = harness();
  const old = Promise.withResolvers<unknown>();
  const calls: string[] = [];
  const render = sheet(async (id, method) => {
    calls.push(id + method.slice(method.lastIndexOf(".")));
    return method.endsWith("list") ? [] : id === "a" ? old.promise : code(id);
  });
  const { root, unmount } = await mount(render(["a"], "a"));
  t.after(unmount);
  await act(async () => root.update(render(["b"], "b")));
  await act(async () => old.resolve(code("a")));
  const qr = () => root.root.findByType("QrCode").props.text;
  assert.equal(qr(), "test:b");
  Object.assign(size, { width: 678, height: 466 });
  await act(async () => root.update(render(["b", "c"], "b")));
  assert.equal(qr(), "test:b");
  assert.deepEqual(calls, ["a.list", "a.pairStart", "b.list", "b.pairStart"]);
  const stop = root.root.findByProps({ title: "Cancel pairing" }).props.onPress;
  await act(async () => root.update(render(["b", "c"], "c")));
  await act(async () => stop());
  assert.equal(qr(), "test:c");
  assert.deepEqual(calls.slice(4), ["c.list", "c.pairStart"]);
});

test("closing during baseline prevents pairStart; old cancellation cannot close a reopened sheet", async t => {
  const { sheet, events } = harness();
  const baseline = Promise.withResolvers<unknown[]>();
  const cancel = Promise.withResolvers<void>();
  const calls: string[] = [];
  const render = sheet(async (id, method) => {
    calls.push(method.split(".").pop()!);
    return method.endsWith("list") ? baseline.promise : method.endsWith("pairCancel") ? cancel.promise : code(id);
  });
  const { root, unmount } = await mount(render(["a"]));
  t.after(unmount);
  await act(async () => root.update(render([])));
  await act(async () => baseline.resolve([]));
  assert.deepEqual(calls, ["list"]);
  await act(async () => root.update(render(["a"])));
  const stop = root.root.findByProps({ title: "Cancel pairing" }).props.onPress;
  await act(async () => { stop(); stop(); });
  await act(async () => root.update(render([])));
  await act(async () => root.update(render(["b"])));
  await act(async () => cancel.resolve());
  assert.equal(root.root.findByType("QrCode").props.text, "test:b");
  assert.deepEqual(events, []);
  assert.deepEqual(calls, ["list", "list", "pairStart", "pairCancel", "list", "pairStart"]);
});

test("rotation keeps the original expiry; polling never overlaps or continues after expiry", async t => {
  const { sheet } = harness();
  const poll = Promise.withResolvers<unknown[]>();
  let lists = 0;
  let starts = 0;
  const render = sheet(async (id, method) => {
    if (method.endsWith("list")) return ++lists === 2 ? poll.promise : [];
    starts++;
    return { ...code(id), expiresAt: Date.now() + 6000 };
  });
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 10000 });
  const { root, unmount } = await mount(render(["a"]));
  t.after(unmount);
  await act(async () => { t.mock.timers.tick(3000); });
  await act(async () => root.update(render(["a", "b"])));
  const qr = root.root.findByType("QrCode");
  await act(async () => qr.parent!.props.onLayout({ nativeEvent: { layout: { width: 172 } } }));
  assert.equal(qr.props.size, 172);
  await act(async () => { t.mock.timers.tick(3000); });
  await act(async () => poll.resolve([{ id: "late" }]));
  await act(async () => { t.mock.timers.tick(10000); });
  assert.equal(lists, 2);
  assert.equal(starts, 1);
  const renew = root.root.findByProps({ title: "New code" }).props.onPress;
  await act(async () => { renew(); renew(); });
  assert.equal(starts, 2);
});
