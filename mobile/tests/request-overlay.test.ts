import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el, useState } from "react";
import { mount, phoneModule } from "./render-phone";

test("only the visible request measures keyboard movement, and minimizing preserves an unsent answer", async t => {
  const { RequestOverlay } = phoneModule("../src/features/chat/RequestOverlay", {
    "react-native": { Pressable: "Pressable", View: "View", StyleSheet: { absoluteFill: {} } },
    "@/ui": { space: { sm: 8 }, useTheme: () => ({ colors: { scrim: "#000" } }) },
    "./RequestPanel": { RequestPanel({ maxHeight }) {
      const [value, onChangeText] = useState("");
      return el("Input", { maxHeight, value, onChangeText });
    } },
  });
  let parentRenders = 0;
  function Conversation({ folded }) {
    parentRenders++;
    return el(RequestOverlay, { request: { id: "one" }, folded, fallbackHeight: 640, topInset: 40, onFold() {}, onReveal() {} });
  }
  const draw = (folded: boolean) => el(Conversation, { folded });
  const { root, unmount } = await mount(draw(false));
  t.after(unmount);
  const input = () => root.root.findByType("Input").props;
  const overlay = () => root.root.findByProps({ accessibilityViewIsModal: true }).props;
  const resize = (height: number) => act(async () => overlay().onLayout({ nativeEvent: { layout: { height } } }));
  assert.equal(input().maxHeight, 584);
  await act(async () => input().onChangeText("unfinished"));
  for (const height of [740, 600, 450, 100, 740]) {
    await resize(height);
    assert.equal(input().maxHeight, Math.max(120, height - 56));
  }
  assert.equal(parentRenders, 1);
  await act(async () => root.update(draw(true)));
  assert.equal(root.root.findByProps({ accessibilityViewIsModal: false }).props.onLayout, undefined);
  await act(async () => root.update(draw(false)));
  await resize(501.8);
  assert.equal(input().maxHeight, 445);
  assert.equal(input().value, "unfinished");
});
