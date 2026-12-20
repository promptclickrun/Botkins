// Guided setup's provider step (src/features/firstRun/ProviderStep.tsx) is bound to the computer the
// bot is made on: enabling goes to that computer, and the sign-in sheet or provider page opens only
// when Settings manages the same one, with the target passed along. A different Settings computer
// stops setup with a plain message.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import { activeSettingsHostId } from "../src/state/unified";

const host = (name: string) => (props: Record<string, unknown>) => el(name, props, props.children as never);

async function render(app: { unified: boolean; settingsHostId: string | null; primary: string }, provider: Record<string, unknown>, change?: () => void) {
  const pushes: unknown[] = [];
  const calls: unknown[][] = [];
  const apiCalls: unknown[][] = [];
  const state = { unified: app.unified, settingsHostId: app.settingsHostId, pairing: { serverId: app.primary } };
  const Step = phoneModule("../src/features/firstRun/ProviderStep", {
    "expo-router": { router: { push: (h: unknown) => pushes.push(h) } },
    "lucide-react-native": new Proxy({}, { get: () => () => null }),
    "react-native": { View: host("View"), ScrollView: host("ScrollView") },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
    "@/state/hooks": {
      refresh: async () => {},
      useHostCapability: () => true,
      useHostMember: () => false,
      useModelsFor: () => ({ value: [], reload: async () => {} }),
      useProvidersFor: (hostId: string) => ({ value: hostId === "A" ? [provider] : [], reload: async () => {} }),
      useProvidersHostId: () => activeSettingsHostId({ unified: state.unified, settingsHost: state.settingsHostId, primaryHostId: state.pairing.serverId }),
    },
    "@/state/link": {
      api: { setProviderEnabled: async (...a: unknown[]) => void apiCalls.push(a) },
      callHost: async (...a: unknown[]) => { calls.push(a); change?.(); },
    },
    "@/state/store": { useApp: { getState: () => state } },
    "@/state/unified": { activeSettingsHostId },
    "@/ui": {
      Button: (p: Record<string, unknown>) => el("Button", p), Group: host("Group"), Loading: () => null, ProviderIcon: () => null,
      Row: (p: Record<string, unknown>) => el("Row", p), T: host("T"), space: { sm: 8, md: 12, lg: 16, xl: 20, huge: 32 },
      useTheme: () => ({ colors: { canvas: "c", surface: "s", success: "g", danger: "d" } }),
    },
  });
  const view = await mount(el(Step.ProviderStep, { hostName: "Studio Mac", hostId: "A", draft: { starter: "helper" }, back() {}, done() {}, skip() {} }));
  const press = () => act(async () => { await (view.root.root.findAll((n) => (n.type as unknown) === "Row")[0].props.onPress as () => Promise<void>)(); });
  const text = () => view.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => [n.props.children].flat().join("")).join(" | ");
  return { ...view, pushes, calls, apiCalls, state, press, text };
}

const off = { id: "codex", name: "ChatGPT", enabled: false, connected: false, installed: true, signIn: "browser" };

test("enables on the bot's computer and opens sign-in there, with the target passed along", async () => {
  const v = await render({ unified: true, settingsHostId: "A", primary: "B" }, off);
  await v.press();
  assert.deepEqual(v.calls, [["A", "setProviderEnabled", "codex", true]]);
  assert.deepEqual(v.apiCalls, [], "never the primary computer's api");
  assert.equal(v.pushes.length, 1);
  assert.equal((v.pushes[0] as { params: { hostId?: string } }).params.hostId, "A", "the target travels with it");
  await v.unmount();
});

test("a missing command opens the target's discovery page before an installation can start", async () => {
  const v = await render({ unified: true, settingsHostId: "A", primary: "B" }, {
    ...off, enabled: true, installed: false, install: { command: "fixture", url: "https://example.com" },
  });
  await v.press();
  assert.deepEqual(v.pushes, [{ pathname: "/models/[id]", params: { id: "codex", hostId: "A" } }]);
  assert.deepEqual(v.calls, []);
  await v.unmount();
});

test("a different Settings computer stops setup before anything opens on it", async () => {
  const v = await render({ unified: true, settingsHostId: "B", primary: "B" }, { ...off, enabled: true, signIn: "key" });
  await v.press();
  assert.deepEqual(v.pushes, [], "no sign-in, install or key page on B");
  assert.match(v.text(), /Settings is managing another computer/);
  await v.unmount();
});

test("Settings switching computers during enable is caught after the await", async () => {
  let v: Awaited<ReturnType<typeof render>>;
  v = await render({ unified: true, settingsHostId: "A", primary: "B" }, off, () => { v.state.settingsHostId = "B"; });
  await v.press();
  assert.deepEqual(v.calls, [["A", "setProviderEnabled", "codex", true]]);
  assert.deepEqual(v.pushes, []);
  await v.unmount();
});

test("the sign-in sheet opened for computer A never starts on Settings computer B", async () => {
  const started: unknown[] = [];
  const sheet = (hostId: string, settings: string) => phoneModule("../src/features/models/SignInSheet", {
    "expo-clipboard": {}, "expo-web-browser": {},
    "expo-router": { router: {}, useLocalSearchParams: () => ({ id: "codex", mode: "signin", hostId }) },
    "lucide-react-native": new Proxy({}, { get: () => () => null }),
    "react-native": { ActivityIndicator: host("ActivityIndicator"), View: host("View") },
    "@/features/credentials/CredentialPicker": { CredentialPicker: () => null },
    "@/link/client": { LinkError: Error },
    "@/state/hooks": { refresh: async () => {}, useHostCapability: () => true, useHostMember: () => false, useProviders: () => [] },
    "@/state/link": { callHost: async (...a: unknown[]) => void started.push(a) },
    "@/state/store": { showToast() {}, useApp: (pick: (s: unknown) => unknown) => pick({ unified: true, settingsHostId: settings, pairing: { serverId: settings }, synced: true }) },
    "@/ui": { Button: () => null, Field: () => null, Group: host("Group"), haptic() {}, Loading: () => null, radius: {}, Sheet: host("Sheet"), space: {}, T: host("T"), useTheme: () => ({ colors: {} }) },
  }).default;
  const v = await mount(el(sheet("A", "B")));
  const text = v.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => [n.props.children].flat().join("")).join(" ");
  assert.match(text, /for another computer/);
  assert.deepEqual(started, [], "nothing started on B");
  await v.unmount();
});
