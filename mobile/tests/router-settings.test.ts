import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

test("Router effort is a draft until selected, writes only the Settings computer's global choice, and never guesses a replacement", async (t) => {
  const calls: unknown[][] = [],
    routes: unknown[] = [];
  const settings = { model: { provider: "p", model: "original", reasoningEffort: "high" } };
  const status = { enabled: true, pool: [{ provider: "p", model: "original", tier: "balanced" }], models: [], ready: true, levels: ["lite", "ultra"] };
  const state = { unified: true, pairing: { serverId: "first" }, settingsHostId: "second", synced: true };
  const { default: Router } = phoneModule("../src/features/models/Router", {
    "react-native": { View: "View" },
    "@react-native-menu/menu": {},
    "lucide-react-native": {},
    "expo-router": { router: { push: (route: unknown) => routes.push(route) } },
    "./ThinkingSlider": { ThinkingSlider: "Slider", useThinkingViewport: () => ({}) },
    "@/ui": { Page: "Page", Row: "Row", T: "T", Loading: "Loading", Group: "Group", Label: "Label", ProviderIcon: "Icon", space: {}, EmptyState: "Empty" },
    "@/state/hooks": {
      useCan: () => true,
      useListHostMeta: () => ({}),
      useHostMember: () => false,
      useOnline: () => true,
      useHostCapability: (cap: string) => cap !== "decision-routing-v1",
      usePart: () => settings,
    },
    "@/state/store": { useApp: (select: (s: typeof state) => unknown) => select(state) },
    "@/state/link": {
      api: {},
      attempt: (p: Promise<unknown>) => p,
      callHost: async (...args: unknown[]) => {
        if (args[1] === "routerStatus") return status;
        calls.push(args);
      },
    },
  });
  const screen = await mount(el(Router));
  t.after(screen.unmount);
  const decision = screen.root.root.findByProps({ title: "Decision model" }).props;
  assert.match(decision.subtitle, /Update Botkins/);
  assert.equal(decision.chevron, false);
  assert.equal(decision.onPress, undefined);
  const slider = () => screen.root.root.findByType("Slider").props;
  const useDefault = () => screen.root.root.findByProps({ title: "Use for new chats" }).props.onPress();
  assert.deepEqual(slider().levels, ["lite", "ultra"]);
  await act(async () => slider().onChange("ultra"));
  assert.deepEqual(calls, []);
  await act(async () => useDefault());
  assert.deepEqual(calls, [["second", "setModel", "global", null, { provider: "botkins-router", model: "router", reasoningEffort: "ultra" }]]);
  settings.model = { provider: "botkins-router", model: "router", reasoningEffort: "ultra" };
  await act(async () => screen.root.update(el(Router)));
  await act(async () => slider().onChange("lite"));
  assert.deepEqual(calls[1], ["second", "setModel", "global", null, { provider: "botkins-router", model: "router", reasoningEffort: "lite" }]);
  await act(async () => screen.root.root.findByProps({ title: "Default model" }).props.onPress());
  assert.deepEqual(routes, [{ pathname: "/chat/model", params: { scope: "global" } }]);
  assert.equal(calls.length, 2);
});
