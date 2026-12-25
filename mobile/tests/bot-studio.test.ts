// Picking a color must not close Bot Studio or lose the look: the real Studio and its real exit guard.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, createRef } from "react";
import { mount, phoneModule } from "./render-phone";

type Guard = { on: boolean; callback: (event: { data: { action: { type: string } }; repeat: () => void }) => void };

function phone() {
  const guard: Guard = { on: false, callback: () => {} };
  const prompts: { title: string; buttons: { text: string; onPress?: () => void }[] }[] = [];
  const moves: string[] = [];
  const navigation = { isFocused: () => true, canGoBack: () => true, goBack: () => moves.push(guard.on ? "refused" : "back") };
  const router = {
    useNavigation: () => navigation,
    usePreventRemove: (on: boolean, callback: Guard["callback"]) => {
      Object.assign(guard, { on, callback });
      return () => { guard.on = false; };
    },
    useLocalSearchParams: () => ({ id: "quill" }),
    router: {},
  };
  const studio = phoneModule("../src/features/bots/BotStudio", {
    "expo-router": router,
    "@/ui/useDraftExit": phoneModule("../src/ui/useDraftExit", { "expo-router": router, "react-native": { Alert: { alert: (title: string, _: unknown, buttons: never) => prompts.push({ title, buttons }) } } }),
    "react-native": { ScrollView: "ScrollView", View: "View", StyleSheet: {} },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 0 }) },
    "lucide-react-native": { Shuffle: "Shuffle", Sparkles: "Sparkles" },
    "@/data/botLook": { cleanLook: (look: unknown) => look, hostLook: (look: unknown) => look, lookOf: () => "old", randomLook: () => "new", sameLook: Object.is },
    "@/state/avatarGenerator": { useAvatarGenerator: () => ({}) },
    "@/state/hooks": { useBot: () => ({ id: "quill" }) },
    "@/state/link": { api: { "link.setLook": async () => {} }, attempt: async (work: unknown) => work },
    "@/ui": { Button: "Button", EmptyState: "EmptyState", Sheet: "Sheet", space: {}, useBackLayer: () => {} },
    "./GenerateAvatar": { useGenerateAvatar: () => ({ shown: false }), generatedArt: () => undefined },
    "./LookEditor": { LookEditor: "LookEditor", useLookOptions: () => ({}) },
    "./LookStage": { LookStage: ({ children }: { children: unknown }) => children },
  });
  const leave = (type: string) => act(async () => guard.callback({ data: { action: { type } }, repeat: () => moves.push("back") }));
  return { studio, guard, prompts, moves, leave };
}

test("a changed look asks before Close or Back, never on a swipe, and Save leaves without asking", async t => {
  const { studio, guard, prompts, moves, leave } = phone();
  const screen = await mount(el(studio.default));
  t.after(screen.unmount);
  const tree = screen.root.root;
  assert.equal(guard.on, false, "nothing changed, nothing to ask");
  await act(async () => tree.findByProps({ title: "Shuffle" }).props.onPress());
  assert.equal(guard.on, true);
  await leave("POP");
  assert.equal(prompts.length, 0);
  await leave("GO_BACK");
  assert.equal(prompts[0].title, "Discard your changes?");
  assert.deepEqual(moves, []);
  await act(async () => tree.findByType("Sheet").props.onAction());
  assert.deepEqual(moves, ["back"]);
  assert.equal(prompts.length, 1);
});

test("inside New bot, the Studio's Close and its leave ask only for a changed look", async t => {
  const { studio, guard, prompts } = phone();
  let closed = 0;
  const ref = createRef<{ leave: () => void }>();
  const screen = await mount(el(studio.Studio, { ref, saved: "old", options: {}, save: () => {}, close: () => closed++ }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  await act(async () => tree.findByType("Sheet").props.onClose());
  assert.equal(closed, 1);
  await act(async () => tree.findByProps({ title: "Shuffle" }).props.onPress());
  assert.equal(guard.on, false, "New bot's own guard covers this screen");
  await act(async () => tree.findByType("Sheet").props.onClose());
  await act(async () => ref.current!.leave());
  assert.equal(closed, 1);
  assert.equal(prompts.length, 2);
  await act(async () => prompts[1].buttons.find(button => button.text === "Discard")!.onPress!());
  assert.equal(closed, 2);
});

test("a color drag holds the bubble sheet still without rebuilding it, which would end the drag", async t => {
  const Bubble = phoneModule("../src/features/bots/BotBubbleColor", {
    "expo-router": { router: {}, useLocalSearchParams: () => ({ id: "quill" }) },
    "react-native": { View: "View", StyleSheet: {} },
    "lucide-react-native": { Check: "Check" },
    "@/state/hooks": { useBot: () => ({ id: "quill", name: "Quill" }) },
    "@/state/link": { api: {}, attempt: async () => {} },
    "@/state/prefs": { usePrefs: () => undefined },
    "@/state/store": { useApp: () => true },
    "@/ui": { BotAvatar: "BotAvatar", ColorPicker: "ColorPicker", EmptyState: "EmptyState", Group: "Group", Loading: "Loading", radius: {}, Row: "Row", Sheet: "Sheet", space: {}, T: "T", Tap: "Tap", useTheme: () => ({ colors: {} }) },
  }).default;
  const screen = await mount(el(Bubble));
  t.after(screen.unmount);
  const tree = screen.root.root;
  await act(async () => tree.findByType("ColorPicker").props.onDragging(true));
  const sheet = tree.findByType("Sheet").props;
  assert.equal(sheet.scrollEnabled, false);
  assert.equal(sheet.scroll, undefined);
});
