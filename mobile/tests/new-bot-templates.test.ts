import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement as el } from "react";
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
    if (method === "importableAgents") return [];
    calls.push([host, method, ...args]);
    const reply = replies.shift();
    return reply ? reply() : method === browse ? { agents: [sample(host)] } : sample(host);
  };
  const link = { api: new Proxy({}, { get: (_, method: string) => (...args: unknown[]) => callHost("a", method, ...args) }),
    callHost, attempt: async work => work, pooledEntries: () => pool, hostView: id => pool.find(e => e.pairing.serverId === id) };
  const hooks = phoneModule("../src/state/hooks", { "@/ui/useOnShow": {}, "./useAppActive": {}, "./link": link });
  const ui = new Proxy({ useTextPrompt: () => ({}), space: {} }, { get: (o, key) => key in o ? o[key] : String(key) });
  const modules = { "@/state/link": link, "@/state/hooks": hooks, "@/ui": ui,
    "@/features/market/agents/calls": phoneModule("../src/features/market/agents/calls", { "@/state/link": link }),
    "@/features/home/useWorkAccess": phoneModule("../src/features/home/useWorkAccess", { "@/state/link": link }) };
  const market = phoneModule("../src/features/market/data", modules);
  const picker = phoneModule("../src/features/bots/MarketTemplates", { ...modules, "@/features/market/data": market });
  const NewBot = phoneModule("../src/features/bots/NewBot", { ...modules, "@/features/market/data": market,
    "expo-router": { useLocalSearchParams: () => ({ template }) }, "react-native": { View: "View", ScrollView: "ScrollView" },
    "react-native-reanimated": {}, "lucide-react-native": {}, "@/state/files": {}, "@/data/botLook": { randomLook: () => ({}) },
    "./LookEditor": {}, "./LookStage": { LookStage: "LookStage" }, "./TemplateBundle": { TemplateBundle: "TemplateBundle" },
    "./MarketTemplates": picker }).default;
  const screen = await mount(el(NewBot));
  t.after(async () => { await screen.unmount(); await act(async () => useApp.setState(previous)); });
  const tree = screen.root.root;
  const press = props => act(async () => tree.findByProps(props).props.onPress());
  const close = () => act(async () => tree.findByType("Sheet").props.onClose());
  const open = () => press({ title: "Start from template" });
  const name = () => tree.findByProps({ label: "Name" }).props.value;
  const update = () => act(async () => publish());
  return { pool, calls, replies, tree, press, close, open, name, update, market, modules };
}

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
  const { calls, replies, tree, press, close, open, name } = await editor(t);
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
  await press({ label: "c" });
  await open();
  assert.equal(tree.findAllByProps({ title: "b" }).length, 0);
  await press({ title: "c" });
  assert.deepEqual(calls.slice(4), [["c", browse, {}], ["c", detail, "sample"]]);
  assert.equal(name(), "c");
  await press({ label: "d" });
  await open();
  assert.ok(tree.findByProps({ title: "Update the app on your computer" }));
  assert.equal(calls.length, 6);
});

test("template preload follows the selected creator and ignores a superseded computer's response", async t => {
  const old = Promise.withResolvers();
  const { calls, name, press } = await editor(t, "sample", [() => old.promise]);
  assert.deepEqual(calls, [["b", detail, "sample", 2]]);
  await press({ label: "c" });
  assert.deepEqual(calls.at(-1), ["c", detail, "sample"]);
  assert.equal(name(), "c");
  await act(async () => old.resolve(sample("wrong computer")));
  assert.equal(name(), "c");
});

test("a reconnect discards pending picker reads and losing the creator role cancels detail selection", async t => {
  const { pool, calls, replies, open, update, tree, press, name, close } = await editor(t);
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
  assert.ok(tree.findByType("Sheet").props.actionDisabled);
  await press({ label: "c" });
  await open();
  assert.ok(tree.findByProps({ title: "c" }));
  assert.equal(tree.findAllByProps({ title: "stale" }).length, 0);
});

test("an unsupported creator cannot preload using a different computer's capabilities", async t => {
  const initial = Promise.withResolvers();
  const { calls, name, press } = await editor(t, "sample", [() => initial.promise]);
  await press({ label: "d" });
  await act(async () => initial.resolve(sample("wrong version")));
  assert.deepEqual(calls, [["b", detail, "sample", 2]]);
  assert.equal(name(), "");
});
