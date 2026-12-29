// A channel's page: any of its ids opens it, who is in it, goals with a conflict, the repository's states and history.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import type { ReactTestInstance } from "react-test-renderer";
import type { ChannelRepo as Repo } from "../../desktop/src/shared/channel";
import { faceSlot } from "../src/features/channels/channelFaces";
import { useApp } from "../src/state/store";
import { mount, phoneModule } from "./render-phone";

const icons = new Proxy({}, { get: (_, key) => String(key) });
const you = { kind: "person", id: "owner", name: "You" } as const;
const mira = { kind: "bot", id: "mira", name: "Mira" } as const;
const bots = [{ id: "mira", name: "Mira", role: "Planner" }, { id: "patch", name: "Patch" }];
const goal = { id: "g", text: "Ship it", done: false, author: mira, createdAt: 1, updatedAt: 5 };
const site = { id: "site", name: "Website", description: "Pricing page", todos: [], lastUsed: 9, createdAt: 1, coordinator: { botId: "mira" }, channel: { botIds: ["mira", "patch"] }, goals: [goal] };
const trip = { id: "trip", title: "Trip", botId: "patch", botIds: ["patch"], topicChannel: { purpose: "Lisbon" }, time: 4 };
const plain = { id: "chat", title: "Just a chat", botId: "mira", time: 20 };
const repo: Repo = { repository: "acme/site", base: "main", state: "synced", syncedAt: 1, checkedAt: Date.now(), branches: [] };

type Options = { member?: boolean; shared?: boolean; tablet?: boolean; width?: number; answers?: Record<string, (...args: unknown[]) => unknown> };
function load({ member = false, shared = true, tablet = false, width = 393, answers = {} }: Options = {}) {
  const calls: unknown[][] = [];
  const went: unknown[] = [];
  const asked: string[] = [];
  const alerts: { title: string; run?: () => unknown }[] = [];
  const api = new Proxy({}, { get: (_, method: string) => async (...args: unknown[]) => {
    calls.push([method, ...args]);
    return answers[method]?.(...args) ?? [];
  } });
  const part = (key: string) => useApp((state) => (state.parts as Record<string, unknown>)[key]);
  const pass = (name: string) => (props: object) => el(name, props as never);
  const base: Record<string, unknown> = {
    "react-native": {
      View: "View", ScrollView: "ScrollView", Alert: { alert: (title: string, _: string, buttons: { onPress?: () => unknown }[]) => alerts.push({ title, run: buttons[1]?.onPress }) },
      FlatList: ({ data, renderItem, ListHeaderComponent, ListEmptyComponent, ListFooterComponent }: { data: object[]; renderItem: (row: object) => ReactNode; ListHeaderComponent: ReactNode; ListEmptyComponent: ReactNode; ListFooterComponent: ReactNode }) =>
        el("List", null, ListHeaderComponent, ...(data.length ? data.map((item) => renderItem({ item })) : [ListEmptyComponent]), ListFooterComponent),
    },
    "lucide-react-native": icons,
    "expo-router": { router: { push: (to: unknown) => went.push(to), replace: (to: unknown) => went.push(to) }, useIsFocused: () => true, useNavigation: () => ({ isFocused: () => true }), useLocalSearchParams: () => ({}) },
    "@/ui": {
      T: "T", Tap: "Tap", HoldMenu: "HoldMenu", Row: "Row", Group: "Group", Field: "Field", Button: "Button", IconButton: "IconButton", BotAvatar: "Avatar", Badge: "Badge", Dot: "Dot", Markdown: "Markdown",
      TwoUp: "TwoUp", EmptyState: "Empty", Loading: "Loading", Skeleton: "Skeleton", IconTile: "Tile", LinkBanner: "Banner",
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 }, radius: { lg: 20, pill: 999 }, useTheme: () => ({ colors: {} }),
      useShape: () => ({ wide: tablet, left: 0, right: 0, margins: {}, viewport: { width, insets: { bottom: 0 } } }),
    },
    "@/ui/useShape": { useTablet: () => tablet },
    "@/features/home/CreateMenu": { useCreateMenu: () => ({ canCreateChannel: true, action: { key: "create" }, button: el("CreateMenu") }) },
    "@/ui/useDraftExit": { useDraftExit() {} },
    "@/state/link": { api, attempt: async (work: Promise<unknown>) => work.catch(() => undefined) },
    "@/state/hooks": {
      useBots: () => part("bots"), useChats: () => part("chats"), usePart: part, useChat: (id?: string) => useApp((state) => state.parts.chats?.find((chat) => chat.id === id)),
      useCan: () => true, useMember: () => member, useHostMember: () => member, useOnline: () => true, useReady: () => true, useCapability: () => true,
      useHostCapability: (name: string) => name !== "channel-work-v1" || shared,
    },
    "@/data/botLook": { lookOf: (bot: { id: string }) => ({ head: bot.id, palette: "original" }), colorOf: (bot: { id: string }) => bot.id === "mira" ? "#ff8800" : "#0088ff" },
    "@/features/chat/readSwipe": { readToggleForChat: (chat: { unread?: boolean }) => ({ actionLabel: chat.unread ? "Mark as read" : "Mark as unread" }) },
    "@/features/chat/navigate": { openChat: (id: string) => went.push(["chat", id]) },
    "@/features/chat/useTopicChannelAccess": { useCanCreateTopicChannel: () => true, useTopicChannelAccess: () => ({ canEdit: (chat: unknown) => !!chat && !member }) },
    "@/features/face/FaceMenu": { FACE_FONT: "Gabarito" },
    "@/features/face/FacePage": { FacePage: ({ title, accent, actions, children, toolbar }: Record<string, ReactNode>) => el("Page", { title, accent, toolbar } as never, actions, children) },
    "@/features/face/guests/GuestInvite": { GuestInvite: pass("GuestInvite"), useChannelGuests: (id: string) => { asked.push(id); return [{ id: "g", name: "Sam", access: "write" }]; } },
    "@/features/face/tokens": { FACE_TOUCH: 48, useFaceRoles: () => ({}) },
    "@/features/work/TeamWork": { Checklist: pass("Checklist"), SharedTasks: pass("SharedTasks") },
    "./ChannelShared": { ChannelShared: pass("Shared") },
  };
  const phone = (path: string, more: object = {}) => phoneModule("../src/features/channels/" + path, { ...base, ...more });
  const data = phone("data"), bits = phone("bits");
  const goals = phone("ChannelGoals", { "./bits": bits }), repository = phone("ChannelRepo", { "./bits": bits });
  const page = phone("ChannelPage", { "./data": data, "./bits": bits, "./ChannelGoals": goals });
  const roster = phoneModule("../src/features/home/RosterLayout", base);
  const list = phone("ChannelsPage", { "./data": data, "@/features/home/RosterLayout": roster });
  useApp.setState({ synced: true, link: "online", unified: false, pairing: { serverId: "mac" }, parts: { bots, projects: [site], chats: [trip, plain], meta: { you: { kind: "owner" } } } } as never);
  return { calls, went, alerts, asked, ...goals, ...repository, ...page, ChannelsPage: list.default, ChannelRow: list.ChannelRow };
}
const press = (node: ReactTestInstance) => act(async () => { await node.props.onPress(); });
const words = (root: ReactTestInstance) => root.findAllByType("T" as never).map((node) => [node.props.children].flat().join("")).join("\n");
const show = async (t: { after: (run: () => unknown) => void }, element: ReturnType<typeof el>) => {
  const view = await mount(element);
  t.after(view.unmount);
  return { root: view.root.root, update: (next: ReturnType<typeof el>) => act(async () => view.root.update(next)) };
};
after(() => useApp.setState({ pairing: null, synced: false, parts: {} as never }));

test("the list has each project and topic channel once, latest first, and none of the plain chats", async (t) => {
  const s = load();
  useApp.setState({ parts: { ...useApp.getState().parts, projects: [site, { ...site, id: "p-trip", name: "Trip", lastUsed: 2, goals: undefined, coordinator: undefined, channel: { chatId: "trip" } }], chats: [{ ...trip, projectId: "p-trip" }, plain] } } as never);
  const { root } = await show(t, el(s.ChannelsPage));
  const rows = root.findAllByType("Tap" as never);
  assert.equal(rows.length, 2);
  assert.match(rows[0].props.accessibilityLabel, /^Website, Mira and 1 more · Pricing page/);
  assert.match(rows[1].props.accessibilityLabel, /^Trip, Patch · Lisbon/);
  rows[0].props.onPress();
  rows[1].props.onPress();
  assert.deepEqual(s.went, [{ pathname: "/projects/[id]", params: { id: "site" } }, ["chat", "trip"]], "a channel without a conversation opens its page");
});

test("phone Channels keeps pins above the latest previews and searches across both groups", async t => {
  const s = load();
  const recent = { ...trip, last: { time: Date.now(), role: "assistant", text: "**Flights** booked.\nSee you soon." } };
  const pin = { ...trip, id: "letters", title: "Letters", pinned: true, time: 1 };
  useApp.setState({ parts: { ...useApp.getState().parts, chats: [recent, pin, plain] } } as never);
  const { root } = await show(t, el(s.ChannelsPage));
  const button = (label: string) => root.findByProps({ label });
  const titles = () => root.findAllByType("Tap" as never).map(row => row.props.accessibilityLabel.split(",")[0]);
  assert.ok(root.findByType("CreateMenu" as never));
  assert.deepEqual(titles(), ["Letters", "Website", "Trip"]);
  assert.deepEqual(root.findAllByType("Avatar" as never).map(node => [node.props.bot.id, node.props.size]),
    [["patch", 104], ["mira", 37], ["patch", 37], ["patch", 54]]);
  assert.match(words(root), /Flights booked\. See you soon\./);
  assert.match(words(root), /Pricing page/);
  await press(button("Search channels"));
  const search = (value: string) => act(async () => root.findByType("Field" as never).props.onChangeText(value));
  await search(" LeTTeR ");
  assert.deepEqual(titles(), ["Letters"]);
  assert.equal(root.findByType("Avatar" as never).props.size, 54, "a pinned match appears inline once");
  await search("pricing");
  assert.deepEqual(titles(), ["Website"]);
  await search("not found");
  assert.equal(root.findByType("Empty" as never).props.title, "No channels match");
  await press(button("Close search"));
  assert.deepEqual(titles(), ["Letters", "Website", "Trip"]);
  await press(root.findAllByType("Tap" as never)[0]);
  assert.deepEqual(s.went, [["chat", "letters"]]);
});

test("each channel stacks every visible agent once, with its lead at the front", async t => {
  const s = load();
  const ids = ["patch", "hidden", "mira", "removed", "patch", "nova"];
  const team = [...bots, { id: "nova", name: "Nova" }, { id: "hidden", name: "Hidden", hidden: true }];
  useApp.setState({ parts: { ...useApp.getState().parts, bots: team, projects: [{ ...site, channel: { botIds: ids } }],
    chats: [{ ...trip, botIds: ids, pinned: true }] } } as never);
  const { root } = await show(t, el(s.ChannelsPage));
  const rows = root.findAllByType("Tap" as never);
  const faces = rows.map(row => row.findAllByType("Avatar" as never));
  assert.deepEqual(faces.map(stack => stack.map(face => face.props.bot.id)),
    [["patch", "mira", "nova"], ["mira", "patch", "nova"]]);
  for (const stack of faces) {
    assert.ok(stack.every(face => face.props.still));
    assert.deepEqual(stack.map(face => face.parent!.props.style.zIndex), [3, 2, 1]);
  }
});

test("the whole avatar stack fits in the slot for a pin, a channel or a drawer row", () => {
  for (const box of [30, 44, 54, 56, 84, 104]) {
    for (let count = 2; count <= 32; count++) {
      const positions = new Set<string>();
      for (let i = 0; i < count; i++) {
        const { start, top, size } = faceSlot(count, i, box);
        assert.ok(start >= 0 && top >= 0 && start + size <= box && top + size <= box);
        positions.add(start + "," + top);
      }
      assert.equal(positions.size, count);
    }
  }
});

test("three pins fit on a 320pt phone before layout and leave no empty state", async t => {
  const s = load({ width: 320 });
  const chats = ["one", "two", "three"].map(id => ({ ...trip, id, pinned: true }));
  useApp.setState({ parts: { ...useApp.getState().parts, projects: [], chats } } as never);
  const { root } = await show(t, el(s.ChannelsPage));
  const pins = root.findAllByType("Tap" as never);
  assert.equal(pins.length, 3);
  assert.equal(pins.reduce((sum, pin) => sum + pin.props.style.width, 0), 320 - 2 * 20);
  assert.deepEqual(root.findAllByType("Avatar" as never).map(node => node.props.size), [89, 89, 89]);
  assert.equal(root.findAllByType("Empty" as never).length, 0);
});

test("Channels offers Create and a working Search toggle for the Duo bar", async t => {
  const { root } = await show(t, el(load().ChannelsPage));
  const toolbar = () => root.findByType("Page" as never).props.toolbar;
  assert.deepEqual(toolbar().map((item: { key: string }) => item.key), ["create", "search"]);
  await act(() => toolbar()[1].run());
  assert.equal(toolbar()[1].label, "Close search");
  assert.equal(root.findAllByType("Field" as never).length, 1);
  await act(() => toolbar()[1].run());
  assert.equal(root.findAllByType("Field" as never).length, 0);
});

test("tablets keep the existing channel list and dedicated create action", async t => {
  const s = load({ tablet: true });
  useApp.setState({ parts: { ...useApp.getState().parts, chats: [{ ...trip, pinned: true }] } } as never);
  const { root } = await show(t, el(s.ChannelsPage));
  assert.deepEqual(root.findAllByType("Avatar" as never).map(node => [node.props.bot.id, node.props.size]),
    [["patch", 44], ["mira", 39], ["patch", 39]], "the pinned Trip channel comes before Website");
  assert.equal(root.findAllByType("CreateMenu" as never).length, 0);
  assert.equal(root.findByType("Page" as never).props.toolbar, undefined);
  await press(root.findByProps({ label: "New channel" }));
  assert.deepEqual(s.went, ["/topic-channel"]);
});

test("sidebar channel actions keep the drawer open for flags and use the linked chat for editing", async t => {
  const s = load();
  let closed = 0;
  const row = (canChat: boolean) => el(s.ChannelRow, {
    id: "p-trip", title: "Trip", members: bots, chat: { ...trip, projectId: "p-trip" }, closeSidebar: () => { closed++; },
    canChat, canView: true, canEdit: canChat,
  });
  const { root, update } = await show(t, row(true));
  const choose = (event: string) => act(async () => root.findByType("HoldMenu" as never).props.onPressAction({ nativeEvent: { event } }));
  await choose("pin");
  assert.equal(closed, 0);
  assert.deepEqual(s.calls, [["setChatFlags", "trip", { pinned: true }]]);
  await choose("edit");
  await press(root.findByType("Tap" as never));
  assert.equal(closed, 2);
  assert.deepEqual(s.went, [{ pathname: "/topic-channel", params: { chatId: "trip" } }, ["chat", "trip"]]);
  await update(row(false));
  await choose("pin");
  assert.equal(s.calls.length, 1, "a stale menu event cannot mutate a read-only channel");
});

test("a held row pins, marks, edits and archives its channel, and pinned ones come first", async (t) => {
  const s = load();
  useApp.setState({ parts: { ...useApp.getState().parts, chats: [{ ...trip, unread: true }, { ...trip, id: "letters", title: "Letters", pinned: true, time: 1 }] } } as never);
  const { root } = await show(t, el(s.ChannelsPage));
  const menus = root.findAllByType("HoldMenu" as never);
  const titles = (at: number) => menus[at].props.actions.map((action: { title: string }) => action.title);
  assert.deepEqual(root.findAllByType("Tap" as never).map((row) => row.props.accessibilityLabel.split(",")[0]), ["Letters", "Website", "Trip"]);
  assert.deepEqual(titles(0), ["Unpin", "Mark as unread", "Channel details", "Edit channel", "Archive"]);
  assert.deepEqual(titles(1), ["Channel details"], "a project has no conversation to act on yet");
  assert.deepEqual(titles(2), ["Pin", "Mark as read", "Channel details", "Edit channel", "Archive"]);
  for (const event of ["pin", "unread", "archive"]) await act(async () => menus[2].props.onPressAction({ nativeEvent: { event } }));
  assert.deepEqual(s.calls, [["setChatFlags", "trip", { pinned: true }], ["setChatFlags", "trip", { unread: false }], ["setChatFlags", "trip", { archived: true }]]);
  await act(async () => menus[2].props.onPressAction({ nativeEvent: { event: "edit" } }));
  await act(async () => menus[2].props.onPressAction({ nativeEvent: { event: "page" } }));
  assert.deepEqual(s.went, [{ pathname: "/topic-channel", params: { chatId: "trip" } }, { pathname: "/projects/[id]", params: { id: "trip" } }]);
});

test("a project's id and a topic channel's id each open the channel, in its Lead's color; a missing one leads back", async (t) => {
  const s = load();
  const mine = await show(t, el(s.ChannelPage, { channelId: "site" }));
  const other = await show(t, el(s.ChannelPage, { channelId: "trip" }));
  const page = (view: { root: ReactTestInstance }) => view.root.findByType("Page" as never).props;
  assert.deepEqual([page(mine).title, page(other).title], ["Website", "Trip"]);
  assert.ok(page(mine).accent && page(other).accent && page(mine).accent !== page(other).accent);
  await press(other.root.findByProps({ title: "Open chat" }));
  assert.deepEqual(s.went, [["chat", "trip"]]);
  // A project chat's id, as an old notification has it, opens the project's channel.
  useApp.setState({ parts: { ...useApp.getState().parts, chats: [trip, plain, { id: "own", title: "Website", botId: "mira", projectId: "site", projectChat: true, time: 3 }] } } as never);
  const byChat = await show(t, el(s.ChannelPage, { channelId: "own" }));
  assert.equal(page(byChat).title, "Website");
  const gone = await show(t, el(s.ChannelPage, { channelId: "old" }));
  gone.root.findByType("Empty" as never).props.onAction();
  assert.equal(s.went.at(-1), "/channels");
});

test("archived channels wait under the list, and open the same page", async (t) => {
  const s = load();
  useApp.setState({ parts: { ...useApp.getState().parts, chats: [trip, { ...trip, id: "old", title: "Old plans", archived: true, botIds: ["patch", "mira", "removed", "patch"] }] } } as never);
  const { root } = await show(t, el(s.ChannelsPage));
  const row = (title: string) => root.findAllByType("Row" as never).find((node) => node.props.title === title);
  assert.equal(row("Old plans"), undefined);
  await press(row("Archived (1)")!);
  assert.deepEqual(row("Old plans")!.props.leading.props.members.map((bot: { id: string }) => bot.id), ["patch", "mira"]);
  await press(row("Old plans")!);
  assert.deepEqual(s.went, [{ pathname: "/projects/[id]", params: { id: "old" } }]);
});

test("members show the Lead and guests, and the invite slot is the owner's", async (t) => {
  const s = load();
  const guests = [{ id: "1", name: "Ana", access: "read" as const }];
  const props = { channelId: "site", guests, invite: el("Invite") };
  const { root } = await show(t, el(s.ChannelPage, props));
  const row = (title: string) => root.findAllByType("Row" as never).find((node) => node.props.title === title)!;
  assert.equal(row("Mira").props.trailing.props.label, "Lead");
  assert.equal(row("Patch").props.trailing, undefined);
  assert.equal(row("Ana").props.trailing.props.label, "Guest");
  assert.equal(row("Ana").props.subtitle, "Can read");
  assert.equal(root.findAllByType("Invite" as never).length, 1);

  const member = load({ member: true });
  const theirs = await show(t, el(member.ChannelPage, props));
  assert.equal(theirs.root.findAllByType("Invite" as never).length, 0);
  assert.deepEqual(theirs.root.findAllByProps({ accessibilityRole: "tab" }).map((tab) => tab.props.accessibilityLabel), ["About", "Work"]);
  assert.equal(theirs.root.findAllByProps({ label: "Edit channel" }).length, 0);
});

test("the owner's page has the channel's guest links and guests; a teammate's never asks for them", async (t) => {
  const s = load();
  const { root } = await show(t, el(s.ChannelPage, { channelId: "site" }));
  assert.deepEqual(root.findByType("GuestInvite" as never).props.channel, { id: "site", name: "Website" });
  assert.equal(root.findAllByType("Row" as never).find((node) => node.props.title === "Sam")!.props.subtitle, "Can write");
  const member = load({ member: true });
  const theirs = await show(t, el(member.ChannelPage, { channelId: "site" }));
  assert.equal(theirs.root.findAllByType("GuestInvite" as never).length, 0);
  assert.deepEqual(member.asked, []);
});

test("a topic channel gets a place for shared work only when asked, and an older computer says to update", async (t) => {
  const s = load();
  const { root } = await show(t, el(s.ChannelPage, { channelId: "trip" }));
  assert.equal(root.findAllByProps({ accessibilityLabel: "Notes and wiki" }).length, 0, "no tabs until there is shared work to show");
  assert.deepEqual(s.calls, []);
  await press(root.findByProps({ title: "Add shared work" }));
  assert.deepEqual(s.calls, [["channelWork.grow", "trip"]]);
  const older = load({ shared: false });
  const old = await show(t, el(older.ChannelPage, { channelId: "trip", tab: "work" }));
  assert.match(words(old.root), /Update Botkins on this channel’s computer/);
  assert.equal(old.root.findAllByProps({ title: "Add shared work" }).length, 0);
});

test("opening a channel looks at its repository again unless that just happened", async (t) => {
  for (const [checkedAt, looks] of [[1, 1], [Date.now(), 0]] as const) {
    const s = load();
    useApp.setState({ parts: { ...useApp.getState().parts, projects: [{ ...site, repo: { ...repo, checkedAt } }] } } as never);
    await show(t, el(s.ChannelPage, { channelId: "site" }));
    assert.equal(s.calls.filter(([method]) => method === "channelWork.syncRepo").length, looks);
  }
});

test("a goal says who wrote it, and an edit someone else overtook shows both until the person chooses", async (t) => {
  const theirs = { ...goal, text: "Ship it Friday", updatedAt: 9 };
  let clash = true;
  const s = load({ answers: { "channelWork.saveGoal": () => clash ? { conflict: { current: theirs } } : theirs } });
  const { root } = await show(t, el(s.ChannelGoals, { channelId: "site", goals: [{ ...goal, updatedBy: you }], edit: true }));
  assert.match(words(root), /Mira · edited by You/);
  await press(root.findByProps({ label: "Edit Ship it" }));
  await act(async () => root.findByProps({ accessibilityLabel: "Goal" }).props.onChangeText("Ship it now"));
  await press(root.findByProps({ label: "Save goal" }));
  assert.match(words(root), /Someone else changed this while you were editing\.[\s\S]*Ship it Friday[\s\S]*Ship it now/);
  clash = false;
  await press(root.findByProps({ title: "Use mine" }));
  assert.deepEqual(s.calls, [["channelWork.saveGoal", "site", { id: "g", text: "Ship it now", base: 5 }], ["channelWork.saveGoal", "site", { id: "g", text: "Ship it now", base: 9 }]]);
  assert.equal(root.findAllByProps({ title: "Use mine" }).length, 0);
  await press(root.findByProps({ label: "Remove Ship it" }));
  assert.equal(s.calls.length, 2, "removing asks first");
  assert.equal(s.alerts[0].title, "Remove this goal?");
});

test("history names who changed what, and puts an earlier version back", async (t) => {
  const entry = { id: "e", at: 1, what: "goal", key: "g", author: you, before: { text: "Ship", done: false }, after: { text: "Ship it", done: false } };
  const s = load({ answers: { "channelWork.history": () => [entry] } });
  const { root } = await show(t, el(s.ChannelHistory, { channelId: "site", nameOf: String, stamp: "1" }));
  assert.match(words(root), /You changed a goal\nBefore: Ship/);
  await press(root.findByProps({ title: "Restore" }));
  assert.deepEqual(s.calls.map(([method]) => method), ["channelWork.history", "channelWork.restore", "channelWork.history"]);
});

test("the repository shows its state, what to do when it paused, and never Synced on its own word", async (t) => {
  const s = load({ answers: { "channelWork.resolveConflict": () => "fix" } });
  const draw = (value: Repo) => el(s.ChannelRepo, { channelId: "site", repo: value, lead: "Mira" });
  const { root, update } = await show(t, draw(repo));
  const label = () => root.findByType("Badge" as never).props.label;
  assert.equal(label(), "Synced");
  await update(draw({ ...repo, state: "syncing" }));
  assert.equal(label(), "Syncing");
  assert.equal(root.findByProps({ title: "Sync now" }).props.disabled, true);
  await update(draw({ ...repo, state: "paused", pause: { reason: "offline", message: "Couldn't reach GitHub.", fix: "Your work is safe here.", at: 1 } }));
  assert.equal(label(), "Paused");
  assert.match(words(root), /Couldn't reach GitHub\.\nYour work is safe here\./);
  const branch = { chatId: "job", title: "Lockfile", branch: "botkins/lock", state: "paused" as const, pause: { reason: "conflict" as const, message: "Both changed the same lines.", fix: "Ask the Lead.", at: 1, files: ["package-lock.json"] } };
  await update(draw({ ...repo, state: "paused", branches: [branch] }));
  assert.match(words(root), /Both changed the same lines\.[\s\S]*package-lock\.json/);
  await press(root.findByProps({ title: "Ask Mira to resolve it" }));
  assert.deepEqual(s.calls, [["channelWork.resolveConflict", "site", "job"]]);
  assert.deepEqual(s.went, [["chat", "fix"]]);
  await press(root.findByProps({ title: "Disconnect" }));
  assert.equal(s.calls.length, 1, "disconnecting asks first");
  await act(async () => s.alerts[0].run!());
  assert.deepEqual(s.calls.at(-1), ["channelWork.detachRepo", "site"]);
});

test("a repository without main is attached only after the owner names a branch", async (t) => {
  const s = load({ answers: { "channelWork.repositories": () => ["acme/legacy"], "channelWork.attachRepo": (_: unknown, input: unknown) => (input as { base?: string }).base ? repo : { needsBase: true, branches: ["develop", "master"] } } });
  const { root } = await show(t, el(s.ChannelRepo, { channelId: "site" }));
  await press(root.findByProps({ title: "acme/legacy" }));
  await press(root.findByProps({ title: "Connect" }));
  assert.match(words(root), /has no main branch/);
  assert.equal(root.findByProps({ title: "Follow branch" }).props.disabled, true, "no branch is picked for the owner");
  await press(root.findByProps({ title: "develop" }));
  await press(root.findByProps({ title: "Follow develop" }));
  assert.deepEqual(s.calls.at(-1), ["channelWork.attachRepo", "site", { repository: "acme/legacy", base: "develop" }]);
});
