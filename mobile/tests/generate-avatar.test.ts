// Generate avatar in Bot Studio: the real Studio and panel, compiled for the phone, with native views stubbed.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import { mount, phoneModule } from "./render-phone";

const PNG = "data:image/png;base64,iVBORw0KGgo=";
type Try = { id: string; name: string; preview: string; token: string };
type Pending = { description: string | { refine: string }; signal: AbortSignal; progress?: (step: number) => void; resolve: (made: Try) => void; reject: (error: Error) => void };

const icons = new Proxy({}, { get: (_, key) => String(key) });
const chain: unknown = new Proxy(() => chain, { get: () => chain, apply: () => chain });
const ui = new Proxy({
  space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 }, radius: { md: 14, lg: 20, xl: 28 }, tint: () => "",
  useTheme: () => ({ colors: {}, dark: false, type: { callout: {} }, control: { button: { sm: 36 } } }),
  useBackLayer: () => {},
  Sheet: ({ children, ...props }: { children: ReactNode }) => el("Sheet", props, children),
}, { get: (o, key) => key in o ? o[key as keyof typeof o] : String(key) });

function studio(t: TestContext, available = true) {
  const pending: Pending[] = [];
  const saves: string[] = [];
  const discarded: string[] = [];
  const state = { available, canRefine: true, saveReply: undefined as undefined | Promise<string> };
  const hook = {
    useAvatarGenerator: (hostId: string) => ({
      hostId,
      available: state.available,
      canRefine: state.canRefine,
      yours: [],
      generate: (description: Pending["description"], signal: AbortSignal, progress?: (step: number) => void) =>
        new Promise<Try>((resolve, reject) => pending.push({ description, signal, progress, resolve, reject }))
          .then(made => ({ ...made, discard: () => discarded.push(made.token) })),
      save: (token: string) => { saves.push(token); return state.saveReply ?? Promise.resolve("face-" + token); },
    }),
  };
  const native = {
    "react-native": {
      View: "View", ScrollView: "ScrollView", Pressable: "Pressable", TextInput: "TextInput",
      StyleSheet: { absoluteFill: {}, hairlineWidth: 1 },
      AccessibilityInfo: { announceForAccessibility: () => {}, sendAccessibilityEvent: () => {} },
    },
    "react-native-keyboard-controller": { KeyboardAvoidingView: "KeyboardAvoidingView" },
    "react-native-reanimated": {
      __esModule: true, default: { View: "AnimatedView" }, FadeIn: chain, FadeOut: chain, SlideInDown: chain, SlideOutDown: chain, ReduceMotion: { System: "system" },
      useSharedValue: (value: number) => ({ value }), useAnimatedStyle: () => ({}), withTiming: (value: number) => value,
    },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 0 }) },
    "expo-image": { Image: "Image" },
    "lucide-react-native": icons,
    "@/ui": ui,
  };
  const generator = phoneModule("../src/features/bots/GenerateAvatar", native);
  const stage = phoneModule("../src/features/bots/LookStage", native);
  const { Studio } = phoneModule("../src/features/bots/BotStudio", {
    ...native,
    "expo-router": { router: {}, useLocalSearchParams: () => ({}) },
    "@/ui/useDraftExit": { confirmDiscard: () => {}, useDraftExit: () => ({ finish: () => {} }) },
    "@/data/botLook": {
      cleanLook: (look: unknown) => look, lookOf: () => ({}), randomLook: () => ({ head: "drip", palette: "mint" }),
      sameLook: (a: { head: string; palette: string }, b: { head: string; palette: string }) => a.head === b.head && a.palette === b.palette,
    },
    "@/state/avatarGenerator": hook,
    "@/state/hooks": { useBot: () => undefined },
    "@/state/link": { api: {}, attempt: async (work: unknown) => work },
    "./GenerateAvatar": generator,
    "./LookStage": stage,
    "./LookEditor": { LookEditor: "LookEditor", useLookOptions: () => ({}) },
  });
  const saved = { head: "brim", palette: "original" };
  const studioSaves: unknown[] = [];
  const render = (hostId = "mac") => el(Studio, { saved, options: {}, hostId, save: (look: unknown) => studioSaves.push(look) });
  return { pending, saves, discarded, state, studioSaves, saved, render, mountIt: async () => {
    const screen = await mount(render());
    t.after(screen.unmount);
    return screen;
  } };
}

const press = (node: { props: Record<string, unknown> }) => act(async () => (node.props.onPress as () => void)());
const texts = (root: { toJSON: () => unknown }) => JSON.stringify(root.toJSON());

test("Generate avatar shows only when the computer can draw, beside Shuffle", async t => {
  const off = studio(t, false);
  const hidden = await off.mountIt();
  assert.equal(hidden.root.root.findAllByProps({ title: "Generate avatar" }).length, 0);
  assert.equal(hidden.root.root.findAllByProps({ title: "Shuffle" }).length, 1);

  const on = studio(t);
  const shown = await on.mountIt();
  assert.equal(shown.root.root.findAllByProps({ title: "Generate avatar" }).length, 1);
});

test("a description is required, ideas fill it, and the steps follow the real request", async t => {
  const s = studio(t);
  const { root } = await s.mountIt();
  await press(root.root.findByProps({ title: "Generate avatar" }));
  const chips = root.root.findAllByType("Chip" as never).map(c => c.props.label);
  assert.deepEqual(chips, ["Ginger kitten", "Pocket whale", "Bumblebee", "Friendly ghost"]);
  const go = () => root.root.findByProps({ title: "Generate" });
  assert.equal(go().props.disabled, true);
  await act(async () => root.root.findByType("TextInput" as never).props.onChangeText("   "));
  assert.equal(go().props.disabled, true, "whitespace alone can't generate");
  await act(async () => root.root.findByType("TextInput" as never).props.onChangeText("x".repeat(250)));
  assert.equal(root.root.findByType("TextInput" as never).props.value.length, 200);
  await press(root.root.findAllByType("Chip" as never)[0]);
  assert.equal(root.root.findByType("TextInput" as never).props.value, "A sleepy ginger kitten with a curled tail");
  await press(go());
  assert.equal(s.pending.length, 1);
  assert.equal(root.root.findByProps({ title: "Generating" }).props.disabled, true);
  assert.match(texts(root), /Drawing the shapes/);
  await act(async () => s.pending[0].progress?.(1));
  assert.match(texts(root), /Checking the drawing/);
  assert.match(texts(root), /Step 2 of 3/);
  await act(async () => s.pending[0].resolve({ id: "face-a", name: "Mitten", preview: PNG, token: "t1" }));
  assert.equal(root.root.findByType("Image" as never).props.source.uri, PNG);
  assert.match(texts(root), /Mitten/);
  assert.equal(root.root.findByType("Badge" as never).props.label, "New");
  assert.equal(root.root.findByType("Sheet" as never).props.actionDisabled, true, "the Studio can't save under the panel");
});

test("Refine uses the chosen token, keeps the original through Stop and errors, and lets you compare before saving", async t => {
  const s = studio(t);
  const { root } = await s.mountIt();
  const button = (title: string) => root.root.findByProps({ title });
  await press(button("Generate avatar"));
  await act(async () => root.root.findByType("TextInput" as never).props.onChangeText("Bee"));
  await press(button("Generate"));
  const first = { id: "face-a", name: "Buzz", preview: PNG, token: "t1" };
  await act(async () => s.pending[0].resolve(first));
  await act(async () => root.root.findByType("TextInput" as never).props.onChangeText("Completely different"));
  const refine = button("Refine");
  await act(async () => { refine.props.onPress(); refine.props.onPress(); });
  assert.equal(s.pending.length, 2);
  assert.deepEqual(s.pending[1].description, { refine: "t1" });
  assert.equal(root.root.findByType("Image" as never).props.source.uri, PNG);
  await press(button("Stop"));
  assert.equal(s.pending[1].signal.aborted, true);
  await press(button("Refine"));
  await act(async () => s.pending[1].resolve({ ...first, token: "late" }));
  await act(async () => s.pending[2].reject(new Error("Connection lost")));
  assert.match(texts(root), /Couldn't refine this avatar/);
  assert.equal(button("Save").props.disabled, false);
  await press(button("Refine"));
  await act(async () => s.pending[3].resolve({ ...first, token: "same" }));
  assert.match(texts(root), /kept this drawing/);
  assert.deepEqual(s.discarded, ["late", "same"]);
  await press(button("Refine"));
  await act(async () => s.pending[4].resolve({ ...first, id: "face-b", name: "Bee", token: "t2" }));
  assert.match(texts(root), /2 of 2/);
  await press(root.root.findByProps({ label: "Previous try" }));
  await press(button("Save"));
  assert.deepEqual(s.saves, ["t1"]);
  assert.deepEqual(s.discarded, ["late", "same", "t1", "t2"]);
});

test("a generation-only computer keeps Save and Try again without Refine", async t => {
  const s = studio(t);
  s.state.canRefine = false;
  const { root } = await s.mountIt();
  await press(root.root.findByProps({ title: "Generate avatar" }));
  await press(root.root.findAllByType("Chip" as never)[0]);
  await press(root.root.findByProps({ title: "Generate" }));
  await act(async () => s.pending[0].resolve({ id: "face-a", name: "Kitten", preview: PNG, token: "t1" }));
  assert.equal(root.root.findAllByProps({ title: "Refine" }).length, 0);
  for (const title of ["Save", "Try again"]) assert.equal(root.root.findByProps({ title }).props.disabled, false);
});

test("a failed drawing says why and can be tried again", async t => {
  const s = studio(t);
  const { root } = await s.mountIt();
  await press(root.root.findByProps({ title: "Generate avatar" }));
  await act(async () => root.root.findByType("TextInput" as never).props.onChangeText("A robot"));
  await press(root.root.findByProps({ title: "Generate" }));
  await act(async () => s.pending[0].reject(new Error("The drawing didn't pass the format check.")));
  assert.match(texts(root), /Couldn't draw that one/);
  assert.match(texts(root), /format check/);
  await press(root.root.findByProps({ title: "Try again" }));
  assert.equal(s.pending.length, 2);
});

test("tries page back and forth, and Save chooses the face without saving the bot", async t => {
  const s = studio(t);
  const { root } = await s.mountIt();
  await press(root.root.findByProps({ title: "Generate avatar" }));
  await act(async () => root.root.findByType("TextInput" as never).props.onChangeText("A whale"));
  await press(root.root.findByProps({ title: "Generate" }));
  await act(async () => s.pending[0].resolve({ id: "face-a", name: "Spout", preview: PNG, token: "t1" }));
  await press(root.root.findByProps({ title: "Try again" }));
  await act(async () => s.pending[1].resolve({ id: "face-b", name: "Puff", preview: "data:image/png;base64,AAAA", token: "t2" }));
  assert.match(texts(root), /"2 of 2"/);
  const prev = root.root.findByProps({ label: "Previous try" });
  assert.equal(root.root.findByProps({ label: "Next try" }).props.disabled, true);
  await press(prev);
  assert.match(texts(root), /Spout/);
  await press(root.root.findByProps({ title: "Save" }));
  assert.deepEqual(s.saves, ["t1"]);
  assert.deepEqual(s.discarded, ["t1", "t2"], "closing the panel releases every temporary preview");
  assert.equal(root.root.findAllByProps({ title: "Generating" }).length, 0);
  assert.equal(root.root.findAllByType("Chip" as never).length, 0, "the panel closed");
  const sheet = root.root.findByType("Sheet" as never);
  assert.equal(sheet.props.actionDisabled, false, "the new look waits for the Studio's Save");
  assert.deepEqual(s.studioSaves, []);
  await act(async () => sheet.props.onAction());
  assert.deepEqual(s.studioSaves, [{ head: "face-t1", palette: "original" }]);
});

test("Cancel stops the drawing, drops its late answer and keeps the original look", async t => {
  const s = studio(t);
  const { root } = await s.mountIt();
  await press(root.root.findByProps({ title: "Generate avatar" }));
  await act(async () => root.root.findByType("TextInput" as never).props.onChangeText("A ghost"));
  await press(root.root.findByProps({ title: "Generate" }));
  await press(root.root.findByProps({ title: "Cancel" }));
  assert.equal(s.pending[0].signal.aborted, true);
  await act(async () => s.pending[0].resolve({ id: "face-x", name: "Boo", preview: PNG, token: "late" }));
  assert.equal(root.root.findAllByType("Image" as never).length, 0);
  assert.equal(root.root.findByType("Sheet" as never).props.actionDisabled, true, "nothing changed");
  await press(root.root.findByProps({ title: "Generate avatar" }));
  assert.equal(root.root.findByType("TextInput" as never).props.value, "", "it opens fresh");
});

test("a Save that answers after the panel closed chooses nothing", async t => {
  const s = studio(t);
  const { root } = await s.mountIt();
  await press(root.root.findByProps({ title: "Generate avatar" }));
  await act(async () => root.root.findByType("TextInput" as never).props.onChangeText("A bee"));
  await press(root.root.findByProps({ title: "Generate" }));
  await act(async () => s.pending[0].resolve({ id: "face-a", name: "Buzz", preview: PNG, token: "t1" }));
  let finish!: (id: string) => void;
  s.state.saveReply = new Promise(resolve => { finish = resolve; });
  await press(root.root.findByProps({ title: "Save" }));
  await press(root.root.findByProps({ title: "Cancel" }));
  await act(async () => finish("face-late"));
  assert.equal(root.root.findByType("Sheet" as never).props.actionDisabled, true);
});

test("losing the capability or leaving the Studio stops a drawing", async t => {
  const s = studio(t);
  const screen = await s.mountIt();
  const { root } = screen;
  await press(root.root.findByProps({ title: "Generate avatar" }));
  await act(async () => root.root.findByType("TextInput" as never).props.onChangeText("A fox"));
  await press(root.root.findByProps({ title: "Generate" }));
  s.state.available = false;
  await act(async () => root.update(s.render()));
  assert.equal(s.pending[0].signal.aborted, true);
  assert.equal(root.root.findAllByType("TextInput" as never).length, 0);

  s.state.available = true;
  await act(async () => root.update(s.render()));
  await press(root.root.findByProps({ title: "Generate avatar" }));
  await act(async () => root.root.findByType("TextInput" as never).props.onChangeText("A fox"));
  await press(root.root.findByProps({ title: "Generate" }));
  await screen.unmount();
  assert.equal(s.pending[1].signal.aborted, true);
});
