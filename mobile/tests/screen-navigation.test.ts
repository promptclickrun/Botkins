// Exercise the installed Expo stack including singular routes, preloading, removal
// decisions and the same route keys that native Back and the swipe gesture see.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { chatRouteId } from "../src/features/chat/chatNavigation";
import { screenNavigation } from "../src/state/screenNavigation";
import { initialForwardHistoryState, reduceForwardHistory, snapshotFromRootState } from "../src/state/forwardHistoryLogic";
import { act, createElement } from "react";
import { mount, phoneModule } from "./render-phone";

const load = createRequire(import.meta.url);
const { StackRouter } = phoneModule("expo-router/build/layouts/stack-router", {
  "../react-navigation/native": load("expo-router/build/react-navigation/routers"),
});
const layout = readFileSync(new URL("../src/app/_layout.tsx", import.meta.url), "utf8");
// Expo also adds pages without an explicit Stack.Screen declaration.
const pages = readdirSync(new URL("../src/app/", import.meta.url), { recursive: true })
  .map(path => path.replaceAll("\\", "/"))
  .filter(path => path.endsWith(".tsx") && !path.endsWith("_layout.tsx") && !path.startsWith("(tabs)/"))
  .map(path => path.slice(0, -4));
const routeNames = ["(tabs)", ...pages];
const options = {
  routeNames, routeParamList: {},
  routeGetIdList: { "chat/[id]": ({ params }) => chatRouteId("chat/[id]", params ?? {}) },
};

function stack(first = "(tabs)") {
  const router = StackRouter({});
  const { getStateForAction } = screenNavigation(router);
  const tabs = first === "(tabs)" ? { name: "(tabs)", key: "tabs", state: { index: 0, routes: [{ name: "conversation" }] } } : { name: first, key: "first" };
  let state = { stale: false, type: "stack", key: "root", index: 0, routeKeySeq: 1, routeNames, routes: [tabs] } as any;
  let history = reduceForwardHistory(initialForwardHistoryState(), snapshotFromRootState(state)!);
  const apply = (type: string, name?: string, params?: object, extra = {}) => {
    const result = getStateForAction!(state, { type, target: state.key, payload: { name, params, ...extra } }, options);
    assert.ok(result && typeof result === "object", type + " " + name);
    state = result.state;
    history = reduceForwardHistory(history, snapshotFromRootState(state)!);
    return result;
  };
  return {
    get current() { return state.routes[state.index]; },
    get history() { return history.stack.map(entry => entry.href); },
    get active() { return state.routes.slice(0, state.index + 1).map(r => r.name); },
    get preloads() { return state.routes.slice(state.index + 1); },
    apply, open: (name: string, params?: object) => apply("PUSH", name, params),
    back: () => apply("GO_BACK"),
  };
}

test("a second tap on the same destination never leaves a duplicate underneath it", t => {
  for (const name of pages) {
    const s = stack();
    const params = Object.fromEntries([...name.matchAll(/\[(\w+)\]/g)].map(m => [m[1], "item"]));
    s.open(name, params);
    const key = s.current.key;
    s.open(name, { ...params });
    assert.equal(s.current.key, key, name);
    assert.deepEqual(s.active, ["(tabs)", name]);
    s.back();
    assert.deepEqual(s.active, ["(tabs)"]);
  }
  t.diagnostic(pages.length + " file-based stack routes");
});

test("switching items at any depth keeps the mounted parent and drops the old item and its children", () => {
  assert.match(layout, /UNSTABLE_router=\{screenNavigation\}/);
  for (const [parent, detail, child, field = "id"] of [
    ["place/[id]", "chat/[id]", "chat/context"],
    ["projects/index", "projects/[id]/index", "projects/[id]/brief"],
    ["work/tasks", "task/[id]", "chat/activity"],
    ["work/routines", "routine/[id]", "routine/run"],
    ["place/[id]", "space/[id]", "space/panel"],
    ["space/[id]", "space/panel", "space/notes"],
    ["market/apps", "market/app/[slug]", "market/recipe-review", "slug"],
    ["settings/computers", "settings/host/[id]", "settings/gadget/[id]"],
    ["settings/channels", "settings/channels/[id]", "settings/channels/activity"],
    ["settings/voice/models/index", "settings/voice/models/[id]", "settings/voice/keys"],
    ["settings/people", "bot/[id]/index", "bot/[id]/profile"],
    ["people/index", "people/[slug]", "chat/message", "slug"],
    ["artifacts/index", "artifacts/view", "frame"],
    ["wiki/index", "wiki/page", "wiki/export", "path"],
    ["models/index", "models/[id]", "models/signin"],
    ["tools/index", "tools/[id]", "tools/import"],
    ["skills/index", "skills/[name]", "chat/context", "name"],
    ["hooks/index", "hooks/[id]", "folders"],
    ["credentials/index", "credentials/[id]", "chat/context"],
  ]) {
    const s = stack();
    s.open(parent!, { id: "list" });
    const list = s.current;
    s.open(detail!, { [field]: "first", draft: "a" });
    const old = s.current;
    s.open(child!, { id: "child" });
    s.open(detail!, { [field]: "second" });
    assert.deepEqual(s.active, ["(tabs)", parent, detail], detail);
    assert.notEqual(s.current.key, old.key);
    assert.deepEqual(s.current.params, { [field]: "second" });
    assert.deepEqual(s.history, []);
    s.back();
    assert.equal(s.current.key, list.key, detail);
    s.back();
    assert.deepEqual(s.active, ["(tabs)"]);
  }
});

test("an epic is a parent, even though creating and viewing its children use the same task screen", () => {
  const s = stack();
  s.open("work/tasks");
  s.open("task/[id]", { id: "epic" });
  const epic = s.current;
  s.open("task/[id]", { id: "new", parentId: "epic" });
  s.back();
  assert.equal(s.current.key, epic.key);
  s.open("task/[id]", { id: "one", parentId: "epic" });
  s.open("task/[id]", { id: "two", parentId: "epic" });
  s.back();
  assert.equal(s.current.key, epic.key);
  s.open("task/[id]", { id: "one", parentId: "epic" });
  s.open("task/[id]", { id: "epic" });
  assert.equal(s.current.key, epic.key);
  s.back();
  assert.equal(s.current.name, "work/tasks");
});

test("a real drill-down keeps its parent, including the original route key and a pending preload", () => {
  const s = stack();
  s.open("settings/index");
  const settings = s.current;
  s.open("settings/devices");
  s.open("settings/computers");
  const list = s.current;
  s.open("settings/host/[id]", { id: "home" });
  s.apply("PRELOAD", "wiki/page", { path: "later" });
  const preload = s.preloads[0];
  assert.ok(preload);
  s.open("settings/gadget/[id]", { id: "watch" });
  s.back();
  assert.equal(s.current.name, "settings/host/[id]");
  s.open("settings/host/[id]", { id: "work" });
  assert.equal(s.preloads[0].key, preload.key);
  assert.deepEqual(s.history, []);
  s.back();
  assert.equal(s.current.key, list.key);
  assert.deepEqual(s.history, ["/settings/host/work"]);
  s.open("settings/index");
  assert.equal(s.current.key, settings.key);
  assert.deepEqual(s.active, ["(tabs)", "settings/index"]);
});

test("adjacent sections switch in place, while editors and pickers keep real intermediate steps", () => {
  const s = stack();
  s.open("settings/index");
  s.open("settings/chat");
  s.open("settings/appearance");
  s.open("settings/tabs");
  s.open("settings/destinations");
  assert.deepEqual(s.active, ["(tabs)", "settings/index", "settings/appearance", "settings/tabs", "settings/destinations"]);
  s.back();
  s.back();
  s.back();
  assert.equal(s.current.name, "settings/index");
  s.open("wiki/index");
  s.open("wiki/page", { path: "one" });
  s.open("wiki/edit", { path: "one" });
  const editor = s.current;
  s.open("folders");
  s.open("folders");
  s.back();
  assert.equal(s.current.key, editor.key);
  s.back();
  assert.equal(s.current.params.path, "one");
});

test("a new section opened from a detail skips the other section and its detail", () => {
  for (const [parent, first, child, next] of [
    ["projects/[id]/index", "projects/[id]/spaces", "space/[id]", "projects/[id]/chats"],
    ["place/[id]", "work/tasks", "task/[id]", "work/routines"],
    ["place/[id]", "market/apps", "market/app/[slug]", "market/recipes"],
    ["settings/index", "settings/appearance", "settings/window", "settings/chat"],
    ["settings/devices", "settings/computers", "settings/host/[id]", "settings/watch"],
    ["profile/index", "profile/computers", "pair/scan", "profile/devices"],
  ]) {
    const s = stack();
    const params = parent.startsWith("projects/") ? { id: "project" } : {};
    s.open(parent, params);
    const list = s.current;
    s.open(first, params);
    s.open(child, { id: "item", slug: "item" });
    s.open(next, params);
    assert.deepEqual(s.active, ["(tabs)", parent, next], next);
    s.back();
    assert.equal(s.current.key, list.key);
  }
});

test("Expo stops a deep switch at an unsaved editor and can repeat the original action after confirmation", async t => {
  const { useNavigationTreeReducer } = phoneModule("expo-router/build/global-state/useNavigationTreeReducer", {
    "./browserHistory": { createBrowserHistory: () => ({ events: [] }) },
    "./createSeededNavigationState": {},
  });
  const routes = [
    { name: "(tabs)", key: "tabs" },
    { name: "wiki/index", key: "wiki" },
    { name: "wiki/page", key: "first", params: { path: "first" } },
    { name: "wiki/edit", key: "draft", params: { path: "first" } },
  ];
  const initialState = { stale: false, type: "stack", key: "root", index: 3, routeKeySeq: 1, routeNames, routes };
  const { getStateForAction } = screenNavigation(StackRouter({}));
  const registry = new Map([["root", { reduce: (state, action) => getStateForAction!(state, action, options) }]]);
  const routesWithRemovalPrevented = new Set(["draft"]);
  let navigation: ReturnType<typeof useNavigationTreeReducer>;
  function Container() {
    navigation = useNavigationTreeReducer({ initialState, registry, routesWithRemovalPrevented });
    return null;
  }
  const view = await mount(createElement(Container));
  t.after(view.unmount);
  const action = { type: "PUSH", target: "root", payload: { name: "wiki/page", params: { path: "second" } } };
  await act(async () => navigation.handleAction(action));
  assert.equal(navigation.state, initialState);
  const blocked = navigation.report.events.at(-1);
  assert.equal(blocked.type, "prevented-routes");
  assert.deepEqual(blocked.routeKeys, ["draft"]);
  routesWithRemovalPrevented.clear();
  await act(async () => navigation.handleAction(blocked.action));
  assert.deepEqual(navigation.state.routes.map(r => r.name), ["(tabs)", "wiki/index", "wiki/page"]);
  assert.equal(navigation.state.routes.at(-1).params.path, "second");
});

test("menu selections lead straight back to the tab, and a pinned tab reuses the existing navigator", () => {
  const s = stack();
  s.open("place/[id]", { id: "chats" });
  s.open("chat/[id]", { id: "x" });
  s.open("drawer");
  s.back();
  assert.equal(s.current.params.id, "x");
  for (const name of ["work/tasks", "projects/index", "wiki/index", "settings/index", "place/[id]"]) {
    s.apply("NAVIGATE", name, name === "place/[id]" ? { id: "spaces" } : {});
    assert.deepEqual(s.active, ["(tabs)", name]);
    s.open("artifacts/view", { id: "item" });
  }
  s.apply("NAVIGATE", "(tabs)", {}, { state: { __internal__routerActionState: true, index: 0, routes: [{ name: "chats" }] } });
  assert.deepEqual(s.active, ["(tabs)"]);
  assert.equal(s.current.key, "tabs");
  assert.equal(s.current.state.routes[0].name, "chats");
  assert.deepEqual(s.history, [], "a deep tab switch cannot revive the old section via Forward");
});

test("computer settings returns to the requesting screen or to the tab when chosen in the drawer", () => {
  const s = stack();
  s.open("remote");
  const sharing = s.current;
  s.open("settings/desktop");
  s.back();
  assert.equal(s.current.key, sharing.key);
  s.apply("NAVIGATE", "settings/desktop");
  s.back();
  assert.deepEqual(s.active, ["(tabs)"]);
});

test("closing an overlay and changing items preserves the list even when the last page is replaced", () => {
  const s = stack();
  s.open("work/tasks");
  s.open("task/[id]", { id: "one" });
  s.open("search");
  s.apply("REPLACE", "task/[id]", { id: "two" });
  s.back();
  assert.equal(s.current.name, "work/tasks");
  s.open("work/activity");
  s.open("work/routines");
  s.back();
  assert.deepEqual(s.active, ["(tabs)"]);
});

test("an unpinned Threads handoff replaces a deep picker and keeps Threads below the new chat", () => {
  const s = stack();
  s.open("chat/[id]", { id: "main" });
  s.open("chat/new");
  s.apply("REPLACE", "place/[id]", { id: "chats" });
  s.open("chat/[id]", { id: "new" });
  s.back();
  assert.equal(s.current.params.id, "chats");
  s.back();
  assert.deepEqual(s.active, ["(tabs)"]);
});

test("going Home closes everything over Face, and replaces the path a link opened the app on", () => {
  const over = stack("face");
  const home = over.current.key;
  over.open("place/[id]", { id: "market" });
  over.open("chat/[id]", { id: "x" });
  over.apply("POP_TO", "face");
  assert.deepEqual(over.active, ["face"]);
  assert.equal(over.current.key, home, "the same Home, not a copy");
  over.apply("POP_TO", "face");
  assert.deepEqual(over.active, ["face"]);

  for (const start of ["chat/[id]", "(tabs)"]) {
    const linked = stack(start);
    linked.open("chat/files", { id: "x" });
    linked.open("artifacts/view", { id: "one" });
    linked.apply("POP_TO", "face");
    assert.deepEqual(linked.active, ["face"], start);
  }
});
