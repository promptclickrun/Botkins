import assert from "node:assert/strict";
import { after, test } from "node:test";
import { act, createContext, createElement as el } from "react";
import type { ReactTestInstance } from "react-test-renderer";
import { useApp } from "../src/state/store";
import { scopeId } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

const far = (id: string) => scopeId("other", id);
const meta = (serverId: string) => ({ serverId, capabilities: ["topic-channel-v1"], you: { kind: "owner" } });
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
    return fail ? undefined : "saved";
  };
  const link = {
    pooledEntries: () => [primary, other],
    boundApi: () => ({ api: { createTopicChannel: api("create"), updateTopicChannel: api("edit") }, isCurrent: () => true }),
    attempt: (work: unknown) => work,
  };
  const hooks = {
    useBots: () => useApp(state => state.parts.bots),
    useChat: (id?: string) => useApp(state => state.parts.chats?.find(chat => chat.id === id)),
  };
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
    "lucide-react-native": { Check: "Check", Users: "Users", UserRoundCheck: "UserRoundCheck" },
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

test("a channel has a name and one to six agents on one computer, with an editable Lead for a team", async t => {
  const ctx = setup({ unified: true });
  const view = await mount(el(ctx.Screen));
  t.after(view.unmount);
  const root = view.root.root;
  const button = () => root.findByType("Button" as never);
  const pick = (name: string) => root.findByProps({ accessibilityLabel: name });
  await input(root.findByProps({ label: "Name" }), "  Launch  ");
  await input(root.findByProps({ label: "Purpose (optional)" }), " Opening day ");
  assert.equal(button().props.disabled, true);
  await press(root.findByProps({ title: "Agents" }));
  assert.equal(root.findAllByProps({ accessibilityLabel: "Hidden" }).length, 0);
  await press(pick("Far Pip"));
  assert.equal(root.findByProps({ accessibilityLabel: "Pip, Choose agents on the same computer" }).props.disabled, true);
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

test("one agent is enough, seven is too many, and failed creation leaves the draft available", async t => {
  const ctx = setup({ fail: true });
  const view = await mount(el(ctx.Screen));
  t.after(view.unmount);
  const root = view.root.root;
  const button = () => root.findByType("Button" as never);
  await input(root.findByProps({ label: "Name" }), "Books");
  await press(root.findByProps({ title: "Agents" }));
  for (const bot of bots.slice(0, 6)) await press(root.findByProps({ accessibilityLabel: bot.name }));
  assert.equal(root.findByProps({ accessibilityLabel: "Finance, Uncheck an agent to choose another" }).props.disabled, true);
  for (const bot of bots.slice(1, 6)) await press(root.findByProps({ accessibilityLabel: bot.name }));
  await press(button());
  assert.equal(root.findAllByProps({ title: "Lead" }).length, 0);
  await press(button());
  assert.deepEqual(ctx.calls, [["create", ["Pip"], "Books", ""]]);
  assert.deepEqual(ctx.opened, []);
  assert.equal(button().props.disabled, false);
});

test("removing the Lead needs confirmation and only updates this channel on Save", async t => {
  const ctx = setup({ edit: true });
  const view = await mount(el(ctx.Screen));
  t.after(view.unmount);
  const root = view.root.root;
  const button = () => root.findByType("Button" as never);
  assert.equal(button().props.disabled, true);
  await press(root.findByProps({ title: "Agents" }));
  await press(root.findByProps({ accessibilityLabel: "Chief" }));
  assert.equal(root.findByProps({ accessibilityLabel: "Chief" }).props.accessibilityState.checked, true);
  await act(async () => ctx.alerts[0]());
  await press(button());
  assert.deepEqual(ctx.calls, []);
  await press(button());
  assert.deepEqual(ctx.calls, [["edit", channel.id, ["Pip"], "Launch", "Opening day"]]);
  assert.deepEqual(ctx.opened, [["back"]]);
});

test("the entry points require live channel support, agent access, and the right to manage this chat", async t => {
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
  await input(root.findByProps({ label: "Name" }), "Revised");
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

test("a newly hidden agent stays in the draft until explicitly removed", async t => {
  const ctx = setup({ edit: true });
  const view = await mount(el(ctx.Screen));
  t.after(view.unmount);
  const root = view.root.root;
  const button = () => root.findByType("Button" as never);
  await input(root.findByProps({ label: "Name" }), "Revised");
  await act(async () => {
    useApp.setState({ parts: { ...useApp.getState().parts, bots: bots.map(bot => ({ ...bot, hidden: bot.id === "Pip" })) } } as never);
  });
  assert.equal(button().props.disabled, true);
  await press(root.findByProps({ title: "Agents" }));
  await press(root.findByProps({ title: "Unavailable agent" }));
  assert.equal(button().props.disabled, true);
  await act(async () => ctx.alerts[0]());
  await press(button());
  await press(button());
  assert.deepEqual(ctx.calls, [["edit", channel.id, ["Chief"], "Revised", "Opening day"]]);
});
