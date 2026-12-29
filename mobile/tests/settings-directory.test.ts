import assert from "node:assert/strict";
import { test } from "node:test";
import { allowsRoute, directory, destinations, hrefOf, settingsResults } from "../src/features/settings/directory";
import { act, createElement } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";
import { themeById } from "../src/ui/themes";

const owner = { owner: true, agents: true, manage: true, chat: true, tools: true, skills: true, ios: true, quiet: true, access: true,
  capabilities: ["model-failover-v1", "teams-v1", "permissions-v1", "model-router-v1", "voice-v1"] };

test("a search opens the leaf, and clearing it restores the grouped home", () => {
  const pages = directory(owner);
  const first = (q: string) => settingsResults(pages, q)[0]?.rows[0]?.href;
  assert.equal(first("  HOURS quiet "), "/settings/quiet-hours");
  assert.deepEqual(first("Backup model"), { pathname: "/chat/model", params: { scope: "backup" } });
  assert.equal(first("thinking style"), "/settings/thinking-style");
  assert.equal(first("Plans & limits"), "/settings/limits");
  assert.equal(first("Model pool"), "/models/router-pool");
  assert.equal(first("dictation"), "/settings/voice/dictation");
  assert.equal(first("storage"), "/settings/storage");
  assert.equal(first("geofences"), "/settings/location");
  for (const name of ["Harness", "Runtime", "Tools and context"]) assert.equal(first(name), "/settings/harness", name);
  assert.equal(first("Botkins legacy"), undefined);
  assert.equal(first("not a setting"), undefined);
  const routines = settingsResults(pages, "routines")[0].rows;
  assert.equal(new Set(routines.map(item => item.key)).size, routines.length);
  const home = settingsResults(pages, " ");
  assert.deepEqual(home.map(group => group.label), ["Account", "General", "Apps", "Intelligence", "Bots and people", "System"]);
  assert.deepEqual(home[0].rows.map(row => row.title), ["Your profile", "Usage", "Plans & limits"]);
  assert.deepEqual(home[1].rows.map(row => row.title), ["Notifications", "Appearance", "Chat", "Voice", "Haptics"]);
  assert.equal(first("Show name and role"), "/settings/chat");
  assert.equal(first("recent threads"), "/settings/chat");
  assert.equal(first("vibration"), "/settings");
  assert.equal(first("Connect apps"), "/settings/connections", "older computers keep the Apps & skills hub");
  const current = { ...owner, capabilities: ["mcp-catalog-v1"] };
  assert.equal(settingsResults(directory(current), "Connect apps")[0].rows[0].href, "/market/apps");
  assert.ok(!settingsResults(directory({ ...current, tools: false }), "Connect apps").flatMap(section => section.rows).some(row => row.href === "/market/apps"));
});

test("a search that names a setting opens its page with More unfolded", () => {
  const row = (q: string) => settingsResults(directory(owner), q)[0].rows[0];
  assert.deepEqual(hrefOf(row("Keep prompt cache longer")), { pathname: "/settings/harness", params: { more: "1" } });
  assert.equal(hrefOf(row("Storage")), "/settings/storage");
  assert.deepEqual(hrefOf(row("Backup model")), { pathname: "/chat/model", params: { scope: "backup" } });
});

test("everyday words lead to the right settings, with the same visibility rules as the full list", () => {
  const first = (q: string) => settingsResults(directory(owner), q)[0]?.rows[0]?.href;
  for (const term of ["bigger text", "buttons", "background color"]) assert.equal(first(term), "/settings/appearance");
  for (const term of ["conversations", "new message", "keyboard", "emoji reactions"]) assert.equal(first(term), "/settings/chat");
  assert.equal(first("mute notifications"), "/settings/notifications");
  assert.equal(first("reorder tabs"), undefined);
  assert.equal(first("voice typing"), "/settings/voice/dictation");
  assert.deepEqual(settingsResults(directory({ ...owner, chat: false }), "emoji reactions"), []);
  assert.deepEqual(settingsResults(directory({ ...owner, hostedDemo: true }), "mute notifications"), []);
});

test("role, platform and capability restrictions also apply to deep results", () => {
  const member = directory({ ...owner, owner: false, manage: false, tools: false, ios: false });
  const older = directory({ ...owner, capabilities: [], quiet: false });
  for (const term of ["quiet hours", "backup model", "apple watch", "credential vault", "mcp servers", "dictation", "storage"]) {
    assert.deepEqual(settingsResults(member, term), [], term);
  }
  // A member's phone can tell them about approvals. The page that sets them stays the owner's.
  assert.deepEqual(settingsResults(member, "approvals").flatMap(group => group.rows).map(row => row.key), ["notifications"]);
  assert.ok(settingsResults(member, "skills").length);
  for (const term of ["quiet hours", "backup model", "botkins router", "dictation"]) assert.deepEqual(settingsResults(older, term), [], term);
  assert.equal(destinations(older, "advanced").some(row => row.href === "/settings/about"), true);
});

test("the hosted demo doesn't offer personal account or phone permissions in Settings or search", () => {
  const rows = directory({ ...owner, hostedDemo: true }).flatMap(group => group.rows);
  for (const key of ["profile", "computers", "device", "location", "watch", "notifications"]) {
    assert.ok(!rows.some(row => row.key === key), key);
  }
  assert.ok(rows.some(row => row.key === "tools"));
});

test("the same restrictions survive direct links and a role change with a screen open", () => {
  const restricted = { ...owner, owner: false, manage: false };
  for (const name of ["settings/quiet-hours", "settings/team/role", "settings/permissions/[section]", "settings/runtime", "models/router-pool"]) {
    assert.equal(allowsRoute(owner, name), true, name);
    assert.equal(allowsRoute(restricted, name), false, name);
  }
  assert.equal(allowsRoute(owner, "chat/model", "backup"), true);
  assert.equal(allowsRoute(restricted, "chat/model", "backup"), false);
  assert.equal(allowsRoute({ ...owner, capabilities: [] }, "chat/model", "backup"), false);
  assert.equal(allowsRoute(owner, "chat/model", "unknown"), false);
  for (const name of ["settings/limits", "settings/usage-report", "models/decision"]) {
    const capabilities = [...owner.capabilities, "decision-routing-v1"];
    assert.equal(allowsRoute({ ...owner, capabilities }, name), true, name);
    assert.equal(allowsRoute({ ...restricted, capabilities }, name), false, name);
  }
  assert.equal(allowsRoute(owner, "models/decision"), false);
  assert.equal(allowsRoute(owner, "models/defaults"), true);
  assert.equal(allowsRoute({ ...restricted, agents: false }, "models/defaults"), false);
});

test("an offline Settings target keeps phone opt-outs usable without the primary computer's controls", async () => {
  const primary = { serverId: "A", name: "Main" };
  const selected = { serverId: "B", name: "Other" };
  const useApp = create(() => ({ pairing: primary, pairings: [primary, selected], unified: true, settingsHostId: "B", link: "online", synced: true,
    unifiedHosts: [{ id: "A", included: true, state: "online" }, { id: "B", included: true, state: "offline" }],
    parts: { meta: { serverId: "A", capabilities: ["push-v1", "maintenance-v1", "proactive-team-v1"], you: { kind: "owner" } } } }));
  const native = { View: "View", Switch: "Switch", Platform: { OS: "ios" }, useWindowDimensions: () => ({ width: 320, fontScale: 1.3 }) };
  const theme = { space: {}, brand: {}, useTheme: () => ({ colors: themeById("ink").dark, control: {}, type: { callout: { fontSize: 17 } } }) };
  const list = phoneModule("../src/ui/List", {
    "@/features/face/tokens": { useFaceType: () => ({ title: {} }) },
    "react-native": native, "lucide-react-native": {}, "@/state/prefs": {}, "./haptics": { haptic: { select() {} } },
    "./Tap": { Tap: "Tap" }, "./Text": { T: "T" }, "./theme": theme,
  });
  const ui = { ...theme, useShape: () => ({ left: 0, right: 0, margins: {} }), Page: "Page", EmptyState: "EmptyState", Group: "Group", Row: list.Row, Label: "Label", IconTile: "IconTile", T: "T" };
  const errors: string[] = [];
  const store = { useApp, showToast: (message: string, tone: string) => { if (tone === "error") errors.push(message); } };
  const settings = { notifications: { quietHours: { enabled: false, from: "22:00", to: "07:00" } } };
  const hooks = { useCan: () => true, useBots: () => [],
    usePart: (key: string) => useApp(s => key === "meta" ? s.parts.meta : settings) };
  const useHostView = (id: string) => {
    assert.equal(id, "B");
    const meta = useApp(s => s.parts.meta);
    const link = useApp(s => s.unifiedHosts[1].state);
    return { pairing: selected, link, parts: meta.serverId === id ? { meta, settings } : {} };
  };
  const calls: string[] = [];
  const common = {
    "react-native": native, "expo-router": { router: {} }, "lucide-react-native": {}, "@/ui": ui, "@/ui/List": list,
    "@/state/hooks": hooks, "@/state/store": store, "@/state/link": { callHost: (id: string) => calls.push(id) }, "./useFleet": { useHostView },
  };
  const gate = phoneModule("../src/features/settings/SettingsGate", common);
  const screens = { ...common, "./SettingsGate": gate };
  const alerts = phoneModule("../src/features/settings/ComputerAlerts", {
    ...screens, "@react-native-community/datetimepicker": {}, "./shared": { useHeld: (value: unknown) => [value, (_: object, save: () => void) => save()] },
  });
  let refuse = true;
  const saved = new Map<string, string>();
  const storage = {
    readKept: async (key: string) => saved.get(key) ?? null,
    keep: async (key: string, value: string) => {
      if (refuse) throw new Error("Storage unavailable");
      saved.set(key, value);
    },
  };
  const push = phoneModule("../src/state/push", {
    ...common, "@/state/keep": storage, "./store": store, "expo-application": {}, "expo-task-manager": { defineTask() {} },
    "expo-notifications": {}, "../../modules/botkins-activity": {}, "./answers": {}, "./device": {}, "@/data/botLook": {},
    "@/features/chat/navigate": {}, "./link": { tellOthers: async () => {}, api: { "link.push.unregister": async () => {} } },
  });
  push.usePush.setState({ status: "off", wanted: true }); // Cold start, before registration.
  const Notifications = phoneModule("../src/features/settings/Notifications", { ...screens, "./ComputerAlerts": alerts, "@/state/push": push }).default;
  const geo = phoneModule("../src/state/geofencePrefs", { "./keep": storage });
  saved.set(geo.GEOFENCES_KEY, JSON.stringify({ enabled: true, boundHostId: "B", places: [] }));
  const monitored: boolean[] = [];
  const Location = phoneModule("../src/features/settings/Location", {
    ...screens, "@/state/timezones": { detectClientTimeZone: () => "UTC" }, "@/state/geofencePrefs": geo,
    "@/device/geofences": { getGeofencePermissionStatus: async () => "granted", syncPhoneGeofences: async ({ enabled }: { enabled: boolean }) => { monitored.push(enabled); } },
  }).default;
  const page = (name: string, screen: typeof Location) => mount(gate.settingsLayout({ route: { name }, children: createElement(screen) }));
  for (const [name, screen, label] of [["notifications", Notifications, "On this phone"], ["location", Location, "Monitor places on this phone"]] as const) {
    const { root, unmount } = await page(`settings/${name}`, screen);
    assert.deepEqual(root.root.findAllByType(list.Row).map(row => row.props.title), [label]);
    for (const fail of [true, false]) {
      refuse = fail;
      const toggle = root.root.findByType("Switch");
      assert.equal(toggle.props.accessibilityLabel, label);
      assert.equal(toggle.props.value, true);
      assert.equal(toggle.props.disabled, false);
      await act(async () => { toggle.props.onValueChange(false); });
      if (refuse) assert.ok(errors.pop(), "show a failed save and allow retry");
    }
    assert.equal(root.root.findAllByType("Switch").some(row => row.props.value), false);
    await unmount();
  }
  assert.equal(saved.get("botkins.push.v1"), JSON.stringify({ wanted: false }));
  assert.deepEqual(monitored, [false]);
  assert.equal((await geo.useGeofencePrefs.getState().load()).enabled, false);
  const quiet = await page("settings/quiet-hours", alerts.QuietHours);
  assert.equal(quiet.root.root.findByType("EmptyState").props.title, "This computer is offline");
  const switches = () => quiet.root.root.findAllByType("Switch");
  await act(async () => { useApp.setState({ parts: { meta: { serverId: "B", capabilities: [], you: { kind: "owner" } } } }); });
  assert.equal(switches().length, 0, "cached settings do not enable Quiet hours while B is offline");
  await act(async () => { useApp.setState(s => ({ unifiedHosts: [s.unifiedHosts[0], { ...s.unifiedHosts[1], state: "online" }] })); });
  await act(async () => { switches()[0].props.onValueChange(true); });
  assert.deepEqual(calls, ["B"]);
  await quiet.unmount();
});
