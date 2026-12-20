// Tests for singular chat navigation (no duplicate stacking) and notification response de-duplication.
// Also drives expo-router's real StackRouter with our `chatRouteId` to verify cold/warm stack transitions.
import assert from "node:assert/strict";
import type { ChatSummary } from "../src/link/types";
import { messagePinKey, pinnedMessageRows } from "../src/features/chat/messagePins";
import { createRequire } from "node:module";
import { test } from "node:test";
import { phoneModule } from "./render-phone";
import {
  type ChatHref,
  chatInStack,
  chatRouteId,
  createResponseDeduper,
  navigateToChat,
  type NotificationResponseLike,
  type StackState,
} from "../src/features/chat/chatNavigation";

const require = createRequire(import.meta.url);
const { StackRouter } = require("../node_modules/expo-router/build/react-navigation/routers/StackRouter.js") as {
  StackRouter: (options: Record<string, unknown>) => {
    getStateForAction: (state: any, action: any, options: any) => { state: any };
  };
};

/** Minimal real expo-router StackRouter harness configured the same way `_layout.tsx` configures `chat/[id]`. */
function createStackHarness(initialRoutes: { name: string; params?: Record<string, unknown> }[]) {
  const router = StackRouter({});
  const routeNames = ["(tabs)", "place/[id]", "chat/[id]", "chat/context", "bot/[id]/index", "open/chat/[id]", "artifacts/view"];
  const options = {
    routeNames,
    routeParamList: {},
    routeGetIdList: {
      "chat/[id]": (o: { params?: Record<string, unknown> }) => chatRouteId("chat/[id]", o.params ?? {}),
    },
  };
  let seq = 1;
  let state: any = {
    stale: false,
    type: "stack",
    key: "root-stack",
    index: initialRoutes.length - 1,
    routeKeySeq: initialRoutes.length + 1,
    routeNames,
    routes: initialRoutes.map((r) => ({ ...r, key: `${r.name}-${seq++}` })),
  };
  const calls: { op: string; arg: unknown }[] = [];

  const dispatch = (action: any) => {
    const res = router.getStateForAction(state, action, options);
    assert.ok(res && res.state, `unhandled action ${action.type}`);
    state = res.state;
  };

  const nav = {
    replace(href: ChatHref) {
      calls.push({ op: "replace", arg: href });
      dispatch({ type: "REPLACE", payload: { name: href.pathname.slice(1), params: href.params } });
    },
    push(href: ChatHref | { pathname: "/place/[id]"; params: { id: string } }) {
      calls.push({ op: "push", arg: href });
      dispatch({ type: "PUSH", payload: { name: href.pathname.slice(1), params: href.params } });
    },
    dismissTo(href: ChatHref | "/conversation" | "/brief" | { pathname: "/place/[id]"; params: { id: string } }) {
      calls.push({ op: "dismissTo", arg: href });
      if (typeof href === "string") dispatch({ type: "POP_TO", payload: { name: "(tabs)" } });
      else dispatch({ type: "POP_TO", payload: { name: href.pathname.slice(1), params: href.params } });
    },
    setParams(params: Record<string, string | undefined>) {
      calls.push({ op: "setParams", arg: params });
      const top = state.routes[state.index];
      state = {
        ...state,
        routes: state.routes.map((r: any, i: number) => (i === state.index ? { ...r, params: { ...r.params, ...params } } : r)),
      };
      void top;
    },
    pushScreen(name: string, params?: Record<string, unknown>) {
      dispatch({ type: "PUSH", payload: { name, params } });
    },
    goBack() {
      dispatch({ type: "GO_BACK" });
    },
  };

  const routeIds = () =>
    (state.routes as { name: string; params?: Record<string, unknown> }[]).map((r) =>
      r.name === "chat/[id]" ? `chat:${r.params?.id}` : r.name,
    );

  return {
    get state(): StackState {
      return state;
    },
    calls,
    nav,
    routeIds,
  };
}

test("a side thread reuses the unpinned Threads page instead of stacking another above the old chat", () => {
  const stack = createStackHarness([
    { name: "(tabs)" }, { name: "place/[id]", params: { id: "chats" } }, { name: "chat/[id]", params: { id: "old" } },
  ]);
  const held = stack.state.routes[1]!.key;
  const { showThreads } = phoneModule("../src/features/all/open", {
    "expo-router": { router: stack.nav }, "@/state/prefs": { usePrefs: { getState: () => ({ bar: [] }) } },
  });
  showThreads(false, stack.state);
  assert.deepEqual(stack.routeIds(), ["(tabs)", "place/[id]"]);
  assert.equal(stack.state.routes[1]!.key, held);
  stack.nav.pushScreen("chat/[id]", { id: "new" });
  stack.nav.goBack();
  stack.nav.goBack();
  assert.deepEqual(stack.routeIds(), ["(tabs)"]);
});

function response(identifier: string, actionIdentifier = "expo.modules.notifications.actions.DEFAULT"): NotificationResponseLike {
  return { actionIdentifier, notification: { request: { identifier } } };
}

test("chatRouteId keys chat/[id] by params.id", () => {
  assert.equal(chatRouteId("chat/[id]", { id: "alfie-1" }), "alfie-1");
  assert.equal(chatRouteId("chat/[id]", { id: "" }), undefined);
  assert.equal(chatRouteId("chat/[id]", {}), undefined);
});

for (const child of [false, true]) {
  test(`openChat reuses a sheet ${child ? "below context" : "on top"} through Expo's __root wrapper`, () => {
    const stack = createStackHarness([{ name: "(tabs)" }, { name: "chat/[id]", params: { id: "c1", sheet: "1" } }]);
    const held = stack.state.routes[1];
    const navigationRef = {
      isReady: () => true,
      getRootState: () => ({ index: 0, routes: [{ name: "__root", state: stack.state }] }),
    };
    const { openChat } = phoneModule("../src/features/chat/navigate", {
      "expo-router": { router: stack.nav }, "expo-router/build/global-state/navigationRef": { navigationRef },
      "@/features/all/open": {}, "./split": {},
      "@/features/spaces/logic": {}, "@/state/link": { primeChat() {} },
    });
    if (child) stack.nav.pushScreen("chat/context");
    openChat("c1");
    assert.deepEqual(stack.calls.map(c => c.op), child ? ["dismissTo"] : []);
    assert.deepEqual(stack.routeIds(), ["(tabs)", "chat:c1"]);
    assert.deepEqual(stack.state.routes[1], held);
    if (child) stack.nav.pushScreen("chat/context");
    openChat("c1", { at: "12", pin: "pin" });
    assert.equal(stack.calls.at(-1).op, child ? "dismissTo" : "setParams");
    assert.equal(stack.state.routes[1].key, held.key);
    assert.deepEqual(stack.state.routes[1].params, { id: "c1", sheet: "1", at: "12", pin: "pin" });
    stack.nav.goBack();
    assert.deepEqual(stack.routeIds(), ["(tabs)"]);
  });
}

test("a full Inbox pin opens one expanded sheet and keeps it on return from a child", () => {
  const stack = createStackHarness([{ name: "(tabs)" }]);
  const { openChat } = phoneModule("../src/features/chat/navigate", {
    "expo-router": { router: stack.nav },
    "@/features/all/open": {}, "./split": {},
    "expo-router/build/global-state/navigationRef": { navigationRef: { isReady: () => true, getRootState: () => stack.state } },
    "@/features/spaces/logic": {}, "@/state/link": { primeChat() {} },
  });
  openChat("c", { sheet: "1", expanded: "1" });
  const params = { id: "c", sheet: "1", expanded: "1" };
  assert.deepEqual(stack.state.routes[1].params, params);
  stack.nav.pushScreen("chat/context");
  openChat("c");
  assert.deepEqual(stack.state.routes[1].params, params);
  stack.nav.goBack();
  assert.deepEqual(stack.routeIds(), ["(tabs)"]);
});

test("Inbox presentation is an initial choice only. Returning to a chat preserves its route and presentation", () => {
  for (const sheet of [undefined, "1"] as const) {
    const stack = createStackHarness([{ name: "(tabs)" }]);
    const initial = sheet ? { id: "c", sheet } : { id: "c" };
    navigateToChat(initial, stack.nav, stack.state);
    const key = stack.state.routes[1].key;
    const again = sheet ? { id: "c" } : { id: "c", sheet: "1" as const };
    assert.equal(navigateToChat(again, stack.nav, stack.state), "noop");
    stack.nav.pushScreen("artifacts/view");
    assert.equal(navigateToChat(again, stack.nav, stack.state), "dismissTo");
    assert.equal(stack.state.routes[1].key, key);
    assert.equal(stack.state.routes[1].params?.sheet, sheet);
    stack.nav.goBack();
    assert.deepEqual(stack.routeIds(), ["(tabs)"]);
  }
});

test("navigateToChat: same chat already on top is a no-op (or updates extra params in place)", () => {
  const stack = createStackHarness([{ name: "(tabs)" }, { name: "chat/[id]", params: { id: "alfie" } }]);
  const result = navigateToChat({ id: "alfie" }, stack.nav, stack.state);
  assert.equal(result, "noop");
  assert.equal(stack.calls.length, 0);
  assert.deepEqual(stack.routeIds(), ["(tabs)", "chat:alfie"]);

  // Updating extra params (e.g. jump to message `at`) updates params without stacking a copy.
  const withAt = navigateToChat({ id: "alfie", at: "42" }, stack.nav, stack.state);
  assert.equal(withAt, "params");
  assert.deepEqual(stack.calls, [{ op: "setParams", arg: { at: "42" } }]);
  assert.deepEqual(stack.routeIds(), ["(tabs)", "chat:alfie"]);
  assert.equal(stack.state.routes[1].params?.at, "42");
});

test("navigateToChat: chat already in the stack under another screen pops back to it instead of stacking", () => {
  const stack = createStackHarness([
    { name: "(tabs)" },
    { name: "chat/[id]", params: { id: "alfie" } },
    { name: "bot/[id]/index", params: { id: "bot-alfie" } },
  ]);
  assert.equal(chatInStack(stack.state, "alfie"), "below");

  const result = navigateToChat({ id: "alfie" }, stack.nav, stack.state);
  assert.equal(result, "dismissTo");
  assert.equal(stack.calls[0]?.op, "dismissTo");
  assert.deepEqual(stack.routeIds(), ["(tabs)", "chat:alfie"]);

  // One back press now leaves the chat straight to Home.
  stack.nav.goBack();
  assert.deepEqual(stack.routeIds(), ["(tabs)"]);
});

test("Threads → chat → chat returns to the same Threads list with one Back", () => {
  for (const pinned of [true, false]) {
    const stack = createStackHarness([{ name: "(tabs)" }, ...(pinned ? [] : [{ name: "place/[id]", params: { id: "chats" } }])]);
    const list = stack.state.routes.at(-1);
    navigateToChat({ id: "alfie", draft: "unsent" }, stack.nav, stack.state);
    for (const id of ["gordie", "alfie", "next"]) {
      assert.equal(navigateToChat({ id, at: "4" }, stack.nav, stack.state), "replace");
      assert.deepEqual(stack.state.routes.at(-1)?.params, { id, at: "4" });
    }
    stack.nav.goBack();
    assert.equal(stack.state.routes.at(-1), list);
  }
});

test("dangerouslySingular on StackRouter prevents duplicates even when stack state is unavailable during transition", () => {
  const stack = createStackHarness([{ name: "(tabs)" }, { name: "chat/[id]", params: { id: "alfie" } }]);
  // Simulate calling navigateToChat without stack state (e.g. navigationRef not yet ready or race).
  const first = navigateToChat({ id: "alfie" }, stack.nav, undefined);
  const second = navigateToChat({ id: "alfie" }, stack.nav, undefined);
  assert.equal(first, "push");
  assert.equal(second, "push");
  assert.deepEqual(stack.routeIds(), ["(tabs)", "chat:alfie"]);
});

test("another chat in an Inbox sheet keeps a closeable header and closes straight to Inbox", () => {
  for (const expanded of [false, true]) {
    const stack = createStackHarness([{ name: "(tabs)" }]);
    navigateToChat({ id: "first", sheet: "1", ...(expanded && { expanded: "1" }) }, stack.nav, stack.state);
    navigateToChat({ id: "second" }, stack.nav, stack.state);
    assert.deepEqual(stack.state.routes[1].params, { id: "second", sheet: "1", expanded: "1" });
    stack.nav.goBack();
    assert.deepEqual(stack.routeIds(), ["(tabs)"]);
  }
});

test("notification response deduper handles each (identifier, actionIdentifier) once", () => {
  const deduper = createResponseDeduper();
  const tap = response("req-1");
  assert.equal(deduper.claim(tap), true);
  assert.equal(deduper.claim(tap), false);
  // Same request identifier with a different action identifier is distinct.
  assert.equal(deduper.claim(response("req-1", "alert.take")), true);
  assert.equal(deduper.claim(response("req-1", "alert.take")), false);
  // A new notification tap is handled normally.
  assert.equal(deduper.claim(response("req-2")), true);
});

test("notification tap on cold start: getLastNotificationResponse + listener fire for the same tap -> one navigation", () => {
  const deduper = createResponseDeduper();
  const stack = createStackHarness([{ name: "(tabs)" }]);
  const tap = response("routine-alfie-1");

  const openFrom = (res: NotificationResponseLike | null, chatId: string) => {
    if (!res || !deduper.claim(res)) return;
    navigateToChat({ id: chatId }, stack.nav, stack.state);
  };

  // Both listener and getLastNotificationResponse deliver the same tap during cold start.
  openFrom(tap, "alfie");
  openFrom(tap, "alfie");

  assert.equal(stack.calls.length, 1);
  assert.deepEqual(stack.routeIds(), ["(tabs)", "chat:alfie"]);
});

test("notification tap on warm start: tapping repeated routine notifications for Alfie never stacks", () => {
  const deduper = createResponseDeduper();
  const stack = createStackHarness([
    { name: "(tabs)" },
    { name: "chat/[id]", params: { id: "alfie" } },
    { name: "artifacts/view", params: { id: "art-1" } },
  ]);

  const openFrom = (res: NotificationResponseLike | null, chatId: string) => {
    if (!res || !deduper.claim(res)) return;
    navigateToChat({ id: chatId }, stack.nav, stack.state);
  };

  // Routine 1 notification arrives while user is on an artifact opened from Alfie's chat.
  openFrom(response("routine-1"), "alfie");
  assert.deepEqual(stack.routeIds(), ["(tabs)", "chat:alfie"]);

  // Routine 2 notification arrives while Alfie's chat is already on top.
  openFrom(response("routine-2"), "alfie");
  assert.deepEqual(stack.routeIds(), ["(tabs)", "chat:alfie"]);

  // One back press returns straight to Home.
  stack.nav.goBack();
  assert.deepEqual(stack.routeIds(), ["(tabs)"]);
});

test("deep link resetToHome over existing chat clears /open/chat/[id] without duplicating Home or chat", () => {
  const stack = createStackHarness([
    { name: "(tabs)" },
    { name: "chat/[id]", params: { id: "alfie" } },
    { name: "open/chat/[id]", params: { id: "alfie" } },
  ]);

  // showChat(id) calls navigateToChat({ id }, router, state, { resetToHome: true }).
  const result = navigateToChat({ id: "alfie" }, stack.nav, { ...stack.state, activeTab: "brief" }, { resetToHome: true });
  assert.equal(result, "push");
  assert.equal(stack.calls[0].arg, "/brief");
  assert.deepEqual(stack.calls.map((c) => c.op), ["dismissTo", "push"]);
  assert.deepEqual(stack.routeIds(), ["(tabs)", "chat:alfie"]);
  stack.nav.goBack();
  assert.deepEqual(stack.routeIds(), ["(tabs)"]);
});

test("two pins in one chat open separate targets, including a second tap while the chat is open", () => {
  const stack = createStackHarness([{ name: "(tabs)" }]);
  const first = messagePinKey({ index: 0 });
  const second = messagePinKey({ index: 48 });
  assert.equal(navigateToChat({ id: "alfie", pin: first }, stack.nav, stack.state), "push");
  assert.equal(navigateToChat({ id: "alfie", pin: second }, stack.nav, stack.state), "params");
  assert.equal(stack.state.routes[1].params?.pin, second);
  assert.deepEqual(stack.routeIds(), ["(tabs)", "chat:alfie"]);
  assert.notEqual(first, messagePinKey({ index: 0, fork: "older" }));
});

test("Threads keeps separate message previews sorted by pin time and searchable by their words", () => {
  const chat = {
    id: "alfie", title: "Project", messagePins: [
      { index: 4, preview: "Design review", pinnedAt: 6 },
      { index: 90, preview: "Ship date", pinnedAt: 9 },
    ],
  } as ChatSummary;
  const chats = [chat, { id: "other", title: "Other", pinned: true } as ChatSummary];
  assert.deepEqual(pinnedMessageRows(chats, new Map(), "").map(row => row.pin.index), [90, 4]);
  assert.deepEqual(pinnedMessageRows(chats, new Map(), "design").map(row => row.pin.index), [4]);
});

test("Take care of it on an alert's notification starts the work once and never moves the phone to the work chat", async () => {
  const acted: string[][] = [], opened: string[] = [];
  const state = { hostedDemo: false, link: "online", pairing: { serverId: "home" } };
  const useApp = Object.assign(() => undefined, { getState: () => state, subscribe: () => () => {} });
  const push = phoneModule("../src/state/push", {
    "react-native": { Platform: { OS: "android" }, AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } },
    "expo-router": { router: {} }, "@/state/keep": { readKept: async () => null, keep: async () => {} }, "./store": { useApp },
    "expo-application": {}, "expo-task-manager": { defineTask() {} }, "expo-notifications": {}, "../../modules/botkins-activity": {},
    "./answers": {}, "./device": {}, "@/data/botLook": {}, "@/features/chat/navigate": { openChat: (id: string) => opened.push(id) },
    "./link": { api: { proactiveAct: async (...args: string[]) => { acted.push(args); return { chatId: "work" }; } }, attempt: (work: Promise<unknown>) => work },
  });
  push.takeAlert({ bot: "agent", run: "r1" }, "home");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(acted, [["agent", "r1", "take"]]);
  assert.deepEqual(opened, [], "the phone stays on the screen the person is on");
});
