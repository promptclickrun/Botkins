// The one header of every chat (src/features/face/FaceChatHeader.tsx): the menu, the live face that
// opens the profile and the model's mark, in the bot's own colors, and the sideways swipe between
// bots (BotSwipe.tsx, chat/FeedTouch.tsx).
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { act, createContext, createElement as el, type ReactNode } from "react";
import { FACE_BANDS, faceColors } from "../../desktop/src/shared/face";
import { canPickModel, faceChatColors, neighbor, threadTitle } from "../src/features/face/faceChat";
import { turnRelease } from "../src/features/chat/messageSwipe";
import { contrast, THEMES } from "../src/ui/themes";
import { screenSwipeOptions } from "../src/ui/edgeSwipe";
import * as touchTargets from "../src/ui/touchTargets";
import { mount, phoneModule } from "./render-phone";
import { findSpills, layoutBoxes } from "./yoga-layout";

const bot = { id: "rh~mini~a", name: "Glory", look: { head: "mallow", palette: "original" } };
const source = (path: string) => readFileSync(resolve(__dirname, "../src", path), "utf8");

function load({ height = 844, touch = 44, motion = true, state = {} as Record<string, unknown> } = {}) {
  const pushed: string[] = [];
  // Each press of Menu asks for the panel, which says when it is shown (tests/pull-panel.test.ts).
  const menus: ((shown: boolean) => void)[] = [];
  const module = phoneModule("../src/features/face/FaceChatHeader", {
    "@/features/home/BotSidebarContext": { useBotSidebar: () => null },
    "expo-router": { router: { push: (to: string) => pushed.push(to) } },
    "lucide-react-native": { ListChecks: "ListChecks", Menu: "MenuIcon", Phone: "Phone", PhoneOff: "PhoneOff", Sparkles: "Sparkles", Users: "Users" },
    "react-native": { View: "View", Pressable: "Pressable", Keyboard: { dismiss() {} } },
    "react-native-reanimated": { __esModule: true, default: { View: "AnimatedView" }, useReducedMotion: () => !motion, withTiming: (x: number) => x, useDerivedValue: (read: () => number) => ({value: read()}), useAnimatedStyle: (style: () => object) => style() },
    "@/features/voice/VoiceAvatarTransition": { VoiceAvatarAnchor: "Anchor" },
    "@/data/botLook": { lookOf: (b: typeof bot) => b.look, colorOf: () => "#888888" },
    "@/state/prefs": { usePrefs: () => "clean" },
    "@/state/hooks": {
      useBot: (id?: string) => id && { ...bot, id }, useChat: () => state.chat, usePart: () => state.projects, useCapability: () => true,
    },
    "@/ui": { BackdropLayer: "Backdrop", BotAvatar: "Avatar", Glass: "Glass", IconButton: "IconButton", ProviderIcon: "ProviderIcon", Tap: "Tap", T: "T",
      radius: { pill: 999 }, space: { xs: 4, sm: 8, md: 12 }, tint: (color: string) => color, useShape: () => ({ viewport: { height } }), useTheme: () => ({ dark: false, colors: { ink: "ink", danger: "danger" } }),
      useFaceMotion: (_ref: unknown, on: boolean) => motion && on },
    "@/ui/theme": { ChatAccent: createContext(null) },
    "@/ui/touchTargets": touchTargets,
    "./BotSwipe": { BotSwipe: "BotSwipe" },
    "./FaceFlight": { FlightTarget: "FlightTarget" },
    "./FaceMenu": { menuPanel: (onShow: (shown: boolean) => void) => { menus.push(onShow); return {}; } },
    "./tokens": { FACE_TOUCH: touch, useFaceType: () => ({ label: { fontSize: 14 } }) },
  });
  return { ...module, pushed, menus };
}
const model = { family: "claude", name: "Opus", effort: "High" };
const resize = (tree: { findAll: (match: (node: never) => boolean) => { props: Record<string, never> }[] }, width: number) => act(async () => {
  const row = tree.findAll((node: { type: unknown; props: Record<string, unknown> }) => node.type === "View" && !!node.props.onLayout)[0];
  (row.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width, height: 60 } } });
});

test("the header is a menu, the bot's face and the model's mark, each a full touch target", async t => {
  const { FaceChatHeader, pushed } = load();
  const picks: string[] = [];
  const screen = await mount(el(FaceChatHeader, { bot, model, onModel: () => picks.push("model") }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  for (const view of tree.findAllByType("View")) assert.equal([view.props.style].flat().some((style) => style?.backgroundColor), false, "no fill behind the header: the frost fades the text");
  assert.equal(tree.findByProps({ label: "Menu" }).props.size, 44);
  assert.equal(tree.findByType("Avatar").props.size, 60);
  assert.equal(tree.findAllByType("T").length, 0, "one bot: its face says who");
  const mark = tree.findByProps({ testID: "face-model" });
  assert.equal(mark.props.accessibilityLabel, "Model, Opus, High");
  assert.equal(mark.findByType("Glass").props.style.width, 44);
  assert.equal(mark.findByType("ProviderIcon").props.provider, "claude");
  await act(async () => mark.props.onPress());
  assert.deepEqual(picks, ["model"]);
  await act(async () => tree.findByProps({ testID: "face-avatar" }).props.onPress());
  assert.deepEqual(pushed, [{ pathname: "/face-profile", params: { bot: "rh~mini~a", from: "chat" } }]);

  const small = await mount(el(load({ height: 390, touch: 48 }).FaceChatHeader, { bot }));
  t.after(small.unmount);
  assert.equal(small.root.root.findByType("Avatar").props.size, 48, "smaller on a phone on its side");
  assert.equal(small.root.root.findByProps({ label: "Menu" }).props.size, 48, "Android's own least target");
  assert.equal(small.root.root.findAllByProps({ testID: "face-model" }).length, 0, "no mark until the chat is there");
});

test("the same main face joins the optional glass name when reading, with a steady layout", async t => {
  for (const motion of [false, true]) {
    const { FaceChatHeader } = load({ motion });
    const header = (compact: boolean, showNameAndRole: boolean, role = "Chief of Staff") => el(FaceChatHeader, {
      bot: { ...bot, role }, identity: { compact, showNameAndRole }, model, onModel() {},
    });
    const screen = await mount(header(false, true));
    t.after(screen.unmount);
    const tree = screen.root.root;
    const avatar = tree.findByType("Avatar");
    const label = () => tree.findByProps({ testID: "face-identity" });
    assert.equal(label().props.children, "Glory · Chief of Staff");
    assert.equal(label().props.numberOfLines, 1);
    const size = () => tree.findAllByType("AnimatedView").find(el => el.props.style?.transform?.some((entry: {scale?: number}) => entry.scale))?.props.style.transform[1].scale;
    assert.equal(size(), 1);
    await act(async () => screen.root.update(header(true, true)));
    assert.equal(tree.findByType("Avatar"), avatar);
    assert.equal(size() * avatar.props.size, 24);
    assert.equal(label().props.children, "Glory · Chief of Staff");
    await act(async () => screen.root.update(header(true, true, " ")));
    assert.equal(label().props.children, "Glory");
    for (const compact of [true, false]) {
      await act(async () => screen.root.update(header(compact, false)));
      assert.equal(tree.findAllByProps({ testID: "face-identity" }).length, 0);
      assert.equal(tree.findByType("Avatar"), avatar);
      assert.equal(tree.findByProps({ testID: "face-avatar" }).props.accessibilityLabel, "Glory, profile");
    }
  }
});

test("a channel shows its Lead and its name, and the name edits the channel", async t => {
  const { FaceChatHeader, pushed } = load();
  const did: string[] = [];
  const options = (_: unknown, face: (open: () => void) => ReactNode) => face(() => did.push("options"));
  const screen = await mount(el(FaceChatHeader, { bot, title: "Fieldnotes", onTitle: () => did.push("edit"), options }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  assert.equal(tree.findByType("T").props.children, "Fieldnotes");
  assert.equal(tree.findByType("Avatar").props.size, 44);
  assert.equal(tree.findByProps({ testID: "face-avatar" }).props.accessibilityLabel, "Glory, Lead of Fieldnotes, profile");
  await act(async () => tree.findByProps({ testID: "face-title" }).props.onPress());
  await act(async () => tree.findByProps({ testID: "face-title" }).props.onLongPress());
  await act(async () => tree.findByProps({ testID: "face-avatar" }).props.onPress());
  assert.deepEqual([did, pushed.length], [["edit", "options"], 1]);
  await act(async () => screen.root.update(el(FaceChatHeader, { bot, title: "Trip", options })));
  await act(async () => tree.findByProps({ testID: "face-title" }).props.onPress());
  assert.deepEqual(did, ["edit", "options", "options"], "without the right to edit, the name opens the options");
});

test("a channel wears its Lead's face and color, a project's chat its coordinator's", async t => {
  const lead = async (state: Record<string, unknown>) => {
    const { useFaceLead } = load({ state });
    let id: string | undefined;
    const Probe = () => { id = useFaceLead("c")?.id; return null; };
    const screen = await mount(el(Probe));
    t.after(screen.unmount);
    return id;
  };
  assert.equal(await lead({ chat: { botId: "lead", botIds: ["x", "lead"], topicChannel: {} } }), "lead");
  const projects = [{ id: "p", coordinator: { botId: "boss" } }];
  assert.equal(await lead({ chat: { botId: "a", projectId: "p", projectChat: true }, projects }), "boss");
  assert.equal(await lead({ chat: { botId: "a", projectId: "p" }, projects }), "a", "a thread in a project keeps its own bot");
});

test("someone who may not change the model sees it, with nothing to press", async t => {
  const { FaceChatHeader } = load();
  const screen = await mount(el(FaceChatHeader, { bot, model }));
  t.after(screen.unmount);
  const mark = screen.root.root.findByProps({ testID: "face-model" });
  assert.equal(mark.type, "View");
  assert.equal(mark.props.accessibilityRole, "image");
  assert.equal(mark.props.accessibilityLabel, "Model, Opus, High");
});

test("a chat's model can be changed by whoever manages bots there, on their own chat, while the computer is on", () => {
  const picker = (live = true, access = {}) => ({ live, access: { manage: true, member: false, ...access } });
  assert.equal(canPickModel({}, picker()), true);
  assert.equal(canPickModel(undefined, picker()), false);
  assert.equal(canPickModel({}, picker(false)), false, "offline");
  assert.equal(canPickModel({}, picker(true, { manage: false })), false);
  assert.equal(canPickModel({ projectChat: true }, picker()), false);
  const member = picker(true, { member: true, memberId: "m1" });
  assert.equal(canPickModel({ createdBy: "m1" }, member), true);
  assert.equal(canPickModel({ createdBy: "owner" }, member), false);
});

test("the face moves only while the chat is in front with nothing over it", async t => {
  const { FaceChatHeader, menus, pushed } = load();
  const screen = await mount(el(FaceChatHeader, { bot, state: "thinking" }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const moves = () => tree.findByType("Avatar").props.calm;
  assert.equal(moves(), true);
  await act(async () => tree.findByProps({ label: "Menu" }).props.onPress());
  await act(async () => menus.at(-1)!(true));
  assert.equal(moves(), false, "covered by the menu");
  await act(async () => menus.at(-1)!(false));
  assert.equal(moves(), true);
  await act(async () => screen.root.update(el(FaceChatHeader, { bot, docked: true })));
  assert.equal(moves(), false, "the voice dock has it");
  await act(async () => screen.root.update(el(FaceChatHeader, { bot, active: false })));
  assert.equal(moves(), false);
  await act(async () => tree.findByProps({ testID: "face-avatar" }).props.onPress());
  assert.deepEqual(pushed, [], "a second tap while the profile opens does nothing");
  const still = await mount(el(load({ motion: false }).FaceChatHeader, { bot }));
  t.after(still.unmount);
  assert.equal(still.root.root.findByType("Avatar").props.calm, false, "Reduce Motion");
});

test("ongoing work is a small movement, and a reaction plays in full", async t => {
  const { FaceChatHeader } = load();
  const screen = await mount(el(FaceChatHeader, { bot, state: "working" }));
  t.after(screen.unmount);
  const face = () => screen.root.root.findByType("Avatar").props;
  assert.deepEqual([face().calm, face().animated], [true, undefined]);
  for (const state of ["love", "completed"]) {
    await act(async () => screen.root.update(el(FaceChatHeader, { bot, state })));
    assert.deepEqual([face().calm, face().animated, face().still], [undefined, true, false], state);
  }
});

test("a band lands on a bot's own chat, not on a channel's Lead or a face on the voice dock", async t => {
  const { FaceChatHeader } = load();
  const screen = await mount(el(FaceChatHeader, { bot }));
  t.after(screen.unmount);
  const target = () => screen.root.root.findByType("FlightTarget").props;
  assert.equal(target().bot, bot);
  assert.match(target().colors.fill, /^#[0-9a-f]{6}$/);
  await act(async () => screen.root.update(el(FaceChatHeader, { bot, title: "Launch" })));
  assert.equal(target().bot, undefined);
  await act(async () => screen.root.update(el(FaceChatHeader, { bot, docked: true })));
  assert.equal(target().bot, undefined);
});

test("the chat's work sits beside the model while there is room, and otherwise in the options", async t => {
  const { FaceChatHeader } = load();
  const progress = { fraction: "2/5", spoken: "Todos, 2 of 5" };
  let overflow: { todos: boolean; agents: boolean } | undefined;
  const screen = await mount(el(FaceChatHeader, { bot, model, todos: { progress, onPress() {} }, agents: { onPress() {} },
    options: (next: typeof overflow, face: (open: () => void) => ReactNode) => { overflow = next; return face(() => {}); } }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const buttons = () => tree.findAllByType("Pressable").map((node) => node.props.accessibilityLabel);
  await resize(tree as never, 402);
  assert.deepEqual([buttons(), overflow], [["Todos, 2 of 5", "Agents"], { todos: false, agents: false }]);
  await resize(tree as never, 240);
  assert.deepEqual([buttons(), overflow], [[], { todos: true, agents: true }]);
});

test("holding the face opens the chat's options, and a screen reader has them and the other bots as actions", async t => {
  const { FaceChatHeader } = load();
  let opened = 0;
  const steps: number[] = [];
  const header = el(FaceChatHeader, { bot, options: (_: unknown, face: (open: () => void) => ReactNode) => face(() => { opened++; }) });
  const screen = await mount(el(touchTargets.BotTurn.Provider, { value: { step: (by) => steps.push(by), x: { value: 0 } as never } }, header));
  t.after(screen.unmount);
  const face = screen.root.root.findByProps({ testID: "face-avatar" }).props;
  face.onLongPress();
  assert.deepEqual(face.accessibilityActions.map((action: { name: string }) => action.name), ["options", "next", "previous"]);
  for (const actionName of ["options", "next", "previous"]) face.onAccessibilityAction({ nativeEvent: { actionName } });
  assert.deepEqual([opened, steps], [2, [1, -1]]);
});

test("nothing spills and the face stays centered, from the narrowest phone to a tablet, with a long name", async t => {
  const { FaceChatHeader } = load();
  const progress = { fraction: "12/15", spoken: "Todos" };
  for (const title of [undefined, "Fieldnotes, issue 08: ferries and lighthouses of the outer islands"]) {
    const screen = await mount(el(FaceChatHeader, { bot, title, model, onModel() {}, call: title ? undefined : { active: false, onPress() {} }, todos: { progress, onPress() {} }, agents: { onPress() {} } }));
    t.after(screen.unmount);
    for (const width of [320, 375, 393, 430, 744]) {
      await resize(screen.root.root as never, width);
      const tree = screen.root.toJSON() as never;
      assert.deepEqual(await findSpills(tree, width), [], `${title ? "channel" : "bot"} at ${width}`);
      const boxes = await layoutBoxes(tree, width, 100);
      const face = boxes.find((box) => box.label.includes("Avatar") || (box.width === 60 && box.height === 60))!;
      if (!title) assert.ok(Math.abs(face.x + face.width / 2 - width / 2) <= 1, `centered at ${width}: ${face.x + face.width / 2}`);
    }
  }
});

test("a chat in a sheet has the sheet's controls in the menu's place", async t => {
  const { FaceChatHeader } = load();
  const screen = await mount(el(FaceChatHeader, { bot, leading: el("Close") }));
  t.after(screen.unmount);
  assert.equal(screen.root.root.findAllByType("Close").length, 1);
  assert.equal(screen.root.root.findAllByProps({ label: "Menu" }).length, 0);
});

test("a swipe goes along the roster and stops at its ends", () => {
  const roster = ["a", "b", "c"];
  assert.deepEqual([neighbor(roster, "a", 1), neighbor(roster, "c", 1), neighbor(roster, "a", -1), neighbor(roster, "gone", 1)], ["b", undefined, undefined, undefined]);
  assert.deepEqual([turnRelease(-70, 0), turnRelease(70, 0), turnRelease(-40, 0)], [1, -1, 0]);
  assert.deepEqual([turnRelease(-30, -900), turnRelease(-30, 900), turnRelease(-10, -2000)], [1, 0, 0], "a flick counts, but not one that turned back or barely moved");
  for (const reduceMotion of [false, true]) assert.equal(screenSwipeOptions("main", { reduceMotion }).gestureEnabled, true, "the system's edge swipe still goes back Home");
});

test("the bot's color stays readable in every theme, light and dark, for the kit's bots and custom ones", () => {
  const kit = Object.keys(FACE_BANDS).map((head) => faceColors({ head, palette: "original" }, "#888888"));
  const custom = ["#000000", "#ffffff", "#808080", "#ff0000", "#00ff00", "#0000ff", "#ffff00", "#b45432"].map((shell) => faceColors({ head: "x", palette: "custom" }, shell));
  for (const face of [...kit, ...custom]) for (const theme of THEMES) for (const dark of [false, true]) {
    const colors = dark ? theme.dark : theme.light;
    const chat = faceChatColors(face, dark, colors.canvas);
    const said = `${face.fill} ${theme.id} ${dark ? "dark" : "light"}`;
    assert.ok(contrast(chat.onBubble, chat.bubble) >= 4.5, "bubble " + said);
    assert.ok(contrast(chat.onSend, chat.send) >= 4.5, "Send " + said);
    if (!dark) assert.equal(chat.onSend, "#ffffff", "a white icon in light");
    assert.ok(contrast(colors.ink, chat.top) >= 7, "ink at the top " + said);
    assert.equal(chat.top, colors.canvas, "no accent over the header " + said);
    assert.equal(chat.canvas, colors.canvas);
  }
});

test("a chat's colors reach everything drawn in it, one theme object at a time", async t => {
  const seen: { colors: Record<string, string> }[] = [];
  const prefs = { mode: "light", textSize: 17, controlSize: "regular", font: "system" };
  const theme = phoneModule("../src/ui/theme", {
    "react-native": { Platform: { OS: "ios", select: (all: Record<string, unknown>) => all.ios }, useColorScheme: () => "light" },
    "@/state/prefs": { usePrefs: (pick: (p: object) => unknown) => pick(prefs) },
  });
  const Probe = () => { seen.push(theme.useTheme()); return null; };
  const chat = faceChatColors(faceColors(bot.look, "#888888"), false, THEMES[0].light.canvas);
  const screen = await mount(el("Screen", null, el(Probe), el(theme.ChatAccent.Provider, { value: chat }, el(Probe), el(Probe))));
  t.after(screen.unmount);
  const [plain, first, second] = seen;
  assert.notEqual(plain.colors.bubble, chat.bubble, "outside the chat nothing changes");
  assert.deepEqual([first.colors.canvas, first.colors.bubble, first.colors.onBubble], [chat.canvas, chat.bubble, chat.onBubble]);
  assert.equal(first.colors.ink, plain.colors.ink);
  assert.equal(first, second);
});

test("no chat has another header: not a page, a pane, a sheet or one that is still loading", () => {
  const screen = source("features/chat/ChatScreen.tsx");
  assert.equal(screen.match(/<FaceChatHeader\b/g)?.length, 3, "the loading page, the loading sheet and the chat");
  assert.doesNotMatch(screen, /headerShown: true|headerTitle|headerRight|<PhoneMenu|<Ellipsis/);
  // Beside the chat the mark also closes the model. "/model" only opens it.
  assert.match(screen, /toggleModel = modelBeside \? \(\) => setPage\(undefined\) : pickModel;[\s\S]*onModel=\{toggleModel\}[\s\S]*onModel=\{pickModel\}/, "the mark and /model open the same sheet");
  for (const gone of ["features/chat/BotChatHeader.tsx", "features/home/BotRail.tsx"]) assert.equal(existsSync(resolve(__dirname, "../src", gone)), false);
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]);
  for (const file of files(resolve(__dirname, "../src"))) if (/\.tsx?$/.test(file)) assert.doesNotMatch(readFileSync(file, "utf8"), /BotChatHeader|BotRail|composer-model/, file);
});

test("the call button sits left of the model, turns red during a call, and works at any time", async t => {
  const { FaceChatHeader } = load();
  const did: string[] = [];
  const header = (active: boolean) => el(FaceChatHeader, { bot, model, onModel() {}, call: { active, onPress: () => did.push("call") } });
  const screen = await mount(header(false));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const button = () => tree.findByProps({ testID: "face-call" });
  assert.equal(button().props.accessibilityLabel, "Start voice call");
  assert.equal(button().findByType("Glass").props.style.width, 44);
  const order = tree.findAll(node => node.type === "Tap" && ["face-call", "face-model"].includes(node.props.testID)).map(node => node.props.testID);
  assert.deepEqual(order, ["face-call", "face-model"]);
  await act(async () => button().props.onPress());
  await act(async () => screen.root.update(header(true)));
  assert.equal(button().props.accessibilityLabel, "End voice call");
  assert.equal(button().findByType("View").props.style[1].backgroundColor, "danger");
  assert.equal(button().findAllByType("PhoneOff").length, 1);
  await act(async () => button().props.onPress());
  assert.deepEqual(did, ["call", "call"]);
});

test("with the Touch Bar the header leaves the menu, call and model picker to it", async t => {
  const { FaceChatHeader } = load();
  const header = (props: object) => el(FaceChatHeader, { bot, model, onModel() {}, call: { active: false, onPress() {} }, ...props });
  const screen = await mount(header({ inBar: true }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const count = (testID: string) => tree.findAllByProps({ testID }).length;
  const menus = () => tree.findAllByProps({ label: "Menu" }).length;
  assert.deepEqual([menus(), count("face-call"), count("face-model")], [0, 0, 0]);
  assert.equal(tree.findAllByType("Glass").length, 0, "no empty pill where they were");
  assert.ok(count("face-avatar"), "the face stays");
  await act(async () => screen.root.update(header({ inBar: false })));
  assert.deepEqual([menus(), !!count("face-call"), !!count("face-model")], [1, true, true]);
  // Someone who can't change the model has no button for it in the bar: the mark stays.
  await act(async () => screen.root.update(header({ inBar: true, onModel: undefined })));
  assert.equal(tree.findByProps({ testID: "face-model" }).props.accessibilityRole, "image");
});

test("the mark opens the picker's panel where there is one, and the sheet's way otherwise", async t => {
  const { FaceChatHeader } = load();
  const did: string[] = [];
  const header = (modelPanel?: () => unknown) => el(FaceChatHeader, { bot, model, onModel: () => did.push("sheet"), modelPanel: modelPanel as never });
  const screen = await mount(header(() => { did.push("panel"); return {}; }));
  t.after(screen.unmount);
  const press = () => act(async () => screen.root.root.findByProps({ testID: "face-model" }).props.onPress());
  await press();
  await act(async () => screen.root.update(header()));
  await press();
  assert.deepEqual(did, ["panel", "sheet"]);
});

test("any chat but a bot's main one shows its title in a pill under the face, once", async t => {
  const { FaceChatHeader } = load();
  const did: string[] = [];
  const long = "Deploy checklist for the next release, with every platform";
  const header = (about?: string, title?: string) => el(FaceChatHeader, { bot, about, title, options: (_: unknown, face: (open: () => void) => unknown) => face(() => did.push("options")) as never });
  const screen = await mount(header(undefined));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const pills = () => tree.findAllByProps({ testID: "face-thread" });
  const label = () => tree.findByProps({ testID: "face-avatar" }).props.accessibilityLabel;
  const heldPlace = () => tree.findAllByProps({ testID: "face-thread-space" }).length;
  assert.deepEqual([pills().length, heldPlace()], [0, 0], "the main chat");

  // No title yet: nothing to see, and its place is kept so the conversation doesn't move when it comes.
  await act(async () => screen.root.update(header("")));
  assert.deepEqual([pills().length, heldPlace()], [0, 1]);
  await act(async () => screen.root.update(header("Release notes")));
  assert.equal(heldPlace(), 0);
  const pill = () => pills()[0]!;
  assert.equal(pill().props.accessibilityLabel, "Release notes");
  assert.equal(pill().findByType("T").props.numberOfLines, 1);
  assert.equal(pill().findByType("Glass").props.style.borderRadius !== undefined, true);
  assert.equal(label(), "Glory, profile", "the title is read once, on the pill");
  await act(async () => pill().props.onPress());
  assert.deepEqual(did, ["options"]);
  await act(async () => screen.root.update(header(long)));
  assert.equal(pill().findByType("T").children.join(""), long, "a rename shows; a long one is cut by the line");
  // A channel, a group or a project's chat names itself beside the face.
  await act(async () => screen.root.update(header(undefined, "Fieldnotes")));
  assert.deepEqual([pills().length, tree.findAllByProps({ testID: "face-title" }).length > 0], [0, true]);
});

test("which chats have a thread title: every one-bot chat but the main one, however it was opened", () => {
  assert.equal(threadTitle({ main: true, title: "Main chat" }, true), undefined);
  assert.equal(threadTitle({ title: " Release notes " }, true), "Release notes", "a side thread, a task's chat, or one a needs-you notification opened");
  assert.equal(threadTitle({ title: "" }, true), "", "no title yet");
  assert.equal(threadTitle({ title: "Fieldnotes" }, false), undefined, "a channel");
});

test("updates get one pill under the face, in a row with a side chat's title", async t => {
  const { FaceChatHeader } = load();
  const asked: unknown[] = [];
  const updates = { text: "3 updates · needs you", spoken: "3 updates from Alfie and Glory, needs you", needsYou: true, panel: (at: unknown) => { asked.push(at); return {}; } };
  const screen = await mount(el(FaceChatHeader, { bot, updates }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const pill = () => tree.findByProps({ testID: "face-updates" });
  assert.deepEqual([pill().props.accessibilityRole, pill().props.accessibilityLabel, pill().findByType("T").props.children], ["button", updates.spoken, updates.text]);
  assert.equal(tree.findAllByProps({ testID: "face-thread" }).length, 0, "a main chat has no title pill");
  await act(async () => pill().props.onPress());
  assert.equal(asked.length, 1, "a tap asks for the panel, under the pill");
  await act(async () => screen.root.update(el(FaceChatHeader, { bot, about: "Launch plan", updates })));
  const under = tree.findByProps({ testID: "face-under" });
  assert.deepEqual([under.props.style.flexWrap, under.findAllByProps({ testID: "face-thread" }).length, under.findAllByProps({ testID: "face-updates" }).length], ["wrap", 1, 1]);
  await act(async () => screen.root.update(el(FaceChatHeader, { bot, about: "Launch plan" })));
  assert.deepEqual([tree.findAllByProps({ testID: "face-updates" }).length, tree.findAllByProps({ testID: "face-thread" }).length], [0, 1], "seen: the title stays");
  await act(async () => screen.root.update(el(FaceChatHeader, { bot })));
  assert.equal(tree.findAllByProps({ testID: "face-under" }).length, 0);
});

test("what runs in the background gets a pill of its own beside the updates, and keeps it without them", async t => {
  const { FaceChatHeader } = load();
  const pill = (text: string) => ({ text, spoken: text, needsYou: false, runs: true, panel: () => ({}) });
  const screen = await mount(el(FaceChatHeader, { bot, background: pill("1 running in background"), updates: { ...pill("2 updates"), runs: false } }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const words = () => tree.findByProps({ testID: "face-under" }).findAllByType("T").map((one) => one.props.children);
  assert.deepEqual(words(), ["2 updates", "1 running in background"]);
  await act(async () => screen.root.update(el(FaceChatHeader, { bot, background: pill("3 running in background") })));
  assert.deepEqual(words(), ["3 running in background"]);
  await act(async () => screen.root.update(el(FaceChatHeader, { bot })));
  assert.equal(tree.findAllByProps({ testID: "face-under" }).length, 0, "nothing runs");
});
