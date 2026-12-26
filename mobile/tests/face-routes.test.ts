// The app's real route tree, Expo's own URL parsing and stack, and our router rule: however the app
// was opened, Back and Home lead to one Face Home, and an exact link still opens its exact page.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { oldPlaceRoute, PLACES } from "../src/features/all/places";
import { screenNavigation } from "../src/state/screenNavigation";
import { phoneModule } from "./render-phone";

const load = createRequire(import.meta.url);
const app = new URL("../src/app/", import.meta.url);
const layout = readFileSync(new URL("_layout.tsx", app), "utf8");
const anchor = /unstable_settings = \{ anchor: "([^"]+)" \}/.exec(layout)?.[1];
const files = readdirSync(app, { recursive: true }).map(path => "./" + String(path).replaceAll("\\", "/")).filter(path => path.endsWith(".tsx"));
const context = Object.assign((id: string) => ({ default: () => null, ...(id === "./_layout.tsx" && { unstable_settings: { anchor } }) }), { keys: () => files, resolve: (id: string) => id, id: "app" });

const { getRoutes } = load("expo-router/build/getRoutes");
const { getReactNavigationConfig } = load("expo-router/build/getReactNavigationConfig");
const { getStateFromPath } = load("expo-router/build/fork/getStateFromPath");
const { createSeededRootState } = phoneModule("expo-router/build/global-state/createSeededNavigationState", { "./utils": { getRootStackRouteNames: () => ["__root"] } });
const { StackRouter } = phoneModule("expo-router/build/layouts/stack-router", { "../react-navigation/native": load("expo-router/build/react-navigation/routers") });

const tree = getRoutes(context, { skipGenerated: true, ignoreEntryPoints: true });
// The whole app is one route of Expo's own root, as in its getNavigationConfig.
const config = { screens: { __root: { path: "", ...getReactNavigationConfig(tree, true) } } };
const parse = (path: string) => getStateFromPath(path, config);
/** The stack of pages in a parsed or seeded state, under Expo's own root slot. */
const root = (state: any) => state.routes[state.index ?? state.routes.length - 1].state;

/** The app opened on `path`, as from a link with the app closed. */
function launch(path: string) {
  let state = root(createSeededRootState(parse(path), tree));
  const router = StackRouter({});
  const { getStateForAction } = screenNavigation(router);
  const apply = (type: string, name?: string, params?: object) => {
    const result = getStateForAction!(state, { type, target: state.key, payload: { name, params } } as never, { routeNames: state.routeNames, routeParamList: {}, routeGetIdList: {} } as never) as any;
    assert.ok(result?.state, `${type} ${name}`);
    state = result.state;
  };
  const go = (type: string) => (href: string) => {
    const page = root(parse(href)).routes.at(-1);
    apply(type, page.name, page.params);
  };
  return {
    get pages() { return state.routes.slice(0, state.index + 1).map((route: { name: string }) => route.name); },
    get top() { return state.routes[state.index]; },
    get home() { return state.routes[0].key; },
    push: go("PUSH"), navigate: go("NAVIGATE"), replace: go("REPLACE"), dismissTo: go("POP_TO"),
    back: () => apply("GO_BACK"),
  };
}

const MENU = { "/bots": "bots", "/channels": "channels", "/work/routines": "work/routines", "/market": "market/index", "/settings": "settings/index" };

test("the app opens on Home, and the bare address leads there without a second copy", () => {
  assert.equal(anchor, "face");
  assert.deepEqual(launch("/face").pages, ["face"]);
  const bare = launch("/");
  bare.replace("/face");
  assert.deepEqual(bare.pages, ["face"]);
});

test("each of the menu's places opens over Home, and the next one takes its place", () => {
  const phone = launch("/face");
  const { home } = phone;
  for (const [href, name] of Object.entries(MENU)) {
    phone.navigate(href);
    assert.deepEqual(phone.pages, ["face", name]);
  }
  phone.push("/settings/appearance");
  phone.navigate("/market");
  assert.deepEqual(phone.pages, ["face", "market/index"], "from a page deep in another place too");
  for (const href of Object.keys(MENU)) {
    phone.navigate(href);
    phone.back();
    assert.deepEqual(phone.pages, ["face"], "Back from " + href);
    phone.navigate(href);
    phone.dismissTo("/face");
    assert.deepEqual(phone.pages, ["face"], "Home from " + href);
    assert.equal(phone.home, home, "the same Home, not a copy");
  }
});

test("with the list of bots as Home, a link to the list ends on the one Home", () => {
  // src/app/bots.tsx hands over with dismissTo as it comes into view.
  for (const over of [["/bot/b1"], ["/settings", "/settings/appearance"]]) {
    const phone = launch("/face");
    const { home } = phone;
    for (const href of over) phone.push(href);
    phone.dismissTo("/bots");
    phone.dismissTo("/face");
    assert.deepEqual([phone.pages, phone.home === home], [["face"], true], String(over));
  }
  const linked = launch("/bots");
  linked.dismissTo("/face");
  assert.deepEqual(linked.pages, ["face"]);
});

test("a link that starts the app opens its exact page, with Home under it", () => {
  for (const [href, name, params] of [
    ["/chat/abc", "chat/[id]", { id: "abc" }], ["/task/t1", "task/[id]", { id: "t1" }], ["/routine/r1", "routine/[id]", { id: "r1" }],
    ["/inbox-update?id=n1", "inbox-update", { id: "n1" }], ["/face-todos", "face-todos", undefined], ["/chats", "chats", undefined], ["/projects/p1", "projects/[id]/index", { id: "p1" }],
    ["/space/s1", "space/[id]", { id: "s1" }], ["/work/tasks", "work/tasks", undefined], ["/wiki", "wiki/index", undefined],
    ["/settings/usage", "settings/usage", undefined], ["/open/chat/abc", "open/chat/[id]", { id: "abc" }],
  ] as const) {
    const phone = launch(href);
    assert.deepEqual(phone.pages, ["face", name], href);
    for (const [key, value] of Object.entries(params ?? {})) assert.equal(phone.top.params[key], value, href);
    phone.back();
    assert.deepEqual(phone.pages, ["face"], "Back from " + href);
  }
});

test("a widget or notification hands over to its chat over Home, never stacking either", () => {
  const phone = launch("/open/chat/abc");
  for (let taps = 0; taps < 3; taps++) {
    phone.dismissTo("/face");
    phone.push("/chat/abc");
    assert.deepEqual(phone.pages, ["face", "chat/[id]"]);
    phone.push("/artifacts/view?id=one");
  }
  phone.dismissTo("/face");
  assert.deepEqual(phone.pages, ["face"]);
});

test("every address from before Face still opens its page, one step from Home", () => {
  const redirect = (file: string) => /href=\{"([^"]+)" as Href\}/.exec(readFileSync(new URL(file, app), "utf8"))?.[1];
  const places = ["chats", "work", "spaces", "market", "home"].flatMap(id => [["/place/" + id, oldPlaceRoute(id)], ["/all?destination=" + id, oldPlaceRoute(id)]]);
  for (const [old, now] of [["/conversation", redirect("conversation.tsx")], ["/studio", redirect("studio.tsx")], ...places]) {
    const phone = launch(old!);
    phone.replace(now!);
    assert.equal(phone.pages.length, 2, old + " " + phone.pages);
    assert.equal(phone.pages[0], "face");
    phone.back();
    assert.deepEqual(phone.pages, ["face"], old);
  }
});

test("an old Inbox link opens Home itself, however it was written", () => {
  const redirect = readFileSync(new URL("brief.tsx", app), "utf8");
  assert.match(redirect, /<Redirect href=\{FACE_HOME as Href\} \/>/);
  for (const [old, now] of [["/brief", "/face"], ["/place/inbox", oldPlaceRoute("inbox")], ["/all?destination=inbox", oldPlaceRoute("inbox")]] as const) {
    const phone = launch(old);
    phone.replace(now);
    assert.equal(phone.pages.at(-1), "face", old);
    phone.dismissTo("/face");
    assert.deepEqual(phone.pages, ["face"], old);
  }
});

test("every place the menu leaves out can be found in Search, and opens over Home", () => {
  for (const { id, route } of PLACES) {
    const phone = launch("/face");
    phone.navigate(route);
    assert.equal(phone.pages.length, 2, id);
    phone.back();
    assert.deepEqual(phone.pages, ["face"], id);
  }
  assert.ok(files.includes("./search.tsx"));
});

test("no tab bar, drawer or start screen is left to be stranded in", () => {
  for (const file of files) assert.ok(!/\(tabs\)|\/drawer\.tsx$/.test(file), file);
  assert.doesNotMatch(layout, /NativeTabs|StartPrompt|name="drawer"/);
});

// A development build stops at launch when the root stack declares a name twice. A release build doesn't.
test("the root stack names each screen once", () => {
  const written = [...layout.matchAll(/<Stack\.Screen\s+name="([^"]+)"/g)].map(match => match[1]);
  const lists = [...layout.matchAll(/\[((?:"[^"]+"(?:, )?)+)\]\.map\(name => <Stack\.Screen /g)];
  const names = [...written, ...lists.flatMap(match => [...match[1].matchAll(/"([^"]+)"/g)].map(name => name[1]))];
  assert.equal(written.length + lists.length, layout.split("<Stack.Screen").length - 1, "every declaration is read");
  assert.deepEqual(names.filter((name, index) => names.indexOf(name) !== index), []);
});
