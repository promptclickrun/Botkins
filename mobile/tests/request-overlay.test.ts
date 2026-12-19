import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el, useState } from "react";
import { mount, phoneModule } from "./render-phone";
import { decisionKit } from "./decision-kit";
import { contrast, THEMES } from "../src/ui/themes";

test("pending chat responses use an amber icon and text; unblocking takes one accessible tap", async t => {
  const { PendingResponse } = decisionKit();
  let count = 0;
  const screen = await mount(el(PendingResponse, { title: "Glory needs your approval", onPress: () => count++ }));
  t.after(screen.unmount);
  const line = screen.root.root.findByProps({ accessibilityRole: "button" });
  assert.equal(line.props.accessibilityLabel, "Respond: Glory needs your approval");
  assert.ok(line.props.style.minHeight >= 44);
  assert.equal(line.findByType("CircleAlert").props.color, "#7a5200");
  assert.equal(line.findByType("T").props.color, "warning");
  await act(async () => line.props.onPress());
  assert.equal(count, 1);
  for (const theme of THEMES) for (const palette of [theme.light, theme.dark]) {
    assert.ok(contrast(palette.warning, palette.canvas) >= 4.5, theme.id);
    assert.ok(contrast(palette.warning, palette.raised) >= 4.5, theme.id);
    assert.notEqual(palette.warning, palette.ink);
  }
});

for (const android of [false, true]) test(`decision keyboard, insets and escape on ${android ? "Android" : "iOS"}`, async t => {
  const safe = { top: 51, bottom: android ? 0 : 34, left: 44, right: 12 };
  const { DecisionModal } = decisionKit(true, android, safe);
  let closes = 0;
  const screen = await mount(el(DecisionModal, { title: "Review", close: () => closes++, actions: el("Send") }, el("Input")));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const keyboard = tree.findByType("KeyboardAvoidingView").props;
  assert.equal(keyboard.behavior, android ? undefined : "padding");
  assert.equal(keyboard.style.paddingTop, safe.top + 8);
  const modal = tree.findByProps({ accessibilityViewIsModal: true }).props;
  assert.deepEqual([modal.style.paddingLeft, modal.style.paddingRight, modal.style.paddingBottom], [44, 12, Math.max(12, safe.bottom)]);
  const [body, footer] = tree.findAllByType("ScrollView");
  assert.equal(body.props.automaticallyAdjustKeyboardInsets, false);
  assert.equal(body.props.keyboardShouldPersistTaps, "handled");
  assert.equal(footer.props.keyboardShouldPersistTaps, "handled");
  assert.equal(footer.props.style.maxHeight, "42%");
  assert.ok(footer.findByType("Send"));
  const close = tree.findByProps({ accessibilityRole: "button", accessibilityLabel: "Close review" });
  const scrim = tree.findByProps({ importantForAccessibility: "no", focusable: false });
  assert.equal(scrim.props.accessible, false);
  assert.equal(typeof scrim.props.onPress, "function");
  assert.ok(close.props.style.padding * 2 + close.findByType("X").props.size >= 44);
  modal.onAccessibilityEscape();
  tree.findByType("Modal").props.onRequestClose();
  close.props.onPress();
  assert.equal(closes, 3);
});

test("only fresh foreground requests open; a sheet holds the queue and stale requests drop out", async t => {
  const { useLiveDecisions, ChatDecisionDepth, DecisionModal } = decisionKit();
  function Chat({ ids, visible, busy, focused }) {
    const pending = ids.map(id => ({ id, expiresAt: id === "expired" ? 1 : undefined }));
    const { active, show, setDepth, covered } = useLiveDecisions("chat", visible, pending, focused);
    return el(ChatDecisionDepth.Provider, { value: setDepth }, el("Queue", { active, show, covered }),
      busy && el(DecisionModal, { title: "Already responding", close() {} }));
  }
  const draw = (ids: string[], visible = true, busy = false, focused = true) => el(Chat, { ids, visible, busy, focused });
  const screen = await mount(draw(["history"]));
  t.after(screen.unmount);
  const queue = () => screen.root.root.findByType("Queue").props;
  const update = (...args: Parameters<typeof draw>) => act(async () => screen.root.update(draw(...args)));
  assert.equal(queue().active, undefined);
  await update(["history", "background"], false);
  await update(["background", "reconnect"]);
  assert.equal(queue().active, undefined);
  await update([], true, true);
  assert.equal(queue().covered, true, "a manually opened sheet also covers the working bubble");
  await update(["one", "cancelled", "expired", "two"], true, true, false);
  await update(["two", "expired", "one"], true, false, false);
  assert.equal(queue().covered, false);
  assert.equal(queue().active, undefined);
  await update(["two", "expired", "one"]);
  assert.equal(queue().active, "one");
  await update(["one", "two", "three"]);
  assert.equal(queue().active, "one");
  await act(async () => queue().show(undefined));
  assert.equal(queue().active, "two");
  await update(["one", "three"]);
  assert.equal(queue().active, "three");
  await act(async () => queue().show(undefined));
  await update(["one", "three", "history", "background", "reconnect"]);
  assert.equal(queue().active, undefined);
  await act(async () => queue().show("one"));
  assert.equal(queue().active, "one");
  await update(["one", "queued"]);
  await update(["one", "queued"], false);
  assert.equal(queue().active, undefined);
  await update(["one", "queued"]);
  assert.equal(queue().active, undefined, "neither interrupted nor queued requests may reopen on reconnect");
  await update([], false);
  await update(["purchase:wake"]);
  assert.equal(queue().active, undefined, "the first synchronized wake snapshot is not a live arrival");
  await update(["purchase:wake", "purchase:fresh"]);
  assert.equal(queue().active, "purchase:fresh");
});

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
