// In-chat ⋯ menu (Archive/Restore, never Delete) and Threads long-press menu (keeps both Archive and Delete).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { act, createElement as el, useState } from "react";
import {
  archiveChatFromMenu,
  chatArchiveMenuAction,
  inChatManageActions,
  restoreChatFromMenu,
  threadDestination,
} from "../src/features/chat/chatMenu";
import { mount, phoneModule } from "./render-phone";
import { makeChat, threadsScreen } from "./threads-screen";
import { findSpills } from "./yoga-layout";

function chatOptions(insets = { top: 0, bottom: 0, left: 0, right: 84 }) {
  return phoneModule("../src/features/chat/ChatOptions", {
    "react-native": { Platform: { OS: "ios" }, Modal: "Modal", Pressable: "Pressable", ScrollView: "ScrollView", View: "View", StyleSheet: {}, useWindowDimensions: () => ({ width: 466, height: 678 }) },
    "react-native-safe-area-context": { useSafeAreaInsets: () => insets },
    "@/ui/useShape": { useShape: () => ({ ...insets, viewport: { width: 466, height: 678, insets }, rail: "right", pose: "flat", fold: null }) },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "@/ui": { Glass: "Glass", T: "T", Row: "Row", Button: "Button", radius: {}, space: { sm: 8, lg: 16 }, tint: () => "", useTheme: () => ({ colors: {} }) },
  }).ChatOptions;
}

test("Duo chat menu keeps a fixed dismiss target and tappable backdrop even in a long submenu", async t => {
  const Options = chatOptions();
  let dismissed = 0;
  const { root, unmount } = await mount(el(Options, { started: true, actions: Array.from({ length: 25 }, (_, i) => ({ id: `item${i}`, title: `Item ${i}` })),
    onClose() { dismissed++; }, onPick() { assert.fail("dismissal must never select a command"); } }));
  t.after(unmount);
  const menu = root.root.findByType("Modal");
  assert.ok(menu.props.supportedOrientations.includes("landscape"));
  const box = root.root.findByProps({ accessibilityViewIsModal: true });
  assert.ok(box.props.style.paddingRight >= 84 && box.props.style.paddingTop >= 44);
  await act(async () => root.root.findByProps({ title: "More" }).props.onPress());
  const close = root.root.findByProps({ accessibilityLabel: "Close chat options" });
  assert.equal(close.parent.props.style.flexShrink, 0, "long menus cannot shrink the close row");
  assert.equal(root.root.findByType("ScrollView").findAllByProps({ accessibilityLabel: "Close chat options" }).length, 0);
  await act(async () => close.props.onPress());
  assert.equal(dismissed, 1);
});

test("overflow Agents has one direct target and waits until the chat menu dismisses", async t => {
  const picks: string[] = [];
  const { root, unmount } = await mount(el(chatOptions(), { started: true, actions: [{ id: 'agents', title: 'Agents' }],
    onClose: assert.fail, onPick: (id: string) => picks.push(id) }));
  t.after(unmount);
  assert.equal(root.root.findAllByProps({title:'More'}).length,0);
  await act(async () => root.root.findByProps({title:'Agents'}).props.onPress());
  assert.deepEqual(picks, []);
  await act(async () => root.root.findByType('Modal').props.onDismiss());
  assert.deepEqual(picks, ['agents']);
});

test("completed Todos open directly after the chat menu dismisses", async t => {
  const picks: string[] = [];
  const { root, unmount } = await mount(el(chatOptions(), { started: true, actions: [{ id: "todos", title: "Todos 2/2" }],
    onClose: assert.fail, onPick: (id: string) => picks.push(id) }));
  t.after(unmount);
  assert.equal(root.root.findAllByProps({ title: "More" }).length, 0);
  await act(async () => root.root.findByProps({ title: "Todos 2/2" }).props.onPress());
  assert.deepEqual(picks, []);
  await act(async () => root.root.findByType("Modal").props.onDismiss());
  assert.deepEqual(picks, ["todos"]);
});

test("Duo work remains available in the existing menu only when the Touch Bar cannot host it", async t => {
  const Options = chatOptions();
  let opens = 0;
  const menu = (native: boolean) => el(Options, { started: true, actions: [], onPick: assert.fail, onClose: assert.fail,
    onWork: native ? undefined : () => { opens++; } });
  const { root, unmount } = await mount(menu(false));
  t.after(unmount);
  assert.equal(root.root.findByType("Modal").props.visible, true);
  await act(async () => root.root.findByProps({ title: "Chat work" }).props.onPress());
  assert.equal(opens, 0, "do not present a work sheet over a dismissing iOS modal");
  assert.equal(root.root.findByType("Modal").props.visible, false);
  await act(async () => root.root.findByType("Modal").props.onDismiss());
  assert.equal(opens, 1);
  await act(async () => root.update(menu(true)));
  assert.equal(root.root.findAllByProps({ title: "Chat work" }).length, 0);
});

test("a confirmation can be dismissed from the backdrop without running the destructive item", async t => {
  const Options = chatOptions({ top: 0, left: 84, bottom: 0, right: 0 });
  let dismissed = 0;
  const { root, unmount } = await mount(el(Options, { started: true, actions: [{ id: "reset", title: "Reset" }],
    onClose() { dismissed++; }, onPick() { assert.fail("unconfirmed reset"); } }));
  t.after(unmount);
  assert.equal(root.root.findByProps({ accessibilityViewIsModal: true }).props.style.paddingLeft, 92);
  await act(async () => root.root.findByProps({ title: "More" }).props.onPress());
  await act(async () => root.root.findByProps({ title: "Reset" }).props.onPress());
  assert.ok(root.root.findByProps({ title: "Cancel" }));
  await act(async () => root.root.findByProps({ accessibilityLabel: "Dismiss chat options" }).props.onPress());
  assert.equal(dismissed, 1);
});

test("new threads keep their current project and cannot silently switch to a different default", () => {
  const main = makeChat({ main: true, botId: "pip" });
  const project = makeChat({ projectId: "rh~desk~a", botId: "rh~desk~pip" });
  assert.deepEqual(threadDestination(main, false), { bot: "pip" });
  assert.deepEqual(threadDestination(project, true), { project: "rh~desk~a" });
  assert.deepEqual(threadDestination({ ...project, projectChat: true }, true), { project: "rh~desk~a" });
  assert.equal(threadDestination(project, false), undefined);
  assert.equal(threadDestination({ ...main, hostDispatch: true }, true), undefined);
});

test("a channel edits its name and agents together after the options sheet closes", async t => {
  const chat = makeChat({ botId: "pip", botIds: ["pip"], topicChannel: { purpose: "Launch plans" } });
  assert.equal(threadDestination(chat, true), undefined);
  const actions = inChatManageActions({ chat, person: "owner", canRegenerate: true, regenerateAction: { id: "regen", title: "Regenerate" } });
  assert.deepEqual(actions.map(item => item.id), ["pin", "compact", "archive"]);
  const picks: string[] = [];
  const { root, unmount } = await mount(el(chatOptions(), { started: true, actions: [{ id: "channel", title: "Edit channel" }, ...actions],
    onClose() {}, onPick: (id: string) => picks.push(id) }));
  t.after(unmount);
  await act(async () => root.root.findByProps({ title: "Edit channel" }).props.onPress());
  assert.deepEqual(picks, []);
  await act(async () => root.root.findByType("Modal").props.onDismiss());
  assert.deepEqual(picks, ["channel"]);
});

test("chat goal actions open from the first menu and stay out of More", async t => {
  const ChatOptions = chatOptions();
  const picks: string[] = [];
  const render = (title: string) => el(ChatOptions, { actions: [{ id: "goal", title }, { id: "new", title: "New thread", subtitle: "With Pip" }, { id: "rename", title: "Rename" }, { id: "people", title: "Invite" }],
    started: true, onClose() {}, onPick: (id: string) => picks.push(id) });
  const { root, unmount } = await mount(render("Start goal"));
  t.after(unmount);
  const press = (title: string) => act(async () => root.root.findByProps({ title }).props.onPress());
  await press("Start goal");
  await act(async () => root.update(render("Manage goal")));
  await press("Manage goal");
  assert.equal(root.root.findByType("ScrollView").findAllByType("Row")[0].props.subtitle, "With Pip");
  await press("New thread");
  await act(async () => root.root.findByType("Modal").props.onDismiss());
  await press("Rename");
  await act(async () => root.root.findByType("Modal").props.onDismiss());
  assert.deepEqual(picks, ["goal", "goal", "new", "rename"]);
  await press("More");
  assert.deepEqual(root.root.findAllByType("Row").map(row => row.props.title), ["Back", "Invite"]);
});

test("More replaces chat options, backs up one level and dismisses the entire sheet on an outside tap", async (t) => {
  const ChatOptions = chatOptions();
  const picked: string[] = [];
  const actions = [
    { id: "changes", title: "", displayInline: true, subactions: [{ id: "changes:added", title: "+3" }] },
    { id: "project", title: "Project", subactions: [
      { id: "project:p", title: "Private", attributes: { disabled: true } },
      { id: "project:", title: "No project" },
    ] },
  ];
  function Menu() {
    const [open, setOpen] = useState(true);
    return open ? el(ChatOptions, { actions, started: false, onClose: () => setOpen(false), onPick: (id: string) => picked.push(id) }) : null;
  }
  const { root, unmount } = await mount(el(Menu));
  t.after(unmount);
  const rows = () => root.root.findAllByType("Row").map(r => r.props);
  const press = async (title: string) => act(async () => { rows().find(r => r.title === title).onPress(); });
  await press("More");
  assert.deepEqual(rows().map(r => r.title), ["Back", "+3", "Project"]);
  await press("Project");
  assert.equal(rows().find(r => r.title === "Private").disabled, true);
  await act(async () => root.root.findByType("Modal").props.onRequestClose());
  await press("Back");
  await press("More");
  await act(async () => root.root.findByProps({ accessibilityLabel: "Dismiss chat options" }).props.onPress());
  assert.equal(root.toJSON(), null);
  assert.deepEqual(picked, []);
});

test("chat options group reversible actions above reset and wait for confirmation", async (t) => {
  const ChatOptions = chatOptions();
  const picked: string[] = [];
  const options = (main: boolean, started = true, working = false) => {
    const chat = { ...makeChat({ id: "c", botId: "b", title: "Chat", main }), canvasClear: null };
    return el(ChatOptions, { main, started, actions: inChatManageActions({ chat, person: "owner", started, working }), onClose: () => {}, onPick: (id: string) => picked.push(id) });
  };
  const { root, unmount } = await mount(options(true));
  t.after(unmount);
  const rows = () => root.root.findAllByType("Row").map(r => r.props);
  const titles = () => rows().map(r => r.title);
  assert.deepEqual(titles(), ["Find in chat", "Threads", "Pin", "Archive", "Details and model", "More"]);
  const press = async (title: string) => act(async () => { rows().find(r => r.title === title).onPress(); });
  const button = (title: string) => root.root.findAllByType("Button").find(b => b.props.title === title)!.props;
  for (const [title, subtitle, message] of [
    ["Clear chat", "Hide messages. The bot can still use them.", "Hide earlier messages on all your devices? The bot keeps its context. You can show the messages again."],
    ["Archive", "Move this chat out of your list.", "This chat moves to Archived. Your next Main chat will be new. You can still open the archived chat."],
    ["Reset context", "Start fresh. Keep messages visible.", "The bot will start a new session without the current conversation. Your messages stay here. You can’t undo this."],
  ]) {
    if (title !== "Archive") {
      await press("More");
      assert.deepEqual(titles(), ["Back", "Compact context", "Clear chat", "Reset context"]);
      assert.equal(rows().at(-1).tone, "danger");
    }
    assert.equal(rows().find(r => r.title === title).subtitle, subtitle);
    await press(title);
    assert.deepEqual(root.root.findAllByType("T").map(r => r.children.join("")), [title + "?", message]);
    assert.equal(button(title).variant === "danger", title === "Reset context");
    await act(async () => { button("Cancel").onPress(); });
    assert.deepEqual(picked, []);
    if (title !== "Archive") await press("Back");
  }
  await press("More");
  await press("Reset context");
  await act(async () => { button("Reset context").onPress(); });
  assert.deepEqual(picked, ["reset"]);
  await press("Back");
  await act(async () => root.update(options(false, true, true)));
  assert.deepEqual(titles(), ["Find in chat", "Threads", "Pin", "Rename", "Archive", "Details and model", "More"]);
  await press("More");
  assert.equal(rows().find(r => r.title === "Compact context").disabled, true);
  await press("Back");
  await press("Archive");
  assert.equal(root.root.findAllByType("T")[1].children.join(""), "This chat moves to Archived. You can still open the archived chat.");
  await act(async () => { button("Archive").onPress(); });
  await act(async () => root.update(options(true, false)));
  assert.ok(!titles().includes("Clear chat") && !titles().includes("Find in chat"));
  await act(async () => root.update(options(true)));
  await press("More");
  await press("Clear chat");
  await act(async () => { button("Clear chat").onPress(); });
  assert.deepEqual(picked, ["reset", "archive", "clearCanvas"]);
  await press("Back");
  await press("Pin");
  assert.equal(picked.at(-1), "pin");
});

const regen = { id: "regen", title: "Regenerate title", image: "sparkles" };

test("the native chat header guards the bot name and right-hand controls from scrolling to the top", () => {
  // UIKit recognizes this gesture outside React. Guard the controls, not the whole navigation bar.
  const screen = readFileSync(resolve(__dirname, "../src/features/chat/ChatScreen.tsx"), "utf8");
  const barEnd = screen.match(/const barEnd = \(\s*<View[^>]*>(.*?)<\/View>\s*\);/s)?.[1];
  assert.ok(barEnd);
  assert.match(barEnd, /\{meter\}.*<TodoButton .*?!collapseViews && headerAction\}.*\{menu\}/s);
  assert.match(screen, /headerRight:\s*\(\) => <ScrollToTopGuard>\{barEnd\}<\/ScrollToTopGuard>/);
  const headerTitle = screen.match(/headerTitle:(.*?)headerRight:/s)?.[1];
  assert.ok(headerTitle);
  // The native title must leave space on both sides before live usage arrives.
  assert.match(headerTitle, /<ChatTitleSlot style=\{nativeChatTitleStyle\}>\{title\}<\/ChatTitleSlot>/);
  const slot = screen.match(/const nativeChatTitleStyle = \{(.*?)\} as const/s)?.[1];
  assert.ok(slot);
  assert.match(slot, /flexShrink: 1/);
  assert.match(slot, /paddingStart: Platform.OS === "ios" \? space.md : 0/);
  assert.match(slot, /paddingEnd: Platform.OS === "ios" \? space.xxl : space.sm/);
  assert.match(screen, /const title = <ChatTitle\b/);
  // The entire slot, including its padding, is protected for groups and single bots alike.
  assert.match(screen, /const ChatTitleSlot = Platform.OS === "ios" \? ScrollToTopGuard : View/);
  assert.doesNotMatch(headerTitle, /bot && !group/);
});

test("the header countdown leaves room for the title and names the cache for screen readers", async (t) => {
  const { ContextMeter } = phoneModule("../src/features/chat/ContextMeter", {
    "./useCacheClock": { useCacheClock: () => 0, useCacheVisible: () => true },
    "expo-router": {}, "react-native": { View: "View" },
    "react-native-svg": { __esModule: true, default: "Svg", Circle: "Circle" },
    "@/ui": { Tap: "Tap", T: "T", useTheme: () => ({ colors: {} }) },
  });
  const context = { current: 100, limit: 100, cache: { status: "warm", ttlObserved: "1h", expiresAt: 52 * 60_000 } };
  const screen = await mount(el(ContextMeter, { chatId: "c", context }));
  t.after(screen.unmount);
  assert.equal(screen.root.root.findByType("Tap").props.accessibilityLabel, "Context 100% used, cache: 52m left");
  assert.equal(screen.root.root.findAllByType("T")[1].children.join(""), "52m left");
  // On a 375 pt phone the controls start at 187 pt or later to leave 107 pt for the title and 8 pt clear.
  assert.deepEqual(await findSpills(screen.root.toJSON(), 375 - 187 - 20 - 2 * 44), []);
  await act(async () => screen.root.update(el(ContextMeter, { chatId: "c", context, compact: true })));
  assert.equal(screen.root.root.findByType("Tap").props.accessibilityLabel, "Context 100% used, cache: 52m left");
  assert.equal(screen.root.root.findAllByType("T").length, 0);
  assert.deepEqual(await findSpills(screen.root.toJSON(), 44), []);
});

test("in-chat menu offers Archive/Restore and never Delete for Main Chats and regular chats", () => {
  const ownerMain = makeChat({ id: "m1", botId: "b1", title: "Main chat", main: true });
  const mainActions = inChatManageActions({ chat: ownerMain, person: "owner", canChat: true, canRegenerate: true, regenerateAction: regen });
  assert.deepEqual(
    mainActions.map((a) => a.id),
    ["pin", "compact", "reset", "archive"],
  );
  assert.deepEqual(mainActions.at(-1), { id: "archive", title: "Archive", image: "archivebox" });
  assert.equal(mainActions.some((a) => a.id === "delete" || a.attributes?.destructive), false);

  const regular = makeChat({ id: "c1", botId: "b1", title: "Trip ideas" });
  const regularActions = inChatManageActions({ chat: regular, person: "owner", canChat: true, canRegenerate: true, regenerateAction: regen });
  assert.deepEqual(
    regularActions.map((a) => a.id),
    ["pin", "rename", "regen", "compact", "archive"],
  );
  assert.deepEqual(regularActions.at(-1), { id: "archive", title: "Archive", image: "archivebox" });
  assert.equal(regularActions.some((a) => a.id === "delete"), false);

  const archived = makeChat({ id: "c2", botId: "b1", title: "Old chat", archived: true });
  const archivedActions = inChatManageActions({ chat: archived, person: "owner", canChat: true });
  assert.deepEqual(archivedActions.at(-1), { id: "restore", title: "Restore", image: "tray.and.arrow.up" });
  assert.equal(archivedActions.some((a) => a.id === "delete"), false);

  // Member's own Main chat and own regular chat get Archive/Restore; invited member, view-only member, and owner viewing a member's Main chat do not.
  const memberMain = makeChat({ id: "mm1", botId: "b1", title: "Main chat", main: true, createdBy: "m_1" });
  assert.deepEqual(chatArchiveMenuAction(memberMain, "m_1", true), { id: "archive", title: "Archive", image: "archivebox" });
  assert.equal(chatArchiveMenuAction(memberMain, "owner", true), null);
  assert.equal(chatArchiveMenuAction(memberMain, "m_1", false), null);

  const shared = makeChat({ id: "s1", botId: "b1", title: "Shared", createdBy: "owner", invited: ["m_1"] });
  assert.equal(chatArchiveMenuAction(shared, "m_1", true), null);
  assert.deepEqual(chatArchiveMenuAction(shared, "owner", true), { id: "archive", title: "Archive", image: "archivebox" });

  // ChatScreen.tsx has no Delete action or deleteChat call left in the in-chat menu.
  const chatScreenSrc = readFileSync(resolve(__dirname, "../src/features/chat/ChatScreen.tsx"), "utf8");
  assert.doesNotMatch(chatScreenSrc, /deleteChat\(/);
  assert.doesNotMatch(chatScreenSrc, /Delete this chat\?/);
  assert.doesNotMatch(chatScreenSrc, /id:\s*"delete"/);
});

test("archiving a Main Chat from in-chat retires it and switches in place to the fresh Main Chat", async () => {
  const mainChat = makeChat({ id: "main-old", botId: "bot-1", title: "Main chat", main: true });

  // 1. Standalone /chat/[id] route uses router.replace with the fresh Main chat id.
  const routeCalls: string[] = [];
  const toasts: [string, string][] = [];
  let left = 0;
  const routeOk = await archiveChatFromMenu(mainChat, {
    setChatFlags: async (id, flags) => void routeCalls.push(`flags:${id}:${JSON.stringify(flags)}`),
    mainChat: async (botId) => {
      routeCalls.push(`mainChat:${botId}`);
      return "main-fresh";
    },
    primeChat: (id) => void routeCalls.push(`prime:${id}`),
    notify: (msg, tone) => void toasts.push([msg, tone]),
    leave: () => void left++,
    target: { kind: "route", replace: (id) => void routeCalls.push(`replace:${id}`) },
  });
  assert.equal(routeOk, true);
  assert.deepEqual(routeCalls, [
    'flags:main-old:{"archived":true}',
    "mainChat:bot-1",
    "prime:main-fresh",
    "replace:main-fresh",
  ]);
  assert.deepEqual(toasts, [["Archived", "success"]]);
  assert.equal(left, 0);

  // 2. Split pane opens the fresh Main chat in place.
  const paneOpened: string[] = [];
  await archiveChatFromMenu(mainChat, {
    setChatFlags: async () => {},
    mainChat: async () => "main-pane-fresh",
    notify: () => {},
    leave: () => void left++,
    target: { kind: "pane", open: (id) => void paneOpened.push(id) },
  });
  assert.deepEqual(paneOpened, ["main-pane-fresh"]);
  assert.equal(left, 0);

  // 3. BotHome stays in place without pushing or replacing routes.
  const homeCalls: string[] = [];
  await archiveChatFromMenu(mainChat, {
    setChatFlags: async () => void homeCalls.push("archived"),
    mainChat: async (botId) => {
      homeCalls.push("mainChat:" + botId);
      return "main-home-fresh";
    },
    primeChat: (id) => void homeCalls.push("prime:" + id),
    notify: () => {},
    leave: () => void left++,
    target: { kind: "home" },
  });
  assert.deepEqual(homeCalls, ["archived", "mainChat:bot-1", "prime:main-home-fresh"]);
  assert.equal(left, 0);
});

test("in-chat archive errors stay on the chat; regular archive leaves; restore stays and toasts", async () => {
  const mainChat = makeChat({ id: "main-busy", botId: "bot-1", title: "Main chat", main: true });
  const toasts: [string, string][] = [];
  let mainChatCalls = 0;
  let left = 0;
  let replaced = 0;

  const busyOk = await archiveChatFromMenu(mainChat, {
    setChatFlags: async () => {
      throw new Error("Stop the running chat first.");
    },
    mainChat: async () => {
      mainChatCalls++;
      return "never";
    },
    notify: (msg, tone) => void toasts.push([msg, tone]),
    leave: () => void left++,
    target: { kind: "route", replace: () => void replaced++ },
  });
  assert.equal(busyOk, false);
  assert.equal(mainChatCalls, 0);
  assert.equal(left, 0);
  assert.equal(replaced, 0);
  assert.deepEqual(toasts, [["Stop the running chat first.", "error"]]);

  // Regular chat archive calls setChatFlags, toasts "Archived", and leaves cleanly.
  const regular = makeChat({ id: "c-reg", botId: "bot-1", title: "Side thread" });
  const flags: unknown[] = [];
  toasts.length = 0;
  const regOk = await archiveChatFromMenu(regular, {
    setChatFlags: async (id, patch) => void flags.push([id, patch]),
    mainChat: async () => {
      mainChatCalls++;
      return "never";
    },
    notify: (msg, tone) => void toasts.push([msg, tone]),
    leave: () => void left++,
    target: { kind: "route", replace: () => void replaced++ },
  });
  assert.equal(regOk, true);
  assert.deepEqual(flags, [["c-reg", { archived: true }]]);
  assert.deepEqual(toasts, [["Archived", "success"]]);
  assert.equal(left, 1);
  assert.equal(mainChatCalls, 0);

  // Restore clears archived and shows "Restored".
  flags.length = 0;
  toasts.length = 0;
  const restored = await restoreChatFromMenu(regular, {
    setChatFlags: async (id, patch) => void flags.push([id, patch]),
    notify: (msg, tone) => void toasts.push([msg, tone]),
  });
  assert.equal(restored, true);
  assert.deepEqual(flags, [["c-reg", { archived: false }]]);
  assert.deepEqual(toasts, [["Restored", "success"]]);
});

test("Threads long-press menu in ChatBoard keeps both Archive/Restore and Delete with confirmation", async (t) => {
  const main = makeChat({ id: "c-main", botId: "b1", title: "Main chat", main: true, pinned: true, time: 3000 });
  const regular = makeChat({ id: "c-reg", botId: "b1", title: "Design review", time: 2000 });
  const archived = makeChat({ id: "c-arch", botId: "b1", title: "Archived thread", archived: true, time: 1000 });
  const ctx = threadsScreen({ chats: [main, regular, archived] });
  const view = await ctx.show();
  t.after(view.unmount);

  const holdMenuFor = (title: string) => {
    const touchNode = view.touchable(title);
    return touchNode.findByType("HoldMenu" as never);
  };

  // A pinned Main remains in Threads and keeps both Archive and destructive Delete.
  await view.touch("Main chat");
  const mainMenu = holdMenuFor("Main chat");
  const mainIds = (mainMenu.props.actions as { id: string; attributes?: { destructive?: boolean } }[]).map((a) => a.id);
  assert.ok(mainIds.includes("archive"), "Threads Main chat menu keeps Archive");
  assert.ok(mainIds.includes("delete"), "Threads Main chat menu keeps Delete");

  // Active regular chat row keeps both Archive and Delete with confirmation Alert.
  await view.touch("Design review");
  const regMenu = holdMenuFor("Design review");
  const regActions = regMenu.props.actions as { id: string; attributes?: { destructive?: boolean } }[];
  assert.ok(regActions.some((a) => a.id === "archive"), "Threads regular chat menu keeps Archive");
  const del = regActions.find((a) => a.id === "delete");
  assert.ok(del?.attributes?.destructive, "Threads Delete stays destructive");

  // Triggering Archive calls setChatFlags({ archived: true }).
  await act(async () => void regMenu.props.onPressAction({ nativeEvent: { event: "archive" } }));
  assert.deepEqual(ctx.flagCalls, [{ id: "c-reg", flags: { archived: true } }]);

  // Triggering Delete shows confirmation Alert first, and only deletes after confirming.
  await act(async () => void regMenu.props.onPressAction({ nativeEvent: { event: "delete" } }));
  assert.equal(ctx.alerts.length, 1);
  assert.equal(ctx.alerts[0].title, "Delete this chat?");
  assert.equal(ctx.deleteCalls.length, 0);
  const confirmBtn = ctx.alerts[0].buttons?.find((b) => b.style === "destructive");
  assert.ok(confirmBtn?.onPress);
  await act(async () => void confirmBtn.onPress!());
  assert.deepEqual(ctx.deleteCalls, ["c-reg"]);

  // Open Archived section and verify archived chat keeps both Restore and Delete.
  const archivedToggle = view.root().findAll((n) => n.type === ("Tap" as never) && String(n.props.accessibilityLabel ?? "").startsWith("Archived"))[0];
  assert.ok(archivedToggle, "Archived toggle row exists");
  await act(async () => void archivedToggle.props.onPress());
  await view.touch("Archived thread");
  const archIds = (holdMenuFor("Archived thread").props.actions as { id: string }[]).map((a) => a.id);
  assert.ok(archIds.includes("restore"), "Threads archived chat menu keeps Restore");
  assert.ok(archIds.includes("delete"), "Threads archived chat menu keeps Delete");
});
