// The chat's call button: who has it, what a press starts, and that hanging up only ends the call.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";

test("the call button starts a call, ends the one that is on, and never touches the turn", async (t) => {
  const did: string[] = [];
  const rules = { may: true, live: true, listen: true };
  const talk = create(() => ({ chatId: null as string | null, phase: "off" }));
  const live = create(() => ({ call: null as { chatId: string } | null }));
  const { useChatCall } = phoneModule("../src/features/voice/api", {
    "expo-router": { router: { push: (to: string) => did.push("push " + to) } },
    "react-native": { Keyboard: { dismiss: () => did.push("keyboard") } },
    "@/state/hooks": { useCan: () => rules.may },
    "@/state/store": { showToast() {} },
    "./native": { canRecognize: () => rules.listen, canRecord: () => rules.listen },
    "./state": {
      useSttProvider: () => "device", useVoiceSupported: () => rules.live, useVoiceSettings: () => ({ live: { provider: "openai" } }),
      useBotVoiceSupported: () => false, useBotVoice: () => undefined,
      resolveVoiceHost: () => "h", isVoiceHostActive: () => true, liveProviderFor: () => (rules.live ? "openai" : null), voiceSupported: () => true,
    },
    "./tts": { speakText() {}, stopSpeech() {}, useSpeakingNow: () => null },
    "./TalkBar": { TalkBar: "TalkBar" },
    "./dictation": { useDictation() {} },
    "./liveCall": { startLiveCall: (chat: string, bot: string) => did.push("live " + chat + " " + bot), endLiveCall: () => did.push("end live"), useLiveCall: live },
    "./talk": { startTalk: (chat: string, bot: string) => did.push("talk " + chat + " " + bot), endTalk: () => did.push("end talk"), useTalk: talk },
  });
  let call: { active: boolean; onPress: () => void } | undefined;
  const Probe = ({ bot }: { bot?: string }) => { call = useChatCall("c", bot); return null; };
  const screen = await mount(el(Probe, { bot: "b" }));
  t.after(screen.unmount);
  const draw = (bot: string | undefined = "b") => act(async () => screen.root.update(el(Probe, { bot, key: Math.random() })));
  const press = async () => { await act(async () => call!.onPress()); return did.splice(0); };

  assert.equal(call!.active, false);
  assert.deepEqual(await press(), ["keyboard", "live c b"]);
  rules.live = false;
  await draw();
  assert.deepEqual(await press(), ["keyboard", "talk c b"], "talk by turns when live voice is off");

  await act(async () => talk.setState({ chatId: "c", phase: "listening" }));
  assert.equal(call!.active, true);
  assert.deepEqual(await press(), ["keyboard", "end talk"]);
  await act(async () => { talk.setState({ chatId: null, phase: "off" }); live.setState({ call: { chatId: "c" } }); });
  assert.deepEqual(await press(), ["keyboard", "end live"]);
  await act(async () => live.setState({ call: { chatId: "other" } }));
  assert.equal(call!.active, false, "a call in another chat");

  rules.may = false;
  await draw();
  assert.equal(call, undefined, "a role without voice");
  await act(async () => live.setState({ call: { chatId: "c" } }));
  assert.equal(call!.active, true, "a call that is on can always be ended");
  await act(async () => live.setState({ call: null }));
  rules.may = true;
  rules.listen = false;
  await draw();
  assert.equal(call, undefined, "no voice set up");
  rules.listen = true;
  await act(async () => screen.root.update(el(Probe, { key: "none" })));
  assert.equal(call, undefined, "a group chat, or one this person can't write in");
});
