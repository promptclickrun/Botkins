// The voice dock's control row (VoiceDock.tsx, dockControls.ts): three base controls at most, in
// one slot order; Speaker and Keyboard from the long-press menu; two lines from the shared phase rules.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";
import { startLiveCall, useLiveCall } from "../src/features/voice/liveCall";
import { DOCK_MAX, dockControls, dockMenu } from "../src/features/voice/dockControls";

test("the row has three controls or fewer in every mode, Mute and End always in the same slots", () => {
  const modes = [
    { name: "listening", mode: { failed: false, push: false, speaking: false }, row: ["mute", "end"] },
    { name: "speaking", mode: { failed: false, push: false, speaking: true }, row: ["mute", "interrupt", "end"] },
    { name: "push to talk", mode: { failed: false, push: true, speaking: false }, row: ["mute", "hold", "end"] },
    { name: "push to talk, bot speaking", mode: { failed: false, push: true, speaking: true }, row: ["mute", "hold", "end"] },
    { name: "failed", mode: { failed: true, push: false, speaking: true }, row: ["close"] },
  ];
  for (const { name, mode, row } of modes) {
    const controls = dockControls(mode);
    assert.deepEqual(controls, row, name);
    assert.ok(controls.length <= DOCK_MAX, name);
    if (!mode.failed) {
      assert.equal(controls[0], "mute", name);
      assert.equal(controls.at(-1), "end", name);
    }
  }
  assert.deepEqual(dockMenu({ failed: false, speaker: false }).map((item) => item.id), ["speaker", "keyboard"]);
  assert.deepEqual(dockMenu({ failed: true, speaker: false }).map((item) => item.id), ["keyboard"]);
});

function dock(state: Record<string, unknown>) {
  const session = create(() => ({ muted: false, speaker: false, interrupted: 0, ...state }));
  const { VoiceDock } = phoneModule("../src/features/voice/VoiceDock", {
    "lucide-react-native": { Hand: "interrupt", Mic: "mic", MicOff: "mic-off", PhoneOff: "end", ScreenShare: "share", ScreenShareOff: "stop-share" },
    "react-native": { View: "View", Animated: { View: "AnimatedView" } },
    "@/state/hooks": { useBot: () => ({ id: "a", name: "Mira" }) },
    "@/state/store": { useApp: () => "demo" },
    "@/ui": {
      BotAvatar: "BotAvatar", Glass: "Glass", HoldMenu: "HoldMenu", IconButton: "IconButton", Tap: "Tap", T: "Text",
      space: {}, radius: {}, useTheme: () => ({ colors: { danger: "red", ink: "ink", surface: "paper" } }),
    },
    "./VoiceAvatarTransition": { VoiceAvatarAnchor: "VoiceAvatarAnchor" },
    "./useLiveSession": {
      useLiveSession: () => ({
        phase: "listening", status: "listening", live: true, savesTurns: true, captions: [], blocked: null, failed: false, push: false, asking: false,
        ...session(),
        toggleMute: () => session.setState((s) => ({ muted: !s.muted })),
        toggleSpeaker: () => session.setState((s) => ({ speaker: !s.speaker })),
        interrupt: () => session.setState((s) => ({ interrupted: s.interrupted + 1, phase: "listening" })),
        talkDown() {},
        talkUp() {},
      }),
    },
  });
  return { VoiceDock, session };
}

const texts = (tree: Awaited<ReturnType<typeof mount>>) => tree.root.root.findAllByType("Text").map((item) => [item.props.children].flat().join(""));

for (const hero of [false, true]) {
  test("the " + (hero ? "hero" : "standard") + " dock: two lines, at most three controls, Speaker and Keyboard on a long press", async (t) => {
    const { VoiceDock, session } = dock({ phase: "speaking", status: "speaking", captions: [{ role: "assistant", text: "Here is the plan." }] });
    startLiveCall("chat", "a");
    const tree = await mount(createElement(VoiceDock, { chatId: "chat", hero }));
    t.after(tree.unmount);
    const row = () => tree.root.root.findByProps({ testID: "voice-controls" });
    const controls = () => row().findAll((node) => node.type === "IconButton" || (typeof node.type === "function" && node.type.name === "HoldStrip"));
    assert.deepEqual(controls().map((item) => item.props.icon), ["mic", "interrupt", "end"]);
    assert.deepEqual(texts(tree).slice(0, 2), ["Mira is speaking", "Here is the plan."]);

    await act(async () => controls()[1].props.onPress());
    assert.equal(session.getState().interrupted, 1);
    assert.equal(texts(tree)[0], "Mira is listening");
    assert.deepEqual(controls().map((item) => item.props.icon), ["mic", "end"]);

    // Muted shows as the button's pressed state; line 1 still comes from the phase.
    await act(async () => controls()[0].props.onPress());
    assert.equal(controls()[0].props.icon, "mic-off");
    assert.deepEqual(controls()[0].props.accessibilityState, { selected: true });
    assert.equal(texts(tree)[0], "Mira is listening");

    const menu = tree.root.root.findByType("HoldMenu");
    assert.deepEqual(menu.props.actions.map((item: { id: string }) => item.id), ["speaker", "keyboard"]);
    assert.equal(menu.findAll((node) => node.props.testID === "voice-controls").length, 0);
    await act(async () => menu.props.onPressAction({ nativeEvent: { event: "speaker" } }));
    assert.equal(session.getState().speaker, true);
    const outer = tree.root.root.findByProps({ testID: hero ? "voice-dock-hero" : "voice-dock" });
    assert.deepEqual(outer.props.accessibilityActions.map((item: { name: string }) => item.name), ["speaker", "keyboard"]);
    await act(async () => outer.props.onAccessibilityAction({ nativeEvent: { actionName: "keyboard" } }));
    assert.equal(useLiveCall.getState().call?.typing, true);
    await act(async () => useLiveCall.setState(({ call }) => ({ call: call && { ...call, typing: false } })));

    await act(async () => controls().at(-1)!.props.onPress());
    assert.equal(useLiveCall.getState().call, null);
  });
}

for (const hero of [false, true]) {
  test((hero ? "hero" : "standard") + " push to talk keeps Mute and HoldStrip outside HoldMenu", async (t) => {
    const push = dock({ push: true });
    startLiveCall("chat", "a");
    const tree = await mount(createElement(push.VoiceDock, { chatId: "chat", hero }));
    t.after(tree.unmount);
    const outer = tree.root.root.findByProps({ testID: hero ? "voice-dock-hero" : "voice-dock" });
    assert.deepEqual(outer.props.accessibilityActions.map((item: { name: string }) => item.name), ["speaker", "keyboard"]);
    const row = tree.root.root.findByProps({ testID: "voice-controls" });
    assert.equal(row.findAllByType("IconButton").length, 2);
    assert.ok(row.findByProps({ testID: "voice-hold" }));
    assert.equal(row.findAllByType("IconButton")[0].props.icon, "mic");
    const menu = tree.root.root.findByType("HoldMenu");
    assert.equal(menu.findAll((node) => node.props.testID === "voice-controls" || node.props.testID === "voice-hold").length, 0);
  });
}

test("only the large, live voice dock has a one-tap share / stop icon next to the mic", async (t) => {
  const { VoiceDock, session } = dock({ live: false });
  const onPress = t.mock.fn();
  const render = (hero: boolean, sharing = false) => createElement(VoiceDock, { chatId: "chat", hero, screenAction: { sharing, onPress } });
  startLiveCall("chat", "a");
  const tree = await mount(render(true));
  t.after(tree.unmount);
  const buttons = () => tree.root.root.findByProps({ testID: "voice-controls" }).findAllByType("IconButton");
  const icons = () => buttons().map(b => b.props.icon);
  assert.deepEqual(icons(), ["mic", "end"]);
  await act(async () => session.setState({ live: true }));
  assert.deepEqual(icons(), ["mic", "share", "end"]);
  assert.equal(buttons()[1].props.size, 44);
  await act(async () => { buttons()[1].props.onPress(); });
  assert.equal(onPress.mock.callCount(), 1);
  await act(async () => tree.root.update(render(true, true)));
  assert.deepEqual(icons(), ["mic", "stop-share", "end"]);
  assert.equal(buttons()[1].props.label, "Stop sharing screen");
  await act(async () => { buttons()[1].props.onPress(); });
  assert.equal(onPress.mock.callCount(), 2);
  await act(async () => tree.root.update(render(false)));
  assert.deepEqual(icons(), ["mic", "end"]);
  await act(async () => { buttons().at(-1)!.props.onPress(); });
});

test("a failed call shows Close and the error on line 2", async (t) => {
  const failed = dock({ failed: true, live: false, phase: "offline", status: "ended", blocked: "Microphone is blocked. Allow it in the phone's Settings." });
  startLiveCall("chat", "a");
  const broken = await mount(createElement(failed.VoiceDock, { chatId: "chat" }));
  t.after(broken.unmount);
  const close = broken.root.root.findByProps({ testID: "voice-controls" }).findAllByType("IconButton");
  assert.deepEqual(close.map((item) => item.props.label), ["Close"]);
  assert.deepEqual(texts(broken).slice(0, 2), ["Mira is offline", "Microphone is blocked. Allow it in the phone's Settings."]);
});
