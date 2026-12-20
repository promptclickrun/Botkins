import assert from "node:assert/strict";
import test from "node:test";
import config from "../app.config";
import { cleanSources, levelsOf } from "../src/device/tools";
import { act, createElement } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";
import * as tools from "../src/device/tools";

test("the ordinary iPhone build includes HomeKit and Reminders, without granting either source", () => {
  assert.equal(config.ios?.entitlements?.["com.apple.developer.homekit"], true);
  assert.match(String(config.ios?.infoPlist?.NSHomeKitUsageDescription), /Apple Home/);
  assert.match(String(config.ios?.infoPlist?.NSRemindersFullAccessUsageDescription), /reminders/i);
  assert.deepEqual(cleanSources({}), {});
  assert.deepEqual(cleanSources({ calendar: "interact", music: "interact" }), { calendar: "interact", music: "interact" });
  assert.deepEqual(levelsOf("homekit"), ["off", "read", "interact"]);
  assert.match(String(config.ios?.infoPlist?.NSHomeKitUsageDescription), /scenes/i);
  assert.doesNotMatch(String(config.ios?.infoPlist?.NSHomeKitUsageDescription), /stays on this iPhone/);
  assert.deepEqual(levelsOf("reminders"), ["off", "read", "interact"]);
});

test("a saved name-only grant never opts into discovery through upgrades, unrelated saves or a failed write", async () => {
  const key = "botkins.deviceSources.v1";
  const saved = new Map([[key, JSON.stringify({ homekit: "interact", contacts: "read" })]]);
  let fail = false;
  const load = async () => {
    const prefs = phoneModule("../src/state/devicePrefs", {
      "@/state/keep": {
        readKept: async name => saved.get(name) ?? null,
        keep: async (name, value) => {
          if (fail) throw new Error("unavailable");
          saved.set(name, value);
        },
        forget: async name => saved.delete(name),
      },
    });
    await prefs.loadDevicePrefs();
    return prefs;
  };
  let prefs = await load();
  assert.equal(prefs.useDevicePrefs.getState().homekitV2, false);
  assert.equal(prefs.useDevicePrefs.getState().sources.homekit, "interact");
  await prefs.setAgentLimit("mac", "bot", "homekit", "off");
  await prefs.setSourceLevel("contacts", "off");
  prefs = await load();
  assert.equal(prefs.useDevicePrefs.getState().homekitV2, false);
  fail = true;
  await assert.rejects(prefs.setSourceLevel("homekit", "interact", { homekitV2: true }));
  assert.equal(prefs.useDevicePrefs.getState().homekitV2, false);
  fail = false;
  await prefs.setSourceLevel("homekit", "interact", { homekitV2: true });
  prefs = await load();
  assert.equal(prefs.useDevicePrefs.getState().homekitV2, true);
  assert.equal(prefs.useDevicePrefs.getState().limits[0].choice, "off");
  await prefs.setSourceLevel("homekit", "off");
  await prefs.setSourceLevel("homekit", "interact");
  assert.equal((await load()).useDevicePrefs.getState().homekitV2, false);
});

test("policy sent to a v1 computer never widens a read-only limit or breaks other sources", () => {
  const { devicePolicyForHost } = phoneModule("../src/device/policy", { "react-native": {} });
  const sources = { calendar: "read", homekit: "interact" };
  const limits = [{ host: "mac", agent: "a", person: "owner", source: "homekit", choice: "read" }];
  const old = devicePolicyForHost(sources, limits, "mac", false);
  assert.equal(old.homekitV2, undefined);
  assert.equal(old.overrides[0].choice, "off");
  assert.deepEqual(old.ceiling, sources);
  const current = devicePolicyForHost(sources, limits, "mac", true);
  assert.equal(current.homekitV2, true);
  assert.equal(current.overrides[0].choice, "read");
  assert.equal(devicePolicyForHost({ calendar: "read" }, limits, "mac", true).homekitV2, undefined);
});

test("Apple Home shows the legacy selection separately and requires a tap to enable inventory", async t => {
  const caps = new Set(["device-v1", "device-policy-v1", "device-homekit-v1"]);
  const events: unknown[] = [];
  const prefs = create(() => ({ sources: { homekit: "interact" }, homekitV2: false, activity: [] }));
  const allowed = async () => ({ state: "granted" });
  const { default: DeviceAccess } = phoneModule("../src/features/device/DeviceAccess", {
    "react-native": { AppState: { addEventListener: () => ({ remove() {} }) }, Platform: { OS: "ios" }, View: "View" },
    "lucide-react-native": {}, "@/features/bots/proactive": {}, "@/features/tools/shared": {}, "@/state/link": {}, "@/state/time": {},
    "@/device/home": { homeAccess: allowed, homeV2Available: () => true }, "@/device/reminders": { remindersAvailable: () => false },
    "@/device/tools": { ...tools, SOURCES: ["homekit"], HOME_V2: "device-homekit-v2", levelsOf: () => ["off", "read", "interact"] },
    "./AgentLimits": { AgentLimits: "AgentLimits" },
    "./sources": { SOURCE_UI: { homekit: { says: {}, ask: allowed, check: allowed } } },
    "@/state/devicePrefs": { useDevicePrefs: prefs, setSourceLevel: async (...args) => events.push(args) },
    "@/state/hooks": { useHostCapability: cap => caps.has(cap), useHostMember: () => false, useMember: () => false,
      useCapability: () => false, useSettings: () => ({}), usePart: name => name === "meta" ? { capabilities: [...caps], platform: "linux" } : [] },
    "@/ui": { Group: "Group", IconTile: "Icon", Label: "Label", Page: "Page", Row: "Row", Segmented: "Tabs", space: {}, T: "Text", useTheme: () => ({ colors: {} }) },
  });
  const { root, unmount } = await mount(createElement(DeviceAccess));
  t.after(unmount);
  const tabs = () => root.root.findByType("Tabs").props;
  assert.deepEqual(tabs().options.map(item => item.value), ["off", "interact"]);
  caps.add("device-homekit-v2");
  await act(async () => root.update(createElement(DeviceAccess)));
  assert.equal(tabs().value, "legacy");
  assert.deepEqual(events, []);
  await act(async () => tabs().onChange("interact"));
  assert.deepEqual(events, [["homekit", "interact", { homekitV2: true }]]);
  await act(async () => prefs.setState({ homekitV2: true }));
  assert.equal(tabs().value, "interact");
  assert.deepEqual(tabs().options.map(item => item.value), ["off", "read", "interact"]);
});

test("a Home read limit applies to the chosen computer's bot, not a same-ID bot on the primary", async t => {
  const saved: unknown[] = [];
  const prefs = create(() => ({ sources: { homekit: "interact" }, homekitV2: true, limits: [] }));
  const state = create(() => ({ pairing: { serverId: "one" }, unified: true, settingsHostId: "two" }));
  const { AgentLimits } = phoneModule("../src/features/device/AgentLimits", {
    "react-native": { Platform: { OS: "ios" } }, "@/state/aiChoice": { appChoice: async () => "allow" },
    "@/state/hooks": { useHostCapability: () => true, usePart: () => [{ id: "a", name: "Primary" }, { id: "two:a", name: "Secondary" }] },
    "@/state/store": { useApp: state },
    "@/state/unified": { parseScopedId: id => id.includes(":") ? { hostId: "two", rawId: "a" } : null, unscopeId: id => id.split(":").at(-1) },
    "@/device/tools": { ...tools, SOURCES: ["homekit"], levelsOf: () => ["off", "read", "interact"] },
    "@/state/devicePrefs": { useDevicePrefs: prefs, setAgentLimit: async (...args) => saved.push(args) },
    "@/ui": { Group: "Group", Label: "Label", Row: "Row", Segmented: "Tabs" },
  });
  const { root, unmount } = await mount(createElement(AgentLimits, { appleHome: true, homeV2: true }));
  t.after(unmount);
  await act(async () => root.root.findByProps({ title: "Agent limits" }).props.onPress());
  assert.equal(root.root.findAllByProps({ title: "Primary" }).length, 0);
  await act(async () => root.root.findByProps({ title: "Secondary" }).props.onPress());
  const home = () => root.root.findAllByType("Tabs")[0].props;
  assert.ok(home().options.some(x => x.value === "read"));
  await act(async () => home().onChange("read"));
  assert.deepEqual(saved, [["two", "a", "homekit", "read"]]);
  await act(async () => state.setState({ settingsHostId: "one" }));
  assert.equal(root.root.findByProps({ title: "All agents" }).props.subtitle, "Selected");
});
