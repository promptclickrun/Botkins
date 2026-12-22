// Marketplace › Added on the phone, through its real screens: who gets an item, a connection that
// failed, a sign-in that was interrupted, and removal. The words are tested in desktop/test/market-addons.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createContext, createElement as el } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";

const icons = new Proxy({}, { get: (_, key) => String(key) });

const kit = { id: "kit", name: "Kit", enabled: true, bots: ["b1"], status: "ready", revision: "r7", starts: 1, contents: { skills: [], agents: [], commands: [], hooks: [{ event: "Stop", command: "check" }], mcpServers: [] as object[] } };

function setup(server: object, answers: { signIn?: () => Promise<unknown>; test?: () => Promise<unknown> } = {}, plugin?: object, key = plugin ? "plugin:kit" : "app:notes") {
  const calls: unknown[][] = [];
  const opened: unknown[] = [];
  const alerts: any[] = [];
  const toasts: unknown[] = [];
  const parts = create<any>(() => ({
    bots: [{ id: "b1", name: "Violet" }, { id: "b2", name: "Bay", mcpOff: ["notes"] }],
    mcp: [{ id: "notes", name: "Notes", type: "http", url: "https://notes.example", enabled: true, ...server }], plugins: plugin ? [{ ...kit, ...plugin }] : [], skills: { disabled: [] },
  }));
  const call = (name: string, answer?: () => Promise<unknown>) => async (...args: unknown[]) => { calls.push([name, ...args]); return answer?.(); };
  const api = {
    cancelMcpSignIn: call("cancel"), testMcpServer: call("test", answers.test), setBotIntegrations: call("bots"), setMcpServerEnabled: call("enable"),
    removeMcpServer: async (id: string) => { calls.push(["remove", id]); parts.setState({ mcp: [] }); },
  };
  const hooks = { useBots: () => parts((s) => s.bots), usePart: (key: string) => parts((s) => s[key]), useWorkflows: () => [], useOnline: () => true, useCan: () => true, useHostMember: () => false };
  const store = { useApp: (pick: any) => pick({ unified: false, pairing: { serverId: "host" }, settingsHostId: null }), onComputerChange: () => {}, showToast: (text: unknown) => toasts.push(text) };
  const link = { api, attempt: async (work: Promise<unknown>) => { try { return await work; } catch { return undefined; } } };
  const pluginModule = { pluginCalls: { setEnabled: call("plugin-on"), setBots: call("plugin-bots") }, pluginHref: String, useOlderComputer: () => false };
  const added = phoneModule("../src/features/market/addons", {
    "@/features/tools/signIn": { signInTool: call("sign-in", answers.signIn) }, "@/features/market/plugins/calls": pluginModule,
    "@/state/hooks": hooks, "@/state/link": link, "@/state/store": store,
    "@/state/unified": { hostOfId: () => "host", installHost: () => "host", parseScopedId: () => null },
  });
  const router = { push: (href: unknown) => opened.push(href), back: () => opened.push("back"), replace: (href: unknown) => opened.push(href) };
  const ui = { BotAvatar: "BotAvatar", Button: "Button", Chip: "Chip", Dot: "Dot", EmptyState: "EmptyState", Group: "Group", IconTile: "IconTile", Label: "Label", Page: "Page", Row: "Row", T: "T", space: {} };
  const native = { Alert: { alert: (...args: any[]) => alerts.push(args) }, ScrollView: "ScrollView", View: "View" };
  // The plugin page itself, for its real question.
  const page = phoneModule("../src/features/market/plugins/PluginPage", {
    "expo-router": { router, useLocalSearchParams: () => ({}) }, "expo-web-browser": {}, "lucide-react-native": icons, "react-native": native, "@/features/settings/InstallBotsPicker": {}, "@/features/credentials/CredentialPicker": {},
    "@/state/hooks": hooks, "@/state/link": link, "@/state/store": store, "@/ui": ui, "./calls": pluginModule, "./parts": {},
  });
  const screens = phoneModule("../src/features/market/Added", {
    "expo-router": { router, useLocalSearchParams: () => ({ key }) }, "lucide-react-native": icons,
    "react-native": native, "@/features/market/plugins/calls": pluginModule, "@/features/market/plugins/PluginPage": page,
    "@/state/hooks": hooks, "@/state/link": link, "@/ui": { ...ui, PlainRows: createContext(false) }, "./addons": added,
  });
  return { screens, calls, opened, alerts, toasts };
}
const press = (node: any) => act(async () => { await node.props.onPress(); });

test("a sign-in that was interrupted resumes, and closing the page again still offers to resume", async (t) => {
  const { screens, calls } = setup({ auth: { type: "oauth", signingIn: true } }, { signIn: async () => undefined });
  const screen = await mount(el(screens.AddonPage));
  t.after(screen.unmount);
  const root = screen.root.root;
  assert.equal(root.findByType("Button").props.title, "Open sign-in again");
  await press(root.findByType("Button"));
  assert.deepEqual(calls, [["cancel", "notes"], ["sign-in", "notes"]], "the old wait ends before a new page opens");
});

test("a sign-in that failed says why and can be resumed", async (t) => {
  const { screens, calls } = setup({ auth: { type: "oauth" } }, { signIn: async () => undefined });
  const screen = await mount(el(screens.AddonPage));
  t.after(screen.unmount);
  const root = screen.root.root;
  assert.equal(root.findByType("Button").props.title, "Resume sign-in");
  await press(root.findByType("Button"));
  assert.deepEqual(calls, [["sign-in", "notes"]]);
  assert.ok(root.findAllByType("T").some((node) => node.props.children === "Sign-in didn't finish. The page was closed."));
  assert.equal(root.findByType("Button").props.title, "Resume sign-in");
});

test("an older sign-in that ends late does not undo the newer one", async (t) => {
  const ends: ((done?: unknown) => void)[] = [];
  const { screens, calls } = setup({ auth: { type: "oauth" } }, { signIn: () => new Promise((done) => ends.push(done)) });
  const screen = await mount(el(screens.AddonPage));
  t.after(screen.unmount);
  const root = screen.root.root;
  await act(async () => { root.findByType("Button").props.onPress(); });
  await act(async () => { root.findByType("Button").props.onPress(); });
  await act(async () => { ends[0](undefined); });
  assert.equal(calls.length, 2);
  assert.ok(!root.findAllByType("T").some((node) => /didn't finish/.test(String(node.props.children))));
  await act(async () => { ends[1](undefined); });
  assert.ok(root.findAllByType("T").some((node) => /didn't finish/.test(String(node.props.children))));
});

test("a failed connection shows the reason and offers another try", async (t) => {
  const { screens, calls } = setup({}, { test: async () => { throw new Error("The server did not answer."); } });
  const screen = await mount(el(screens.AddonPage));
  t.after(screen.unmount);
  const root = screen.root.root;
  await press(root.findByProps({ title: "Check connection" }));
  assert.ok(root.findAllByType("T").some((node) => node.props.children === "Couldn't connect. The server did not answer."));
  await press(root.findByProps({ title: "Try again" }));
  assert.deepEqual(calls, [["test", "notes"], ["test", "notes"]]);
});

test("a bot gets an item with the switch its own page has", async (t) => {
  const { screens, calls } = setup({});
  const screen = await mount(el(screens.AddonPage));
  t.after(screen.unmount);
  const bay = screen.root.root.findByProps({ title: "Bay" });
  assert.equal(bay.props.toggled, false);
  await act(async () => { bay.props.onToggle(true); });
  await act(async () => { screen.root.root.findByProps({ title: "Violet" }).props.onToggle(false); });
  assert.deepEqual(calls, [["bots", "b2", { mcpOff: [] }], ["bots", "b1", { mcpOff: ["notes"] }]]);
});

test("turning a plugin on says what it starts; Cancel changes nothing, and going on names what was reviewed", async (t) => {
  const { screens, calls, alerts } = setup({}, {}, { enabled: false });
  const screen = await mount(el(screens.AddonPage));
  t.after(screen.unmount);
  const turnOn = () => act(async () => { screen.root.root.findByProps({ title: "On" }).props.onToggle(true); });
  await turnOn();
  assert.equal(alerts[0][0], "This plugin runs commands on your computer");
  const [cancel, go] = alerts[0][2];
  assert.equal(cancel.text, "Cancel");
  await act(async () => { cancel.onPress?.(); });
  assert.deepEqual(calls, []);
  await turnOn();
  await act(async () => { alerts[1][2][1].onPress(); });
  assert.equal(go.text, "Turn on");
  assert.deepEqual(calls, [["plugin-on", "kit", true, "r7"]]);
});

test("turning a plugin off asks nothing", async (t) => {
  const { screens, calls, alerts } = setup({}, {}, {});
  const screen = await mount(el(screens.AddonPage));
  t.after(screen.unmount);
  await act(async () => { screen.root.root.findByProps({ title: "On" }).props.onToggle(false); });
  assert.equal(alerts.length, 0);
  assert.deepEqual(calls, [["plugin-on", "kit", false, "r7"]]);
});

test("a plugin's bots are sent with what was reviewed, and its last bot stays", async (t) => {
  const { screens, calls, toasts } = setup({}, {}, {});
  const screen = await mount(el(screens.AddonPage));
  t.after(screen.unmount);
  const flip = (name: string, on: boolean) => act(async () => { screen.root.root.findByProps({ title: name }).props.onToggle(on); });
  await flip("Violet", false);
  assert.deepEqual(calls, []);
  assert.deepEqual(toasts, ["Choose at least one bot, or turn the plugin off."]);
  await flip("Bay", true);
  assert.deepEqual(calls, [["plugin-bots", "kit", ["b1", "b2"], "r7"]]);
});

test("a plugin's sign-in that failed says why", async (t) => {
  const { screens, calls } = setup({}, { signIn: async () => { throw new Error("The service said no."); } },
    { status: "needs-sign-in", contents: { ...kit.contents, mcpServers: [{ name: "Tracker", kind: "remote", oauth: true, serverId: "plugin-kit-tracker" }] } });
  const screen = await mount(el(screens.AddonPage));
  t.after(screen.unmount);
  const root = screen.root.root;
  await press(root.findByType("Button"));
  assert.deepEqual(calls, [["sign-in", "plugin-kit-tracker"]]);
  assert.ok(root.findAllByType("T").some((node) => node.props.children === "Sign-in didn't finish. The service said no."));
  assert.equal(root.findByType("Button").props.title, "Resume sign-in");
});

test("removal asks first, says what goes, and leaves the page", async (t) => {
  const { screens, calls, opened, alerts } = setup({});
  const screen = await mount(el(screens.AddonPage));
  t.after(screen.unmount);
  await press(screen.root.root.findByProps({ title: "Remove Notes" }));
  assert.deepEqual(calls, []);
  assert.equal(alerts[0][0], "Remove Notes?");
  assert.match(alerts[0][1], /saved sign-in and keys are deleted/);
  await act(async () => { await alerts[0][2][1].onPress(); });
  assert.deepEqual(calls, [["remove", "notes"]]);
  assert.ok(opened.includes("back"));
  assert.equal(screen.root.root.findByType("EmptyState").props.title, "This is no longer added");
});

test("the list puts what needs the person first", async (t) => {
  const { screens, opened } = setup({ auth: { type: "oauth" } });
  const screen = await mount(el(screens.default));
  t.after(screen.unmount);
  const rows = screen.root.root.findAllByType("Row");
  assert.deepEqual(rows.map((row) => row.props.title), ["Notes", "Bay", "Violet"]);
  assert.equal(rows[0].props.subtitle, "Sign-in isn't finished · Violet");
  await press(rows[0]);
  assert.deepEqual(opened, ["/market/item?key=app%3Anotes"]);
});
