// The Bots page, a bot's own space, Edit bot and the old links that now lead there (src/features/bots).
// The store, the roles and the shared rules are real; native views and other features' lists are stubs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import { EDIT_GROUPS, EDIT_TITLES } from "../src/features/bots/botSpace";
import { create } from "zustand";
import { can } from "../src/state/team";
import { useApp } from "../src/state/store";
import { rosterItems } from "../src/features/bots/roster";
import { faceButtons, pickFaceAction } from "../src/features/face/faceBar";
import { homeBots } from "../src/features/home/homeBot";
import { mount, phoneModule } from "./render-phone";

type Any = Record<string, any>;
const names = (own: Any = {}) => new Proxy(own, { get: (kept, key) => Reflect.get(kept, key) ?? (key === "__esModule" ? undefined : String(key)) });
const bot = (id: string, extra: Any = {}) => ({ id, name: "Bot " + id, role: "", instructions: "", hostId: "local", ...extra });
const some = (count: number) => Array.from({ length: count }, (_, index) => bot(String(index + 1)));
const CAPS = ["main-chat-v1", "artifacts-v1", "spaces-v1", "goal-workspaces-v1", "files-v1", "model-failover-v1", "proactive-v1", "team-people-v1"];
const viewer = { me: { memberId: "alice", role: { perms: { agents: ["view"], chats: ["view"] } } } };

/** The phone after a sync. `member`: someone who may only look. */
function sync(parts: Any = {}, { member = false, link = "online", synced = true }: { member?: boolean; link?: string; synced?: boolean } = {}) {
  act(() => useApp.setState({
    synced, link, unified: false, unifiedHosts: [], pairing: { serverId: "desk", name: "Studio" },
    parts: { meta: { serverId: "desk", name: "Studio", capabilities: CAPS, you: member ? { kind: "member", memberId: "alice" } : { kind: "owner" } }, ...(member && { team: viewer }), chats: [], ...parts },
  } as never));
}

function phone(params: Any = {}, { routes = ["bots"], kept, refuse }: { routes?: string[]; kept?: { id: string; name: string }; /** A call the computer turns down. */ refuse?: string } = {}) {
  const went: [string, any][] = [], opened: string[] = [], called: [string, ...any[]][] = [], alerts: any[] = [];
  let prefs: Any = kept ? { primaries: { [JSON.stringify(["desk", "owner"])]: kept, [JSON.stringify(["desk", "alice"])]: kept } } : {};
  const go = (how: string) => (to: any) => went.push([how, to]);
  const api = new Proxy({}, { get: (_, name) => async (...args: any[]) => { called.push([String(name), ...args]); if (name === refuse) throw new Error("refused"); return true; } });
  const part = (key: string) => useApp((state) => (state.parts as Any)[key]);
  const base: Any = {
    "@/ui/useShape": { useTablet: () => true }, "./PhoneBots": { PhoneBots: "PhoneBots" },
    "expo-router": { router: { push: go("push"), replace: go("replace"), dismissTo: go("dismissTo"), setParams: go("setParams"), back: () => go("back")("") }, useLocalSearchParams: () => params, useIsFocused: () => true, useNavigation: () => ({ getState: () => ({ routeNames: routes }) }) },
    "react-native": names({
      StyleSheet: { hairlineWidth: 1 }, Alert: { alert: (...args: any[]) => alerts.push(args) },
      FlatList: ({ data, renderItem, keyExtractor, ListHeaderComponent, ListEmptyComponent, ListFooterComponent }: Any) =>
        el("List" as never, null, ListHeaderComponent, data.length ? data.map((item: any, i: number) => el("Item" as never, { key: keyExtractor(item, i) }, renderItem({ item }))) : ListEmptyComponent, ListFooterComponent),
    }),
    "@react-native-menu/menu": names(), "lucide-react-native": names(),
    "@/state/hooks": {
      usePart: part, useBots: () => part("bots") ?? [], useBot: (id: string) => part("bots")?.find((one: any) => one.id === id), useChats: () => part("chats") ?? [],
      useCan: (scope: never, action: string) => useApp((state) => can(state.parts as never, scope, action)), useMember: () => part("meta")?.you.kind === "member",
      useCanArrange: () => true, useReady: () => useApp((state) => state.synced), useOnline: () => true, useSettings: () => part("settings"), useSkills: () => [], useRoutines: () => part("routines") ?? [],
      useCapability: (name: string) => CAPS.includes(name), useHostCapability: () => true, useHostMember: () => part("meta")?.you.kind === "member",
      useBotActivity: () => "idle", useModelsFor: () => ({}), useProvidersFor: () => ({}),
    },
    "@/state/link": { api, attempt: (work: Promise<unknown>) => work.catch(() => undefined), wake: async () => {}, hostView: () => ({ parts: {} }) },
    "@/state/prefs": { usePrefs: Object.assign((pick: any) => pick(prefs), { getState: () => prefs }), usePrefsReady: () => true, setPrefs: (next: Any) => { prefs = { ...prefs, ...next }; } },
    "@/ui": names({
      space: {}, useTheme: () => ({ colors: {} }), useTextPrompt: () => ({ ask() {}, node: null }), useFaceMotion: () => true,
      FaceViewport: ({ children }: Any) => children({ onScroll() {} }),
    }),
    "@/data/botLook": { lookOf: () => ({ head: "orbit", palette: "original" }), colorOf: () => "#888888" },
    "@/features/face/FacePage": { FacePage: ({ title, actions, children, back, glassMenu, toolbar }: Any) => el("Page" as never, { title, back, glassMenu, toolbar }, actions, children) },
    "@/features/face/tokens": { useFaceType: () => ({ display: {} }), FACE_TOUCH: 44 }, "@/features/face/FaceHome": { openFace: (id: string) => opened.push("main " + id) },
    "@/features/chat/open": { openBotChat: (id: string) => opened.push("chat " + id), newBotChat() {} }, "@/features/chat/navigate": { openChat: (id: string) => opened.push("chat " + id) },
    "@/features/chat/unread": { isUnreadChat: () => false },
    "@/features/home/useWorkAccess": {
      useWorkAccess: () => {
        const chat = part("meta")?.you.kind === "owner";
        return () => ({ view: true, live: true, arrangeBots: true, personId: chat ? "owner" : "alice", chat, createChat: true, viewChats: true });
      },
      useWorkViewers: () => ({ botHosts: part("meta")?.you.kind === "owner" ? [{}] : [] }),
    },
    "@/features/home/homeBot": { homeBots, canUseChat: (one: any) => one.chat },
    "@/features/home/useHeldOrder": { useHeldOrder: (bots: any) => ({ shown: bots, carry: (id: string, _: unknown, send: unknown) => called.push(["carry", id, send]) }) },
    "@/features/home/BotBoard": { BotMenu: ({ children }: Any) => children },
    "./menus": { toggleHidden: (one: any) => called.push(["hide", one.id]), moveToSection: () => ({}), sectionActions: () => [] },
  };
  // The real rules for what waits on the person. Only their list is a stub.
  base["@/features/face/useFaceAttention"] = phoneModule("../src/features/face/useFaceAttention", {
    "@/features/home/homeBot": { homeBots: (list: unknown) => list },
    "@/features/home/briefActivity": phoneModule("../src/features/home/briefActivity", { "@/features/chat/sections": {}, "@/state/team": require("../src/state/team"), "@/state/unified": require("../src/state/unified") }),
    "@/state/link": { pooledEntries: () => [] }, "@/state/store": { useApp }, "@/state/unified": require("../src/state/unified"),
    "@/state/useInboxDay": { useInboxDay: () => new Date().setHours(0, 0, 0, 0) },
  });
  base["@/features/face/FaceAttention"] = { FaceAttention: "Waiting", openAttention: (item: any) => opened.push("item " + (item.requestId ?? item.itemId)) };
  const use = (path: string, more: Any = {}) => phoneModule("../src/features/bots/" + path, { ...base, ...more });
  const scroll = { FaceSection: ({ title, count, onOpen, children }: Any) => el("Section" as never, { title, count, onOpen }, children as ReactNode), FaceScroll: "Scroll", useFaceInsets: () => ({}) };
  base["./FaceScroll"] = scroll;
  base["./primary"] = use("primary");
  base["./removeBot"] = use("removeBot");
  const kit = () => {
    const quiet = { ...base, "./BotEdit": { BotEdit: "Edit" }, "./BotActivityItem": names() };
    return phoneModule("../src/features/bots/BotPage", {
      ...quiet, "@/features/artifacts/ArtifactBits": names(), "@/features/artifacts/ArtifactList": names(), "@/features/artifacts/data": { useArtifactList: () => ({ loaded: false, items: [] }) },
      "@/features/spaces/data": { useBotSpaces: () => ({ on: true, spaces: [], count: 0 }) }, "@/features/spaces/icons": {}, "@/features/spaces/logic": {}, "@/features/spaces/Spaces": names(),
      "@/features/today/GoalWorkspace": { openGoal: (id: string) => opened.push("goal " + id) }, "@/features/today/Today": { BotCards: "Cards", makeSeenSignal: () => ({ scrolled() {} }) },
      "@/features/work/Activity": names(), "@/features/work/TasksPage": names(), "@/features/work/Work": { TaskRow: "TaskRow", useOwnTasks: () => part("tasks") },
      "@/state/time": { ago: () => "" },
    }).default;
  };
  const edit = () => use("BotEdit", {
    "@/features/chat/agentBubble": { isValidHexColor: () => false, bubbleLabelFor: () => "" }, "@/features/models/shared": { describeChoice: () => ({}), defaultProviderOf() {} },
    "@/state/files": {}, "@/state/push": { usePush: () => ({}), usePushPrefs: () => null }, "@/state/pushPrefs": { isBotMuted: () => false }, "@/state/time": { cadenceLabel: () => "" },
    "@/features/voice/prefs": { usePhoneVoice() {} }, "@/features/voice/settings/summary": { botVoiceSummary: () => "" }, "@/features/voice/state": { useBotVoiceSupported: () => true, useVoiceSettings: () => undefined },
    "@/features/credentials/shared": { useSupported: () => true }, "@/features/skills/shared": { botSkills: () => [] }, "@/features/chat/people": { myself: () => "me" },
    "./projectAccess": { grantSummary: () => "" }, "./proactive": { peopleOf: () => ({}), proactiveStanding: () => "on", PROACTIVE_CAPABILITY: "proactive-v1" }, "./BotTools": { TOOL_POLICY_CAPABILITY: "tools" },
    "@/features/workflows/flowKit": { useFlows: () => part("flows") ?? [] },
  }).BotEdit;
  // Mount the compact list with the real disclosure logic, role checks and menu callbacks.
  const compact = () => {
    const useChatPrefs = create(() => ({ showRecentThreads: false }));
    const usePrefs = create<Any>(() => ({ ...prefs, hiddenBotSections: [] }));
    const shared = {
      ...base,
      "@/state/prefs": { usePrefs, setPrefs: usePrefs.setState, usePrefsReady: create(() => true) },
      "@/ui": names({ ...base["@/ui"], space: { xl: 20 }, radius: {}, useOnShow: (shown: boolean) => shown, tint: () => "",
        useShape: () => ({ viewport: { width: 393 }, left: 0, right: 0, margins: {} }) }),
      "@/features/chat/unread": require("../src/features/chat/unread"),
      "@/features/home/homeBot": require("../src/features/home/homeBot"),
      "@/ui/useShape": { useTablet: () => false },
    };
    const home = (name: string, extra: Any = {}) => phoneModule("../src/features/home/" + name, { ...shared, ...extra });
    const viewers = home("useWorkAccess");
    const page = {
      ...shared,
      "@/features/home/useWorkAccess": viewers,
      "./RosterFilter": use("RosterFilter", shared),
      "./useHiddenSections": use("useHiddenSections", shared),
      "./RosterHeading": use("RosterHeading", { ...shared, "./menus": use("menus") }),
      "./menus": use("menus"),
      "@/features/home/CreateMenu": home("CreateMenu", {
        "./useWorkAccess": viewers, "@/features/chat/useTopicChannelAccess": phoneModule("../src/features/chat/useTopicChannelAccess", { ...shared, "./people": {} }),
      }),
      "@/features/home/RosterLayout": home("RosterLayout"),
      "@/features/home/useSidebarBotActions": home("useSidebarBotActions", {
        "@/features/bots/BotMenuActions": use("BotMenuActions", { "./menus": use("menus") }),
      }),
      "@/features/home/useSidebarSections": home("useSidebarSections", {
        "@/features/channels/data": {}, "@/state/chatPrefs": { useChatPrefs }, "@/state/useAppActive": { useAppActive: (active: boolean) => active },
      }),
      "@/features/home/SidebarThread": home("SidebarThread", { "@/features/chat/threadMenu": { threadMenu: () => [] } }),
    };
    return { useChatPrefs, Bots: use("BotsPage", { ...page, "./PhoneBots": use("PhoneBots", page) }).default };
  };
  return { went, opened, called, alerts, compact, prefs: () => prefs, Bots: () => use("BotsPage").default, Bot: kit, Edit: edit, OldLink: () => use("OldLink").OldLink, Takeover: () => use("Takeover").default };
}

async function show(t: { after(run: () => unknown): void }, element: any) {
  const screen = await mount(element);
  t.after(screen.unmount);
  const tree = screen.root.root;
  const all = (type: string) => tree.findAll((node) => node.type === (type as never));
  return {
    ...screen, tree, all,
    labels: (start: string) => tree.findAll((node) => typeof node.type === "string" && [node.props.accessibilityLabel, node.props.label].some((text) => text?.startsWith?.(start))).map((node) => node.props.accessibilityLabel ?? node.props.label),
    press: (label: string) => act(async () => {
      const found = tree.findAll((node) => typeof node.type === "string" && !node.props.disabled && !!node.props.onPress && [node.props.accessibilityLabel, node.props.label, node.props.title].some((text) => text === label || text?.startsWith?.(label + ",")));
      assert.ok(found.length, "nothing to press called " + label);
      found[0]!.props.onPress();
    }),
    can: (label: string) => tree.findAll((node) => typeof node.type === "string" && node.props.label === label)[0]?.props.disabled !== true,
    rows: () => all("Row").map((row) => row.props.title),
    texts: () => all("T").map((node) => [node.props.children].flat().filter((part) => typeof part === "string").join("")),
  };
}

test("phone Bots keeps previews visible and expands each bot’s recent threads from a separate count", async t => {
  const now = Date.now();
  const bots = [bot("1", { role: "Chief of Staff" }), bot("2"), bot("3", { pinned: true, role: "EA" }), bot("4", { hidden: true, pinned: true })];
  const chats = [
    { id: "planning", title: "Planning", botId: "1", time: now, last: { time: now, text: "Your week is ready." } },
    { id: "old", title: "Over a month", botId: "1", time: now - 31 * 86_400_000 },
    { id: "main", title: "Main", botId: "2", time: now, main: true, last: { time: now, text: "**Ready** for review." } },
    { id: "channel", botId: "2", topicChannel: {}, time: now + 50, last: { time: now + 50, text: "Channel only" } },
    ...Array.from({ length: 12 }, (_, i) => ({ id: "t" + i, botId: "2", title: "Draft " + i, time: now - 50 + i, last: { time: now - 50 + i, text: "Older" } })),
  ];
  sync({ bots, chats });
  const app = phone();
  const { useChatPrefs, Bots } = app.compact();
  const page = await show(t, el(Bots));
  const avatars = () => page.all("BotAvatar").map(node => [node.props.bot.id, node.props.size]);
  const toggle = (showRecentThreads: boolean) => act(() => useChatPrefs.setState({ showRecentThreads }));
  const preview = page.labels("Bot 2,")[0];
  assert.match(preview, /Ready for review\., .+/);
  assert.deepEqual(avatars(), [["1", 104], ["3", 104], ["2", 54]]);
  assert.ok(page.texts().includes("Bot 1") && page.texts().includes("Bot 3"), "pins show the bots’ own names");
  assert.ok(!page.texts().includes("Chief of Staff") && !page.texts().includes("EA"), "roles do not replace names");
  assert.equal(page.all("Star").length, 0);
  assert.match(page.labels("Bot 1 · Chief of Staff")[0], /Primary bot/);
  assert.equal(page.all("Page")[0]!.props.back, false);
  assert.ok(page.all("Page")[0]!.props.glassMenu);
  assert.deepEqual(page.labels("Recent threads"), []);
  await page.press("Bot 1 · Chief of Staff");
  await page.press("Bot 2");
  assert.deepEqual(app.opened, ["main 1", "main 2"]);
  await toggle(true);
  assert.equal(page.labels("Bot 2,")[0], preview);
  const count = () => page.all("Tap").find(view => view.props.accessibilityLabel === "Recent threads for Bot 2")!.props;
  assert.equal(count().accessibilityState.expanded, false);
  assert.equal(count().accessibilityValue.text, "10 threads");
  assert.equal(page.all("MessagesSquare").length, 2);
  for (const button of page.all("Tap").filter(row => row.props.accessibilityLabel?.startsWith("Recent threads"))) {
    assert.equal(button.findAll(node => typeof node.type === "string" && node.type.startsWith("Chevron")).length, 0);
  }
  await page.press("Recent threads for Bot 1");
  assert.deepEqual(avatars(), [["1", 104], ["3", 104], ["1", 54], ["2", 54]], "an expanded pin has its own full bot row");
  assert.match(page.labels("Bot 1,")[0], /Your week is ready\., .+/);
  assert.equal(page.texts().filter(name => name === "Bot 1").length, 2, "pin and expanded row use the same name");
  await page.press("Recent threads for Bot 2");
  assert.equal(count().accessibilityState.expanded, true);
  assert.equal(page.all("MessageCircle").length, 11);
  assert.equal(page.labels("Bot 2,")[0], preview);
  assert.deepEqual(app.opened, ["main 1", "main 2"]);
  assert.deepEqual(page.labels("Draft "), Array.from({ length: 10 }, (_, i) => "Draft " + (11 - i)));
  assert.deepEqual(page.labels("Over a month"), []);
  assert.deepEqual(page.labels("Main"), []);
  await page.press("Planning");
  await page.press("Collapse threads for Bot 1");
  assert.deepEqual(avatars(), [["1", 104], ["3", 104], ["2", 54]]);
  assert.deepEqual(page.labels("Planning"), []);
  await page.press("Draft 11");
  assert.deepEqual(app.opened.slice(-2), ["chat planning", "chat t11"]);
  await toggle(false);
  assert.deepEqual(page.labels("Recent threads"), []);
  assert.deepEqual(page.labels("Draft "), []);
  assert.equal(page.labels("Bot 2,")[0], preview);
  await page.press("Search bots");
  const search = (text: string) => act(() => page.all("Field")[0]!.props.onChangeText(text));
  await search("Bot 4");
  assert.deepEqual(avatars(), []);
  assert.equal(page.all("EmptyState")[0]?.props.title, "No bot matches");
  await search("Chief");
  assert.deepEqual(avatars(), [["1", 54]]);
  await page.press("Close search");
  assert.deepEqual(avatars(), [["1", 104], ["3", 104], ["2", 54]]);
});

test("three large pinned faces stay inside their slots on narrow phones and on a Duo", async t => {
  sync({ bots: some(3).map(item => ({ ...item, pinned: true })) });
  const app = phone();
  const page = await show(t, el(app.compact().Bots));
  const resize = (width: number) => act(() => page.all("View").find(view => view.props.onLayout)!.props.onLayout({ nativeEvent: { layout: { width } } }));
  for (const width of [393 - 40, 320 - 40, 466 - 84 - 40, 669 - 84 - 40]) {
    await resize(width);
    const avatars = page.all("BotAvatar");
    assert.equal(avatars.length, 3);
    assert.ok(avatars.every(avatar => avatar.props.size > 76 && avatar.props.size * 3 <= width));
    if (width >= 324) assert.ok(avatars.every(avatar => avatar.props.size === 104));
  }
});

test("an entirely hidden phone roster still opens Hidden bots without showing a new-account message", async t => {
  sync({ bots: [bot("1", { hidden: true })] });
  const app = phone();
  const page = await show(t, el(app.compact().Bots));
  assert.deepEqual(page.labels("Hidden bots"), ["Hidden bots, 1"]);
  assert.equal(page.all("EmptyState").length, 0);
  await page.press("Hidden bots");
  assert.equal(page.labels("Manage Bot 1").length, 1);
});

test("phone filters, folding and private section visibility keep pins and individually hidden bots separate", async t => {
  const sections = [{ id: "a", name: "Sales" }, { id: "b", name: "Support" }];
  const bots = [bot("1"), bot("2", { sectionId: "b" }), bot("3", { sectionId: "a", pinned: true }),
    bot("4", { sectionId: "a" }), bot("5", { sectionId: "a", hidden: true }), bot("6")];
  sync({ bots, sections });
  const app = phone();
  const page = await show(t, el(app.compact().Bots));
  const ids = () => page.all("BotAvatar").map(node => node.props.bot.id);
  const menu = (title = "Filter bots") => page.all("MenuView").find(node => node.props.title === title)!.props;
  const choose = (event: string, title?: string) => act(() => { menu(title).onPressAction({ nativeEvent: { event } }); });
  assert.deepEqual(ids(), ["1", "3", "4", "2", "6"]);
  assert.deepEqual(menu("Sales").actions.map((item: Any) => item.id), ["hide", "rename", "up", "down", "delete"]);
  await page.press("Sales");
  assert.deepEqual(ids(), ["1", "3", "2", "6"]);
  await page.press("Sales");
  await choose("section:a");
  assert.deepEqual(ids(), ["3", "4"]);
  await choose("rest");
  assert.deepEqual(ids(), ["1", "6"]);
  await choose("pinned");
  assert.deepEqual(ids(), ["1", "3"]);
  await choose("hidden");
  assert.deepEqual(ids(), ["5"]);
  await page.press("Show Bot 5");
  assert.deepEqual(app.called.pop(), ["setBotFlags", "5", { hidden: false }]);
  await page.press("Clear filter");
  await choose("hide", "Sales");
  assert.deepEqual(ids(), ["1", "3", "2", "6"]);
  assert.deepEqual(page.labels("Options for section Sales"), []);
  assert.equal(menu().actions.find((a: Any) => a.id === "restore").subactions[0].title, "Show Sales");
  await page.press("Search bots");
  await act(() => page.all("Field")[0]!.props.onChangeText("Bot 4"));
  assert.deepEqual(ids(), [], "search cannot expose a hidden section");
  await choose("restore:a");
  assert.deepEqual(ids(), ["1", "3", "4", "2", "6"]);
  assert.deepEqual(app.called, [], "section visibility leaves bot flags and shared sections alone");
  sync({ bots, sections }, { member: true });
  assert.deepEqual(menu("Sales").actions.map((item: Any) => item.id), ["hide"]);
  await choose("delete", "Sales");
  assert.deepEqual(app.alerts, []);
  await choose("hidden");
  assert.deepEqual(page.labels("Show Bot 5"), ["Show Bot 5"], "members with personal ordering can restore their own hidden bots");
  sync({ bots, sections }, { member: true, link: "offline" });
  assert.deepEqual(page.labels("Show Bot 5"), [], "no restore mutation when offline");
});

test("the Duo controls run the same phone actions and follow permission changes", async t => {
  const bots = [bot("1"), bot("2", { sectionId: "work:a" }), bot("3", { hidden: true })];
  const sections = [{ id: "work:a", name: "Sales" }];
  sync({ bots, sections });
  const app = phone();
  const page = await show(t, el(app.compact().Bots));
  const toolbar = () => page.all("Page")[0]!.props.toolbar;
  const buttons = () => faceButtons(toolbar());
  const pick = (key: string) => act(() => pickFaceAction(toolbar(), key));
  assert.deepEqual(buttons().map(item => item.key), ["create", "search", "filter"]);
  await pick("create:thread");
  await pick("create:channel");
  assert.deepEqual(app.went, [["push", "/chat/new"]], "unsupported choices do nothing");
  await pick("search");
  assert.equal(page.all("Field").length, 1);
  assert.equal(buttons().find(item => item.key === "search")?.symbol, "xmark");
  const choices = JSON.parse(buttons().find(item => item.key === "filter")!.menu!);
  const sales = choices.find((item: Any) => item.id === "filter:sections").subactions[0];
  assert.equal(sales.id, "filter:section:work:a");
  await pick(sales.id);
  assert.equal(page.all("Field").length, 0);
  assert.deepEqual(page.all("BotAvatar").map(item => item.props.bot.id), ["2"]);
  await pick("filter:hidden");
  assert.deepEqual(page.labels("Show Bot 3"), ["Show Bot 3"]);
  await pick("filter:order");
  assert.deepEqual(buttons().map(item => item.key), ["done"]);
  await pick("done");
  sync({ bots, sections }, { member: true });
  assert.deepEqual(buttons().map(item => item.key), ["search", "filter"]);
  await pick("create:thread");
  assert.equal(app.went.length, 1, "a delayed Create event cannot bypass a role change");
});

test("phone Create menu follows permissions and Edit order returns to the roster", async t => {
  const bots = [...some(3), bot("shy", { hidden: true })];
  const meta = { serverId: "desk", name: "Studio", capabilities: [...CAPS, "topic-channel-v1"], you: { kind: "owner" } };
  sync({ bots, meta });
  const app = phone();
  const page = await show(t, el(app.compact().Bots));
  const menu = () => page.all("MenuView").find(node => node.props.title === "Create")?.props;
  const choose = (event: string) => act(() => menu()!.onPressAction({ nativeEvent: { event } }));
  assert.deepEqual(menu()!.actions.map((a: Any) => a.title), ["New bot", "New thread", "New channel"]);
  for (const choice of ["bot", "thread", "channel"]) await choose(choice);
  assert.deepEqual(app.went, [["push", "/bot/new"], ["push", "/chat/new"], ["push", "/topic-channel"]]);
  await act(() => page.all("HoldMenu")[1]!.props.onPressAction({ nativeEvent: { event: "order" } }));
  assert.ok(page.labels("Move ").length);
  await page.press("Done");
  await page.press("Hidden bots");
  assert.equal(page.labels("Manage Bot shy").length, 1);
  await page.press("Done");
  assert.equal(page.labels("Manage Bot shy").length, 0);
  sync({ bots });
  assert.deepEqual(menu()!.actions.map((a: Any) => a.id), ["bot", "thread"]);
  await choose("channel");
  assert.equal(app.went.length, 3, "no channel creation without support");
  sync({ bots }, { member: true });
  assert.equal(menu(), undefined);
  await page.press("Bot 2");
  assert.deepEqual(app.went.at(-1), ["push", { pathname: "/bot/[id]", params: { id: "2" } }]);
});

test("0, 1, 6 and 30 bots: a first step for the owner, a plain word for a member, and every bot listed once", async (t) => {
  for (const count of [0, 1, 6, 30]) {
    sync({ bots: some(count) });
    const page = await show(t, el(phone().Bots()));
    assert.equal(page.labels("Manage ").length, count);
    assert.equal(page.all("Button").some((one) => one.props.title === "Edit order"), count > 1, "one bot has no order");
    assert.equal(page.all("EmptyState")[0]?.props.action, count ? undefined : "Create a bot");
    assert.equal(page.all("T").filter((node) => node.props.fit && node.props.minimumFontScale === 0.75).length, count, "each name is one shrinking line");
  }
  sync({ bots: [] }, { member: true });
  const nothing = await show(t, el(phone().Bots()));
  assert.equal(nothing.all("EmptyState")[0]!.props.title, "No bots are shared with you");
  assert.equal(nothing.labels("Create a bot").length, 0);
  sync({ bots: undefined }, { synced: false });
  assert.equal((await show(t, el(phone().Bots()))).all("Loading").length, 1, "before the first sync nothing is said to be missing");
});

test("the list has headings only once a pin or a section gives them something to say", () => {
  const heads = (visible: Any[]) => rosterItems({ visible, hidden: [], sections: [], query: "", showHidden: false }).items.filter((item) => item.kind === "head").length;
  assert.equal(heads(some(3)), 0);
  assert.ok(heads([bot("1"), bot("2", { pinned: true }), bot("3")]) > 1);
});

test("a row opens Main chat, Manage the bot's space or its profile panel, and hidden bots wait behind a count", async (t) => {
  sync({ bots: [...some(5), bot("shy", { name: "Shy", hidden: true })], sections: [] });
  const app = phone();
  const page = await show(t, el(app.Bots()));
  assert.equal(page.labels("Shy").length, 0);
  await page.press("Bot 2");
  await page.press("Manage Bot 2");
  assert.deepEqual(app.opened, ["main 2"]);
  assert.deepEqual(app.went.at(-1), ["push", { pathname: "/bot/[id]", params: { id: "2" } }]);
  await page.press("Hidden bots");
  assert.equal(page.labels("Shy").length, 1);
  await act(async () => page.all("Field")[0]!.props.onChangeText("bot 3"));
  assert.deepEqual(page.labels("Manage "), ["Manage Bot 3"]);

  const later = phone({}, { routes: ["bots", "face-profile"] });
  await (await show(t, el(later.Bots()))).press("Manage Bot 2");
  assert.deepEqual(later.went, [["push", { pathname: "/face-profile", params: { bot: "2", from: "home" } }]]);
});

test("the menu's Bots shortcuts open the existing list directly in the requested state", async t => {
  sync({ bots: [...some(4), bot("shy", { name: "Shy", hidden: true })] });
  const order = phone({ botMenu: "order" });
  const editing = await show(t, el(order.Bots()));
  assert.ok(editing.labels("Move ").length);
  assert.deepEqual(editing.labels("Manage "), []);
  assert.deepEqual(order.went, [["setParams", { botMenu: undefined }]]);
  await editing.press("Done");
  assert.equal(editing.labels("Move ").length, 0);
  const hidden = phone({ botMenu: "hidden" });
  const expanded = await show(t, el(hidden.Bots()));
  assert.ok(expanded.labels("Manage Shy").length);
  assert.equal(expanded.labels("Move ").length, 0);
  await expanded.press("Edit order");
  await expanded.press("Show Shy");
  assert.deepEqual(hidden.called, [["hide", "shy"]], "the editor toggles the hidden bot through the existing handler");
  await expanded.press("Done");
  await expanded.press("Hidden bots");
  assert.deepEqual(expanded.labels("Manage Shy"), []);
});

test("a member who may only look opens the bot's space and can't create", async (t) => {
  sync({ bots: some(2) }, { member: true });
  const app = phone();
  const page = await show(t, el(app.Bots()));
  await page.press("Bot 1");
  assert.deepEqual([app.opened, app.went], [[], [["push", { pathname: "/bot/[id]", params: { id: "1" } }]]]);
  assert.equal(page.labels("Create a bot").length, 0);
});

test("bots move only under Edit order, among their own group, and the primary stays first", async (t) => {
  sync({ bots: [bot("1"), bot("2"), bot("3"), bot("4", { pinned: true })] });
  const app = phone();
  const page = await show(t, el(app.Bots()));
  assert.equal(page.labels("Move ").length, 0);
  await page.press("Edit order");
  assert.equal(page.labels("Manage ").length, 0, "a tap can't open anything while the order is edited");
  assert.deepEqual(["Move Bot 1 down", "Move Bot 2 up", "Move Bot 3 down", "Move Bot 4 up", "Hide Bot 1"].filter(page.can), []);
  await page.press("Move Bot 3 up");
  await page.press("Unpin Bot 4");
  await page.press("Hide Bot 2");
  assert.deepEqual(app.called.map((call) => call.slice(0, 2)), [["carry", "3"], ["carry", "4"], ["hide", "2"]]);
  assert.deepEqual(app.called[0]![2], ["1", "4", "3", "2"], "the whole order as Home shows it, pinned bots after the primary");
  await page.press("Done");
  assert.equal(page.labels("Move ").length, 0);
});

test("a deleted primary is offered a replacement and nothing is chosen until the person does", async (t) => {
  const kept = { id: "gone", name: "Glory" };
  sync({ bots: some(3) });
  const app = phone({}, { kept });
  const page = await show(t, el(app.Bots()));
  assert.equal(page.labels("Make ").length, 3);
  assert.deepEqual([app.called, app.prefs().primaries[JSON.stringify(["desk", "owner"])]], [[], kept]);
  await page.press("Make Bot 2 primary");
  assert.deepEqual(app.called, [["makePrimary", "2"]]);
  assert.equal(app.prefs().primaries[JSON.stringify(["desk", "owner"])].id, "2");

  sync({ bots: some(3) }, { synced: false });
  assert.equal((await show(t, el(phone({}, { kept }).Bots()))).labels("Make ").length, 0, "decided only once synced");
  sync({ bots: some(3) }, { link: "offline" });
  const away = await show(t, el(phone({}, { kept }).Bots()));
  assert.equal(away.labels("Make ").length, 0);
  assert.ok(away.texts().includes("Glory is on Studio, which is offline."));
});

test("deleting the primary asks who takes over first; another bot is only confirmed", async (t) => {
  const bots = some(3);
  sync({ bots });
  const app = phone();
  const Edit = app.Edit();
  await (await show(t, el(Edit, { bot: bots[0], accent: "" }))).press("Delete…");
  assert.equal(app.went[0]![1].pathname, "/bot/takeover");
  assert.equal(app.alerts.length, 0);
  await (await show(t, el(Edit, { bot: bots[1], accent: "" }))).press("Delete…");
  assert.equal(app.alerts.length, 1);
  assert.deepEqual(app.called, []);
});

test("a primary that can't be deleted stays primary", async (t) => {
  sync({ bots: some(3) });
  const app = phone({ id: "1" }, { refuse: "deleteBot" });
  const page = await show(t, el(app.Takeover()));
  await act(async () => page.all("Row")[1]!.props.onPress());
  act(() => page.all("Sheet")[0]!.props.onAction());
  await act(async () => app.alerts[0]![2][1].onPress());
  assert.deepEqual(app.called, [["makePrimary", "3"], ["deleteBot", "1"], ["makePrimary", "1"]]);
  assert.equal(app.prefs().primaries[JSON.stringify(["desk", "owner"])].id, "1");
  assert.deepEqual(app.went, [], "the sheet stays open");
});

test("Edit bot keeps every setting for the owner, the technical ones under More, and only their own for a member", async (t) => {
  const flows = [{ botIds: ["2"] }, { botIds: ["1", "2"] }, { botIds: ["1"] }];
  const bots = some(2);
  sync({ bots, sections: [], flows, settings: {} });
  const app = phone();
  const owner = await show(t, el(app.Edit(), { bot: bots[1], accent: "" }));
  const titles: Record<string, string[]> = { look: [EDIT_TITLES.look, "Message bubble"], intelligence: ["Model", "Backup model"], access: [EDIT_TITLES.access, "Computer control"], notifications: [] };
  assert.deepEqual(owner.rows(), [
    ...EDIT_GROUPS.flatMap((group) => group.rows.flatMap((row) => titles[row] ?? [EDIT_TITLES[row]])),
    "Pinned", "Section", "Make primary", "Hide", "Duplicate", "Save as template", "Export template…", "Delete…",
    EDIT_TITLES.loading, EDIT_TITLES.files,
  ]);
  assert.deepEqual(owner.all("More")[0]!.findAll((node) => node.type === ("Row" as never)).map((row) => row.props.title), [EDIT_TITLES.loading, EDIT_TITLES.files]);
  const row = (title: string) => owner.all("Row").find((node) => node.props.title === title)!;
  assert.equal(row(EDIT_TITLES.flows).props.value, "2 flows");
  await owner.press(EDIT_TITLES.flows);
  assert.deepEqual(app.went, [["push", "/work/routines?bot=2"]], "its own flows, on the one list");
  sync({ bots, sections: [], flows, settings: {} }, { member: true });
  const page = await show(t, el(phone().Edit(), { bot: bots[1], accent: "" }));
  assert.deepEqual(page.rows(), ["Model", "Backup model", "Pinned", "Hide"]);
  assert.equal(page.all("Row")[0]!.props.onPress, undefined, "a member sees the model but can't change it");
  assert.equal(page.all("More").length, 0, "nothing to fold for a member");
});

test("pin, primary, duplicate and hide go to the computer, and delete asks first", async (t) => {
  const bots = some(2);
  sync({ bots, settings: {} });
  const app = phone();
  const page = await show(t, el(app.Edit(), { bot: bots[1], accent: "" }));
  await act(async () => page.all("Row").find((node) => node.props.title === "Pinned")!.props.onToggle(true));
  for (const title of ["Make primary", "Hide", "Duplicate"]) await page.press(title);
  assert.deepEqual(app.called.splice(0), [["setBotFlags", "2", { pinned: true }], ["makePrimary", "2"], ["hide", "2"], ["duplicateBot", "2"]]);
  await page.press("Delete…");
  assert.deepEqual(app.called, [], "nothing is deleted before the answer");
  assert.equal(app.alerts[0]![0], "Delete Bot 2?");
  assert.equal(app.alerts[0]![2][0].onPress, undefined);
  await act(async () => app.alerts[0]![2][1].onPress());
  assert.deepEqual(app.called, [["deleteBot", "2"]]);
});

test("the primary bot can't be hidden or made primary, the only bot can't be deleted, and Teamwork off for all says where", async (t) => {
  const [only] = some(1);
  sync({ bots: [only], settings: { teamwork: false } });
  const app = phone();
  const page = await show(t, el(app.Edit(), { bot: only, accent: "" }));
  const row = (title: string) => page.all("Row").find((node) => node.props.title === title);
  assert.equal(row("Make primary"), undefined);
  assert.equal(row("Hide")!.props.disabled, true);
  assert.equal(row("Delete…")!.props.disabled, true);
  assert.equal(row("Delete…")!.props.subtitle, "Keep at least one bot");
  assert.equal(row(EDIT_TITLES.teamwork)!.props.toggled, undefined);
  await page.press(EDIT_TITLES.teamwork);
  assert.deepEqual(app.went, [["push", "/settings/teamwork"]]);
  sync({ bots: [only], settings: {} }, { member: true });
  const member = await show(t, el(phone().Edit(), { bot: only, accent: "" }));
  assert.equal(member.all("Row").find((node) => node.props.title === "Hide")!.props.disabled, false, "a member's list is their own");
});

test("a bot's space shows only groups with something in them, no number it doesn't know, and says when its computer is away", async (t) => {
  const chats = [{ id: "c1", botId: "2", title: "Trip", time: 2 }, { id: "c2", botId: "2", title: "Old", time: 1, archived: true }];
  sync({ bots: some(2), chats, board: [{ id: "i1", kind: "idea", botId: "2", status: "open", title: "Try it", read: false }], tasks: [], runs: undefined }, { link: "offline" });
  const app = phone({ id: "2" });
  const page = await show(t, el(app.Bot()));
  assert.deepEqual(page.all("Section").map((one) => [one.props.title, one.props.count]), [["Ideas", 1], ["Threads", 1], ["Activity", undefined], ["Files", undefined]]);
  assert.ok(page.texts().some((text) => text.startsWith("Studio is offline.")));

  sync({ bots: some(2), chats }, { member: true });
  assert.deepEqual((await show(t, el(phone({ id: "2" }).Bot()))).all("Section").map((one) => one.props.title), ["Threads", "Activity"], "a member isn't told about what they can't open");
  assert.equal((await show(t, el(phone({ id: "2", view: "files" }).Bot()))).all("EmptyState")[0]!.props.title, "This isn’t shared with you");
  assert.equal((await show(t, el(phone({ id: "nope" }).Bot()))).all("EmptyState")[0]!.props.title, "This bot isn’t here");
});

test("what waits on the person is on the page of the bot that asks, and a link to it opens that request once", async (t) => {
  const request = { id: "ask", kind: "question", botId: "2", chatId: "c1", title: "Which ferry?", time: Date.now() };
  sync({ bots: some(2), chats: [{ id: "c1", botId: "2", title: "Trip", time: 2 }], tasks: [], board: [], live: { requests: [request], streams: {}, intents: {}, speakers: {} } });
  const first = (page: Awaited<ReturnType<typeof show>>) => page.all("Section").map((one) => [one.props.title, one.props.count])[0];
  assert.deepEqual(first(await show(t, el(phone({ id: "2" }).Bot()))), ["Updates", 1]);
  assert.notEqual(first(await show(t, el(phone({ id: "1" }).Bot())))?.[0], "Updates");
  const app = phone({ id: "2", view: "updates", item: "ask" });
  await show(t, el(app.Bot()));
  assert.deepEqual(app.opened, ["item ask"]);
});

test("New starts the first task, goal or space of a group that isn't shown while empty", async (t) => {
  sync({ bots: some(2), tasks: [], board: [] });
  const app = phone({ id: "2" });
  const menu = (await show(t, el(app.Bot()))).all("MenuView")[0]!.props;
  assert.deepEqual(menu.actions.map((one: any) => one.title), ["New chat", "New task", "New goal", "New space"]);
  for (const event of ["work", "goal"]) act(() => menu.onPressAction({ nativeEvent: { event } }));
  assert.deepEqual(app.went[0]![1].params, { id: "new", kind: "task", botId: "2" });
  assert.match(JSON.stringify(app.went[1]), /goal/);
  sync({ bots: some(2) }, { member: true });
  assert.equal((await show(t, el(phone({ id: "2" }).Bot()))).all("MenuView").length, 0, "a member who may only look starts nothing");
});

test("Threads searches, shows Archived on its own, and opens the thread a link names once", async (t) => {
  const chats = [{ id: "c1", botId: "2", title: "Trip", time: 2 }, { id: "c2", botId: "2", title: "Old plan", time: 1, archived: true }];
  sync({ bots: some(2), chats });
  const app = phone({ id: "2", view: "threads", item: "c2" });
  const page = await show(t, el(app.Bot()));
  assert.deepEqual(app.opened, ["chat c2"]);
  assert.equal(page.labels("Trip").length, 1);
  await act(async () => page.all("Row").find((row) => row.props.title === "Archived")!.props.onToggle(true));
  assert.deepEqual([page.labels("Trip").length, page.labels("Old plan").length], [0, 1]);
  await act(async () => page.all("Field")[0]!.props.onChangeText("zzz"));
  assert.equal(page.all("EmptyState")[0]!.props.title, "No thread matches");
  assert.equal(app.opened.length, 1);
});

test("old links wait for the sync, then reach the exact item or say it isn't here", async (t) => {
  const data = {
    bots: some(2), projects: [{ id: "p" }],
    tasks: [{ id: "t1", title: "Mine", status: "ready", botId: "2", createdBy: "owner" }, { id: "t2", title: "Channel's", status: "ready", projectId: "p", createdBy: "owner" }],
    chats: [{ id: "c1", botId: "2", title: "Trip", time: 1 }], runs: [{ id: "r1", chatId: "c1" }], spaces: [{ id: "s1", name: "Trip" }], panels: [],
  };
  const space = (id: string, view: string, item?: string) => ({ pathname: "/bot/[id]", params: { id, view, ...(item && { item }) } });
  const places: [Any, any][] = [
    [{ kind: "today" }, space("1", "feed")], [{ kind: "spaces" }, space("1", "spaces")], [{ kind: "files" }, space("1", "files")], [{ kind: "tasks" }, space("1", "work")], [{ kind: "activity" }, space("1", "activity")],
    [{ kind: "tasks", taskId: "t1" }, space("2", "work", "t1")], [{ kind: "activity", runId: "r1" }, space("2", "activity", "r1")],
    [{ kind: "tasks", taskId: "t2" }, { pathname: "/work/tasks", params: { project: "p", item: "t2" } }], [{ kind: "tasks", projectId: "p" }, { pathname: "/work/tasks", params: { project: "p" } }],
  ];
  for (const [link, place] of places) {
    sync(data, { synced: false });
    const app = phone();
    const page = await show(t, el(app.OldLink(), { title: "Old", link }));
    assert.deepEqual([app.went, page.all("Loading").length], [[], 1]);
    await act(async () => sync(data));
    await act(async () => sync({ ...data, bots: some(3) }));
    assert.deepEqual(app.went, [["replace", place]], "it leaves once, for " + JSON.stringify(link));
  }
  for (const link of [{ kind: "tasks", taskId: "gone" }, { kind: "activity", runId: "gone" }]) {
    sync(data);
    const app = phone();
    assert.equal((await show(t, el(app.OldLink(), { title: "Old", link }))).all("EmptyState")[0]!.props.title, "This isn't here");
    assert.deepEqual(app.went, []);
  }
  // The new place hands the item on.
  sync(data);
  const board = (await show(t, el(phone({ id: "2", view: "work", item: "t1" }).Bot()))).all("TaskBoard")[0]!;
  assert.deepEqual([board.props.botId, board.props.item], ["2", "t1"]);
});
