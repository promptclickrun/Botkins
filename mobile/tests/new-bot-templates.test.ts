import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement as el, useImperativeHandle } from "react";
import { useApp } from "../src/state/store";
import { mount, phoneModule } from "./render-phone";

const browse = "agents.browse";
const detail = "agents.template";
const v1 = "agent-templates-v1";
const bundles = "agent-template-bundles-v1";
const sample = (name: string) => ({ id: "sample", name, builtIn: true, role: "Writer", instructions: name });

// Compile the actual sheet, picker, list cache and detail reader. Unscoped calls go to A.
async function editor(t: TestContext, template?: string, replies: Array<() => unknown> = []) {
  const previous = useApp.getState();
  const member = (serverId: string, capabilities: string[], create: boolean) => ({
    pairing: { serverId, member: true }, synced: true, link: "online",
    parts: { meta: { serverId, capabilities, you: { kind: "member", memberId: "me" } },
      team: { me: { memberId: "me", role: { perms: { agents: create ? ["view", "create"] : ["view"] } } } } },
  });
  const pool = [member("a", [v1], false), member("b", [v1, bundles], true), member("c", [v1], true), member("d", [], true)];
  const publish = () => useApp.setState({ pairing: pool[0].pairing, unified: true, synced: true, link: "online", settingsHostId: "a",
    parts: pool[0].parts, unifiedHosts: pool.map(({ pairing, link }) => ({ id: pairing.serverId, name: pairing.serverId,
      included: true, primary: pairing.serverId === "a", state: link })) });
  publish();
  const calls: unknown[][] = [];
  const callHost = async (host: string, method: string, ...args: unknown[]) => {
    if (method === "importableAgents") return [{ key: host, providerName: "Local", name: `Agent on ${host}`, role: "Writer", instructions: "Help." }];
    calls.push([host, method, ...args]);
    const reply = replies.shift();
    return reply ? reply() : method === browse ? { agents: [sample(host)] } : sample(host);
  };
  const link = { api: new Proxy({}, { get: (_, method: string) => (...args: unknown[]) => callHost("a", method, ...args) }),
    callHost, attempt: async work => work, pooledEntries: () => pool, hostView: id => pool.find(e => e.pairing.serverId === id) };
  const hooks = phoneModule("../src/state/hooks", { "@/ui/useOnShow": {}, "./useAppActive": {}, "./link": link });
  const prompts = [];
  const ui = new Proxy({ useTextPrompt: () => ({}), space: {}, useTheme: () => ({ colors: {}, control: { button: { lg: 52 }, field: 44 } }),
    Sheet: ({ children, footer, ...props }) => el("Sheet", props, children, footer),
  }, { get: (o, key) => key in o ? o[key] : String(key) });
  const modules = { "@/state/link": link, "@/state/hooks": hooks, "@/ui": ui,
    "@/features/market/agents/calls": phoneModule("../src/features/market/agents/calls", { "@/state/link": link }),
    "@/features/home/useWorkAccess": phoneModule("../src/features/home/useWorkAccess", { "@/state/link": link }) };
  const market = phoneModule("../src/features/market/data", modules);
  const picker = phoneModule("../src/features/bots/MarketTemplates", { ...modules, "@/features/market/data": market });
  const opened: unknown[] = [];
  let blocked = false;
  const navigation = { setOptions: ({ gestureEnabled }) => held.push(!gestureEnabled) };
  const Alert = { alert: (title, text, actions) => prompts.push({ title, actions }) };
  let dismiss: (type: string) => void;
  const held: boolean[] = [];
  let studioLeft = 0;
  const NewBot = phoneModule("../src/features/bots/NewBot", { ...modules, "@/features/market/data": market,
    "@/ui/useDraftExit": phoneModule("../src/ui/useDraftExit", { "react-native": { Alert }, "expo-router": {} }),
    "expo-router": { useLocalSearchParams: () => ({ template }),
      usePreventRemove: (prevent, guard) => {
        blocked = prevent;
        const repeat = () => opened.push("dismiss");
        dismiss = type => blocked ? guard({ repeat, data: { action: { type } } }) : repeat();
        return () => { blocked = false; };
      },
      router: { replace: route => { if (!blocked) opened.push(route); } },
      useNavigation: () => navigation,
    },
    "react-native": { View: "View", useWindowDimensions: () => ({ width: 390, height: 844 }), Alert },
    "react-native-keyboard-controller": { KeyboardAwareScrollView: "Scroll", KeyboardAvoidingView: "Footer" },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 32 }) },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }), "@/state/files": {},
    "@/data/botLook": { randomLook: () => ({}), sameLook: (a, b) => a === b, lookForHost: look => look, keptLook: look => look, cleanLook: look => look },
    "./BotStudio": { Studio: function Studio({ ref, ...props }) {
      useImperativeHandle(ref, () => ({ leave: () => { studioLeft++; props.close(); } }));
      return el("Studio", props);
    } }, "./TemplateBundle": { TemplateBundle: "TemplateBundle" },
    "./MarketTemplates": picker }).default;
  const screen = await mount(el(NewBot));
  t.after(async () => { await screen.unmount(); await act(async () => useApp.setState(previous)); });
  const tree = screen.root.root;
  const press = props => act(async () => tree.findByProps(props).props.onPress());
  const back = () => act(async () => tree.findByType("Sheet").props.onClose());
  const close = async () => { await back(); await back(); };
  const open = async () => { await press({ title: "Start from" }); await press({ title: "Templates" }); };
  const computer = async title => { await press({ title: "Computer" }); await press({ title }); };
  const name = () => tree.findByProps({ label: "Name" }).props.value;
  const update = () => act(async () => publish());
  return { pool, calls, replies, tree, press, close, open, back, computer, name, update, market, modules, prompts, opened, held,
    studioLeft: () => studioLeft, dismiss: (type = "GO_BACK") => act(async () => { dismiss(type); }) };
}

test("native dismissal goes back from a detail, then asks before losing a draft", async t => {
  const { tree, press, dismiss, prompts, opened, name } = await editor(t);
  await press({ title: "Start from" });
  const titles = () => tree.findAllByType("Row").map(row => row.props.title);
  const starters = titles().filter(title => !["Start from scratch", "Templates", "Import"].includes(title));
  await press({ title: "Templates" });
  assert.ok(starters.length && !starters.some(starter => titles().includes(starter)), "starters are listed one step up, not twice");
  await dismiss();
  await press({ title: "Trip Planner" });
  await press({ label: "Suggested names" });
  await press({ title: "Juniper" });
  await press({ label: "Expand instructions" });
  await dismiss();
  assert.equal(prompts.length, 0);
  await dismiss();
  assert.equal(prompts[0].title, "Discard your changes?");
  assert.equal(name(), "Juniper");
  assert.deepEqual(opened, []);
  await act(async () => { prompts[0].actions.find(a => a.text === "Discard").onPress(); });
  assert.deepEqual(opened, ["dismiss"]);
});

test("the Studio holds the sheet shut: a swipe stays in it, and Back leaves through it", async t => {
  const { tree, press, dismiss, held, studioLeft, prompts } = await editor(t);
  assert.equal(held.at(-1), false);
  await press({ accessibilityLabel: "Open Bot Studio" });
  assert.equal(held.at(-1), true);
  await dismiss("POP");
  assert.equal(tree.findAllByType("Studio").length, 1);
  assert.equal(studioLeft(), 0);
  await dismiss();
  assert.equal(studioLeft(), 1);
  assert.equal(tree.findAllByType("Studio").length, 0);
  assert.equal(held.at(-1), false);
  assert.equal(prompts.length, 0);
});

test("Included keeps the main editor compact without losing the selected template's bundle", async t => {
  const bundle = { skills: [{ name: "Routes" }], routines: [{ name: "Morning" }, { name: "Evening" }] };
  const { tree, press, back, calls } = await editor(t, "sample", [() => ({ ...sample("Scout"), bundle }), () => "bot"]);
  assert.equal(tree.findAllByType("TemplateBundle").length, 0);
  await press({ title: "Included", subtitle: "1 skill, 2 routines" });
  assert.deepEqual(tree.findByType("TemplateBundle").props.bundle, bundle);
  await back();
  await press({ title: "Create bot" });
  assert.deepEqual(calls.find(([, method]) => method === "addBot")[2].bundle, bundle);
});

test("Import can switch computers and shows only that computer's agents", async t => {
  const { tree, press, computer, name } = await editor(t);
  await press({ title: "Start from" });
  await press({ title: "Import" });
  assert.ok(tree.findByProps({ title: "Agent on b" }));
  await computer("c");
  assert.equal(tree.findAllByProps({ title: "Agent on b" }).length, 0);
  await press({ title: "Agent on c" });
  assert.equal(name(), "Agent on c");
});

test("a picker tap during creation cannot block opening the new bot or submit a duplicate", async t => {
  const pending = Promise.withResolvers<string>();
  const { tree, press, opened, calls } = await editor(t, undefined, [() => pending.promise]);
  await act(async () => tree.findByProps({ label: "Name" }).props.onChangeText("Mira"));
  const create = tree.findByProps({ title: "Create bot" }).props.onPress;
  await act(async () => { create(); create(); });
  await press({ title: "Start from" });
  assert.equal(tree.findByType("Sheet").props.title, "New bot");
  await act(async () => pending.resolve("fresh"));
  assert.deepEqual(opened, [{ pathname: "/bot/[id]", params: { id: "fresh" } }]);
  assert.equal(calls.filter(([, method]) => method === "addBot").length, 1);
});

test("a failed creation leaves the draft editable and allows another attempt", async t => {
  const { tree, press, opened } = await editor(t, undefined, [() => undefined, () => "retry"]);
  await act(async () => tree.findByProps({ label: "Name" }).props.onChangeText("Mira"));
  await press({ title: "Create bot" });
  await press({ title: "About" });
  assert.equal(tree.findByType("Sheet").props.title, "About");
  await act(async () => tree.findByType("Sheet").props.onAction());
  await press({ title: "Create bot" });
  assert.deepEqual(opened, [{ pathname: "/bot/[id]", params: { id: "retry" } }]);
});

test("a template without a look keeps a custom avatar protected from the next starter", async t => {
  const { tree, press, open, prompts, back } = await editor(t);
  const custom = { head: "pip", palette: "original" };
  await press({ accessibilityLabel: "Open Bot Studio" });
  await act(async () => tree.findByType("Studio").props.save(custom));
  await open();
  await press({ title: "b" });
  assert.equal(prompts.length, 0);
  await press({ title: "Start from" });
  await press({ title: "Trip Planner" });
  assert.equal(prompts[0]?.title, "Replace your edits?");
  await back();
  await press({ accessibilityLabel: "Open Bot Studio" });
  assert.deepEqual(tree.findByType("Studio").props.saved, custom);
});

test("Quick sheet retains expanded edits and waits for consent before replacing them", async t => {
  const { press, tree, back, name, prompts, calls } = await editor(t);
  await press({ title: "Start from" });
  await press({ title: "Trip Planner" });
  await press({ label: "Suggested names" });
  await press({ title: "Juniper" });
  await press({ label: "Expand instructions" });
  await act(async () => tree.findByProps({ accessibilityLabel: "Instructions" }).props.onChangeText("Compare train fares."));
  await back();
  await press({ title: "Start from" });
  await press({ title: "Writing Partner" });
  assert.equal(prompts[0].title, "Replace your edits?");
  await back();
  assert.equal(name(), "Juniper");
  assert.equal(tree.findByProps({ accessibilityLabel: "Instructions" }).props.value, "Compare train fares.");
  assert.equal(tree.findByType("Footer").findByProps({ title: "Create bot" }).props.disabled, false);
  assert.deepEqual(calls, [], "built-in choices do not load the marketplace");
  await press({ title: "Start from" });
  await press({ title: "Start from scratch" });
  await act(async () => prompts.at(-1).actions.find(a => a.text === "Replace").onPress());
  assert.equal(tree.findByProps({ accessibilityLabel: "Instructions" }).props.value, "");
  assert.equal(name(), "Juniper", "a chosen name stays when switching away from a starter");
});

test("editing while Marketplace is opening wins over a late template", async t => {
  const pending = Promise.withResolvers();
  const { tree } = await editor(t, "sample", [() => pending.promise]);
  await act(async () => tree.findByProps({ accessibilityLabel: "Instructions" }).props.onChangeText("Keep this."));
  await act(async () => pending.resolve(sample("late")));
  assert.equal(tree.findByProps({ accessibilityLabel: "Instructions" }).props.value, "Keep this.");
});

test("the standalone Market still loads the primary list and legacy detail independently of the picker", async t => {
  const { calls, open, market, modules, pool, update, tree } = await editor(t);
  await open();
  pool[0].parts.team.me.role.perms.agents.push("create");
  pool[0].parts = { ...pool[0].parts, team: { ...pool[0].parts.team } };
  await update();
  function Shelf() {
    const list = market.useTemplates();
    return el("Shelf", { agent: list.value?.[0]?.name, retry: list.retry });
  }
  const screen = await mount(el(Shelf));
  t.after(screen.unmount);
  const shelf = screen.root.root.findByType("Shelf");
  assert.equal(shelf.props.agent, "a");
  await act(async () => shelf.props.retry());
  await modules["@/features/market/agents/calls"].readAgentTemplate("sample", false);
  assert.ok(tree.findByProps({ title: "b" }));
  assert.deepEqual(calls, [["b", browse, {}], ["a", browse, {}], ["a", browse, {}], ["a", detail, "sample"]]);
});

test("New bot browses and retries on the creator, with separate caches and detail versions per computer", async t => {
  const { calls, replies, tree, press, close, open, name, computer } = await editor(t);
  const retry = () => act(async () => tree.findByProps({ action: "Try again" }).props.onAction());
  replies.push(() => { throw Error("Offline"); });
  await open();
  assert.deepEqual(calls, [["b", browse, {}]]);
  await retry();
  await close();
  await open();
  assert.deepEqual(calls, [["b", browse, {}], ["b", browse, {}]], "reopening reuses B's list");
  replies.push(() => { throw Error("Try later"); });
  await press({ title: "b" });
  await retry();
  assert.deepEqual(calls.slice(2), [["b", detail, "sample", 2], ["b", detail, "sample", 2]]);
  assert.equal(name(), "b");
  await computer("c");
  await open();
  assert.equal(tree.findAllByProps({ title: "b" }).length, 0);
  await press({ title: "c" });
  assert.deepEqual(calls.slice(4), [["c", browse, {}], ["c", detail, "sample"]]);
  assert.equal(name(), "c");
  await computer("d");
  await open();
  assert.ok(tree.findByProps({ title: "Update the app on your computer" }));
  assert.equal(calls.length, 6);
});

test("template preload follows the selected creator and ignores a superseded computer's response", async t => {
  const old = Promise.withResolvers();
  const { calls, name, computer } = await editor(t, "sample", [() => old.promise]);
  assert.deepEqual(calls, [["b", detail, "sample", 2]]);
  await computer("c");
  assert.deepEqual(calls.at(-1), ["c", detail, "sample"]);
  assert.equal(name(), "c");
  await act(async () => old.resolve(sample("wrong computer")));
  assert.equal(name(), "c");
});

test("a reconnect discards pending picker reads and losing the creator role cancels detail selection", async t => {
  const { pool, calls, replies, open, update, tree, press, name, close, computer } = await editor(t);
  const oldList = Promise.withResolvers();
  replies.push(() => oldList.promise);
  await open();
  pool[1].link = "offline";
  await update();
  assert.equal(tree.findAllByType("Loading").length, 0);
  pool[1].link = "online";
  await update();
  assert.deepEqual(calls, [["b", browse, {}], ["b", browse, {}]]);
  await act(async () => oldList.resolve({ agents: [sample("stale")] }));
  const oldDetail = Promise.withResolvers();
  replies.push(() => oldDetail.promise);
  await press({ title: "b" });
  pool[1].parts.team.me.role.perms.agents = ["view"];
  await update();
  await act(async () => oldDetail.resolve(sample("stale")));
  assert.equal(calls.length, 3);
  await close();
  assert.equal(name(), "");
  assert.ok(tree.findByProps({ title: "Create bot" }).props.disabled);
  await computer("c");
  await open();
  assert.ok(tree.findByProps({ title: "c" }));
  assert.equal(tree.findAllByProps({ title: "stale" }).length, 0);
});

test("an unsupported creator cannot preload using a different computer's capabilities", async t => {
  const initial = Promise.withResolvers();
  const { calls, name, computer } = await editor(t, "sample", [() => initial.promise]);
  await computer("d");
  await act(async () => initial.resolve(sample("wrong version")));
  assert.deepEqual(calls, [["b", detail, "sample", 2]]);
  assert.equal(name(), "");
});
