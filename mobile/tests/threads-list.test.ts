// The Threads screen as a windowed list, with the real ChatList, ChatBoard and ThreadRows:
// 1. 1,200 chats mount a screenful of rows, and nothing mounts the rest afterwards.
// 2. One chat's change draws that chat's row again, and no other.
// 3. A change the list does not show (a reply being written in another chat, a queued message)
//    draws no row.
// 4. A chip or a search keeps the rows that stay: a row is reused, never thrown away and made again.
// 5. The title and its actions stay put; the search stays in reach and the filters and rows scroll as
//    one list, and the list's props are the ones a recycling list needs.
// 6. Only visible active threads animate. All avatars hold still.
// 7. Hold-then-move: the chat lifts into a layer over the list, Pinned and the sections show as
//    places, and letting go on one pins or files it; no row is measured but the lifted one.
// 8. Two panes: the chat open beside the list is the marked row, and picking another redraws two rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, useState } from "react";
import { DRAG } from "../src/features/home/drag";
import { applyParts, useApp } from "../src/state/store";
import { LIST_WINDOW } from "./legend-list-stub";
import { countPhoneTimers } from "./phone-timers";
import { mount, phoneModule } from "./render-phone";
import { IDLE_LIVE, makeChat, manyChats, threadsScreen, TWELVE_BOTS, TWO_SECTIONS } from "./threads-screen";

const settle = async (turns = 40) => {
  for (let i = 0; i < turns; i++) await act(async () => void (await new Promise((done) => setTimeout(done, 2))));
};

test("Threads shares the midnight clock only in front and catches up on return", async t => {
  const now = new Date(2026, 6, 1, 23, 59).getTime();
  const ctx = threadsScreen({ chats: [makeChat({ id: "recent", time: now })] });
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const timers = countPhoneTimers(t);
  const screen = await ctx.show();
  t.after(screen.unmount);
  const clocks = () => timers.snapshot().active.filter(name => name === "state/useInboxDay.ts").length;
  const heading = () => (ctx.list.props!.data[0] as { title: string }).title;
  assert.equal(heading(), "Today");
  assert.equal(clocks(), 1);
  assert.ok(!timers.snapshot().active.includes("features/chat/ChatList.tsx"));
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(heading(), "Yesterday");
  await act(async () => ctx.visibility.setState({ focused: false }));
  assert.equal(clocks(), 0, "covered by a sheet");
  await act(async () => ctx.visibility.setState({ focused: true, active: false }));
  assert.equal(clocks(), 0, "the app is in the background");
  await act(async () => t.mock.timers.tick(86_400_000));
  assert.equal(timers.snapshot().fired["state/useInboxDay.ts"], 1);
  await act(async () => ctx.visibility.setState({ active: true }));
  assert.equal(heading(), "Earlier");
  assert.equal(clocks(), 1);
  await act(async () => void applyParts({ chats: [] }));
  assert.equal(clocks(), 0, "no dates to display");
});

test("only visible active sessions share one rotation, including pinned chats and stream-only turns", async t => {
  const chats = [makeChat({ id: "p", pinned: true }), makeChat({ id: "s" }), makeChat({ id: "idle" })];
  const live = { ...IDLE_LIVE, active: ["p"], streams: { s: "Hello" } };
  const ctx = threadsScreen({ chats, live, tablet: true, wide: true });
  const view = await ctx.show();
  t.after(view.unmount);
  const moving = () => view.root().findAllByType("SpinnerView" as never).filter(node => !!node.props.style.transform).length;
  assert.deepEqual(ctx.list.props!.viewabilityConfig, { itemVisiblePercentThreshold: 50 });
  assert.equal(ctx.counts.loops, 0, "mounting buffered rows starts nothing");
  await ctx.viewable("p", "s", "idle");
  assert.equal(moving(), 2);
  assert.equal(ctx.counts.loops, 1);
  assert.equal(view.row("Chat idle").findAllByType("SpinnerView" as never).length, 0);
  await act(async () => void applyParts({ live: { ...live, streams: { s: "Hello again" } } }));
  assert.equal(ctx.counts.starts, 1, "a token does not restart the loop");
  await ctx.viewable("s");
  assert.equal(moving(), 1);
  assert.equal(ctx.counts.starts, 1);
  await ctx.viewable("idle");
  assert.equal(ctx.counts.loops, 0, "scrolling away stops even mounted rows");
  await ctx.viewable("p", "s");
  for (const key of ["active", "focused", "sidebar", "animations", "reduced"] as const) {
    const off = key === "reduced";
    await act(async () => ctx.visibility.setState({ [key]: off }));
    assert.equal(ctx.counts.loops, 0, key);
    assert.equal(moving(), 0, key);
    await act(async () => ctx.visibility.setState({ [key]: !off }));
    assert.equal(ctx.counts.loops, 1, key);
    assert.equal(moving(), 2, key);
  }
  await act(async () => void applyParts({ live: IDLE_LIVE }));
  assert.equal(ctx.counts.loops, 0, "turns finished");
  assert.equal(moving(), 0);
  await act(async () => void applyParts({ live }));
  assert.equal(ctx.counts.loops, 1);
  await act(async () => void view.screen.root.update(null));
  assert.equal(ctx.counts.loops, 0, "leaving the screen releases the native animation");
});

test("one-line titles keep a still avatar or a stack of every group participant for one-off threads", async t => {
  const chats = [
    makeChat({ id: "group", pinned: true, botIds: ["b3", "b2", "b5", "b4", "b0", "b1"] }),
    makeChat({ id: "solo", botId: "b1", last: { role: "assistant", text: "Finished" } }),
    makeChat({ id: "project", projectId: "shop" }),
  ];
  const ctx = threadsScreen({ chats, bots: TWELVE_BOTS });
  const view = await ctx.show();
  t.after(view.unmount);
  for (const chat of chats) {
    const row = view.row(chat.title);
    const titles = row.findAllByType("Text" as never);
    assert.equal(titles[0]!.props.children, chat.title);
    assert.ok(titles.some(node => node.props.children === (chat.last ? "Bot 1: Finished" : "No messages yet")), "a single preview under the title");
    assert.ok(titles.every(node => node.props.numberOfLines === 1));
    assert.equal(titles[0]!.props.numberOfLines, 1);
    const avatars = row.findAllByType("BotAvatar" as never);
    assert.deepEqual(avatars.map(node => node.props.bot.id), chat.botIds ?? [chat.lastAgent ?? chat.botId]);
    assert.ok(avatars.every(node => node.props.still && !node.props.animated));
    for (const avatar of avatars) assert.ok(row.props.accessibilityLabel.includes(avatar.props.bot.name));
  }
});

test("Threads keeps channels separate, searchable and actionable without picking a project folder", async t => {
  const now = Date.now();
  const chats = [
    makeChat({ id: "home", botId: "b0", main: true, unread: true, time: now }),
    makeChat({ id: "thread", title: "Spring flyer", projectId: "shop", time: now }),
    makeChat({ id: "project", projectChat: true, projectId: "shop", lastAgent: "b2", time: now - 1 }),
    makeChat({ id: "topic", title: "Launch hub", topicChannel: { purpose: "Opening day" }, botIds: ["b1"], pinned: true, time: now - 2 }),
    makeChat({ id: "group", title: "Family", topicChannel: { purpose: "Trips" }, botIds: ["b1", "b2"], time: now - 3 }),
    makeChat({ id: "hidden", title: "Newsletter", topicChannel: { purpose: "Monthly dispatch" }, botIds: ["b2"], time: now - 4 }),
  ];
  const ctx = threadsScreen({ chats, bots: TWELVE_BOTS, capabilities: ["chat-sections-v1", "topic-channel-v1"] });
  applyParts({ projects: [{ id: "shop", name: "Bike shop", description: "Repairs and bookings", folders: ["a", "b"] }] });
  const view = await ctx.show();
  t.after(view.unmount);
  const press = (label: string) => act(async () => void view.root().findByProps({ accessibilityLabel: label }).props.onPress());
  const first = ["Launch hub", "Bike shop", "Family", "Spring flyer"];
  assert.deepEqual(view.titles(), first);
  assert.ok(view.root().findByProps({ accessibilityLabel: "Recent threads" }));
  assert.ok(view.row("Family").findByType("Users" as never));
  assert.ok(view.row("Launch hub").findByType("Hash" as never));
  assert.ok(view.row("Bike shop").findByType("Layers" as never));
  assert.match(view.row("Bike shop").props.accessibilityLabel, /Bot 2, Repairs and bookings/);
  assert.match(view.row("Launch hub").props.accessibilityLabel, /Bot 1, Opening day, pinned/);
  await press("See all 4 channels");
  assert.deepEqual(view.titles(), ["Launch hub", "Bike shop", "Family", "Newsletter", "Spring flyer"]);
  await press("Show fewer channels");
  await press("Channels");
  assert.deepEqual(view.titles(), ["Spring flyer"]);
  await view.search("dispatch");
  assert.deepEqual(view.titles(), ["Newsletter"]);
  await view.search("bike shop");
  assert.deepEqual(view.titles(), ["Bike shop"]);
  await view.search("Chat home");
  assert.deepEqual(view.titles(), ["Bot 0"]);
  await view.search("");
  assert.deepEqual(view.titles(), ["Spring flyer"]);
  await press("Channels");
  assert.deepEqual(view.titles(), first);
  await press("New channel");
  assert.deepEqual(ctx.routes, [{ pathname: "/topic-channel", params: { fromThreads: "1" } }]);
  await view.touch("Launch hub");
  const menu = view.touchable("Launch hub").findByType("HoldMenu" as never);
  const ids = menu.props.actions.map((action: { id: string }) => action.id);
  assert.ok(ids.includes("edit-channel") && ids.includes("pin"));
  assert.ok(!ids.includes("rename") && !ids.includes("regen"));
  await act(async () => menu.props.onPressAction({ nativeEvent: { event: "edit-channel" } }));
  assert.deepEqual(ctx.routes.at(-1), { pathname: "/topic-channel", params: { chatId: "topic" } });
  const row = view.row("Launch hub");
  assert.ok(row.props.accessibilityActions.some((a: { name: string }) => a.name === "edit-channel"));
});

test("Threads lists other bots' Main chats and leaves the primary bot's to Chat", async t => {
  const chats = [
    makeChat({ id: "primary", botId: "b0", title: "Main chat", main: true, unread: true }),
    makeChat({ id: "other", botId: "b1", title: "Main chat", main: true, unread: true }),
    makeChat({ id: "unused", botId: "b2", title: "Main chat", main: true, count: 0 }),
    makeChat({ id: "thread" }),
  ];
  const ctx = threadsScreen({ chats, bots: TWELVE_BOTS });
  const view = await ctx.show();
  t.after(view.unmount);
  assert.deepEqual(view.titles().sort(), ["Bot 1", "Chat thread"]);
  await view.pressChip("Unread");
  assert.deepEqual(view.titles(), ["Bot 1"]);
  await view.search("bot 0");
  assert.deepEqual(view.titles(), []);
});

test("read-only viewers can open a channel without creation controls", async t => {
  const ctx = threadsScreen({ chats: [makeChat({ id: "topic", topicChannel: { purpose: "Opening day" } })], canChat: false, capabilities: ["topic-channel-v1"] });
  const view = await ctx.show();
  t.after(view.unmount);
  assert.equal(view.root().findAllByProps({ accessibilityLabel: "New channel" }).length, 0);
  await act(async () => void view.row("Chat topic").props.onPress());
  assert.deepEqual(ctx.opened, ["topic"]);
});

test("thread previews use completion time, switch to live status, then restore the message", async t => {
  const today = new Date().setHours(9, 42, 0, 0);
  const chats = [makeChat({ id: "morning", time: today - 86_400_000, completedAt: today, last: { role: "user", text: "**Plan** my day" } })];
  const ctx = threadsScreen({ chats });
  const view = await ctx.show();
  t.after(view.unmount);
  const text = () => view.row("Chat morning").findAllByType("Text" as never).map(node => node.props.children);
  const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(today);
  assert.deepEqual(text(), ["Chat morning", clock, "You: Plan my day"]);
  await act(async () => void applyParts({ live: { ...IDLE_LIVE, active: ["morning"], streams: { morning: "Plan" } } }));
  assert.deepEqual(text(), ["Chat morning", "Replying…"]);
  await act(async () => void applyParts({ live: IDLE_LIVE }));
  assert.deepEqual(text(), ["Chat morning", clock, "You: Plan my day"]);
});

test("searching a bot by name offers existing threads and an explicit new thread without sending", async t => {
  const ctx = threadsScreen({ chats: [makeChat({ id: "project" })], bots: [
    { id: "b1", name: "Research desk" }, { id: "b2", name: "Research private", hidden: true }, { id: "b3", name: "Research offline" },
  ], offlineBots: ["b3"] });
  const view = await ctx.show();
  t.after(view.unmount);
  const starts = () => view.root().findAll(node => node.type === ("Tap" as never) && node.props.accessibilityLabel?.startsWith("New thread with "));
  await view.search("Research");
  assert.deepEqual(view.titles(), ["Chat project"]);
  assert.deepEqual(starts().map(row => row.props.accessibilityLabel), ["New thread with Research desk"]);
  assert.deepEqual(ctx.started, []);
  await view.search("@researchdesk");
  assert.equal(starts().length, 1);
  const start = starts()[0]!.props.onPress;
  await act(async () => { start(); start(); });
  assert.deepEqual(ctx.started, ["b1"]);
  assert.deepEqual(ctx.opened, ["created-b1"]);
  assert.equal(view.root().findByType("TextInput" as never).props.value, "");
});

test("a read-only search finds threads but never offers to create one", async t => {
  const ctx = threadsScreen({ chats: [makeChat({ id: "readable" })], canChat: false });
  const view = await ctx.show();
  t.after(view.unmount);
  await view.search("glory");
  assert.deepEqual(view.titles(), ["Chat readable"]);
  assert.equal(view.root().findAll(node => node.props.accessibilityLabel?.startsWith("New thread with ")).length, 0);
  const clear = view.root().findByProps({ accessibilityLabel: "Clear search" });
  assert.equal(clear.props.style.width, 44);
  assert.equal(clear.props.style.height, 44);
  await act(async () => void clear.props.onPress());
  assert.equal(view.root().findByType("TextInput" as never).props.value, "");
});

test("matching folded and archived threads open in search without changing the saved folds", async t => {
  const ctx = threadsScreen({ chats: [makeChat({ id: "topic", pinned: true }), makeChat({ id: "topic-old", archived: true })] });
  const view = await ctx.show();
  t.after(view.unmount);
  const heading = view.root().findByProps({ accessibilityLabel: "Pinned" });
  await act(async () => void heading.props.onPress());
  assert.deepEqual(view.titles(), []);
  await view.search("topic");
  assert.deepEqual(view.titles(), ["Chat topic", "Chat topic-old"]);
  assert.deepEqual(ctx.list.scrolledTo, [0]);
  const archive = view.root().findByProps({ accessibilityLabel: "Archived, 1" });
  await act(async () => void archive.props.onPress());
  assert.deepEqual(view.titles(), ["Chat topic"]);
  await view.search("");
  assert.deepEqual(view.titles(), []);
  assert.deepEqual(ctx.list.scrolledTo, [0, 0]);
  await view.search("topic");
  assert.deepEqual(view.titles(), ["Chat topic", "Chat topic-old"], "a new search reveals matches again");
});

test("1,200 chats mount one screenful of rows, and no batch follows", async (t) => {
  const chats = manyChats(1200, new Date().setHours(23, 59, 59, 0));
  const ctx = threadsScreen({ chats, bots: TWELVE_BOTS, sections: TWO_SECTIONS });
  const view = await ctx.show();
  t.after(view.unmount);

  // The list holds every chat, and the Unread and Today labels.
  assert.equal(ctx.list.props!.data.length, 1202);
  const first = view.rows().length;
  assert.ok(first > 0 && first <= LIST_WINDOW, `a screenful of rows is mounted, not 1,200 (got ${first})`);
  assert.equal(ctx.mounts.length, first, "each mounted row was created once");
  assert.equal(new Set(ctx.rowRenders).size, first, "only the mounted rows drew");

  // Nothing follows: no frame adds more rows, and no row draws again.
  const draws = ctx.rowRenders.length;
  await settle();
  assert.equal(view.rows().length, first, "no further rows mount after the first frame");
  assert.equal(ctx.mounts.length, first);
  assert.equal(ctx.rowRenders.length, draws, "the mounted rows are not drawn again");

  // The newest unread chats are the ones on screen, in order.
  assert.deepEqual(view.titles().slice(0, 3), ["Conversation 0", "Conversation 5", "Conversation 10"]);
  t.diagnostic(`1,200 chats: ${first} rows mounted, ${draws} row draws at mount, ${ctx.list.renderItemCalls} renderItem calls`);
});

test("the list is one recycling list with the header inside it", async (t) => {
  const ctx = threadsScreen({ chats: manyChats(60), bots: TWELVE_BOTS, sections: TWO_SECTIONS });
  const view = await ctx.show();
  t.after(view.unmount);

  const props = ctx.list.props!;
  assert.equal(props.recycleItems, true);
  assert.equal(props.drawDistance, 1000);
  assert.equal(typeof props.estimatedItemSize, "number");
  assert.equal(typeof props.keyExtractor, "function");
  assert.equal(typeof props.getItemType, "function");
  assert.equal(typeof props.itemsAreEqual, "function");
  assert.equal(props.extraData, undefined, "nothing volatile rides in extraData: it would redraw every row");
  assert.equal(props.keyboardDismissMode, "interactive");
  assert.equal(props.keyboardShouldPersistTaps, "handled");
  assert.equal(props.scrollEnabled, true);

  // Keys are unique and stable; types are the few kinds of row.
  const data = props.data;
  const keys = data.map((item, index) => props.keyExtractor!(item, index));
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual([...new Set(data.map((item, index) => props.getItemType!(item, index)))], ["label", "chat"]);

  // The title and its actions stay above the list, clear of the status bar and the page's margins.
  const bar = view.root().findByType("CompactHeader" as never);
  assert.deepEqual({ title: bar.props.title, top: bar.props.top, left: bar.props.left, right: bar.props.right }, { title: "Threads", top: 44, left: 20, right: 20 });
  assert.equal(bar.findAll((one) => one.type === ("IconButton" as never) && one.props.label === "New thread").length, 1);
  assert.equal(view.root().findByType("ListHeader" as never).findAllByType("CompactHeader" as never).length, 0);
  // The link banner and chips scroll. Search stays below the list, clear of the tabs.
  const header = view.root().findByType("ListHeader" as never);
  assert.equal(header.findByType("LinkBanner" as never).props.animate, false);
  assert.equal(header.findAllByType("TextInput" as never).length, 0);
  const dock = view.root().findByType("KeyboardAvoidingView" as never);
  assert.equal(dock.props.style.marginBottom, 64 + 34);
  assert.equal(dock.findByType("TextInput" as never).props.placeholder, "Search threads or bots");
  assert.equal(header.findAllByType("ChatChips" as never).length, 1);
  assert.equal(view.root().findAllByType("ScrollView" as never).length, 0, "no plain scroll view of rows is left");
  // The dock has already accounted for the bottom insets.
  assert.deepEqual(props.contentContainerStyle, { paddingTop: 4, paddingBottom: 8 });
});

test("More holds Mark all as read, Show routine chats and Sections in every view, and Sections opens the manager", async (t) => {
  const routine = { schedules: [{ routine: true }] } as never;
  const ctx = threadsScreen({ chats: [makeChat({ id: "c1", unread: true, sectionId: "s1" }), makeChat({ id: "c2", ...routine })], sections: TWO_SECTIONS });
  const view = await ctx.show();
  t.after(view.unmount);
  const more = () => view.root().findByType("CompactHeader" as never).findByType("MenuView" as never);
  const ids = () => (more().props.actions as { id: string }[]).map((action) => action.id);

  for (const chip of ["All", "Unread", "Running", "Work"]) {
    await view.pressChip(chip);
    assert.deepEqual(ids(), ["read", "routines", "sections"], "the same actions on " + chip + ", none of them for one section");
  }
  await view.pressChip("All");
  await act(async () => void more().props.onPressAction({ nativeEvent: { event: "sections" } }));
  assert.deepEqual(ctx.routes, ["/chat/sections"]);
  assert.equal(ctx.pickedChip(), "all", "the view stays where it was");

  // A computer without sections, or someone who may not see the agents, gets no Sections.
  for (const options of [{ capabilities: [] }, { canView: false }]) {
    const other = threadsScreen({ chats: [makeChat({ id: "c1" })], sections: TWO_SECTIONS, ...options });
    const shown = await other.show();
    const menus = shown.root().findByType("CompactHeader" as never).findAllByType("MenuView" as never);
    assert.ok(menus.every((menu) => !(menu.props.actions as { id: string }[]).some((action) => action.id === "sections")));
    await shown.unmount();
  }
});

test("one chat's change draws that chat's row again, and no other", async (t) => {
  const chats = manyChats(1200);
  const ctx = threadsScreen({ chats, bots: TWELVE_BOTS, sections: TWO_SECTIONS });
  const view = await ctx.show();
  t.after(view.unmount);

  ctx.rowRenders.length = 0;
  await act(async () => void applyParts({ chats: chats.map((chat) => (chat.id === "c35" ? { ...chat, title: "Renamed" } : chat)) }));
  assert.deepEqual(ctx.rowRenders, ["c35"], "only the changed chat's row drew");
  assert.equal(view.titles()[7], "Renamed");

  // A chat far off screen changes: no row draws at all.
  ctx.rowRenders.length = 0;
  const now = useApp.getState().parts.chats!;
  await act(async () => void applyParts({ chats: now.map((chat) => (chat.id === "c900" ? { ...chat, title: "Far away" } : chat)) }));
  assert.deepEqual(ctx.rowRenders, []);
  assert.equal(ctx.mounts.length, view.rows().length, "and no row was made for it");
});

test("a change the list does not show draws no row", async (t) => {
  const chats = manyChats(1200);
  const ctx = threadsScreen({ chats, bots: TWELVE_BOTS, sections: TWO_SECTIONS, live: { ...IDLE_LIVE, active: ["c5"], streams: { c5: "Hel" }, intents: {} } });
  const view = await ctx.show();
  t.after(view.unmount);
  assert.equal(view.titles()[0], "Conversation 5", "the working chat leads Unread");

  // The reply's text arrives, word by word: the store changes, the list does not.
  ctx.rowRenders.length = 0;
  const builds = ctx.list.renderItemCalls;
  const data = ctx.list.props!.data;
  for (const text of ["Hello", "Hello there", "Hello there, how"]) {
    await act(async () => void applyParts({ live: { ...IDLE_LIVE, active: ["c5"], streams: { c5: text }, intents: {} } }));
    await act(async () => void useApp.setState({ texts: { ...useApp.getState().texts, c5: text } }));
  }
  assert.deepEqual(ctx.rowRenders, [], "streaming text draws no row");
  assert.equal(ctx.list.renderItemCalls, builds);
  assert.equal(ctx.list.props!.data, data, "and the list is not handed a new array");

  // Something else in `live` changes (a message queued in a chat far down): still nothing.
  await act(async () => void applyParts({ live: { ...IDLE_LIVE, active: ["c5"], streams: { c5: "Hello there, how" }, intents: {}, queued: { c900: [{ id: "q1", text: "later" }] } } }));
  assert.deepEqual(ctx.rowRenders, []);
  assert.equal(ctx.list.props!.data, data);

  // The turn ends: that chat's row says so, and it alone draws for what it is doing.
  await act(async () => void applyParts({ live: IDLE_LIVE }));
  assert.ok(ctx.rowRenders.includes("c5"));
  assert.ok(ctx.rowRenders.every((id) => id === "c5" || id === "c0"), "only the chat whose turn ended, and the one it changes places with: " + ctx.rowRenders.join(","));
});

test("a chip or a search keeps the rows that stay", async (t) => {
  const chats = manyChats(1200);
  const ctx = threadsScreen({ chats, bots: TWELVE_BOTS, sections: TWO_SECTIONS });
  const view = await ctx.show();
  t.after(view.unmount);
  const made = ctx.mounts.length;

  // "Work" holds every third chat: more than a screenful, so every row on screen is reused.
  await view.pressChip("Work");
  assert.equal(ctx.pickedChip(), "section:s1");
  assert.deepEqual(view.titles().slice(0, 3), ["Conversation 0", "Conversation 15", "Conversation 30"]);
  assert.equal(ctx.mounts.length, made, "no row was made for the new filter");
  assert.equal(ctx.unmounts.length, 0, "and none was thrown away");

  // A chat in both lists keeps its row and is not drawn again.
  ctx.rowRenders.length = 0;
  await view.pressChip("All");
  assert.equal(ctx.mounts.length, made);
  assert.equal(ctx.unmounts.length, 0);
  assert.ok(!ctx.rowRenders.includes("c0"), "a row that shows the same chat does not draw again");

  // Typing in search: the same.
  ctx.rowRenders.length = 0;
  await view.search("conversation 1");
  assert.deepEqual(view.titles().slice(0, 3), ["Conversation 10", "Conversation 15", "Conversation 100"]);
  assert.equal(ctx.mounts.length, made);
  assert.equal(ctx.unmounts.length, 0);
  assert.ok(!ctx.rowRenders.includes("c10"), "the chat that stays on screen keeps its row as it is");

  // A search with few matches leaves the spare rows in the list's pool, not thrown away.
  await view.search("conversation 1199");
  assert.deepEqual(view.titles(), ["Conversation 1199"]);
  assert.equal(ctx.unmounts.length, 0);
  await view.search("");
  assert.equal(view.rows().length, made);
  assert.equal(ctx.mounts.length, made, "clearing the search makes no new rows either");
  await settle(10);
  assert.equal(ctx.mounts.length, made);
});

test("marking a thread unread moves it above dated sections and reading it restores the usual order", async (t) => {
  const chats = [
    makeChat({ id: "busy", title: "Working", time: 1 }),
    makeChat({ id: "middle", title: "Middle", time: 4, completedAt: 2 }),
    makeChat({ id: "latest", title: "Latest", time: 3, completedAt: 3 }),
  ];
  const ctx = threadsScreen({ chats, live: { ...IDLE_LIVE, active: ["busy"] } });
  const view = await ctx.show();
  t.after(view.unmount);
  // Recycled cells stay mounted in allocation order, including cells hidden off screen.
  const titles = () => view.root()
    .findAll((node) => node.type === ("ListCell" as never) && !node.props.hidden)
    .sort((a, b) => a.props.index - b.props.index)
    .map((cell) => {
      const heading = cell.findAll((node) => node.type === ("Text" as never) && node.props.accessibilityRole === "header")[0];
      return heading ? heading.props.children : cell.findByType("Tap" as never).props.accessibilityLabel.split(", ")[0];
    });
  const original = ["Today", "Working", "Earlier", "Latest", "Middle"];
  assert.deepEqual(titles(), original);
  await act(async () => void applyParts({ chats: chats.map((chat) => chat.id === "middle" ? { ...chat, unread: true } : chat) }));
  assert.deepEqual(titles(), ["Unread", "Middle", "Today", "Working", "Earlier", "Latest"]);
  await view.pressChip("Unread");
  assert.deepEqual(titles(), ["Unread", "Middle"]);
  await view.pressChip("All");
  await act(async () => void applyParts({ chats }));
  assert.deepEqual(titles(), original);
});

test("pinned threads fold, open and unpin, pinned messages and Archived keep their own rows", async (t) => {
  const now = Date.now();
  const chats = [
    makeChat({ id: "p1", title: "Pinned one", pinned: true, time: now - 1000 }),
    makeChat({ id: "p2", title: "Pinned two", pinned: true, time: now - 2000 }),
    makeChat({ id: "p3", title: "Pinned three", pinned: true, time: now - 3000 }),
    makeChat({ id: "p4", title: "Pinned four", pinned: true, time: now - 4000 }),
    makeChat({ id: "c1", title: "Recent one", time: now - 5000, messagePins: [{ index: 2, preview: "Remember the milk", pinnedAt: now - 100, time: now - 200 }] }),
    makeChat({ id: "c2", title: "Recent two", time: now - 6000, unread: true }),
    makeChat({ id: "a1", title: "Old one", time: now - 7000, archived: true }),
  ];
  const ctx = threadsScreen({ chats });
  const view = await ctx.show();
  t.after(view.unmount);

  const types = () => ctx.list.props!.data.map((item, index) => ctx.list.props!.getItemType!(item, index));
  assert.deepEqual(types(), ["label", "chat", "chat", "chat", "chat", "label", "pin", "label", "chat", "label", "chat", "archived"]);
  const all = ["Pinned one", "Pinned two", "Pinned three", "Pinned four", "Recent two", "Recent one"];
  assert.deepEqual(view.titles(), all);
  const heading = () => view.root().findAll((one) => one.type === ("Tap" as never) && one.props.accessibilityLabel === "Pinned")[0]!;
  await act(async () => void heading().props.onPress());
  assert.deepEqual(heading().props.accessibilityState, { expanded: false });
  assert.deepEqual(view.titles(), ["Recent two", "Recent one"]);
  await act(async () => void heading().props.onPress());
  assert.deepEqual(view.titles(), all);
  await act(async () => void view.row("Pinned two").props.onPress());
  assert.deepEqual(ctx.opened, ["p2"]);
  await view.touch("Pinned one");
  const menu = view.root().findAll((one) => one.type === ("HoldMenu" as never) && one.props.actions[0]?.title === "Unpin")[0]!;
  await act(async () => void menu.props.onPressAction({ nativeEvent: { event: "pin" } }));
  assert.deepEqual(ctx.flagCalls, [{ id: "p1", flags: { pinned: false } }]);

  // Archived: a row at the end with its count; a tap shows the archived chats under it.
  const archived = view.root().findAll((one) => one.type === ("Tap" as never) && one.props.accessibilityLabel === "Archived, 1")[0]!;
  assert.deepEqual(archived.props.accessibilityState, { expanded: false });
  await act(async () => void archived.props.onPress());
  assert.deepEqual(types().slice(-2), ["archived", "chat"]);
  assert.deepEqual(view.titles(), [...all, "Old one"]);

  // Put away again, then nothing unread but one: the chip's list; then a search that matches nothing says so.
  await act(async () => void archived.props.onPress());
  assert.deepEqual(view.titles(), all);
  await view.pressChip("Unread");
  assert.deepEqual(view.titles(), ["Recent two"]);
  await view.search("zebra");
  assert.deepEqual(types(), ["empty"], "the Archived row goes too when no archived chat matches");
  assert.equal((ctx.list.props!.data[0] as { text: string }).text, "No matching threads");
});

test("hold a chat, then move: it lifts into a layer over the list and a drop on a place files it", async (t) => {
  const origNow = Date.now;
  let now = 50_000;
  Date.now = () => now;
  t.after(() => void (Date.now = origNow));
  const chats = manyChats(1200, 40_000);
  const ctx = threadsScreen({ chats, bots: TWELVE_BOTS, sections: TWO_SECTIONS });
  const view = await ctx.show();
  t.after(view.unmount);
  const { drag } = ctx.pans();
  assert.equal(ctx.panConfigs.length, 2, "the whole list has two pans, not two for every row");
  assert.equal(view.root().findAllByType("GestureDetector" as never).length, 1);
  const rowsBefore = view.rows().length;

  // A finger not on a chat (the title, a chip): holding and moving lifts nothing, so the page scrolls.
  drag.onTouchesDown!({ handlerTag: 1, allTouches: [{ absoluteX: 100, absoluteY: 100 }] });
  now += DRAG.HOLD_MS + 10;
  drag.onTouchesMove!({ handlerTag: 1, allTouches: [{ absoluteX: 100, absoluteY: 100 + DRAG.START_PT }] });
  // (The drag is never started there. It is not made to give up either: what is under the finger
  // is said from JS a moment after the touch, and a busy JS thread must not lose a real drag.)
  assert.deepEqual(ctx.failedTags, []);
  assert.deepEqual(ctx.activatedTags, []);

  // A quick move on a chat is a scroll, not a drag.
  drag.onTouchesDown!({ handlerTag: 2, allTouches: [{ absoluteX: 100, absoluteY: 320 }] });
  await view.touch("Conversation 10");
  now += 20;
  drag.onTouchesMove!({ handlerTag: 2, allTouches: [{ absoluteX: 100, absoluteY: 320 + DRAG.SWIPE_SLOP + 1 }] });
  assert.deepEqual(ctx.failedTags, [2]);

  // Hold on a chat, then move: it lifts.
  ctx.places.current = 3;
  ctx.rowRenders.length = 0;
  drag.onTouchesDown!({ handlerTag: 3, allTouches: [{ absoluteX: 100, absoluteY: 320 }] });
  await view.touch("Conversation 20");
  now += DRAG.HOLD_MS + 10;
  drag.onTouchesMove!({ handlerTag: 3, allTouches: [{ absoluteX: 100, absoluteY: 320 + DRAG.START_PT }] });
  assert.deepEqual(ctx.activatedTags, [3]);
  await act(async () => void drag.onActivate!({ absoluteX: 100, absoluteY: 328 }));
  assert.equal(ctx.counts.taps, 1, "the lift is felt");
  assert.equal(ctx.list.props!.scrollEnabled, false, "the page's own scrolling stops while a chat is lifted");
  assert.equal(view.rows().length, rowsBefore, "lifting mounts no more rows");
  assert.equal(ctx.mounts.length, rowsBefore + 1, "only the lifted chat's copy is made");
  assert.ok(ctx.rowRenders.every((id) => id === "c20" || id === "c10"), "only the touched rows draw: " + ctx.rowRenders.join(","));

  // The places: Pinned and each section, in a tray over the list; the lifted row's copy floats.
  const places = () => view.root().findAll((one) => one.type === ("Text" as never) && ["Pinned", "Work", "Personal"].includes(String(one.props.children)));
  assert.deepEqual([...new Set(places().map((one) => one.props.children))], ["Pinned", "Work", "Personal"]);
  assert.equal(view.root().findAllByType("Glass" as never).length, 3, "the ⋯ button, search and the tray");

  // Over "Work" (the second place), then let go: the chat is filed there. Until the tray is laid out no place is under the finger.
  await act(async () => void drag.onUpdate!({ translationX: 0, absoluteX: 20 + 120 + 30, absoluteY: 80 }));
  assert.equal(ctx.counts.haptics, 0);
  await view.layoutTray();
  await act(async () => void drag.onUpdate!({ translationX: 0, absoluteX: 20 + 120 + 30, absoluteY: 80 }));
  assert.equal(ctx.counts.haptics, 1, "coming over a place is felt");
  await act(async () => void drag.onFinalize!());
  assert.deepEqual(ctx.sectionCalls, [{ id: "c20", sectionId: "s1" }]);
  assert.equal(ctx.list.props!.scrollEnabled, true);
  assert.equal(places().length, 0, "the tray goes with the drag");
  assert.equal(ctx.unmounts.length, 1, "and so does the copy");

  // Lift another and let go over nothing: it goes back, and nothing is asked of the computer.
  drag.onTouchesDown!({ handlerTag: 4, allTouches: [{ absoluteX: 100, absoluteY: 320 }] });
  await view.touch("Conversation 5");
  now += DRAG.HOLD_MS + 10;
  drag.onTouchesMove!({ handlerTag: 4, allTouches: [{ absoluteX: 100, absoluteY: 320 + DRAG.START_PT }] });
  await act(async () => void drag.onActivate!({ absoluteX: 100, absoluteY: 328 }));
  await view.layoutTray();
  await act(async () => void drag.onUpdate!({ translationX: 0, absoluteX: 100, absoluteY: 500 }));
  await act(async () => void drag.onFinalize!());
  assert.equal(ctx.sectionCalls.length, 1);
  assert.equal(ctx.flagCalls.length, 0);

  // Onto Pinned: it is pinned, and moves to the first row at once.
  drag.onTouchesDown!({ handlerTag: 5, allTouches: [{ absoluteX: 100, absoluteY: 320 }] });
  await view.touch("Conversation 5");
  now += DRAG.HOLD_MS + 10;
  drag.onTouchesMove!({ handlerTag: 5, allTouches: [{ absoluteX: 100, absoluteY: 320 + DRAG.START_PT }] });
  await act(async () => void drag.onActivate!({ absoluteX: 100, absoluteY: 328 }));
  await view.layoutTray();
  await act(async () => void drag.onUpdate!({ translationX: 0, absoluteX: 40, absoluteY: 80 }));
  await act(async () => void drag.onFinalize!());
  assert.deepEqual(ctx.flagCalls, [{ id: "c5", flags: { pinned: true } }]);
  assert.equal(view.titles()[0], "Conversation 5");
  assert.match(view.row("Conversation 5").props.accessibilityLabel, /unread, pinned$/);
  assert.equal(view.titles().filter(title => title === "Conversation 5").length, 1);
});

test("backgrounding mid-drag stops edge scrolling and cancels the drop", async t => {
  const ctx = threadsScreen({ chats: manyChats(10), sections: TWO_SECTIONS });
  const view = await ctx.show();
  t.after(view.unmount);
  await view.touch("Conversation 2");
  const { drag } = ctx.pans();
  await act(async () => void drag.onActivate!({ absoluteX: 100, absoluteY: 328 }));
  assert.equal(ctx.counts.scrolling, true);
  await act(async () => ctx.visibility.setState({ active: false }));
  assert.equal(ctx.counts.scrolling, false);
  await act(async () => void drag.onFinalize!());
  await act(async () => ctx.visibility.setState({ active: true }));
  assert.equal(ctx.list.props!.scrollEnabled, true);
  assert.equal(ctx.counts.scrolling, false);
  assert.deepEqual(ctx.flagCalls, []);
  assert.deepEqual(ctx.sectionCalls, []);
});

test("an archived chat, and a person who cannot chat, lift nothing; VoiceOver still moves a chat", async (t) => {
  const origNow = Date.now;
  let now = 50_000;
  Date.now = () => now;
  t.after(() => void (Date.now = origNow));
  const chats = [makeChat({ id: "c1", title: "Mine", time: 30_000, sectionId: "s1" }), makeChat({ id: "c2", title: "Other", time: 29_000 })];
  const viewer = threadsScreen({ chats, sections: TWO_SECTIONS, canChat: false });
  const view = await viewer.show();
  t.after(view.unmount);
  const { drag } = viewer.pans();
  drag.onTouchesDown!({ handlerTag: 1, allTouches: [{ absoluteX: 100, absoluteY: 320 }] });
  await view.touch("Mine");
  now += DRAG.HOLD_MS + 10;
  drag.onTouchesMove!({ handlerTag: 1, allTouches: [{ absoluteX: 100, absoluteY: 320 + DRAG.START_PT }] });
  // Nothing lifts: the drag is never started, and the page keeps its scroll.
  assert.deepEqual(viewer.activatedTags, []);
  assert.equal(view.row("Mine").props.accessibilityActions, undefined);
  await view.unmount();

  const owner = threadsScreen({ chats, sections: TWO_SECTIONS });
  const mine = await owner.show();
  t.after(mine.unmount);
  assert.deepEqual(mine.row("Mine").props.accessibilityActions, [
    { name: "unread", label: "Mark as unread" },
    { name: "section:s2", label: "Move to Personal" },
    { name: "none", label: "Move out of its section" },
  ]);
  await act(async () => void mine.row("Mine").props.onAccessibilityAction({ nativeEvent: { actionName: "section:s2" } }));
  await act(async () => void mine.row("Other").props.onAccessibilityAction({ nativeEvent: { actionName: "section:s1" } }));
  assert.deepEqual(owner.sectionCalls, [{ id: "c1", sectionId: "s2" }, { id: "c2", sectionId: "s1" }]);
});

test("a held chat's menu is built when a finger comes down on it, not for every row", async (t) => {
  const ctx = threadsScreen({ chats: manyChats(40), bots: TWELVE_BOTS, sections: TWO_SECTIONS });
  const view = await ctx.show();
  t.after(view.unmount);
  const menuOf = (title: string) => {
    let at = view.row(title).parent;
    while (at && at.type !== ("HoldMenu" as never)) at = at.parent;
    return at!;
  };
  assert.deepEqual(menuOf("Conversation 3").props.actions, []);
  ctx.rowRenders.length = 0;
  await view.touch("Conversation 3");
  assert.deepEqual(ctx.rowRenders, ["c3"], "the touch draws that row and no other");
  assert.deepEqual((menuOf("Conversation 3").props.actions as { id: string }[]).map((one) => one.id), ["pin", "section", "unread", "rename", "archive", "delete"]);
  await act(async () => void menuOf("Conversation 3").props.onPressAction({ nativeEvent: { event: "pin" } }));
  assert.deepEqual(ctx.flagCalls, [{ id: "c3", flags: { pinned: true } }]);
  // The next touch moves the menu, and the sliding style, to the next row.
  ctx.rowRenders.length = 0;
  await view.touch("Conversation 6");
  assert.deepEqual([...ctx.rowRenders].sort(), ["c3", "c6"]);
  assert.deepEqual(menuOf("Conversation 3").props.actions, []);
  // A tap opens the chat.
  await act(async () => void view.row("Conversation 6").props.onPress());
  assert.deepEqual(ctx.opened, ["c6"]);
});

test("two panes: the chat open beside the list is the marked row, and picking another draws two rows", async (t) => {
  const chats = manyChats(1200);
  const ctx = threadsScreen({ chats, bots: TWELVE_BOTS, sections: TWO_SECTIONS, split: { active: true, id: "c10" }, wide: true });
  const view = await ctx.show();
  t.after(view.unmount);
  assert.equal(view.root().findAllByType("ChatPane" as never).length, 1, "the chosen chat is beside the list");
  assert.deepEqual(view.row("Conversation 10").props.accessibilityState, { selected: true });
  assert.equal(view.row("Conversation 15").props.accessibilityState, undefined);
  ctx.rowRenders.length = 0;
  await act(async () => void ctx.useChatSplit.setState({ id: "c5" }));
  assert.deepEqual([...ctx.rowRenders].sort(), ["c10", "c5"]);
  assert.deepEqual(view.row("Conversation 5").props.accessibilityState, { selected: true });
  assert.equal(view.row("Conversation 10").props.accessibilityState, undefined);
});

test("scrolling reuses the rows: a row that leaves the screen draws the next chat", async (t) => {
  const ctx = threadsScreen({ chats: manyChats(1200), bots: TWELVE_BOTS, sections: TWO_SECTIONS });
  const view = await ctx.show();
  t.after(view.unmount);
  const made = ctx.mounts.length;
  for (const at of [10, 200, 900, 1176, 0]) await act(async () => void ctx.list.showFrom(at));
  assert.equal(ctx.mounts.length, made + 1, "scrolling the whole list makes one more row (the label's place freed) and no others");
  assert.equal(ctx.unmounts.length, 0, "and throws none away");
  assert.deepEqual(view.titles().slice(0, 2), ["Conversation 0", "Conversation 5"]);
});

test("a working chat's face holds still in the list: no animation loop is started", async (t) => {
  let loops = 0;
  let timings = 0;
  const animation = { start() {}, stop() {} };
  const { BotAvatar } = phoneModule("../src/ui/BotAvatar", {
    "react-native": {
      Text: "Text", View: "View", StyleSheet: {},
      Animated: { View: "AnimatedView", timing: () => (timings++, animation), loop: () => (loops++, animation), sequence: () => animation },
      Easing: { ease: (value: number) => value, linear: (value: number) => value, inOut: (ease: unknown) => ease },
      AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
      useAnimatedValue: () => useState(() => ({ setValue() {}, interpolate: () => 0 }))[0],
    },
    "react-native-svg": { __esModule: true, default: "Svg", G: "G", Circle: "Circle", Ellipse: "Ellipse", Path: "Path", Text: "SvgText" },
    "expo-image": { Image: "Image" },
    "@/state/useAppActive": { useAppActive: (on: boolean) => on },
    "@/state/ledger": { trackResource: () => ({ bump() {}, release() {} }) },
    "@/data/botLook": { lookOf: () => ({}), resolveLook: () => ({ head: { name: "Blue", left: 85, right: 158, y: 121, tx: 0, ty: 0, scale: 1 }, eyes: "oval", ink: "black" }) },
    "@/data/downloadedFaces": { useFaces: () => null },
    // The phone-wide setting is on, and Reduce Motion is off: only the list's own word holds the face still.
    "@/state/prefs": { usePrefs: (select: (prefs: { avatarAnimations: boolean }) => unknown) => select({ avatarAnimations: true }) },
    "./useOnShow": { useOnShow: (on: boolean) => on },
    "./avatarMotion": { useAvatarMotion: () => false },
  });
  const settled = async () => act(async () => void (await new Promise((done) => setTimeout(done, 5))));

  // A still avatar must also hold its typing dots still when given a busy pose.
  const still = await mount(el(BotAvatar, { bot: { id: "b1" }, size: 44, state: "thinking", animated: false, still: true }));
  t.after(still.unmount);
  await settled();
  assert.equal(loops, 0, "no loop is started for the dots");
  assert.equal(timings, 0);
  assert.equal(still.root.root.findAllByType("AnimatedView" as never).length, 0, "nothing in it is animated");
  const dots = still.root.root.findAll((one) => one.type === ("View" as never) && one.props.style?.borderRadius > 0 && one.props.style?.opacity === 0.72);
  assert.equal(dots.length, 3, "the three dots still show that it is working");

  // A row can also request a static avatar without the still override.
  const elsewhere = await mount(el(BotAvatar, { bot: { id: "b1" }, size: 44, state: "thinking", animated: false }));
  t.after(elsewhere.unmount);
  await settled();
  assert.equal(loops, 0, "a still portrait also holds its typing dots still");
  assert.equal(timings, 0);
  assert.equal(elsewhere.root.root.findAllByType("AnimatedView" as never).length, 0);
});
