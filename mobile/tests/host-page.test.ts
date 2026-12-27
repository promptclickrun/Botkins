// The computer's page (Host.tsx) holds what the old Running page had: addresses, Screen and
// "Botkins on <name>". Each section reads the computer whose page it is and calls over that
// computer's link (`callHost`), never the computer Settings is for (`api`, `settingsHost`).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

const RELAY = "relay:abc";
const views: Record<string, any> = {
  a: { pairing: { serverId: "a", name: "Studio", deviceId: "d", hosts: ["10.0.0.2:7777"] }, link: "online", route: "direct", parts: { settings: { background: { keepRunning: true, runAtStartup: false }, computerUse: false, nativeBrowser: true }, meta: { capabilities: ["native-browser-v1"] } } },
  b: { pairing: { serverId: "b", name: "Server", deviceId: "d", hosts: ["192.168.1.9:7777", RELAY] }, link: "online", route: "direct", parts: { settings: { background: { keepRunning: false, runAtStartup: true }, computerUse: true }, meta: { capabilities: [] } } },
};

function load(calls: unknown[][]) {
  const ui = new Proxy({}, { get: (_t, name: string) => (name === "useTheme" ? () => ({ colors: {} }) : name === "space" ? { xs: 1, sm: 2, md: 3 } : name) });
  return phoneModule("../src/features/settings/HostRunning", {
    "lucide-react-native": new Proxy({}, { get: () => "Icon" }),
    "react-native": { Alert: { alert: (_t: string, _m: string, buttons: { onPress?: () => void }[]) => buttons.at(-1)!.onPress?.() }, View: "View" },
    "@/link/relay": { isRelayHost: (host: string) => host.startsWith("relay:") },
    "@/state/link": {
      callHost: async (...args: unknown[]) => void calls.push(args),
      attempt: async (work: Promise<unknown>) => work,
      api: new Proxy({}, { get: () => () => assert.fail("a call went to the computer Settings is for") }),
    },
    "@/ui": ui,
    "./Chat": { ChoiceMenu: "ChoiceMenu" },
    "./shared": { InfoRow: ({ title, children }: { title: string; children: unknown }) => el("InfoRow", { title }, children) },
    "./useFleet": { useHostView: (id: string) => views[id] },
  });
}

test("Botkins on <name> shows and changes the computer whose page it is", async (t) => {
  const calls: unknown[][] = [];
  const { HostRunning } = load(calls);
  const page = await mount(el(HostRunning, { serverId: "b", name: "Server" }));
  t.after(page.unmount);
  const row = (title: string) => page.root.root.findAll((node) => node.type === "Row" && node.props.title === title)[0];
  // B's own switches, not A's.
  assert.equal(row("Keep running when the window is closed").props.toggled, false);
  assert.equal(row("Run at startup").props.toggled, true);
  assert.equal(row("Computer use on this computer").props.toggled, true);
  assert.equal(row("Built-in browser"), undefined, "B has no built-in browser");
  await act(async () => row("Keep running when the window is closed").props.onToggle(true));
  await act(async () => row("Computer use on this computer").props.onToggle(false));
  assert.deepEqual(calls, [
    ["b", "setPreferences", { background: { keepRunning: true, runAtStartup: true } }],
    ["b", "setPreferences", { computerUse: false }],
  ]);
});

test("the built-in browser's switches and Clear data go to that computer", async (t) => {
  const calls: unknown[][] = [];
  const { HostRunning } = load(calls);
  const page = await mount(el(HostRunning, { serverId: "a", name: "Studio" }));
  t.after(page.unmount);
  const row = (title: string) => page.root.root.findAll((node) => node.type === "Row" && node.props.title === title)[0];
  await act(async () => row("Keep cookies and logins").props.onToggle(false));
  await act(async () => row("Clear built-in browser data").props.onPress());
  await act(async () => page.root.root.findByProps({ title: "Built-in browser display" }).props.onChange("headless"));
  assert.deepEqual(calls, [
    ["a", "setPreferences", { nativeBrowserPersist: false }],
    ["a", "clearNativeBrowserProfile"],
    ["a", "setPreferences", { nativeBrowserDisplay: "headless" }],
  ]);
});

test("the addresses are that computer's, and its relay shows as Away from home", async (t) => {
  const { HostConnection } = load([]);
  const b = await mount(el(HostConnection, { serverId: "b" }));
  t.after(b.unmount);
  const titles = b.root.root.findAll((node) => node.type === "InfoRow").map((node) => node.props.title);
  assert.deepEqual(titles, ["Address", "Away from home"]);
  assert.equal(JSON.stringify(b.root.toJSON()).includes(RELAY), false, "the relay entry is not shown as an address");
  assert.ok(JSON.stringify(b.root.toJSON()).includes("192.168.1.9:7777"));
  const a = await mount(el(HostConnection, { serverId: "a" }));
  t.after(a.unmount);
  assert.deepEqual(a.root.root.findAll((node) => node.type === "InfoRow").map((node) => node.props.title), ["Address"]);
});

test("the screen grant goes over the chosen computer's link, ticket then signature then confirm", async () => {
  const calls: unknown[][] = [];
  const { grantScreen, revokeScreen } = phoneModule("../src/features/remote/grant", {
    "@/link/client": { grantMessage: (...args: string[]) => args.join("|") },
    "@/state/link": {
      callHost: async (...args: unknown[]) => {
        calls.push(args);
        return args[1] === "link.screen.grant.begin" ? { ticket: "t1" } : { screen: args[1] === "link.screen.revoke" ? "off" : "view" };
      },
    },
    "@/state/presence": { signPresence: async (tag: string, message: string) => (calls.push(["sign", tag, message]), "sig") },
  });
  assert.equal(await grantScreen("view", { serverId: "b", deviceId: "d", presenceTag: "p", name: "Server" }), "view");
  assert.equal(await revokeScreen("b"), "off");
  assert.deepEqual(calls, [
    ["b", "link.screen.grant.begin", "view"],
    ["sign", "p", "b|d|view|t1"],
    ["b", "link.screen.grant.confirm", "t1", "sig"],
    ["b", "link.screen.revoke"],
  ]);
});

test("the computer's page has every section of the old Running page, in order, and /settings/desktop is that page", () => {
  const page = readFileSync(new URL("../src/features/settings/Host.tsx", import.meta.url), "utf8");
  const order = ['accessibilityLabel={"Status: " + stateText}', 'title="Name"', "<HostConnection", "<ScreenAccess", "<HostRunning", 'title="Storage"', "<Devices", "icon={Unplug}"].map((piece) => page.indexOf(piece));
  assert.ok(order.every((at) => at > 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((x, y) => x - y), order, "status, updates, name and addresses, Screen, Running, Storage, Devices, Unpair");
  assert.equal(page.includes('title="Running"'), false, "no row opens a second page for the same settings");
  assert.equal(/setSettingsHost\(|switchTo\(/.test(page.slice(page.indexOf("<HostConnection"), page.indexOf('title="Storage"'))), false);
  const running = readFileSync(new URL("../src/features/settings/HostRunning.tsx", import.meta.url), "utf8");
  assert.equal(/\bapi\.|useSettings|useOnline|useCapability|setSettingsHost/.test(running), false, "only the chosen computer is read and changed");
  const desktop = readFileSync(new URL("../src/features/settings/Desktop.tsx", import.meta.url), "utf8");
  assert.match(desktop, /return <HostPage key=\{id\} id=\{id\} \/>/);
});

test("Computer uses that host's status and route even when the fleet is online elsewhere", async () => {
  const state = { unified: true, pairing: views.a.pairing, parts: {}, link: "online", route: "direct" };
  const imports = {
    "expo-router": {}, "lucide-react-native": new Proxy({}, { get: () => "Icon" }), "react-native": { View: "View" },
    "@/state/fleet": {}, "@/state/link": {}, "@/state/store": { useApp: (select: Function) => select(state) },
    "@/ui": new Proxy({ useTheme: () => ({ colors: {} }), useTextPrompt: () => ({}), brand: {}, space: {} }, {
      get: (target, key: string) => Reflect.get(target, key) ?? key,
    }),
    "@/features/home/computers": {}, "@/features/remote/ScreenAccess": { ScreenAccess: "ScreenAccess" },
    "./Devices": { Devices: "Devices" }, "./directory": {}, "./HostComputerUse": { HostComputerUse: "HostComputerUse" },
    "./HostDock": { HostDock: "HostDock" }, "./HostRunning": { HostRunning: "HostRunning", HostConnection: "HostConnection" },
    "./PairDeviceSheet": { PairDeviceSheet: "PairDeviceSheet" },
  };
  const { HostPage } = phoneModule("../src/features/settings/Host", {
    ...imports, "./shared": phoneModule("../src/features/settings/shared", imports),
    "./useFleet": {
      useHostView: (id: string) => ({ link: id === "a" ? "offline" : "online", route: id === "b" ? "relay" : null }),
      useHostMeta: () => undefined, useFleetUpdates: () => ({ updates: {}, results: {} }),
      useFleetHosts: () => [{ id: "a", name: "Studio", bots: 0, state: "offline" }, { id: "b", name: "Server", bots: 1, state: "online" }],
    },
  });
  for (const [id, label, retry] of [["a", "Can't be reached", true], ["b", "Connected, away from your network", false]] as const) {
    const page = await mount(el(HostPage, { id }));
    try {
      assert.ok(page.root.root.findByProps({ accessibilityLabel: "Status: " + label }));
      assert.equal(page.root.root.findAllByProps({ title: "Try again" }).length > 0, retry);
    } finally {
      await page.unmount();
    }
  }
});
