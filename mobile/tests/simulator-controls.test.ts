import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { act, createElement } from "react";
import { createSimulatorInput, normalizedImagePoint, simulatorReadiness } from "../../desktop/src/shared/simulatorInput";
import { touchToNormalized } from "../src/features/pane/deviceMath";
import type { SimulatorInputAction } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";

test("a drag leaving the fitted image clamps to the edge, but can't start in a margin", () => {
  const stage = { width: 400, height: 400 };
  const portrait = { width: 200, height: 400 };
  assert.equal(touchToNormalized(50, 200, stage, portrait), null);
  assert.deepEqual(touchToNormalized(50, 200, stage, portrait, true), { x: 0, y: 0.5 });
  assert.deepEqual(touchToNormalized(430, 480, stage, portrait, true), { x: 1, y: 1 });
  const landscape = { width: 400, height: 200 };
  assert.deepEqual(touchToNormalized(100, 50, stage, landscape, true), { x: 0.25, y: 0 });
  assert.equal(touchToNormalized(NaN, 200, stage, portrait, true), null);
  assert.equal(touchToNormalized(0, 0, stage, { width: 0, height: 0 }, true), null);
  assert.deepEqual(normalizedImagePoint(125, 150, { ...stage, left: 25, top: 50 }, 200, 400), { x: 0, y: 0.25 });
});

const start = { x: 0.3, y: 0.8 };
const middle = { x: 0.3, y: 0.5 };
const end = { x: 0.4, y: 0 };

test("touch begins immediately and coalesces moves without overtaking the previous release", async () => {
  const sent: SimulatorInputAction[] = [];
  const gate = Promise.withResolvers<void>();
  const input = createSimulatorInput({
    mode: "touch",
    async send(action) {
      sent.push(action);
      await gate.promise;
      return { ok: true };
    },
    onError: assert.fail,
    onDelivered() {},
  });
  assert.ok(input.begin(1, start));
  assert.equal(input.begin(2, middle), false);
  input.move(1, start);
  input.move(1, middle);
  input.move(2, end);
  input.end(2, end);
  input.end(1, end);
  input.begin(1, middle);
  input.end(1, middle);
  const first = sent[0];
  assert.ok(first?.kind === "touch");
  const { gestureId } = first;
  assert.match(gestureId, /^[A-Za-z0-9_-]{1,64}$/);
  assert.deepEqual(sent, [{ kind: "touch", gestureId, phase: "begin", ...start }]);
  gate.resolve();
  await settle();
  assert.deepEqual(sent.slice(1, 3), [
    { kind: "touch", gestureId, phase: "move", ...middle },
    { kind: "touch", gestureId, phase: "end", ...end },
  ]);
  assert.ok(sent[3]?.kind === "touch" && sent[3].gestureId !== gestureId);
  assert.deepEqual(sent.slice(3).map((a) => a.kind === "touch" && a.phase), ["begin", "end"]);
});

function viewer(send: (action: SimulatorInputAction) => Promise<{ ok: boolean }>, mode: "touch" | "actions" = "touch") {
  const sent: SimulatorInputAction[] = [];
  const errors: string[] = [];
  const delivered: SimulatorInputAction[] = [];
  const input = createSimulatorInput({
    mode,
    send(action) { sent.push(action); return send(action); },
    onError: (error) => errors.push(error),
    onDelivered: (action) => delivered.push(action),
  });
  return { input, sent, errors, delivered, phases: () => sent.map((a) => a.kind === "touch" ? a.phase : a.kind) };
}

test("a failed move drops its queued end and releases the contact without masking the failure", async () => {
  const { input, errors, phases, delivered } = viewer(async (action) => {
    if (action.kind === "touch" && action.phase === "move") throw new Error("Move failed");
    if (action.kind === "touch" && action.phase === "cancel") throw new Error("Already released");
    return { ok: true };
  });
  input.begin(1, start);
  input.move(1, middle);
  input.end(1, end);
  await settle();
  assert.deepEqual(phases(), ["begin", "move", "cancel"]);
  assert.deepEqual(errors, ["Move failed"]);
  assert.deepEqual(delivered, []);
  assert.ok(input.begin(1, middle));
  input.end(1, middle);
  await settle();
  assert.equal(delivered.length, 1);
});

test("closing the viewer cancels only the dispatched contact, discarding queued work and stale results", async () => {
  const gate = Promise.withResolvers<{ ok: boolean }>();
  const { input, phases, errors, delivered } = viewer(() => gate.promise);
  input.begin(7, start);
  input.move(7, middle);
  input.end(7, end);
  input.begin(9, middle);
  input.dispose();
  input.dispose();
  gate.resolve({ ok: true });
  await settle();
  assert.deepEqual(phases(), ["begin", "cancel"]);
  assert.equal(input.begin(1, start), false);
  assert.deepEqual([errors, delivered], [[], []]);
});

test("pointer cancellation releases once, using the last valid point", async () => {
  const { input, sent, phases, delivered } = viewer(async () => ({ ok: true }));
  input.begin(7, start);
  input.move(7, middle);
  input.cancel(9);
  input.cancel(7);
  input.cancel();
  input.end(7, end);
  await settle();
  assert.deepEqual(phases(), ["begin", "cancel"]);
  assert.deepEqual(sent[1], { ...sent[0], phase: "cancel", ...middle });
  assert.deepEqual(delivered, []);
});

test("touch needs both the selected host capability and a ready frame", () => {
  assert.equal(simulatorReadiness(null, true).mode, null);
  assert.equal(simulatorReadiness({}, true).mode, "actions");
  assert.equal(simulatorReadiness({ inputMode: "touch" }, false).mode, "actions");
  assert.equal(simulatorReadiness({ inputMode: "touch" }, true).mode, "touch");
  assert.equal(simulatorReadiness({ inputMode: "actions" }, true).mode, "actions");
  for (const inputMode of ["preparing", "unavailable"] as const) {
    const status = simulatorReadiness({ inputMode, inputError: "Host message" }, true);
    assert.equal(status.mode, null);
    assert.equal(status.notice, "Host message");
    assert.ok(simulatorReadiness({ inputMode }, true).notice);
  }
});

test("legacy contacts send one bounded action on release and nothing after cancellation", async () => {
  const { input, sent } = viewer(async () => ({ ok: true }), "actions");
  input.begin(1, start);
  input.cancel();
  input.end(1, end);
  input.begin(1, middle);
  input.move(1, end);
  assert.deepEqual(sent, []);
  input.end(1, end);
  input.begin(1, start);
  input.end(1, start);
  await settle();
  assert.deepEqual(sent, [
    { kind: "swipe", x1: middle.x, y1: middle.y, x2: end.x, y2: end.y, durationMs: 120 },
    { kind: "tap", ...start },
  ]);
});

test("only accepted text is delivered, and a hardware key releases an active touch first", async () => {
  const { input, errors, delivered, phases } = viewer(async (action) => ({ ok: action.kind !== "text" }));
  input.action({ kind: "text", text: "keep this" });
  input.action({ kind: "text", text: "keep this" });
  await settle();
  assert.equal(errors.length, 1);
  assert.deepEqual(delivered, []);
  input.begin(1, middle);
  input.action({ kind: "key", key: "home" });
  await settle();
  assert.deepEqual(phases(), ["text", "begin", "cancel", "key"]);
  assert.deepEqual(delivered, [{ kind: "key", key: "home" }]);
});

test("phone keeps the draft and failure across frames, gates controls and releases on background", async () => {
  const app = { pairing: { serverId: "mac" }, route: "direct", synced: true, active: true };
  const device = { hostId: "node", id: "sim", name: "Phone", platform: "ios", state: "booted" };
  const panel = { id: "pane", deviceId: "sim", hostId: "node", platform: "ios" };
  const frame = { ...panel, width: 200, height: 400, inputMode: "touch" };
  const sent: SimulatorInputAction[] = [];
  const targets: string[] = [];
  const api = {
    "simulators.hosts": async () => [],
    "simulators.list": async () => ({ devices: [device, { ...device, hostId: "second" }] }),
    "simulators.open": async () => ({}),
    "simulators.frame": async ({ hostId }: { hostId: string }) => ({ ...frame, hostId }),
    "simulators.input": async ({ action, hostId }: { action: SimulatorInputAction; hostId: string }) => {
      targets.push(hostId);
      sent.push(action);
      if (action.kind === "text" && action.text === "draft") throw new Error("Typing failed");
      return { ok: true };
    },
  };
  const { PaneDevice } = phoneModule("../src/features/pane/PaneDevice", {
    "react-native": { View: "View", TextInput: "TextInput", Pressable: "Pressable", StyleSheet: { create: (s: object) => s } },
    "expo-router": { useIsFocused: () => true }, "expo-image": { Image: "Image" },
    "@react-native-menu/menu": { MenuView: "Menu" }, "lucide-react-native": new Proxy({}, { get: (_, k) => k }),
    "@/ui": { useTheme: () => ({ colors: {} }), space: {}, radius: {}, T: "T", useOnShow: () => true },
    "@/state/store": { useApp: (pick: (s: object) => unknown) => pick(app) },
    "@/state/useAppActive": { useAppActive: () => app.active },
    "@/state/hooks": { usePart: () => ({ capabilities: ["simulators-v1", "simulator-touch-v1"] }), useSettings: () => ({ deviceSimulators: true }), useOnline: () => true },
    "@/state/link": { api, callHost: (id: string, method: keyof typeof api, args: never) => { assert.equal(id, "mac"); return api[method](args); } },
    "@/state/unified": {},
  });
  const render = () => createElement(PaneDevice, { panel: { ...panel }, chatId: "chat" });
  const { root, unmount } = await mount(render());
  const stage = () => root.root.find((n) => !!n.props.onLayout).props;
  const field = () => root.root.findByType("TextInput").props;
  const refresh = () => act(async () => { app.route = app.route === "direct" ? "relay" : "direct"; root.update(render()); });
  try {
    await act(async () => stage().onLayout({ nativeEvent: { layout: { width: 400, height: 400 } } }));
    await act(async () => field().onChangeText("draft"));
    await act(async () => field().onSubmitEditing());
    await refresh();
    assert.equal(field().value, "draft");
    assert.ok(root.root.findAll((n) => n.props.children === "Typing failed").length);
    await act(async () => field().onChangeText("retry"));
    await act(async () => field().onSubmitEditing());
    assert.equal(field().value, "");
    assert.equal(root.root.findByType("Image").props.pointerEvents, "none");
    frame.inputMode = "preparing";
    await refresh();
    assert.equal(field().editable, false);
    frame.inputMode = "touch";
    await refresh();
    const finger = (locationX: number) => ({ nativeEvent: { identifier: 1, locationX, locationY: 200 } });
    assert.equal(stage().onStartShouldSetResponder(finger(20)), false);
    assert.equal(stage().onStartShouldSetResponder(finger(200)), true);
    await act(async () => { stage().onResponderGrant(finger(200)); stage().onResponderMove(finger(330)); });
    app.active = false;
    await refresh();
    assert.deepEqual(sent.map((a) => a.kind === "touch" ? [a.phase, a.x] : a.kind), ["text", "text", ["begin", 0.5], ["move", 1], ["cancel", 1]]);
    app.active = true;
    await refresh();
    await act(async () => stage().onResponderGrant(finger(200)));
    await act(async () => root.root.findByType("Menu").props.onPressAction({ nativeEvent: { event: "second::sim" } }));
    await act(async () => { stage().onResponderGrant(finger(200)); stage().onResponderRelease(finger(200)); });
    assert.deepEqual(targets.slice(-4), ["node", "node", "second", "second"]);
    assert.deepEqual(sent.slice(-4).map((a) => a.kind === "touch" && a.phase), ["begin", "cancel", "begin", "end"]);
  } finally { await unmount(); }
});
