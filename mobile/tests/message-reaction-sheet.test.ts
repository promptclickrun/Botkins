// The drawer's twelfth reaction: the phone's emoji keyboard and nothing else, and the first pick is sent.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";

async function open(t: test.TestContext, platform: "ios" | "android", mine?: string) {
  const sent: string[] = [], did: string[] = [], alerts: string[] = [];
  let hidden: (() => void) | undefined;
  Object.assign(globalThis, { requestAnimationFrame: (run: () => void) => run() });
  const target = { actions: { react: (emoji: string) => sent.push(emoji) }, mine };
  const names = new Proxy({}, { get: (_, key) => (key === "__esModule" ? true : String(key)) });
  const Sheet = phoneModule("../src/features/chat/MessageSheet", {
    expo: { requireNativeView: () => "EmojiField", requireOptionalNativeModule: () => ({}) },
    "expo-router": { router: { back: () => did.push("closed") } },
    "lucide-react-native": names,
    "react-native": {
      Alert: { alert: (title: string) => alerts.push(title) }, Platform: { OS: platform }, ScrollView: "ScrollView", TextInput: "TextInput", View: "View",
      Keyboard: { dismiss: () => did.push("keyboard down"), addListener: (_: string, run: () => void) => { hidden = run; return { remove: () => { hidden = undefined; } }; } },
    },
    "@/ui": { Button: "Button", Group: "Group", haptic: { tap() {} }, radius: {}, Row: "Row", space: {}, T: "T", Tap: "Tap", useTheme: () => ({ colors: {} }) },
    "@/features/work/bits": {},
    "./messageExport": { COPY_FORMATS: [] },
    "./messageReminder": { defaultCustomReminder: () => ({ date: "", time: "" }) },
    "./messageMenuOpen": { useMessageMenu: create(() => ({ target })) },
  }, platform).default;
  const screen = await mount(el(Sheet));
  t.after(screen.unmount);
  const find = (type: string) => screen.root.root.findAllByType(type as never);
  const smiley = () => find("Tap").find((node) => /More reactions|emoji keyboard/.test(node.props.accessibilityLabel))!;
  const quick = () => find("Tap").filter((node) => /^React /.test(node.props.accessibilityLabel)).length;
  await act(async () => smiley().props.onPress());
  return { sent, did, alerts, find, quick, smiley, hide: () => act(async () => hidden!()) };
}

test("iPhone: the keyboard alone, no grid or label, and each kind of emoji is sent at once", async (t) => {
  for (const emoji of ["❤️", "👍🏽", "🇺🇸", "1️⃣", "👨‍👩‍👧‍👦"]) {
    const sheet = await open(t, "ios");
    assert.equal(sheet.quick(), 11, "the quick reactions stay, and nothing is added to them");
    assert.equal(sheet.find("T").filter((node) => /keyboard|emoji/i.test(String(node.props.children))).length, 0);
    assert.equal(sheet.find("TextInput").length, 0);
    await act(async () => sheet.find("EmojiField")[0]!.props.onPick({ nativeEvent: { emoji } }));
    assert.deepEqual([sheet.sent, sheet.did, sheet.find("EmojiField").length], [[emoji], ["keyboard down", "closed"], 0]);
  }
});

test("closing the keyboard without a pick goes back to the quick reactions", async (t) => {
  const sheet = await open(t, "ios");
  await act(async () => sheet.find("EmojiField")[0]!.props.onDone());
  assert.deepEqual([sheet.find("EmojiField").length, sheet.quick(), sheet.sent, sheet.did], [0, 11, [], []]);
  await act(async () => sheet.smiley().props.onPress());
  assert.equal(sheet.find("EmojiField").length, 1);
  await sheet.hide();
  assert.deepEqual([sheet.find("EmojiField").length, sheet.sent], [0, []]);
  // Pressing the smiley again puts it away too.
  await act(async () => sheet.smiley().props.onPress());
  await act(async () => sheet.smiley().props.onPress());
  assert.equal(sheet.find("EmojiField").length, 0);
});

test("the emoji already used asks before removing it", async (t) => {
  const sheet = await open(t, "ios", "🔥");
  await act(async () => sheet.find("EmojiField")[0]!.props.onPick({ nativeEvent: { emoji: "🔥" } }));
  assert.deepEqual([sheet.alerts, sheet.sent, sheet.find("EmojiField").length], [["Remove your reaction?"], [], 0]);
});

test("Android: the usual keyboard, where letters and stickers do nothing, on an engine without Segmenter", async (t) => {
  const segmenter = Object.getOwnPropertyDescriptor(Intl, "Segmenter")!;
  Object.defineProperty(Intl, "Segmenter", { value: undefined, configurable: true });
  t.after(() => Object.defineProperty(Intl, "Segmenter", segmenter));
  const sheet = await open(t, "android");
  const type = (text: string) => act(async () => sheet.find("TextInput")[0]!.props.onChangeText(text));
  await type("a");
  await type("abc");
  await type("abc\uFFFC");
  assert.deepEqual([sheet.sent, sheet.did, sheet.find("TextInput").length], [[], [], 1], "nothing closes");
  await type("abc🏳️‍🌈");
  assert.deepEqual([sheet.sent, sheet.did, sheet.find("TextInput").length], [["🏳️‍🌈"], ["keyboard down", "closed"], 0]);
});
