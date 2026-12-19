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
  /** Simulated keychain: false makes the next writes fail. */
  keychain?: boolean;
  sources?: string[];
  stage?: "access" | "next" | "new";
  /** Holds the next write until resolved, as a slow keychain would. */
  gate?: Promise<void>;
};

async function render(world: World, screen: "Next" | "Access" | "FirstRun" = "Next") {
  const pushes: unknown[] = [];
  const replaces: unknown[] = [];
  const toasts: string[] = [];
  const reloads: string[] = [];
  // Setup ending unanswered records skip (src/features/firstRun/LearningQuestion.tsx).
  const ended: string[] = [];
  const writes: Array<{ stage: string; ok: boolean }> = [];
  let rerender = () => {};
  // The real first-run store, over a keychain this test controls.
  const store = phoneModule("../src/state/firstRun", {
    "zustand": require("zustand"),
    "expo-router": { router: { dismissTo() {} } },
    "./keep": {
      keep: async (_: string, v: string) => {
        const gate = world.gate;
        world.gate = undefined;
        if (gate) await gate;
        const ok = world.keychain !== false;
        writes.push({ stage: JSON.parse(v).stage, ok });
        if (!ok) throw new Error("keychain");
      },
      readKept: async () => null,
    },
    "./store": { useApp: { getState: () => ({ pairing: { serverId: "mac" }, hostedDemo: null }) } },
    "@/features/firstRun/logic": logic,
  });
  await store.loadFirstRun(0);
  // "new": a fresh install whose first real connection runs the real afterConnection.
  if (world.stage === "new") await store.afterConnection("/");
  else store.useFirstRun.setState({ stage: world.stage ?? "next", host: "mac", loaded: true, unsaved: false });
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
    "@/state/firstRun": store,
    "@/state/hooks": {
      useBots: () => { useWorld(); return Array.from({ length: world.bots }, (_, i) => ({ id: "b" + i })); },
      useProvidersFor: () => { useWorld(); return { value: world.providers, error: undefined, loading: false, reload: async () => void reloads.push("providers") }; },
      useModelsFor: () => { useWorld(); return { value: world.models, error: world.modelsError, loading: false, reload: async () => void reloads.push("models") }; },
    },
    "@/state/prefs": { startPath: () => "/", usePrefs: { getState: () => ({}) } },
    "@/state/store": { showToast: (t: string) => toasts.push(t), useApp: (pick: (s: unknown) => unknown) => pick({ link: "online", synced: true, pairing: { serverId: "mac", name: "Studio Mac" } }) },
    "@/state/link": { wake: () => {} },
    "@/ui": ui,
    "../../../link-host/starters.mjs": { STARTERS: [{ id: "helper", name: "Helper", summary: "Everyday", everyday: true, look: {} }] },
    "../../../../desktop/src/shared/guidedSetup": { afterAccess, chatReadiness, isChatModel },
    "../device/grant": { useAIAllowed: () => true, useEligibleSources: () => ({ sources: world.sources ?? ["calendar"], homeV2: false }) },
    "../home/useWorkAccess": { useWorkViewers: () => ({ status: "live", botHosts: [{ id: "mac", name: "Studio Mac", personId: world.personId }] }) },
    "./logic": logic,
    "./AccessList": { AccessList: (p: Record<string, unknown>) => el("AccessList", p) },
    "./ProviderStep": { ProviderStep: (p: Record<string, unknown>) => el("ProviderStep", p) },
    "./LearningQuestion": { LearningQuestion: (p: Record<string, unknown>) => el("LearningQuestion", p), endSetupUnanswered: async (host: string) => void ended.push(host) },
  });
  const view = await mount(el(screen === "Next" ? module.Next : screen === "Access" ? module.Access : module.default, { hostName: "Studio Mac" }));
  rerender = () => { for (const f of listeners) f(); };
  const change = (next: Partial<World>) => act(async () => { Object.assign(world, next); rerender(); });
  const find = (type: string, pred: (p: Record<string, unknown>) => boolean = () => true) => view.root.root.findAll((n) => (n.type as unknown) === type && pred(n.props))[0];
  const press = (type: string, pred: (p: Record<string, unknown>) => boolean) => act(async () => { await (find(type, pred).props.onPress as () => unknown)(); });
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
  return { ...view, pushes, replaces, toasts, reloads, writes, ended, store, change, find, press, settle };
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
  await v.settle();
  assert.deepEqual(v.writes, [{ stage: "done", ok: true }]);
  assert.deepEqual(v.replaces, ["/"]);
  await v.unmount();
});

test("existing bots go home once, with the owner's repair note when no provider works", async () => {
  const v = await render(owner({ bots: 2, providers: [{ id: "codex", enabled: true, connected: false }], models: [] }));
  await v.settle();
  assert.deepEqual(v.replaces, ["/"]);
  assert.deepEqual(v.ended, [], "the learning question was never shown, so nothing is recorded as skipped");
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

test("stage writes report failure and Done never advances unsaved", async () => {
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
  // Nothing failed: Try again has nothing to replay and writes nothing.
  assert.equal(await state.retrySave(), false);
  assert.deepEqual(kept.map((v) => JSON.parse(v).stage), ["next"]);
});

test("Try again on a failed finish saves done (not next) and goes home once", async () => {
  const v = await render(owner({ bots: 1, keychain: false }), "FirstRun");
  await v.settle();
  assert.deepEqual(v.writes, [{ stage: "done", ok: false }]);
  assert.deepEqual(v.replaces, [], "no navigation while unsaved");
  assert.equal(v.store.useFirstRun.getState().stage, "next");
  const retry = () => v.find("Button", (p) => p.title === "Try again");
  assert.ok(retry(), "Try again is shown");
  await v.change({ keychain: true });
  await v.press("Button", (p) => p.title === "Try again");
  await v.settle();
  assert.deepEqual(v.writes, [{ stage: "done", ok: false }, { stage: "done", ok: true }]);
  assert.equal(v.store.useFirstRun.getState().stage, "done");
  assert.equal(v.store.useFirstRun.getState().unsaved, false);
  assert.deepEqual(v.replaces, ["/"], "home once, with no competing replace");
  await v.unmount();
});

test("Done on access with a failed save stays, then Try again saves next once", async () => {
  const v = await render(owner({ keychain: false, stage: "access" }), "FirstRun");
  await act(async () => (v.find("AccessList").props.onDone as () => void)());
  await v.settle();
  assert.deepEqual(v.writes, [{ stage: "next", ok: false }]);
  assert.equal(v.store.useFirstRun.getState().stage, "access");
  assert.equal(v.find("AccessList").props.done, false, "Done offered again");
  await v.change({ keychain: true });
  await v.press("Button", (p) => p.title === "Try again");
  await v.settle();
  assert.deepEqual(v.writes.map((w) => w.stage), ["next", "next"], "retries next, never access");
  assert.equal(v.store.useFirstRun.getState().stage, "next");
  assert.equal(v.find("AccessList"), undefined, "moved on to the bot step");
  await v.unmount();
});

test("no eligible sources: one write on failure, Try again advances once", async () => {
  const v = await render(owner({ keychain: false, stage: "access", sources: [] }), "FirstRun");
  await v.settle();
  await v.change({});
  await v.settle();
  assert.deepEqual(v.writes, [{ stage: "next", ok: false }], "no repeat writes");
  await v.change({ keychain: true });
  await v.press("Button", (p) => p.title === "Try again");
  await v.settle();
  assert.deepEqual(v.writes.map((w) => w.stage), ["next", "next"]);
  assert.equal(v.store.useFirstRun.getState().stage, "next");
  await v.unmount();
});

test("a member's Check again re-evaluates the kept pick and opens New bot once", async () => {
  const v = await render({ personId: "member-1", bots: 0, providers: undefined, models: [] });
  await v.press("Row", starter);
  assert.ok(v.find("T", (p) => String(p.children).startsWith("Ask the owner")));
  // A failed check: still help, with the error, and no owner controls.
  await v.change({ modelsError: "offline" });
  assert.ok(v.find("T", (p) => String(p.children).startsWith("Botkins couldn't check")));
  assert.equal(v.find("ProviderStep"), undefined);
  // The recheck finds a chat model on the same computer.
  await v.change({ modelsError: undefined });
  await v.press("Button", (p) => p.title === "Check again");
  assert.deepEqual(v.reloads, ["models"]);
  await v.change({ models: [{ id: "gpt", provider: "codex", available: true }] });
  assert.deepEqual(v.pushes, [{ pathname: "/bot/new", params: { starter: "helper", firstRun: "1" } }]);
  await v.change({});
  assert.equal(v.pushes.length, 1, "once");
  await v.unmount();
});

test("a failed first-connection write is superseded by a successful Done: next stays, no replay of access", async () => {
  const v = await render(owner({ keychain: false, stage: "new", models: [] }), "FirstRun");
  await v.settle();
  assert.deepEqual(v.writes, [{ stage: "access", ok: false }]);
  assert.equal(v.store.useFirstRun.getState().stage, "access", "setup still opens");
  assert.ok(v.find("Button", (p) => p.title === "Try again"));
  // Storage is back; the person taps Done, not Try again.
  await v.change({ keychain: true });
  await act(async () => (v.find("AccessList").props.onDone as () => void)());
  await v.settle();
  assert.deepEqual(v.writes, [{ stage: "access", ok: false }, { stage: "next", ok: true }]);
  assert.equal(v.store.useFirstRun.getState().stage, "next");
  assert.equal(v.store.useFirstRun.getState().unsaved, false);
  assert.equal(v.find("Button", (p) => p.title === "Try again"), undefined, "Try again is gone");
  assert.ok(v.find("Row", starter), "the starters show");
  // A stale retry can't write access or move back.
  assert.equal(await v.store.retrySave(), false);
  await v.settle();
  assert.deepEqual(v.writes.map((w) => w.stage), ["access", "next"]);
  assert.equal(v.store.useFirstRun.getState().stage, "next");
  assert.equal(v.find("AccessList"), undefined);
  await v.unmount();
});

test("Try again pressed while a newer Done is saving never replays access", async () => {
  const v = await render(owner({ keychain: false, stage: "new", models: [] }), "FirstRun");
  await v.settle();
  assert.deepEqual(v.writes, [{ stage: "access", ok: false }]);
  // Storage is back but slow: Done's write waits.
  let release!: () => void;
  await v.change({ keychain: true, gate: new Promise<void>((r) => { release = r; }) });
  await act(async () => void (v.find("AccessList").props.onDone as () => void)());
  // While saving, the obsolete Try again is gone and a stray retry does nothing.
  assert.equal(v.find("Button", (p) => p.title === "Try again"), undefined, "no stale Try again while Done saves");
  assert.equal(await v.store.retrySave(), false);
  await act(async () => release());
  await v.settle();
  assert.deepEqual(v.writes, [{ stage: "access", ok: false }, { stage: "next", ok: true }], "no stale access write");
  assert.equal(v.store.useFirstRun.getState().stage, "next");
  assert.equal(v.store.useFirstRun.getState().unsaved, false);
  assert.equal(v.find("AccessList"), undefined, "no stuck Done");
  assert.ok(v.find("Row", starter));
  await v.unmount();
});

test("a slow Done that fails can be retried as next, once", async () => {
  const v = await render(owner({ keychain: false, stage: "new", models: [] }), "FirstRun");
  await v.settle();
  let release!: () => void;
  await v.change({ gate: new Promise<void>((r) => { release = r; }) });
  await act(async () => void (v.find("AccessList").props.onDone as () => void)());
  assert.equal(await v.store.retrySave(), false, "nothing to retry while Done saves");
  await act(async () => release());
  await v.settle();
  assert.deepEqual(v.writes.map((w) => [w.stage, w.ok]), [["access", false], ["next", false]]);
  assert.equal(v.find("AccessList").props.done, false, "Done offered again");
  await v.change({ keychain: true });
  await v.press("Button", (p) => p.title === "Try again");
  await v.settle();
  assert.deepEqual(v.writes.map((w) => w.stage), ["access", "next", "next"]);
  assert.equal(v.store.useFirstRun.getState().stage, "next");
  assert.ok(v.find("Row", starter));
  await v.unmount();
});

test("the first-bot step asks the learning question once, on the computer the phone reaches, and Not now on setup records skip", async () => {
  const v = await render(owner());
  const question = v.find("LearningQuestion");
  assert.equal(question?.props.host, "mac", "asked on the computer the first bot is made on");
  await v.press("Button", (p) => p.title === "Not now" && p.variant === "ghost");
  await v.settle();
  assert.deepEqual(v.ended, ["mac"], "only that computer's question may be skipped");
  assert.deepEqual(v.replaces, ["/"]);
  await v.unmount();
});
