import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";
import { startLiveCall, useLiveCall } from "../src/features/voice/liveCall";

test("Main has one reversible output control and shows mute state in the icon", async (t) => {
  const session = create(() => ({ muted: false, speaker: true }));
  const icons = { Keyboard: "keyboard", Mic: "mic", MicOff: "mic-off", Phone: "handset", Volume2: "speaker", PhoneOff: "end" };
  const { VoiceDock } = phoneModule("../src/features/voice/VoiceDock", {
    "lucide-react-native": icons,
    "react-native": { View: "View", Animated: { View: "AnimatedView" } },
    "@/state/hooks": { useBot: () => ({ id: "a", name: "Mira" }) },
    "@/state/store": { useApp: () => "demo" },
    "@/ui": {
      BotAvatar: "BotAvatar", Glass: "Glass", IconButton: "IconButton", Tap: "Tap", T: "Text",
      space: {}, radius: {}, useTheme: () => ({ colors: { danger: "red" } }),
    },
    "./VoiceAvatarTransition": { VoiceAvatarAnchor: "VoiceAvatarAnchor" },
    "./useLiveSession": {
      useLiveSession: () => ({
        ...session(), status: "listening", live: true, savesTurns: true,
        toggleMute: () => session.setState(s => ({ muted: !s.muted })),
        toggleSpeaker: () => session.setState(s => ({ speaker: !s.speaker })),
      }),
    },
  });
  startLiveCall("chat", "a");
  const tree = await mount(createElement(VoiceDock, { chatId: "chat", hero: true }));
  t.after(tree.unmount);
  const controls = () => tree.root.root.findAllByType("IconButton");
  const button = (icon: string) => {
    const found = controls().find(item => item.props.icon === icon);
    assert.ok(found, icon);
    return found.props;
  };
  assert.deepEqual(controls().map(item => item.props.icon), ["keyboard", "mic", "speaker", "end"]);
  await act(async () => button("speaker").onPress());
  assert.equal(button("handset").label, "Use phone speaker");
  await act(async () => button("handset").onPress());
  assert.equal(button("speaker").label, "Use headset or earpiece");
  await act(async () => button("mic").onPress());
  assert.equal(button("mic-off").label, "Unmute microphone");
  for (const icon of ["keyboard", "mic-off", "speaker"]) {
    assert.equal(button(icon).style, undefined);
    assert.equal(button(icon).variant ?? "plain", "plain");
  }
  assert.equal(button("end").color, "red");
  await act(async () => button("end").onPress());
  assert.equal(useLiveCall.getState().call, null);
});
