// An active Threads chat on iPhone Duo stays one screen through every pose and the Threads toggle,
// and what a chat holds survives a layout remount elsewhere, without archiving it or leaking it.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el, useState } from "react";
import { ThreadsTabPress } from "../src/features/chat/threadsTab";
import { archivesWhenLeft } from "../src/features/chat/habits";
import { makeChat, manyChats, threadsScreen, TWELVE_BOTS } from "./threads-screen";

const OPEN = { width: 1006, height: 800 };
const COVER = { width: 466, height: 678 };
const FLAT = { wide: true, pose: "flat", fold: null };
const BOOK = { wide: true, pose: "book", fold: { x: 491, y: 0, width: 24, height: 800 } };
const TABLE = { wide: true, pose: "laptop", fold: { x: 0, y: 388, width: 1006, height: 24 } };
const FOLDED = { wide: false, pose: "flat", fold: null };

async function duoThreads(t: test.TestContext) {
  const ctx = threadsScreen({ chats: manyChats(40), bots: TWELVE_BOTS, wide: true, duo: true });
  await ctx.setWindow(OPEN);
  const view = await ctx.show();
  t.after(view.unmount);
  const panes = () => view.root().findAllByType("ChatPane" as never);
  /** The view the chat sits in, which says whether VoiceOver reaches it. */
  const slot = () => {
    let at = panes()[0]!.parent;
    while (at && at.props.importantForAccessibility === undefined) at = at.parent;
    return at!;
  };
  return { ctx, view, panes, slot };
}

test("Drawer and Search selections open inside Threads on the cover and tabletop before the tab mounts", async t => {
  for (const shape of [FOLDED, TABLE]) {
    const ctx = threadsScreen({ chats: manyChats(40), bots: TWELVE_BOTS, wide: shape.wide, duo: true });
    await ctx.setWindow(shape === FOLDED ? COVER : OPEN);
    await ctx.setShape(shape);
    ctx.navigate.openChat("c3");
    const view = await ctx.show();
    const pane = () => view.root().findByType("ChatPane" as never).props;
    assert.equal(pane().id, "c3");
    await act(async () => void ctx.useChatSplit.setState({ listShown: true }));
    await act(async () => ctx.navigate.openChat("c7"));
    assert.equal(pane().id, "c7");
    assert.equal(pane().covered, false);
    assert.deepEqual(ctx.routes, ["/chats"]);
    assert.deepEqual(ctx.opened, ["c3", "c7"]);
    assert.deepEqual(ctx.pushed, []);
    await view.unmount();
  }
});

test("Duo: an active Threads chat is one screen through cover, book, tabletop, flat and the Threads toggle", async (t) => {
  const { ctx, panes } = await duoThreads(t);
  await act(async () => void ctx.useChatSplit.setState({ id: "c3" }));
  assert.equal(panes().length, 1);
  assert.equal(panes()[0]!.props.id, "c3");
  ctx.paneMounts.length = 0;
  ctx.paneUnmounts.length = 0;

  const steps: [string, () => Promise<void>][] = [
    ["book", () => ctx.setShape(BOOK)],
    ["book, Threads shown", () => act(async () => void ctx.useChatSplit.setState({ listShown: true }))],
    ["book, Threads hidden", () => act(async () => void ctx.useChatSplit.setState({ listShown: false }))],
    ["tabletop", () => ctx.setShape(TABLE)],
    ["tabletop, Threads shown", () => act(async () => void ctx.useChatSplit.setState({ listShown: true }))],
    ["flat", () => ctx.setShape(FLAT)],
    ["cover", async () => { await ctx.setWindow(COVER); await ctx.setShape(FOLDED); }],
    ["cover, Threads shown", () => act(async () => void ctx.useChatSplit.setState({ listShown: true }))],
    ["cover, Threads hidden", () => act(async () => void ctx.useChatSplit.setState({ listShown: false }))],
    ["opened flat", async () => { await ctx.setWindow(OPEN); await ctx.setShape(FLAT); }],
    ["book again", () => ctx.setShape(BOOK)],
  ];
  for (const [name, step] of steps) {
    await step();
    assert.equal(panes().length, 1, name + ": the chat stays on screen");
    assert.equal(panes()[0]!.props.id, "c3", name + ": the same chat");
    assert.deepEqual(ctx.paneMounts, [], name + ": never made again");
    assert.deepEqual(ctx.paneUnmounts, [], name + ": never thrown away");
    assert.deepEqual(ctx.pushed, [], name + ": never pushed onto a page of its own");
    assert.equal(ctx.useChatSplit.getState().active, true, name + ": Threads keeps owning the chat");
    assert.equal(ctx.useChatSplit.getState().id, "c3", name + ": still the chosen chat");
  }
});

test("Duo: collapse and reopen Threads without losing the chosen chat, also after a fold and a work panel", async t => {
  const { ctx, view, panes } = await duoThreads(t);
  await act(async () => void ctx.useChatSplit.setState({ id: "c3" }));
  const chat = panes()[0];
  const tap = async (label: string) => act(async () => view.root().findByProps({ label }).props.onPress());
  await tap("Collapse threads menu");
  assert.equal(chat.props.beside, false);
  assert.equal(ctx.useChatSplit.getState().listShown, false);
  assert.equal(ctx.edges.at(-1)?.active, true);
  await act(async () => chat.props.onWork("c3"));
  await act(async () => chat.props.onWork(null));
  assert.equal(chat.props.beside, false, "work did not change the person's choice");
  await ctx.setWindow(COVER);
  await ctx.setShape(FOLDED);
  await act(async () => chat.props.onList());
  assert.equal(chat.props.covered, true);
  assert.equal(view.root().findAllByProps({ accessibilityLabel: "Close threads menu" }).length, 0, "Back returns to the full list");
  assert.equal(ctx.backLayers.at(-1), false, "Back from the list does not go back to the previous chat");
  await act(async () => ctx.navigate.openChat("c3"));
  assert.equal(chat.props.covered, false);
  await ctx.setWindow(OPEN);
  await ctx.setShape(FLAT);
  assert.equal(chat.props.beside, false, "return to the chosen full-width layout");
  await act(async () => chat.props.onList());
  assert.equal(chat.props.beside, true);
  await ctx.setShape(BOOK);
  await act(async () => chat.props.onList());
  assert.equal(chat.props.beside, true);
  await act(async () => view.root().findByProps({ accessibilityLabel: "Close threads menu" }).props.onPress());
  assert.equal(chat.props.beside, false);
  assert.equal(chat, panes()[0]);
  assert.equal(chat.props.id, "c3");
});

test("A Threads tab press restores the full list or the docked sidebar without remounting the conversation", async t => {
  const ctx = threadsScreen({ chats: manyChats(40), bots: TWELVE_BOTS, wide: true, duo: true });
  ctx.useChatSplit.setState({ id: "c3" });
  await ctx.setWindow(OPEN);
  let press: () => void;
  function Tabs({ children }) {
    const [count, setCount] = useState(0);
    press = () => setCount(n => n + 1);
    return el(ThreadsTabPress, { value: count }, children);
  }
  const view = await ctx.show(child => el(Tabs, null, child));
  t.after(view.unmount);
  const chat = () => view.root().findByType("ChatPane" as never);
  const initial = chat();
  await act(async () => chat().props.onList());
  assert.equal(chat().props.beside, false);
  await act(async () => press());
  assert.equal(chat().props.beside, true);
  await ctx.setWindow(COVER);
  await ctx.setShape(FOLDED);
  assert.equal(chat().props.covered, false);
  await act(async () => press());
  assert.equal(chat().props.covered, true);
  assert.ok(view.titles().length > 0);
  assert.equal(view.root().findAllByProps({ accessibilityLabel: "Close threads menu" }).length, 0, "the full list gets the whole cover");
  await act(async () => ctx.navigate.openChat("c3"));
  assert.equal(chat().props.covered, false);
  assert.equal(chat(), initial);
  await act(async () => press());
  assert.equal(chat().props.covered, true, "the list can be recalled after selecting the same row");
});

test("Duo: never a third column, and the Threads list overlays the folded chat instead of replacing it", async (t) => {
  const { ctx, view, panes, slot } = await duoThreads(t);
  await act(async () => void ctx.useChatSplit.setState({ id: "c3" }));
  assert.equal(panes()[0]!.props.beside, true, "flat starts with the selected chat and its list");
  const previous = panes()[0];
  await act(async () => previous.props.onWork("c3"));
  assert.equal(panes()[0].props.beside, false, "work replaces the list, never a third column");
  assert.equal(panes()[0], previous);
  await act(async () => previous.props.onWork(null));
  assert.equal(panes()[0].props.beside, true, "closing work restores the list");
  await ctx.setShape(BOOK);
  assert.equal(panes()[0]!.props.beside, false, "book, Threads hidden: work may take the facing page");
  await act(async () => void ctx.useChatSplit.setState({ listShown: true }));
  assert.equal(panes()[0]!.props.beside, true, "book, Threads shown: the chat keeps one page");

  await ctx.setWindow(COVER);
  await ctx.setShape(FOLDED);
  assert.equal(panes()[0]!.props.covered, false);
  // Threads in Chat options does this (ChatScreen.tsx).
  await act(async () => void ctx.useChatSplit.setState({ listShown: true }));
  assert.equal(panes()[0]!.props.covered, true, "the list comes back over the chat");
  assert.equal(slot().props.importantForAccessibility, "no-hide-descendants", "the covered chat is out of reach of VoiceOver");
  assert.ok(view.root().findAll((one) => one.type === ("CompactHeader" as never)).length > 0, "the list is on show");
  assert.ok(ctx.backLayers.at(-1), "Back closes the Threads overlay first");
  await act(async () => void ctx.useChatSplit.setState({ listShown: false }));
  assert.equal(slot().props.importantForAccessibility, "auto");
  assert.deepEqual(ctx.edges.at(-1)?.leading?.label, "Threads", "an edge swipe brings Threads back on the cover");
  assert.equal(ctx.edges.at(-1)?.active, true);
});

test("on Duo tabletops the list uses the top page, not a column across the hinge", async t => {
  const { ctx, panes, slot } = await duoThreads(t);
  await ctx.setShape(TABLE);
  await act(async () => void ctx.useChatSplit.setState({ listShown: true }));
  assert.equal(panes()[0].props.beside, false);
  assert.equal(slot().props.pointerEvents, "none");
  assert.equal(panes()[0].props.covered, true);
});

test("Duo: a folded phone with no chat chosen shows the list and opens nothing by itself", async (t) => {
  const ctx = threadsScreen({ chats: manyChats(10), bots: TWELVE_BOTS, wide: false, duo: true });
  await ctx.setWindow(COVER);
  const view = await ctx.show();
  t.after(view.unmount);
  assert.equal(view.root().findAllByType("ChatPane" as never).length, 0);
  assert.equal(ctx.useChatSplit.getState().id, null);
  assert.equal(ctx.useChatSplit.getState().active, true, "a pick opens beside Threads, so unfolding keeps it");
  // Leaving the chat for real is choosing no chat: the pane goes and the list is back.
  await act(async () => void ctx.useChatSplit.setState({ id: "c2" }));
  assert.equal(view.root().findAllByType("ChatPane" as never).length, 1);
  await act(async () => void ctx.useChatSplit.setState({ id: null }));
  assert.equal(view.root().findAllByType("ChatPane" as never).length, 0);
  assert.deepEqual(ctx.paneUnmounts, ["c2"], "a genuine departure releases the chat");
});

test("other phones keep their fold handoff: the chat goes on its own page when there is no room", async (t) => {
  const ctx = threadsScreen({ chats: manyChats(10), bots: TWELVE_BOTS, wide: true });
  await ctx.setWindow(OPEN);
  const view = await ctx.show();
  t.after(view.unmount);
  await act(async () => void ctx.useChatSplit.setState({ id: "c4" }));
  await ctx.setShape({ wide: false });
  assert.deepEqual(ctx.pushed, ["c4"]);
});

test("a bot switch inside a folded thread changes the pane and one Back restores the list", async t => {
  const ctx = threadsScreen({ chats: [makeChat({ id: "c4" }), makeChat({ id: "main", main: true })], wide: false, duo: true });
  await ctx.setWindow(COVER);
  await ctx.setShape(FOLDED);
  ctx.useChatSplit.setState({ id: "c4" });
  const view = await ctx.show();
  t.after(view.unmount);
  const chat = () => view.root().findByType("ChatPane" as never).props;
  await act(async () => chat().onOpen("main"));
  assert.equal(chat().id, "main");
  assert.deepEqual(ctx.pushed, []);
  await act(async () => chat().onList());
  assert.equal(chat().covered, true);
  assert.equal(view.root().findAllByProps({ accessibilityLabel: "Close threads menu" }).length, 0);
  assert.ok(view.titles().length > 0);
  await ctx.setWindow(OPEN);
  await ctx.setShape(TABLE);
  assert.equal(chat().covered, true, "changing pose can't undo Back");
  await ctx.setShape(BOOK);
  assert.equal(chat().beside, true);
  await ctx.setWindow(COVER);
  await ctx.setShape(FOLDED);
  assert.equal(chat().covered, true);
  await act(async () => ctx.navigate.openChat("c4"));
  assert.equal(chat().id, "c4");
  assert.equal(chat().covered, false);
});

test("linked context follows its own thread and Main leaves the current selection alone", async t => {
  const ctx = threadsScreen({ chats: [makeChat({ id: "c4" }), makeChat({ id: "main", main: true })], wide: true, duo: true });
  const view = await ctx.show();
  t.after(view.unmount);
  await act(async () => ctx.navigate.openChat("c4", { at: "0", draft: "Discuss this", board: "card", pin: "p" }));
  assert.equal(view.root().findByType("ChatPane" as never).props.panePin, "p");
  await act(async () => ctx.navigate.openChat("main"));
  assert.equal(ctx.useChatSplit.getState().id, "c4");
  assert.deepEqual(ctx.pushed, ["main"]);
  await act(async () => ctx.splitMod.clearThreadTarget("c4", "draft"));
  assert.equal(ctx.useChatSplit.getState().target.draft, undefined);
  assert.equal(ctx.useChatSplit.getState().target.at, "0");
  await act(async () => ctx.navigate.openChat("different", { board: "new-card" }));
  await act(async () => ctx.splitMod.clearThreadTarget("c4", "board"));
  assert.equal(ctx.useChatSplit.getState().target.board, "new-card");
  assert.equal(ctx.useChatSplit.getState().target.at, undefined);
});

test("an attachment-only draft keeps a chat out of the archive when it is left", () => {
  const empty = { id: "c", botId: "b", title: "", time: 1, count: 0 };
  const quiet = { messages: 0, working: false, waiting: 0, draft: "" };
  assert.equal(archivesWhenLeft(empty, quiet), true);
  assert.equal(archivesWhenLeft(empty, { ...quiet, attached: 1 }), false);
  assert.equal(archivesWhenLeft(empty, { ...quiet, attached: 0 }), true);
});
