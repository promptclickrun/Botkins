// The guided first launch's first-bot step (src/features/firstRun/FirstRun.tsx), compiled and
// mounted with stand-ins: a starter never opens New bot before the computer lists a chat model, Back
// works from provider setup, a model arriving opens the kept draft once, members get owner help,
// existing bots keep the repair note, imports carry the setup, and Done waits for a kept stage.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import { chatReadiness, afterAccess, isChatModel } from "../../desktop/src/shared/guidedSetup";
import * as logic from "../src/features/firstRun/logic";

const host = (name: string) => (props: Record<string, unknown>) => el(name, props, props.children as never);
type World = {
  personId: "owner" | "member-1";
  bots: number;
  providers?: unknown[];
  models?: unknown[];
  modelsError?: string;
  accessSaved?: boolean;
};

async function render(world: World, screen: "Next" | "Access" = "Next") {
  const pushes: unknown[] = [];
  const replaces: unknown[] = [];
  const toasts: string[] = [];
  const reloads: string[] = [];
  let finished = 0;
  let reviewed = 0;
  let rerender = () => {};
  const listeners = new Set<() => void>();
  const ui = {
    BotAvatar: () => null, Loading: (p: { label?: string }) => el("Loading", p), MascotPair: () => null,
    Button: (p: Record<string, unknown>) => el("Button", p), Group: host("Group"), Row: (p: Record<string, unknown>) => el("Row", p), T: host("T"),
    space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, huge: 32 }, useTheme: () => ({ colors: { muted: "m", canvas: "c", danger: "d" } }),
  };
  const useWorld = () => {
    const [, set] = (require("react") as typeof import("react")).useState(0);
    (require("react") as typeof import("react")).useEffect(() => { const f = () => set((n) => n + 1); listeners.add(f); return () => void listeners.delete(f); }, []);
    return world;
  };
  const module = phoneModule("../src/features/firstRun/FirstRun", {
    "expo-router": { router: { push: (h: unknown) => pushes.push(h), replace: (h: unknown) => replaces.push(h) } },
    "lucide-react-native": new Proxy({}, { get: () => () => null }),
    "react-native": { View: host("View"), ScrollView: host("ScrollView") },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
    "@/state/firstRun": {
      accessReviewed: async () => { reviewed++; return world.accessSaved !== false; },
      finishFirstRun: async () => { finished++; return true; },
      retrySave: async () => true,
      useFirstRun: (pick: (s: unknown) => unknown) => pick({ unsaved: false }),
    },
    "@/state/hooks": {
      useBots: () => { useWorld(); return Array.from({ length: world.bots }, (_, i) => ({ id: "b" + i })); },
      useProvidersFor: () => { useWorld(); return { value: world.providers, error: undefined, loading: false, reload: async () => void reloads.push("providers") }; },
      useModelsFor: () => { useWorld(); return { value: world.models, error: world.modelsError, loading: false, reload: async () => void reloads.push("models") }; },
    },
    "@/state/link": { wake: () => {} },
    "@/state/prefs": { startPath: () => "/", usePrefs: { getState: () => ({}) } },
    "@/state/store": { showToast: (t: string) => toasts.push(t), useApp: (pick: (s: unknown) => unknown) => pick({ link: "online", synced: true, pairing: { serverId: "mac", name: "Studio Mac" } }) },
    "@/ui": ui,
    "../../../link-host/starters.mjs": { STARTERS: [{ id: "helper", name: "Helper", summary: "Everyday", everyday: true, look: {} }] },
    "../../../../desktop/src/shared/guidedSetup": { afterAccess, chatReadiness, isChatModel },
    "../device/grant": { useAIAllowed: () => true, useEligibleSources: () => ({ sources: ["calendar"], homeV2: false }) },
    "../home/useWorkAccess": { useWorkViewers: () => ({ status: "live", botHosts: [{ id: "mac", name: "Studio Mac", personId: world.personId }] }) },
    "./logic": logic,
    "./AccessList": { AccessList: (p: Record<string, unknown>) => el("AccessList", p) },
    "./ProviderStep": { ProviderStep: (p: Record<string, unknown>) => el("ProviderStep", p) },
  });
  const view = await mount(el(module[screen], { hostName: "Studio Mac" }));
  rerender = () => { for (const f of listeners) f(); };
  const change = (next: Partial<World>) => act(async () => { Object.assign(world, next); rerender(); });
  const find = (type: string, pred: (p: Record<string, unknown>) => boolean = () => true) => view.root.root.findAll((n) => (n.type as unknown) === type && pred(n.props))[0];
  const press = (type: string, pred: (p: Record<string, unknown>) => boolean) => act(async () => { await (find(type, pred).props.onPress as () => unknown)(); });
  return { ...view, pushes, replaces, toasts, reloads, change, find, press, finished: () => finished, reviewed: () => reviewed };
}

const owner = (extra: Partial<World> = {}): World => ({ personId: "owner", bots: 0, providers: [{ id: "codex", enabled: true, connected: true }], models: [{ id: "gpt", provider: "codex", available: true }], ...extra });
const starter = (p: Record<string, unknown>) => p.title === "Helper";

test("a starter waits for the model list instead of opening New bot unchecked", async () => {
  const v = await render(owner({ models: undefined }));
  await v.press("Row", starter);
  assert.deepEqual(v.pushes, [], "nothing opens while models are unknown");
  assert.ok(v.find("Loading", (p) => String(p.label).startsWith("Checking models")));
  // The list arrives with a chat model: New bot opens once with the kept starter.
  await v.change({ models: [{ id: "gpt", provider: "codex", available: true }] });
  assert.deepEqual(v.pushes, [{ pathname: "/bot/new", params: { starter: "helper", firstRun: "1" } }]);
  await v.change({});
  assert.equal(v.pushes.length, 1, "opened once");
  await v.unmount();
});

test("a failed model read offers Try again and Back, never New bot", async () => {
  const v = await render(owner({ models: undefined, modelsError: "offline" }));
  await v.press("Row", starter);
  assert.ok(v.find("Button", (p) => p.title === "Try again"));
  await v.press("Button", (p) => p.title === "Try again");
  assert.deepEqual(v.reloads.sort(), ["models", "providers"]);
  await v.press("Button", (p) => p.title === "Back");
  assert.ok(v.find("Row", starter), "back on the starters");
  assert.deepEqual(v.pushes, []);
  await v.unmount();
});

test("zero models: the owner gets provider setup with the draft; Back returns to the starters", async () => {
  const v = await render(owner({ models: [] }));
  await v.press("Row", starter);
  const step = v.find("ProviderStep");
  assert.deepEqual(step.props.draft, { starter: "helper" });
  assert.equal(step.props.hostId, "mac", "the creation target's providers");
  await act(async () => (step.props.back as () => void)());
  assert.equal(v.find("ProviderStep"), undefined, "Back leaves provider setup");
  assert.ok(v.find("Row", starter));
  await v.unmount();
});

test("discovering a model never jumps by itself; Continue opens the kept draft", async () => {
  const v = await render(owner({ models: [] }));
  await v.press("Row", starter);
  await v.change({ models: [{ id: "gpt", provider: "codex", available: true }] });
  assert.ok(v.find("ProviderStep"), "still on provider setup");
  assert.deepEqual(v.pushes, []);
  await act(async () => (v.find("ProviderStep").props.done as () => void)());
  assert.deepEqual(v.pushes, [{ pathname: "/bot/new", params: { starter: "helper", firstRun: "1" } }]);
  await v.unmount();
});

test("a member without a model gets owner help and a way home, never provider settings", async () => {
  const v = await render({ personId: "member-1", bots: 0, providers: undefined, models: [] });
  await v.press("Button", (p) => p.title === "Make my own");
  assert.equal(v.find("ProviderStep"), undefined);
  assert.ok(v.find("T", (p) => String(p.children).startsWith("Ask the owner")));
  await v.press("Button", (p) => p.title === "Go to home");
  assert.equal(v.finished(), 1);
  assert.deepEqual(v.replaces, ["/"]);
  await v.unmount();
});

test("existing bots go home once, with the owner's repair note when no provider works", async () => {
  const v = await render(owner({ bots: 2, providers: [{ id: "codex", enabled: true, connected: false }], models: [] }));
  assert.deepEqual(v.replaces, ["/"]);
  assert.equal(v.toasts.length, 1);
  assert.match(v.toasts[0], /model provider/);
  await v.unmount();
});

test("Import carries the setup context", async () => {
  const v = await render(owner());
  await v.press("Button", (p) => p.title === "Import existing agents");
  assert.deepEqual(v.pushes, [{ pathname: "/bot/agents", params: { firstRun: "1" } }]);
  await v.unmount();
});

test("Done on access moves on only once the stage is kept", async () => {
  const v = await render(owner({ accessSaved: false }), "Access");
  const list = () => v.find("AccessList");
  await act(async () => (list().props.onDone as () => void)());
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  assert.equal(v.reviewed(), 1);
  assert.equal(list().props.done, false, "Done is offered again after a failed save");
  await v.unmount();
});

test("stage writes report failure and Try again keeps them; Done never advances unsaved", async () => {
  let fail = true;
  const kept: string[] = [];
  const state = phoneModule("../src/state/firstRun", {
    "zustand": require("zustand"),
    "expo-router": { router: { dismissTo() {} } },
    "./keep": { keep: async (_: string, v: string) => { if (fail) throw new Error("keychain"); kept.push(v); }, readKept: async () => null },
    "./store": { useApp: { getState: () => ({ pairing: { serverId: "mac" }, hostedDemo: null }) } },
    "@/features/firstRun/logic": logic,
  });
  await state.loadFirstRun(0);
  state.useFirstRun.setState({ stage: "access", host: "mac" });
  assert.equal(await state.accessReviewed(), false);
  assert.equal(state.useFirstRun.getState().stage, "access", "still on access after a failed save");
  assert.equal(state.useFirstRun.getState().unsaved, true);
  fail = false;
  assert.equal(await state.accessReviewed(), true);
  assert.equal(state.useFirstRun.getState().stage, "next");
  assert.equal(state.useFirstRun.getState().unsaved, false);
  assert.deepEqual(kept.map((v) => JSON.parse(v).stage), ["next"]);
  // A retry rewrites whatever is current.
  fail = true;
  state.useFirstRun.setState({ stage: "next", host: "mac" });
  assert.equal(await state.retrySave(), false);
  fail = false;
  assert.equal(await state.retrySave(), true);
  assert.deepEqual(kept.map((v) => JSON.parse(v).stage), ["next", "next"]);
});
