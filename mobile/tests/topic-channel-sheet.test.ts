import assert from "node:assert/strict";
import { after, test } from "node:test";
import { act, createContext, createElement as el } from "react";
import type { ReactTestInstance } from "react-test-renderer";
import { useApp } from "../src/state/store";
import { CHANNEL_WORK } from "../../desktop/src/shared/channel";
import { scopeId } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

const far = (id: string) => scopeId("other", id);
const meta = (serverId: string) => ({ serverId, capabilities: ["topic-channel-v1"], you: { kind: "owner" } });
/** Whether the computer keeps shared work in channels, and what it answers to an attached repository. */
const host = { work: false, active: "Pip" as string | null, attach: async (): Promise<string[] | undefined> => undefined, update: undefined as unknown };
const bots = ["Pip", "Chief", "Research", "QA", "Design", "Writing", "Finance"].map(name => ({ id: name, name }));
const channel = { id: "launch", botId: "Chief", botIds: ["Chief", "Pip"], title: "Launch", topicChannel: { purpose: "Opening day" } };

function renderer() {
  let edit = false;
  let fail = false;
  const calls: unknown[][] = [];
  const opened: unknown[][] = [];
  const alerts: (() => void)[] = [];
  const other = { pairing: { serverId: "other" }, parts: { meta: meta("other") }, synced: true, link: "online" };
  const primary = { pairing: { serverId: "mac" }, parts: { meta: meta("mac") }, synced: true, link: "online" };
  const api = (method: string) => async (...args: unknown[]) => {
    calls.push([method, ...args]);
    if (fail) throw new Error("The computer refused.");
    return method === "update" ? host.update : "saved";
  };
  const link = {
    pooledEntries: () => [primary, other],
    boundApi: () => ({ api: { createTopicChannel: api("create"), updateTopicChannel: api("edit"), "channelWork.update": api("update") }, isCurrent: () => true }),
    attempt: (work: unknown) => work,
  };
  const hooks = {
    useBots: () => useApp(state => state.parts.bots),
    useChat: (id?: string) => useApp(state => state.parts.chats?.find(chat => chat.id === id)),
    useChats: () => useApp(state => state.parts.chats),
    usePart: (key: "projects") => useApp(state => state.parts[key]),
    useHostCapability: (cap: string) => cap === CHANNEL_WORK && host.work, useHostMember: () => false, useMember: () => false,
  };
  const data = phoneModule("../src/features/channels/data", { "@/state/hooks": hooks, "@/data/botLook": {} });
  const access = phoneModule("../src/features/chat/useTopicChannelAccess", { "@/state/link": link, "@/state/hooks": hooks });
  const { default: Screen } = phoneModule("../src/features/chat/TopicChannel", {
    "expo-router": {
      router: { canGoBack: () => true, back: () => opened.push(["back"]) },
      useNavigation: () => ({ isFocused: () => true }), usePreventRemove: () => () => {},
      useLocalSearchParams: () => edit ? { chatId: channel.id } : { fromThreads: "1" },
    },
    "react-native": {
      View: "View", useWindowDimensions: () => ({ width: 390, fontScale: 1 }),
      Alert: { alert: (_title: string, _message: string, actions: { onPress: () => void }[]) => alerts.push(actions[1].onPress) },
    },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 0 }) },
    "react-native-keyboard-controller": { KeyboardStickyView: "Sticky" },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "@/features/channels/bits": { Clash: "Clash", Wrong: "Wrong" }, "@/features/channels/data": data,
    "@/features/channels/ChannelRepo": { RepoField: "RepoField", attachRepo: (...args: unknown[]) => { calls.push(["attach", ...args]); return host.attach(); } },
    "@/state/homeTarget": { homeSelection: () => undefined, useHomeId: () => host.active }, "@/state/prefs": { usePrefs: () => undefined },
    "@/ui": {
      Sheet: ({ children, footer }: Record<string, unknown>) => el("Sheet", {}, children as never, footer as never),
      T: "T", Group: "Group", Row: "Row", BotAvatar: "Avatar", Button: "Button", Field: "Field", EmptyState: "Empty",
      Tap: "Tap", LiquidSearchField: "Search", space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 },
      useTheme: () => ({ colors: {}, control: { row: 44 }, type: { callout: { fontSize: 16 } } }),
    },
    "@/ui/List": { WrapRows: createContext(false) }, "@/ui/useDraftExit": {},
    "@/state/hooks": hooks, "@/state/link": link,
    "./useTopicChannelAccess": access, "./navigate": { openChat: (...args: unknown[]) => opened.push(args) },
  }) as { default: () => ReturnType<typeof el> };
  return ({ edit: editing = false, unified = false, fail: failing = false } = {}) => {
    edit = editing;
    fail = failing;
    calls.length = opened.length = alerts.length = 0;
    Object.assign(host, { work: false, active: "Pip", attach: async () => undefined, update: undefined });
    useApp.setState({
      ...primary, unified, unifiedHosts: unified ? [{ id: "mac", primary: true }, { id: "other" }] : [],
      parts: { ...primary.parts, chats: [channel], bots: [...bots, { id: "hidden", name: "Hidden", hidden: true },
        ...(unified ? [{ id: far("Pip"), name: "Far Pip" }, { id: far("Chief"), name: "Far Chief" }] : [])] },
    } as never);
    return { Screen, access, calls, opened, alerts };
  };
}

const setup = renderer();

const press = (node: ReactTestInstance) => act(async () => { await node.props.onPress(); });
const input = (node: ReactTestInstance, text: string) => act(async () => node.props.onChangeText(text));

after(() => useApp.setState({ unified: false, unifiedHosts: [], pairing: null, parts: {} as never }));

test("a channel has a topic, a description and one to six bots on one computer, with an editable Lead for a team", async t => {
  const ctx = setup({ unified: true });
  host.active = far("Pip");
  const view = await mount(el(ctx.Screen));
  t.after(view.unmount);
  const root = view.root.root;
  const button = () => root.findByType("Button" as never);
  const pick = (name: string) => root.findByProps({ accessibilityLabel: name });
  await input(root.findByProps({ label: "Topic" }), "  Launch  ");
  await input(root.findByProps({ label: "Description" }), " Opening day ");
  assert.equal(button().props.disabled, false, "the bot whose chat was open is in it already");
  await press(root.findByProps({ title: "Bots" }));
  assert.equal(root.findAllByProps({ accessibilityLabel: "Hidden" }).length, 0);
  assert.equal(pick("Far Pip").props.accessibilityState.checked, true);
  assert.equal(root.findByProps({ accessibilityLabel: "Pip, Choose bots on the same computer" }).props.disabled, true);
  await input(root.findByType("Search" as never), "@Chief");
  await press(pick("Far Chief"));
  await press(button());
  assert.equal(root.findByProps({ title: "Lead" }).props.value, "Far Pip");
  await press(root.findByProps({ title: "Lead" }));
  assert.equal(root.findAllByProps({ accessibilityRole: "radio" }).length, 2);
  await press(pick("Far Chief"));
  assert.equal(root.findByProps({ title: "Lead" }).props.value, "Far Chief");
  assert.deepEqual(ctx.calls, []);
  await press(button());
  assert.deepEqual(ctx.calls, [["create", [far("Chief"), far("Pip")], "Launch", "Opening day"]]);
  assert.deepEqual(ctx.opened, [["saved", undefined, { fromThreads: true, replace: true }]]);
});

test("one bot is enough, seven is too many, a description is needed, and failed creation leaves the draft", async t => {
  const ctx = setup({ fail: true });
  const view = await mount(el(ctx.Screen));
  t.after(view.unmount);
  const root = view.root.root;
  const button = () => root.findByType("Button" as never);
  await input(root.findByProps({ label: "Topic" }), "Books");
  assert.equal(button().props.disabled, true);
  await input(root.findByProps({ label: "Description" }), "What to read");
  await press(root.findByProps({ title: "Bots" }));
  for (const bot of bots.slice(1, 6)) await press(root.findByProps({ accessibilityLabel: bot.name }));
  assert.equal(root.findByProps({ accessibilityLabel: "Finance, A channel holds up to 6 bots" }).props.disabled, true);
  for (const bot of bots.slice(1, 6)) await press(root.findByProps({ accessibilityLabel: bot.name }));
  await press(button());
  assert.equal(root.findAllByProps({ title: "Lead" }).length, 0);
  await press(button());
  assert.deepEqual(ctx.calls, [["create", ["Pip"], "Books", "What to read"]]);
  assert.deepEqual(ctx.opened, []);
  assert.equal(button().props.disabled, false);
  assert.equal(root.findByType("Wrong" as never).props.children, "The computer refused.");
});

test("removing the Lead asks who leads next, and nothing is saved until that is chosen", async t => {
  const ctx = setup({ edit: true });
  const view = await mount(el(ctx.Screen));
  t.after(view.unmount);
  const root = view.root.root;
  const button = () => root.findByType("Button" as never);
  assert.equal(button().props.disabled, true);
  await press(root.findByProps({ title: "Bots" }));
  await press(root.findByProps({ accessibilityLabel: "QA" }));
  await press(root.findByProps({ accessibilityLabel: "Chief" }));
  assert.equal(root.findByProps({ accessibilityLabel: "Chief" }).props.accessibilityState.checked, true, "it asks before a bot leaves");
  await act(async () => ctx.alerts[0]());
  await press(button());
  assert.equal(button().props.disabled, true, "nobody is promoted silently");
  await press(button());
  assert.deepEqual(ctx.calls, []);
  await press(root.findByProps({ title: "Choose a new Lead" }));
  await press(root.findByProps({ accessibilityLabel: "QA" }));
  assert.equal(button().props.disabled, false);
  await press(button());
  assert.deepEqual(ctx.calls, [["edit", channel.id, ["QA", "Pip"], "Launch", "Opening day"]]);
  assert.deepEqual(ctx.opened, [["back"]]);
});

test("a repository that needs a branch, or can't be reached, never makes the channel twice", async t => {
  const ctx = setup();
  Object.assign(host, { work: true, attach: async () => ["trunk"] });
  const view = await mount(el(ctx.Screen));
  t.after(view.unmount);
  const root = view.root.root;
  await input(root.findByProps({ label: "Topic" }), "Site");
  await input(root.findByProps({ label: "Description" }), "Build it");
  await press(root.findAllByProps({ accessibilityLabel: "Advanced" })[0]);
  await act(async () => root.findByType("RepoField" as never).props.change("acme/site"));
  await press(root.findByProps({ title: "Create channel" }));
  assert.deepEqual(ctx.calls, [["create", ["Pip"], "Site", "Build it"], ["attach", "saved", "acme/site", undefined]]);
  assert.deepEqual(root.findByType("RepoField" as never).props.branches, ["trunk"]);
  assert.deepEqual(ctx.opened, []);
  host.attach = async () => { throw new Error("Couldn't reach GitHub."); };
  await act(async () => root.findByType("RepoField" as never).props.follow("trunk"));
  assert.equal(root.findByType("Wrong" as never).props.children, "Couldn't reach GitHub.");
  await press(root.findByProps({ title: "Open channel" }));
  assert.equal(ctx.calls.filter(([method]) => method === "create").length, 1);
  assert.equal(ctx.opened[0][0], "saved");
});

test("an edit someone else got ahead of shows both, and Use mine starts from theirs", async t => {
  const ctx = setup({ edit: true });
  const theirs = { title: "Liftoff", purpose: "Opening day", botIds: ["Chief", "Pip"], leadId: "Chief" };
  Object.assign(host, { work: true, update: { conflict: { current: theirs } } });
  const view = await mount(el(ctx.Screen));
  t.after(view.unmount);
  const root = view.root.root;
  await input(root.findByProps({ label: "Topic" }), "Launch day");
  await press(root.findByType("Button" as never));
  assert.deepEqual(ctx.calls, [["update", channel.id, { title: "Launch day" }, { title: "Launch" }]]);
  const clash = root.findByType("Clash" as never);
  assert.match(clash.props.theirs, /Liftoff/);
  assert.match(clash.props.mine, /Launch day/);
  host.update = theirs;
  await act(async () => clash.props.use());
  assert.deepEqual(ctx.calls[1], ["update", channel.id, { title: "Launch day" }, { title: "Liftoff" }]);
});

test("the entry points require live channel support, bot access, and the right to manage this chat", async t => {
  const { access } = setup();
  const Buttons = () => el("Buttons", { create: access.useCanCreateTopicChannel(), edit: access.useCanEditTopicChannel(channel) });
  const view = await mount(el(Buttons));
  t.after(view.unmount);
  const read = () => view.root.root.findByType("Buttons" as never).props;
  const update = (parts: unknown) => act(async () => { useApp.setState({ parts: { ...useApp.getState().parts, ...parts as object } } as never); });
  assert.deepEqual(read(), { create: true, edit: true });
  await update({ meta: { ...meta("mac"), capabilities: [] } });
  assert.deepEqual(read(), { create: false, edit: false });
  const member = { ...meta("mac"), you: { kind: "member", memberId: "visitor" } };
  const role = { perms: { agents: ["view", "chat"], chats: ["view", "create", "manage"] }, bots: ["Pip"] };
  await update({ meta: member });
  assert.deepEqual(read(), { create: false, edit: false });
  await update({ team: { me: { memberId: "visitor", role: { ...role, isolated: true } } } });
  assert.deepEqual(read(), { create: false, edit: false });
  await update({ team: { me: { memberId: "visitor", role } } });
  assert.deepEqual(read(), { create: true, edit: false });
  await update({ team: { me: { memberId: "visitor", role: { ...role, bots: [] } } } });
  assert.deepEqual(read(), { create: false, edit: false });
});

test("a concurrent edit and a primary switch cannot overwrite another channel", async t => {
  const ctx = setup({ edit: true });
  const view = await mount(el(ctx.Screen));
  t.after(view.unmount);
  const root = view.root.root;
  const button = () => root.findByType("Button" as never);
  await input(root.findByProps({ label: "Topic" }), "Revised");
  assert.equal(button().props.disabled, false);
  await act(async () => {
    useApp.setState({ parts: { ...useApp.getState().parts, chats: [{ ...channel, title: "Changed elsewhere" }] } } as never);
  });
  assert.equal(button().props.disabled, true);
  await press(button());
  await act(async () => { useApp.setState({ pairing: { serverId: "other" } } as never); });
  assert.equal(root.findAllByType("Button" as never).length, 0);
  assert.deepEqual(ctx.calls, []);
});

test("a newly hidden bot stays in the draft until explicitly removed", async t => {
  const ctx = setup({ edit: true });
  const view = await mount(el(ctx.Screen));
  t.after(view.unmount);
  const root = view.root.root;
  const button = () => root.findByType("Button" as never);
  await input(root.findByProps({ label: "Topic" }), "Revised");
  await act(async () => {
    useApp.setState({ parts: { ...useApp.getState().parts, bots: bots.map(bot => ({ ...bot, hidden: bot.id === "Pip" })) } } as never);
  });
  assert.equal(button().props.disabled, true);
  await press(root.findByProps({ title: "Bots" }));
  await press(root.findByProps({ title: "Unavailable bot" }));
  assert.equal(button().props.disabled, true);
  await act(async () => ctx.alerts[0]());
  await press(button());
  await press(button());
  assert.deepEqual(ctx.calls, [["edit", channel.id, ["Chief"], "Revised", "Opening day"]]);
});
