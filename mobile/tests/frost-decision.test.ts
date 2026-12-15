import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createContext, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import { decisionKit, stagedSurface } from "./decision-kit";

test("Inbox script renders intact and every affirmative route waits for the bottom of this revision", async t => {
  const native = { View: "View", Text: "Text", ScrollView: "ScrollView", AccessibilityInfo: { announceForAccessibility() {} },
    StyleSheet: { hairlineWidth: 1 }, useWindowDimensions: () => ({ fontScale: 1 }) };
  const ui = { ...decisionKit(), FullTextScale: createContext(false), Button: "Button", T: "T", Badge: "Badge", Tap: "Tap", space: { sm: 8, md: 12, lg: 16 },
    radius: { md: 14 }, haptic: { success() {} }, useTheme: () => ({ colors: {}, type: { mono: {}, headline: { fontSize: 16 } }, control: { row: 44 } }) };
  const icons = new Proxy({}, { get: (_, key) => String(key) });
  const parts = phoneModule("../src/features/chat/request/parts", {
    "react-native": native, "@/ui": ui, "lucide-react-native": icons,
    "react-native-reanimated": { createAnimatedComponent: (component: string) => component },
    "react-native-svg": { Circle: "Circle" }, "expo-web-browser": {}, "@/features/credentials/CredentialPicker": {},
  });
  const calls: unknown[] = [];
  const { RequestPanel } = phoneModule("../src/features/chat/RequestPanel", {
    "expo-crypto": {}, "./A2uiSurface": { A2uiSurface: stagedSurface },
    "react-native": native, "@/ui": ui, "lucide-react-native": icons, "./request/parts": parts, "./request/SecureInput": {},
    "@/ui/shownText": { shownText: String }, "./request/focus": { useRequestFocus: () => 0 },
    "@/state/store": { useApp: (select: (s: object) => unknown) => select({}) },
    "@/state/link": { api: { respond: async (...args: unknown[]) => { calls.push(args); } }, attempt: (p: Promise<boolean>) => p },
  });
  const render = (detail: string) => el(RequestPanel, { request: { kind: "permission", id: "r", title: "Run script", review: true, dispatch: true, detail }, maxHeight: 640 });
  const script = "a".repeat(219) + "🌊" + "line\n".repeat(93);
  const screen = await mount(render(script));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const open = () => act(async () => tree.findByType("Tap" as never).props.onPress());
  const buttons = () => tree.findAllByType("Button" as never).map(node => node.props.title);
  assert.deepEqual(buttons(), []);
  await open();
  assert.equal(tree.findByType("Text" as never).props.children, script);
  const body = tree.findAllByType("ScrollView" as never).find(node => node.props.onContentSizeChange)!;
  await act(async () => {
    body.props.onLayout({ nativeEvent: { layout: { height: 200 } } });
    body.props.onContentSizeChange(280, 1200);
    body.props.onScroll({ nativeEvent: { contentOffset: { y: 997 } } });
  });
  assert.deepEqual(buttons(), ["Deny"]);
  await act(async () => body.props.onScroll({ nativeEvent: { contentOffset: { y: 1000 } } }));
  assert.ok(buttons().includes("Allow for today"));
  await act(async () => screen.root.update(render(script + "changed")));
  await open();
  assert.deepEqual(buttons(), ["Deny"]);
  assert.deepEqual(calls, []);
});

test("Frost affects only the background and a staged choice shares one native review sheet", async () => {
  for (const android of [false, true]) for (const reduced of [false, true]) {
    const { DecisionBackdrop, ReviewSheet, DecisionModal } = decisionKit(reduced, android);
    const screen = await mount(el(DecisionBackdrop, null,
      el(ReviewSheet, { title: "Trip", actions: el("Button", { title: "Send" }) },
        el(DecisionModal, { title: "Seat", close() {} }, el("Field")))));
    const tree = screen.root.root;
    assert.equal(tree.findAllByType("Modal" as never).length, 0);
    const respond = tree.findByProps({ accessibilityLabel: "Respond: Trip" });
    assert.equal(respond.props.style.backgroundColor, "#336699");
    assert.ok(respond.props.style.minHeight >= 48);
    assert.equal(respond.findByType("T" as never).props.color, "#ffffff");
    await act(async () => respond.props.onPress());
    const modal = tree.findByType("Modal" as never);
    const blur = modal.findAllByType("BlurView" as never);
    assert.equal(blur.length, reduced ? 0 : 1);
    if (!reduced) {
      assert.equal(blur[0].props.intensity, 17);
      if (android) assert.ok(blur[0].props.blurTarget);
    }
    const wash = modal.findAllByType("View" as never).find(node => node.props.style?.[1]?.backgroundColor === "#012345")!;
    assert.equal(wash.props.style[1].opacity, reduced ? 1 : 0.52);
    assert.equal(wash.children.length, 0);
    const [body, footer] = modal.findAllByType("ScrollView" as never);
    assert.ok(body.findByType("Field" as never));
    assert.equal(footer.findByType("Button" as never).props.title, "Send");
    await act(async () => modal.props.onRequestClose());
    assert.equal(tree.findAllByType("BlurView" as never).length, 0);
    await screen.unmount();
  }
});
