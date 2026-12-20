// The phone's GitHub Copilot page with a host that reports the runtime beside the SDK, and one that doesn't.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement as el } from "react";
import { act } from "react-test-renderer";
import type { ProviderStatus } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";

const runtime = { installedVersion: "1.0.1", latestVersion: "1.0.2", source: "system" as const, channel: "stable" as const, updateAvailable: true };
const copilot = (cliUpdate: ProviderStatus["cliUpdate"]): ProviderStatus => ({
  id: "copilot",
  name: "GitHub Copilot",
  description: "GitHub Copilot",
  enabled: true,
  default: true,
  installed: true,
  connected: true,
  signIn: "browser",
  signOut: true,
  cliUpdate,
});

function page(provider: ProviderStatus, hookOverrides: Record<string, unknown> = {}) {
  const updates: unknown[][] = [];
  const toasts: string[] = [];
  const alerts: Array<{ title: string; buttons?: Array<{ text: string; onPress?: () => void }> }> = [];
  const ui = new Proxy(
    {
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
      radius: { sm: 8, md: 10, lg: 14 },
      slopFor: () => 0,
      useTheme: () => ({ colors: { ink: "#111", muted: "#666", line: "#ddd", accent: "#007aff", danger: "#d00", dangerSoft: "#fee", warning: "#b80", success: "#080", surface: "#fff" } }),
    } as Record<string, unknown>,
    { get: (target, key: string) => (key in target ? target[key] : key) },
  );
  const { default: ProviderPage } = phoneModule("../src/features/models/ProviderPage", {
    "expo-clipboard": { setStringAsync: async () => {} },
    "expo-router": { router: { push() {} }, useLocalSearchParams: () => ({ id: "copilot" }) },
    "expo-web-browser": { openBrowserAsync: async () => {} },
    "lucide-react-native": new Proxy({}, { get: (_t, key: string) => key }),
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      View: "View",
      StyleSheet: { hairlineWidth: 1 },
      Alert: { alert: (title: string, _body?: string, buttons?: Array<{ text: string; onPress?: () => void }>) => alerts.push({ title, buttons }) },
    },
    "@/state/hooks": {
      MODELS_REFRESH_CAPABILITY: "models-refresh-v1",
      PROVIDER_CLI_UPDATE_CAPABILITY: "provider-cli-update-v1",
      refresh: async () => {},
      refreshModels: async () => [],
      updateProviderCli: async (...args: unknown[]) => {
        updates.push(args);
        return { id: "copilot", name: "GitHub Copilot", state: "idle", runtime: { ...runtime, installedVersion: "1.0.2", updateAvailable: false } };
      },
      useCapability: () => true,
      useHostCapability: () => true,
      useHostMember: () => false,
      useListHostMeta: () => ({ name: "Mac", disconnected: false }),
      useMember: () => false,
      useModelsFor: () => ({ value: [] }),
      useOnline: () => true,
      useProvidersFor: () => ({ value: [provider], loading: false, reload: async () => {} }),
      useProvidersHostId: () => "host-b",
      ...hookOverrides,
    },
    "@/state/hostListError": { hostListErrorMessage: () => ({ title: "Offline" }) },
    "@/state/link": { api: {}, attempt: (p: unknown) => p, callHost: async () => {} },
    "@/state/providerUsage": { useProviderUsage: () => ({ supported: false, items: [], of: () => undefined, refresh: async () => {} }) },
    "../settings/Limits": { Limits: () => null },
    "@/state/store": { useApp: () => true, showToast: (text: string) => toasts.push(text) },
    "@/ui": ui,
    "./keyed": { KEYED_CAPABILITY: "keyed-providers-v1", keyedParts: () => ({ any: false }) },
    "./KeyedSettings": { KeyedKey: "KeyedKey", KeyedSettings: "KeyedSettings" },
    "./ProviderCommand": { ProviderCommand: () => null, useProviderCli: () => ({ scan: null }) },
    "./Services": { Services: "Services" },
    "./signin": { SIGNIN_CAPABILITY: "provider-signin-v1", providerAction: () => ({ kind: "none" }) },
  }) as { default: () => unknown };
  return { ProviderPage, updates, toasts, alerts };
}

const rows = (view: Awaited<ReturnType<typeof mount>>) => view.root.root.findAll((n) => (n.type as unknown) === "Row");
const titled = (view: Awaited<ReturnType<typeof mount>>, title: string) => rows(view).find((n) => n.props.title === title);

test("a runtime-only update installs from the phone and reports the new runtime", async () => {
  const { ProviderPage, updates, toasts } = page(
    copilot({ binarySource: "bundled", canUpdate: false, updateAvailable: true, sdkUpdateAvailable: false, installedVersion: "2.0.1", latestVersion: "2.0.1", checkedAt: 1, runtime }),
  );
  const view = await mount(el(ProviderPage as never));
  const status = titled(view, "Runtime update available");
  assert.ok(status, "the status names the runtime");
  assert.match(String(status!.props.subtitle), /Runtime 1\.0\.1 → 1\.0\.2/);
  assert.match(String(status!.props.subtitle), /newer runtime/);
  const facts = rows(view).map((n) => [n.props.title, n.props.subtitle]);
  assert.deepEqual(
    facts.filter(([t]) => /version|source/i.test(String(t))),
    [["SDK version", "2.0.1"], ["Runtime version", "1.0.1"], ["Runtime source", "Copilot CLI on this computer"]],
  );
  // canUpdate is about the SDK; the runtime still gets an Install button.
  const install = titled(view, "Install when idle");
  assert.ok(install, "Install is offered for a runtime-only update");
  await act(async () => {
    await install!.props.onPress();
  });
  assert.deepEqual(updates[0], ["copilot", "host-b", undefined]);
  assert.equal(toasts.at(-1), "Copilot runtime 1.0.2 is running");
  await view.unmount();
});

test("the phone separates the selected channel from a fallback runtime and explains why it is running", async () => {
  const { ProviderPage } = page(copilot({ binarySource: "bundled", canUpdate: true, updateAvailable: false, installedVersion: "2.0.1", latestVersion: "2.0.1", checkedAt: 1,
    runtime: { ...runtime, source: "managed", latestVersion: "1.0.1", channel: "prerelease", updateAvailable: false, fallbackReason: "No compatible prerelease is available." } }));
  const view = await mount(el(ProviderPage as never));
  assert.equal(titled(view, "Runtime source")?.props.subtitle, "Managed by Botkins");
  assert.equal(titled(view, "Runtime version")?.props.subtitle, "1.0.1");
  assert.equal(titled(view, "Runtime channel")?.props.subtitle, "Prerelease");
  assert.equal(titled(view, "Prerelease runtimes")?.props.toggled, true);
  assert.ok(rows(view).some(n => String(n.props.subtitle).includes("No compatible prerelease is available.")));
  assert.equal(titled(view, "SDK and runtime are up to date"), undefined);
  await view.unmount();
});

test("prerelease runtimes are an explicit opt-in on the phone", async () => {
  const { ProviderPage, updates, alerts } = page(
    copilot({ binarySource: "bundled", canUpdate: true, updateAvailable: false, sdkUpdateAvailable: false, installedVersion: "2.0.1", latestVersion: "2.0.1", checkedAt: 1, runtime: { ...runtime, latestVersion: "1.0.1", updateAvailable: false } }),
  );
  const view = await mount(el(ProviderPage as never));
  assert.ok(titled(view, "SDK and runtime are up to date"));
  const toggle = titled(view, "Prerelease runtimes");
  assert.equal(toggle?.props.toggled, false);
  act(() => toggle!.props.onToggle(true));
  assert.equal(updates.length, 0, "nothing changes before the person confirms");
  assert.equal(alerts.at(-1)?.title, "Use prerelease Copilot runtimes?");
  await act(async () => {
    await alerts.at(-1)!.buttons!.find((b) => b.text === "Use prereleases")!.onPress!();
  });
  assert.deepEqual(updates[0], ["copilot", "host-b", { channel: "prerelease" }]);
  await view.unmount();
});

test("a prerelease confirmation cannot follow Settings from A to B after the pool collapses", async () => {
  const sent: unknown[][] = [];
  const state = { unified: true, pairing: { serverId: "host-b" }, settingsHostId: "host-a", providersHostId: "host-a" };
  const hooks = phoneModule("../src/state/hooks", {
    "@/ui/useOnShow": {}, "./useAppActive": {}, "./sessionActivity": {}, "@/ui/avatarEngine": {},
    "./store": { useApp: { getState: () => state, setState() {} }, onComputerChange() {} },
    "./link": {
      api: {
        updateProviderCli: async (...args: unknown[]) => { sent.push(["proxy", ...args]); return { state: "updating" }; },
        providers: async () => [], models: async () => [],
      },
      callHost: async (...args: unknown[]) => { sent.push(args); return { state: "updating" }; },
    },
  }) as typeof import("../src/state/hooks");
  const { ProviderPage, alerts, toasts } = page(
    copilot({ binarySource: "bundled", canUpdate: true, updateAvailable: true, runtime }),
    { useProvidersHostId: () => state.providersHostId, updateProviderCli: hooks.updateProviderCli },
  );
  const view = await mount(el(ProviderPage as never));
  act(() => titled(view, "Prerelease runtimes")!.props.onToggle(true));
  const confirm = alerts.at(-1)!.buttons!.find(b => b.text === "Use prereleases")!;
  state.unified = false;
  state.providersHostId = state.settingsHostId = "host-b";
  await act(async () => confirm.onPress!());
  assert.deepEqual(sent, [], "neither the old host nor the new primary may receive the stale confirmation");
  assert.match(toasts.at(-1)!, /couldn't start|computer changed/i);
  await hooks.updateProviderCli("copilot", "host-b", { channel: "stable" });
  assert.deepEqual(sent, [["host-b", "updateProviderCli", "copilot", { channel: "stable" }]]);
  await view.unmount();
});

test("a host without runtime keeps the SDK-only page and sends no options", async () => {
  const { ProviderPage, updates } = page(copilot({ binarySource: "bundled", canUpdate: true, updateAvailable: true, installedVersion: "2.0.1", latestVersion: "2.1.0", checkedAt: 1 }));
  const view = await mount(el(ProviderPage as never));
  assert.ok(titled(view, "SDK update available"));
  assert.equal(titled(view, "Prerelease runtimes"), undefined);
  assert.equal(rows(view).some((n) => n.props.title === "Runtime version"), false);
  await act(async () => {
    await titled(view, "Install when idle")!.props.onPress();
  });
  assert.deepEqual(updates[0], ["copilot", "host-b", undefined]);
  await view.unmount();
});
