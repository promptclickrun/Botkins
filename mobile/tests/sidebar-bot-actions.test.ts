// The real long-press and VoiceOver callbacks, with native surfaces and the Link transport replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MenuAction } from "@react-native-menu/menu";
import { act, createElement as el } from "react";
import { workAccess } from "../src/features/home/briefActivity";
import { mount, phoneModule } from "./render-phone";

const first = { id: "a", name: "Morty" };
const pinned = { id: "b", name: "Howard", pinned: true };
const other = { id: "c", name: "Nova" };
const owner = workAccess({}, true);
const member = (personal: boolean) => workAccess({
  meta: { you: { kind: "member", memberId: "someone" }, capabilities: personal ? ["team-people-v1"] : [] },
  team: { me: { memberId: "someone", role: { perms: { agents: ["view", "chat"], chats: ["create", "view"] } } } },
} as never, true);

async function open(t: { after(fn: () => unknown): void }, viewer = owner, listHome = false) {
  const calls: unknown[] = [];
  const bots = [first, pinned, other,
    { id: "rh~peer~a", hostId: "peer" }, { id: "rh~peer~b", hostId: "peer" },
    { id: "rh~team~a", hostId: "team" },
  ];
  const all = [...bots, { id: "hidden", hidden: true }];
  const link = {
    api: { setBotFlags: async (...args: unknown[]) => calls.push(args) },
    attempt: (work: unknown) => work,
  };
  const menus = phoneModule("../src/features/bots/menus", { "react-native": {}, "@/state/link": link });
  const router = { navigate: (route: unknown) => calls.push(route), dismissTo: (route: unknown) => calls.push(route), push: (route: unknown) => calls.push(route) };
  const actions = phoneModule("../src/features/bots/BotMenuActions", {
    "expo-router": { router }, "react-native": { Platform: { OS: "ios" } }, "@/state/link": link, "./menus": menus,
    "@/features/chat/open": { newBotChat: (id: string) => calls.push("new " + id), markBotRead: (id: string) => calls.push("read " + id) },
    "@/ui": { HoldMenu: "HoldMenu", useTextPrompt: () => ({}) }, "./primary": {}, "./removeBot": {},
  });
  const { useSidebarBotActions } = phoneModule("../src/features/home/useSidebarBotActions", {
    "expo-router": { router }, "@/features/bots/BotMenuActions": actions, "@/features/face/navigation": { FACE_HOME: "/face" },
    "@/state/hooks": {
      useBots: () => all, usePart: () => [{ id: "sales", name: "Sales" }, { id: "rh~peer~sales", name: "Remote" }],
      useChats: () => [{ botId: "b", unread: true }],
    },
    "@/state/prefs": { usePrefs: (pick: (p: object) => unknown) => pick({ homeScreen: listHome ? "bots" : "primary" }) },
  });
  function Rows() {
    const actions = useSidebarBotActions(bots, "a", () => calls.push("closed"), (id: string) => id.startsWith("rh~team~") ? member(false) : viewer);
    return el("Rows", { actions }, ...bots.map(bot => el("Row", { key: bot.id }, actions.wrap(bot, el("Tap", { onPress: () => calls.push("tap") })))));
  }
  const page = await mount(el(Rows));
  t.after(page.unmount);
  const tree = page.root.root;
  const menu = (i: number) => tree.findAllByType("HoldMenu" as never)[i]!.props;
  const names = (i: number) => (menu(i).actions as MenuAction[]).flatMap(action => action.displayInline ? action.subactions! : [action]).map(action => action.title);
  const choose = (i: number, event: string) => act(() => menu(i).onPressAction({ nativeEvent: { event } }));
  const tap = (i: number) => tree.findAllByType("Tap" as never)[i]!.props;
  return { names, choose, calls, tap, header: tree.findByType("Rows" as never).props.actions };
}

test("bot holds reuse the bot page actions, protect the primary and leave the drawer open for changes", async t => {
  const { names, choose, calls, tap, header } = await open(t);
  assert.deepEqual(names(1), ["New chat", "Bot page", "Mark as read", "Unpin", "Edit order", "Move to section", "Make primary", "Hide", "Duplicate", "Delete…"]);
  assert.ok(!names(0).includes("Hide") && !names(0).includes("Make primary"));
  assert.deepEqual(header.menu.map((item: { title: string }) => item.title), ["Edit order", "Hidden bots"]);
  choose(0, "hide");
  choose(1, "read");
  choose(1, "pin");
  choose(2, "section:sales");
  tap(2).onAccessibilityAction({ nativeEvent: { actionName: "hide" } });
  assert.deepEqual(calls, ["read b", ["b", { pinned: false }], ["c", { sectionId: "sales" }], ["c", { hidden: true }]]);
  choose(1, "order");
  header.run("hidden");
  assert.deepEqual(calls.slice(-4), ["closed", { pathname: "/bots", params: { botMenu: "order" } }, "closed", { pathname: "/bots", params: { botMenu: "hidden" } }]);
  choose(1, "new");
  assert.deepEqual(calls.slice(-2), ["closed", "new b"]);
});

test("a member edits only their personal view, on an older computer or offline no writes are offered", async t => {
  const app = await open(t, member(true), true);
  assert.deepEqual(app.names(2), ["New chat", "Bot page", "Pin", "Edit order", "Hide"]);
  app.choose(2, "delete");
  app.choose(2, "primary");
  app.choose(2, "section:sales");
  app.header.run("order");
  assert.deepEqual(app.calls, ["closed", { pathname: "/face", params: { botMenu: "order" } }]);
  const old = await open(t, member(false));
  assert.deepEqual(old.names(2), ["New chat", "Bot page"]);
  old.choose(2, "hide");
  assert.deepEqual(old.calls, []);
  const offline = await open(t, workAccess({}, false));
  assert.deepEqual(offline.names(1), ["Bot page"]);
});

test("each computer keeps its own first bot, roles and section choices", async t => {
  const { names, calls, choose } = await open(t);
  assert.ok(!names(3).includes("Hide") && !names(3).includes("Delete…"));
  assert.ok(names(4).includes("Hide") && !names(4).includes("Move to section") && !names(4).includes("Make primary"));
  assert.deepEqual(names(5), ["New chat", "Bot page"]);
  choose(1, "section:rh~peer~sales");
  choose(3, "hide");
  choose(4, "hide");
  choose(5, "pin");
  assert.deepEqual(calls, [["rh~peer~b", { hidden: true }]]);
});
