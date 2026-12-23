// The unified view on the phone: a model picker for a bot, chat, routine or task lists the models of the
// computer it runs on, not those of the computer Settings applies to (src/state/hostModels.ts, the
// shared src/state/hostLists.ts, useModelsFor in src/state/hooks.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { act, createElement as el } from "react";
import type { Bot, ModelChoice, ModelInfo, ProviderStatus } from "../src/link/types";
import { createHostLists, hostListsWatch } from "../src/state/hostLists";
import { hostListErrorMessage, resolveListHostMeta } from "../src/state/hostListError";
import { buildUnifiedHostsStatus, itemListHost, scopePartsForHost } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("a bot on computer B lists B's models while Settings applies to computer A", () => {
  const scoped = scopePartsForHost({ bots: [{ id: "b1", name: "Pip" }], chats: [{ id: "c1", botId: "b1" }] }, "host-b", "Studio", "host-a");
  const bot = (scoped.bots as Array<{ hostId?: string }>)[0];
  const chat = (scoped.chats as Array<{ hostId?: string }>)[0];
  const view = { unified: true, settingsHost: "host-a", primaryHostId: "host-a" };
  assert.equal(itemListHost(view, bot.hostId), "host-b");
  assert.equal(itemListHost(view, chat.hostId), "host-b");
  // A bot of the Settings computer reads the Settings list, as before.
  assert.equal(itemListHost(view, "host-a"), null);
  // With Settings on B, B's bots read the Settings list and A's read A's.
  assert.equal(itemListHost({ ...view, settingsHost: "host-b" }, "host-b"), null);
  assert.equal(itemListHost({ ...view, settingsHost: "host-b" }, "host-a"), "host-a");
  // No Settings choice: the primary computer is the Settings one.
  assert.equal(itemListHost({ ...view, settingsHost: null }, "host-a"), null);
  // One computer: one list.
  assert.equal(itemListHost({ unified: false, settingsHost: null, primaryHostId: "host-a" }, "host-b"), null);
});

test("each computer's models are kept apart, and a list loading shows none rather than another's", async () => {
  const lists: Record<string, ModelInfo[]> = {
    "host-a": [{ id: "a-model", name: "A model", provider: "copilot" } as ModelInfo],
    "host-b": [{ id: "b-model", name: "B model", provider: "claude" } as ModelInfo],
  };
  const asked: string[] = [];
  let release: (() => void) | undefined;
  const store = createHostLists<ModelInfo[]>((hostId) => {
    asked.push(hostId ?? "");
    const answer = structuredClone(lists[hostId ?? ""]);
    if (hostId === "host-b" && !release) return new Promise((resolve) => (release = () => resolve(answer)));
    return Promise.resolve(answer);
  });
  store.subscribe("host-a")(() => {});
  store.subscribe("host-b")(() => {});
  await store.reload("host-a");
  // B is still loading: the picker has no list for it (its loading grid), never A's.
  assert.equal(store.get("host-b").value, undefined);
  assert.equal(store.get("host-b").loading, true);
  release!();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(store.get("host-a").value?.map((m) => m.id), ["a-model"]);
  assert.deepEqual(store.get("host-b").value?.map((m) => m.id), ["b-model"]);
  assert.ok(asked.includes("host-b"));
  // Forgetting all (another computer paired) leaves nothing to show.
  store.resetAll();
  assert.equal(store.get("host-a").value, undefined);
});

test("a computer's models are asked again when its providers change or it reconnects", () => {
  const pairing = (serverId: string) => ({ serverId, name: serverId }) as never;
  const status = (b: number, link = "online") =>
    buildUnifiedHostsStatus(
      [pairing("host-a"), pairing("host-b")],
      "host-a",
      [],
      new Map([
        ["host-a", { link: "online" as const, parts: { revs: { wiki: 0, providers: 1 } } }],
        ["host-b", { link: link as "online", parts: { revs: { wiki: 0, providers: b } } }],
      ]),
    );
  assert.equal(status(3)[1].providersRevision, 3);
  const watch = hostListsWatch();
  const look = (rows: ReturnType<typeof status>) => watch({ remote: { unified: true, settingsHost: "host-a", unifiedHosts: rows } });
  look(status(3));
  assert.deepEqual(look(status(3)), []);
  assert.deepEqual(look(status(4)), [{ kind: "reload", key: "host-b" }]);
  look(status(4, "offline"));
  assert.deepEqual(look(status(4)), [{ kind: "reload", key: "host-b" }]);
});

test("every picker for a bot, chat, routine or task reads its own computer's models", () => {
  const picker = source("../src/features/models/ModelPicker.tsx");
  assert.match(picker, /useModelsFor\(itemHost, scope === "computerUse"\)/);
  assert.match(picker, /useProvidersFor\(itemHost\)/);
  assert.match(picker, /useProviderUsage\(listHost \?\? undefined\)/);
  assert.match(picker, /ITEM_SCOPES[^\n]*\["chat", "bot", "botBackup", "routine", "message"\]/);
  assert.match(source("../src/features/chat/ChatScreen.tsx"), /useModelsFor\(chat\?\.hostId\)/);
  assert.match(source("../src/features/work/RoutineEditor.tsx"), /useModelsFor\(bot\?\.hostId\)/);
  assert.match(source("../src/features/bots/BotEdit.tsx"), /useModelsFor\(bot\.hostId\)/);
  assert.match(source("../src/features/chat/ContextSheet.tsx"), /useModelsFor\(chat\?\.hostId\)/);
});

test("a bot's own backup model is saved on the bot's computer, like its model", async () => {
  const { routeMobileCall } = await import("../src/state/unified");
  const ctx = { primaryId: "host-a", settingsHostId: "host-a", poolIds: ["host-a", "host-b"] };
  const value = { provider: "copilot", model: "gpt-6-sol" };
  for (const scope of ["bot", "botBackup", "chat"]) {
    const route = routeMobileCall("setModel", [scope, "rh~host-b~b1", value], ctx) as { hostId?: string };
    assert.equal(route.hostId, "host-b", scope);
  }
  // A host-wide backup model is still the Settings computer's.
  assert.equal((routeMobileCall("setModel", ["backup", null, value], ctx) as { hostId?: string }).hostId, "host-a");
});

test("hostListErrorMessage formats disconnected and non-connection errors with the computer's name", () => {
  assert.deepEqual(hostListErrorMessage("That computer is not connected.", "Studio", true), { title: "Studio isn't connected" });
  assert.deepEqual(hostListErrorMessage("not connected", "Studio", false), { title: "Studio isn't connected" });
  assert.deepEqual(hostListErrorMessage("Your computer can't be reached right now.", "Mac Mini", false), { title: "Mac Mini isn't connected" });
  assert.deepEqual(hostListErrorMessage("not connected", undefined, false), { title: "That computer isn't connected" });
  assert.deepEqual(hostListErrorMessage("Provider crashed", "Studio", false), { title: "Couldn't load models from Studio", text: "Provider crashed" });
  assert.deepEqual(hostListErrorMessage("Provider crashed", "Studio", false, "providers"), { title: "Couldn't load providers from Studio", text: "Provider crashed" });

  const meta = resolveListHostMeta(
    {
      unified: true,
      unifiedHosts: [
        { id: "host-a", name: "MacBook", state: "online", included: true },
        { id: "host-b", name: "Studio", state: "offline", included: true },
        { id: "host-c", name: "Server", state: "offline", included: false },
      ],
      pairings: [{ serverId: "host-a", name: "MacBook" }, { serverId: "host-b", name: "Studio" }, { serverId: "host-c", name: "Server" }],
      pairing: { serverId: "host-a", name: "MacBook" },
      settingsHostId: "host-a",
    },
    "host-b",
  );
  assert.deepEqual(meta, { name: "Studio", disconnected: true });
  assert.deepEqual(
    resolveListHostMeta(
      {
        unified: true,
        unifiedHosts: [{ id: "host-c", name: "Server", state: "offline", included: false }],
        pairings: [],
        pairing: null,
        settingsHostId: "host-a",
      },
      "host-c",
    ),
    { name: "Server", disconnected: true },
  );
});

const stub = (name: string) => ({ children, ...props }: Record<string, unknown>) => el(name, props, children as never);

function createHooksHarness(callHost: (hostId: string, method: string, ...args: unknown[]) => Promise<unknown>) {
  const { create } = require("zustand") as typeof import("zustand");
  const useApp = create<Record<string, any>>(() => ({
    unified: true,
    pairing: { serverId: "host-a", name: "MacBook" },
    pairings: [{ serverId: "host-a", name: "MacBook" }, { serverId: "host-b", name: "Studio" }],
    unifiedHosts: [
      { id: "host-a", name: "MacBook", state: "online", included: true, primary: true, bots: 1, providersRevision: 1 },
      { id: "host-b", name: "Studio", state: "offline", included: true, primary: false, bots: 1, providersRevision: 1 },
    ],
    settingsHostId: "host-a",
    link: "online",
    parts: {
      bots: [
        { id: "b1", name: "Pip", role: "", instructions: "", hostId: "host-a", hostName: "MacBook" },
        { id: "rh~host-b~b2", name: "Scout", role: "", instructions: "", hostId: "host-b", hostName: "Studio" },
      ] as Bot[],
      chats: [],
      settings: {},
      revs: { wiki: 0, providers: 1 },
      meta: { capabilities: [], you: { kind: "owner" } },
    },
    models: [{ id: "a-model", name: "A model", provider: "copilot", providerName: "Copilot", efforts: [], available: true }] as ModelInfo[],
    modelsHostId: "host-a",
    providers: [{ id: "copilot", name: "Copilot", enabled: true, installed: true, connected: true, default: true }] as ProviderStatus[],
    providersHostId: "host-a",
  }));
  const resets = new Set<() => void>();
  const hooks = phoneModule("../src/state/hooks.ts", {
    "@/ui/useOnShow": { useOnShow: () => true },
    "./useAppActive": { useAppActive: (v: boolean) => v },
    "./sessionActivity": { activityLabel: () => "", botActivity: () => "idle", chatActivity: () => "idle" },
    "@/ui/avatarEngine": { isWorkingState: () => false, STATE_META: {} },
    "../../link-host/avatar-activity.mjs": { IDLE_SLEEP_MS: 900_000 },
    "./byId": { byId: (list: Array<{ id: string }> | undefined, id: string | undefined) => list?.find((x) => x.id === id) },
    "./link": {
      api: {
        models: () => callHost("host-a", "models"),
        providers: () => callHost("host-a", "providers"),
        skills: () => Promise.resolve({ skills: [] }),
        setModel: () => Promise.resolve(),
      },
      callHost,
      watchChat: () => () => {},
    },
    "./store": { useApp, onComputerChange: (fn: () => void) => void resets.add(fn) },
    "./team": { can: () => true },
    "./unified": require("../src/state/unified"),
    "./hostLists": require("../src/state/hostLists"),
    "./hostListError": require("../src/state/hostListError"),
    "./bootCacheLogic": { isReady: () => true },
  }) as typeof import("../src/state/hooks");
  return { useApp, hooks, resetComputer: () => resets.forEach((fn) => fn()) };
}

function loadModelPicker(hooks: typeof import("../src/state/hooks"), params: { scope?: string; id?: string }, overrides: Record<string, unknown> = {}) {
  const ui = {
    Badge: stub("Badge"),
    EmptyState: stub("EmptyState"),
    Group: stub("Group"),
    haptic: { select: () => {} },
    HoldMenu: ({ children, ...props }: React.PropsWithChildren) => el("HoldMenu", props, children),
    IconButton: stub("IconButton"),
    Label: stub("Label"),
    Loading: stub("Loading"),
    ProviderIcon: stub("ProviderIcon"),
    radius: { md: 10 },
    Row: stub("Row"),
    Segmented: stub("Segmented"),
    Sheet: ({ children, footer, ...props }: React.PropsWithChildren<{ footer?: React.ReactNode }>) => el("Sheet", props, children, footer),
    space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 },
    T: stub("T"),
    Tap: stub("Tap"),
    useTheme: () => ({ colors: { accentText: "#000", faint: "#999", muted: "#666", sunken: "#eee", accent: "#000", ink: "#111" }, dark: false, type: { callout: {} } }),
  };
  return phoneModule("../src/features/models/ModelPicker.tsx", {
    "expo-router": { router: { push: () => {}, back: () => {}, dismissTo: () => {} }, useLocalSearchParams: () => params },
    "lucide-react-native": new Proxy({}, { get: (_t, name: string) => stub(name) }),
    "react-native": { TextInput: stub("TextInput"), View: stub("View"), ScrollView: stub("ScrollView") },
    "@/data/botLook": { lookOf: () => ({ head: "mallow", palette: "original" }), colorOf: () => "#ffc4d7" },
    "@/features/face/tokens": { FACE_TOUCH: 44, useFaceRoles: () => ({ base: "#eeeeee", surface: "#ffffff", ink: "#111111", muted: "#666666" }), useFaceType: () => ({}) },
    "@/state/store": { useApp: (pick: (state: object) => unknown) => pick({ running: {} }) },
    "./ModelMark": { ModelMark: stub("ModelMark") },
    "./ModelSheet": { ModelSheet: ({ children, card, filters, search, ...props }: React.PropsWithChildren<Record<"card" | "filters" | "search", React.ReactNode>>) => el("ModelSheet", props, card, filters, children, search) },
    "@/state/hooks": hooks,
    "./ModelPickerHost": { usePickerHost: (id: string) => ({ id, live: true, unified: true, access: { member: false, manage: true, capabilities: [] } }) },
    "@/state/hostListError": require("../src/state/hostListError"),
    "@/state/link": { callHost: async () => assert.fail("Unexpected model write"), attempt: (p: Promise<unknown>) => p },
    "@/state/prefs": { setPrefs: () => {}, usePrefs: Object.assign((sel: (p: object) => unknown) => sel({}), { getState: () => ({}) }) },
    "@/state/models": require("../src/state/models"),
    "@/features/projects/projectChat": { heldMessageModel: () => null },
    "@/features/work/routineModel": { heldRoutineModel: () => null },
    "@/state/providerUsage": { useProviderUsage: () => ({ of: () => undefined }) },
    "@/ui": ui,
    "./facts": { contextFact: () => undefined },
    "./modelRouter": { isRouterChoice: () => false, LEVEL_TEXT: {} },
    "./thinking": require("../src/features/models/thinking"),
    "./ThinkingSlider": { ThinkingSlider: stub("ThinkingSlider") },
    "./limits": { limitLine: () => undefined, limitTone: () => "ok", primaryLimit: () => undefined },
    "./pages": require("../src/features/models/pages"),
    "./shared": phoneModule("../src/features/models/shared.ts", { "@/state/hooks": hooks }),
    ...overrides,
  }).default as React.ComponentType;
}

test("useHostList / useModelsFor / useProvidersFor return stable { value, error } snapshots and never fall back to host A", async (t) => {
  let bOnline = false;
  const calls: Array<[string, string]> = [];
  const bModels: ModelInfo[] = [{ id: "b-model", name: "B model", provider: "claude", providerName: "Claude", efforts: [], available: true }];
  const bProviders: ProviderStatus[] = [{ id: "claude", name: "Claude", enabled: true, installed: true, connected: true, default: true }];
  const { hooks } = createHooksHarness(async (hostId, method) => {
    calls.push([hostId, method]);
    if (hostId === "host-b" && !bOnline) throw new Error("That computer is not connected.");
    if (method === "models") return bModels;
    if (method === "providers") return bProviders;
    return [];
  });

  const snapshots: Array<{ models: ReturnType<typeof hooks.useModelsFor>; providers: ReturnType<typeof hooks.useProvidersFor> }> = [];
  function Probe({ tick }: { tick: number }) {
    void tick;
    const models = hooks.useModelsFor("host-b");
    const providers = hooks.useProvidersFor("host-b");
    snapshots.push({ models, providers });
    return el("Probe");
  }

  const mounted = await mount(el(Probe, { tick: 0 }));
  t.after(mounted.unmount);
  // Let the initial rejected promises settle.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

  const failed = snapshots.at(-1)!;
  assert.equal(failed.models.value, undefined, "failed host never falls back to host A's models");
  assert.equal(failed.models.error, "That computer is not connected.");
  assert.equal(failed.models.loading, false);
  assert.equal(failed.providers.value, undefined, "failed host never falls back to host A's providers");
  assert.equal(failed.providers.error, "That computer is not connected.");
  assert.equal(failed.providers.loading, false);

  // Re-rendering without store changes keeps the exact same snapshot references (no useSyncExternalStore churn).
  await act(async () => {
    mounted.root.update(el(Probe, { tick: 1 }));
  });
  assert.equal(snapshots.at(-1)!.models, failed.models);
  assert.equal(snapshots.at(-1)!.providers, failed.providers);

  // Reloading after B comes back online clears the error and populates B's lists.
  bOnline = true;
  await act(async () => {
    await Promise.all([failed.models.reload(), failed.providers.reload()]);
  });
  const recovered = snapshots.at(-1)!;
  assert.deepEqual(recovered.models.value?.map((m) => m.id), ["b-model"]);
  assert.equal(recovered.models.error, undefined);
  assert.equal(recovered.models.loading, false);
  assert.deepEqual(recovered.providers.value?.map((p) => p.id), ["claude"]);
  assert.equal(recovered.providers.error, undefined);
  assert.ok(calls.filter(([h, m]) => h === "host-b" && m === "models").length >= 2);
  assert.ok(calls.filter(([h, m]) => h === "host-b" && m === "providers").length >= 2);
});

test("ModelPicker shows '<computer> isn't connected' with Retry on failed host list, and Retry reloads B's models and providers", async (t) => {
  let mode: "offline" | "pending" | "online" = "offline";
  const calls: Array<[string, string]> = [];
  const pendingResolvers: Array<() => void> = [];
  const bModels: ModelInfo[] = [{ id: "b-model", name: "B model", provider: "claude", providerName: "Claude", efforts: [], available: true }];
  const bProviders: ProviderStatus[] = [{ id: "claude", name: "Claude", enabled: true, installed: true, connected: true, default: true }];

  const { hooks } = createHooksHarness((hostId, method) => {
    calls.push([hostId, method]);
    if (hostId !== "host-b") return Promise.reject(new Error("Unexpected call to " + hostId));
    if (mode === "offline") return Promise.reject(new Error("That computer is not connected."));
    const answer = method === "models" ? bModels : bProviders;
    if (mode === "pending") {
      return new Promise((resolve) => {
        pendingResolvers.push(() => resolve(answer));
      });
    }
    return Promise.resolve(answer);
  });

  const ModelPicker = loadModelPicker(hooks, { scope: "bot", id: "rh~host-b~b2" });
  const view = await mount(el(ModelPicker));
  t.after(view.unmount);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

  // Exits loading state and shows the error with Retry; never shows host A's models.
  assert.equal(view.root.root.findAll((n) => (n.type as unknown) === "Loading").length, 0, "loading state is exited");
  const empties = view.root.root.findAll((n) => (n.type as unknown) === "EmptyState");
  assert.equal(empties.length, 1);
  assert.equal(empties[0].props.title, "Studio isn't connected");
  assert.equal(empties[0].props.action, "Retry");
  assert.equal(JSON.stringify(view.root.toJSON()).includes("A model"), false, "never falls back to host A's models");
  assert.equal(view.root.root.findByType("ModelSheet" as never).props.disabled, true);

  // Tapping Retry while B is still offline retries both lists and returns to the error state (not stuck loading).
  const beforeCalls = calls.length;
  await act(async () => {
    empties[0].props.onAction();
    await new Promise((r) => setTimeout(r, 0));
  });
  assert.deepEqual(calls.slice(beforeCalls), [["host-b", "models"], ["host-b", "providers"]]);
  assert.equal(view.root.root.findAll((n) => (n.type as unknown) === "Loading").length, 0);
  assert.equal(view.root.root.findAll((n) => (n.type as unknown) === "EmptyState")[0]?.props.title, "Studio isn't connected");

  // Bring B back online (deferred) and tap Retry: shows Loading while in flight, then renders B's models once resolved.
  mode = "pending";
  const retryCallsStart = calls.length;
  await act(async () => {
    view.root.root.findAll((n) => (n.type as unknown) === "EmptyState")[0]!.props.onAction();
  });
  assert.deepEqual(calls.slice(retryCallsStart), [["host-b", "models"], ["host-b", "providers"]]);
  assert.equal(view.root.root.findAll((n) => (n.type as unknown) === "Loading").length, 1, "shows loading while Retry is in flight");
  assert.equal(view.root.root.findAll((n) => (n.type as unknown) === "EmptyState").length, 0);

  await act(async () => {
    while (pendingResolvers.length) pendingResolvers.shift()!();
    await new Promise((r) => setTimeout(r, 0));
  });
  assert.equal(view.root.root.findAll((n) => (n.type as unknown) === "Loading").length, 0);
  assert.equal(view.root.root.findAll((n) => (n.type as unknown) === "EmptyState").length, 0);
  const rendered = JSON.stringify(view.root.toJSON());
  assert.ok(rendered.includes("B model"), "renders host B's models after Retry succeeds");
  assert.equal(rendered.includes("A model"), false, "never renders host A's models");
});

/** The sheet of one target on another computer, with every write recorded. */
async function sheetOn(t: { after: (run: () => unknown) => void }, scope: string, { chat = {}, bot = {}, member, running = {}, can = ["manage"] }: { chat?: object; bot?: object; member?: string; running?: object; can?: string[] } = {}) {
  const models = [
    { id: "standard", name: "Standard", provider: "claude", available: true, efforts: ["low", "high"], defaultEffort: "low", fastModes: { fast: "Fast" } },
    { id: "narrow", name: "Narrow", provider: "claude", available: true, efforts: ["low", "medium"], defaultEffort: "low" },
    { id: "other", name: "Other", provider: "claude", available: true, efforts: [] },
  ];
  const { useApp, hooks } = createHooksHarness(async (_, method) => method === "models" ? models : []);
  const writes: unknown[][] = [];
  const id = scope === "chat" ? "rh~host-b~c2" : scope === "bot" ? "rh~host-b~b2" : undefined;
  const row = { id: "rh~host-b~c2", botId: "rh~host-b~b2", hostId: "host-b", createdBy: "sam", ...chat };
  const show = (next: object) => useApp.setState({ parts: { ...useApp.getState().parts, chats: [{ ...row, ...next }], bots: [{ id: "rh~host-b~b2", name: "Gordie", hostId: "host-b", ...bot }] } });
  show({});
  const settings = { model: { model: "standard", provider: "claude", reasoningEffort: "high" } };
  const access = { member: !!member, memberId: member, manage: can.includes("manage"), chat: true, routine: true, capabilities: ["fast-mode-v1"] };
  const Picker = loadModelPicker(hooks, { scope, id }, {
    "./ModelPickerHost": { usePickerHost: () => ({ id: "host-b", live: true, unified: true, settings, access }) },
    "@/state/store": { useApp: (pick: (state: object) => unknown) => pick({ running }) },
    "@/state/link": { callHost: async (...args: unknown[]) => { writes.push(args); }, attempt: (p: Promise<unknown>) => p },
  });
  const { root, unmount } = await mount(el(Picker));
  t.after(unmount);
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  return {
    root, writes, show,
    tap: (label: string | RegExp) => act(async () => root.root.findAll((n) => (n.type as unknown) === "Tap" && (typeof label === "string" ? n.props.accessibilityLabel === label : label.test(n.props.accessibilityLabel ?? "")))[0]!.props.onPress()),
    sheet: () => root.root.findByType("ModelSheet" as never).props,
    reasoning: () => root.root.findByType("ThinkingSlider" as never).props,
    text: () => JSON.stringify(root.toJSON()),
  };
}

test("each sheet names its one target and writes only there", async (t) => {
  for (const [scope, title, apply, id] of [["chat", "This chat", "Apply to this chat", "c2"], ["bot", "Gordie\u2019s default", "Apply to Gordie", "b2"], ["global", "Global default", "Apply everywhere", null]] as const) {
    const view = await sheetOn(t, scope);
    assert.deepEqual([view.sheet().title, view.sheet().apply, view.sheet().disabled], [title, apply, true]);
    await view.tap("Other");
    assert.equal(view.writes.length, 0, "nothing is saved before Apply");
    await act(async () => view.sheet().onApply());
    assert.deepEqual(view.writes, [["host-b", "setModel", scope, id, { model: "other", provider: "claude" }]]);
  }
});

test("an inherited value says where it comes from, and clearing a choice removes it", async (t) => {
  const view = await sheetOn(t, "chat");
  assert.match(view.text(), /Global default/);
  assert.equal(view.text().includes("Use global default"), false, "nothing to reset yet");
  assert.equal(view.reasoning().value, "high");
  // Moving a level and back is no change; a different one is this chat's own.
  await act(async () => view.reasoning().onChange("low"));
  assert.equal(view.sheet().disabled, false);
  await act(async () => view.reasoning().onChange("high"));
  assert.equal(view.sheet().disabled, true);

  const own = await sheetOn(t, "chat", { chat: { model: { model: "other", provider: "claude" }, fastMode: "off" }, bot: { model: { model: "narrow", provider: "claude" } } });
  assert.match(own.text(), /Set for this chat/);
  await own.tap(/^Use bot default, Narrow/);
  assert.match(own.text(), /Gordie\u2019s default|Model default/);
  await act(async () => own.sheet().onApply());
  assert.deepEqual(own.writes, [["host-b", "setModel", "chat", "c2", null]], "null, never a copy of the bot's model");
});

test("a level the picked model lacks is explained and must be chosen again before Apply", async (t) => {
  const view = await sheetOn(t, "chat");
  await view.tap("Narrow");
  assert.match(view.text(), /Narrow has no High reasoning\. Choose Low or Medium\./);
  assert.deepEqual(view.reasoning().levels, ["low", "medium"]);
  assert.equal(view.sheet().disabled, true);
  await act(async () => view.reasoning().onChange("medium"));
  assert.doesNotMatch(view.text(), /has no High/);
  await act(async () => view.sheet().onApply());
  assert.deepEqual(view.writes[0]!.at(-1), { model: "narrow", provider: "claude", reasoningEffort: "medium" });
});

test("a reply under way is said to keep its model, and a channel speaks of its Lead", async (t) => {
  const view = await sheetOn(t, "chat", { chat: { topicChannel: { purpose: "" } }, bot: { model: { model: "narrow", provider: "claude" } }, running: { "rh~host-b~c2": { status: "Working" } } });
  assert.match(view.text(), /starts with your next message/);
  assert.equal(view.sheet().apply, "Apply to this channel");
  assert.match(view.text(), /Model default|Gordie.s default/);
  const own = await sheetOn(t, "chat", { chat: { topicChannel: { purpose: "" }, model: { model: "other", provider: "claude" } }, bot: { model: { model: "narrow", provider: "claude", reasoningEffort: "medium" } } });
  assert.match(own.text(), /Use Lead.s default/);
  await own.tap(/^Use Lead.s default/);
  assert.match(own.text(), /Gordie.s default/, "the card says whose level it is");
});

test("someone who may not change the model gets no sheet", async (t) => {
  for (const options of [{ member: "elsewhere" }, { member: "sam", can: [] }]) {
    const view = await sheetOn(t, "chat", options);
    assert.equal(view.root.root.findByType("EmptyState" as never).props.title, "You can't change this model");
    assert.equal(view.root.root.findAllByType("ModelSheet" as never).length, 0);
  }
});

test("a routine draft is discarded on dismissal and Apply hands it back only to its own editor", async () => {
  const routine = await import("../src/features/work/routineModel");
  const model = { id: "new", name: "New model", provider: "claude", efforts: [], available: true };
  const { hooks } = createHooksHarness(async (_, method) => method === "models" ? [model] : []);
  const drafts: unknown[] = [];
  const Picker = loadModelPicker(hooks, { scope: "routine", id: "rh~host-b~b2" }, {
    "@/features/work/routineModel": routine,
    "./ModelPickerHost": { usePickerHost: () => ({ id: "host-b", live: true, access: { routine: true, capabilities: ["routine-models-v1"] } }) },
  });
  for (const apply of [false, true]) {
    routine.holdRoutineModel(null, (choice) => drafts.push(choice));
    const { root, unmount } = await mount(el(Picker));
    await act(async () => root.root.findByProps({ accessibilityLabel: "New model" }).props.onPress());
    assert.equal(drafts.length, 0);
    assert.equal(root.root.findAllByProps({ accessibilityLabel: "Global default" }).length, 0);
    if (apply) await act(async () => root.root.findByType("ModelSheet" as never).props.onApply());
    await unmount();
    assert.equal(routine.heldRoutineModel(), null);
  }
  assert.deepEqual(drafts, [{ model: "new", provider: "claude" }]);
});

test("ModelInfo shows '<computer> isn't connected' with Retry when its host list fails", async (t) => {
  let online = false;
  const bModels: ModelInfo[] = [{ id: "b-model", name: "B model", provider: "claude", providerName: "Claude", efforts: [], available: true }];
  const bProviders: ProviderStatus[] = [{ id: "claude", name: "Claude", enabled: true, installed: true, connected: true, default: true }];
  const { hooks } = createHooksHarness(async (hostId, method) => {
    if (hostId === "host-b" && !online) throw new Error("That computer is not connected.");
    return method === "models" ? bModels : bProviders;
  });
  const ui = {
    EmptyState: stub("EmptyState"),
    Group: stub("Group"),
    Label: stub("Label"),
    Loading: stub("Loading"),
    ProviderIcon: stub("ProviderIcon"),
    Row: stub("Row"),
    Sheet: stub("Sheet"),
    space: { xs: 4, sm: 8, md: 12, lg: 16 },
    T: stub("T"),
  };
  const ModelInfo = phoneModule("../src/features/models/ModelInfo.tsx", {
    "expo-router": { router: { back: () => {} }, useLocalSearchParams: () => ({ model: "b-model", provider: "claude", hostId: "host-b" }) },
    "lucide-react-native": { CircleHelp: stub("CircleHelp") },
    "react-native": { View: stub("View") },
    "@/state/hooks": hooks,
    "@/state/hostListError": require("../src/state/hostListError"),
    "@/state/models": require("../src/state/models"),
    "@/ui": ui,
    "./facts": { effortRows: () => [], modelFacts: () => [] },
    "./modelRouter": { isRouterChoice: () => false, LEVEL_TEXT: {} },
  }).default as React.ComponentType;

  const view = await mount(el(ModelInfo));
  t.after(view.unmount);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  assert.equal(view.root.root.findAll((n) => (n.type as unknown) === "Loading").length, 0);
  const empty = view.root.root.findAll((n) => (n.type as unknown) === "EmptyState")[0];
  assert.equal(empty?.props.title, "Studio isn't connected");
  assert.equal(empty?.props.action, "Retry");

  online = true;
  await act(async () => {
    empty.props.onAction();
    await new Promise((r) => setTimeout(r, 0));
  });
  assert.equal(view.root.root.findAll((n) => (n.type as unknown) === "EmptyState").length, 0);
  assert.ok(JSON.stringify(view.root.toJSON()).includes("B model"));
});

test("when the Settings host itself is offline in unified mode, useModelsFor returns its error and recovers on reload", async (t) => {
  let bOnline = false;
  const bModels: ModelInfo[] = [{ id: "b-model", name: "B model", provider: "claude", providerName: "Claude", efforts: [], available: true }];
  const { useApp, hooks } = createHooksHarness(async (hostId, method) => {
    if (hostId === "host-b" && !bOnline) throw new Error("That computer is not connected.");
    return method === "models" ? bModels : [];
  });
  useApp.setState({ settingsHostId: "host-b", models: undefined, modelsHostId: null, providers: undefined, providersHostId: null });

  const seen: Array<ReturnType<typeof hooks.useModelsFor>> = [];
  function Probe() {
    seen.push(hooks.useModelsFor("host-b"));
    return el("Probe");
  }
  const mounted = await mount(el(Probe));
  t.after(mounted.unmount);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  const failed = seen.at(-1)!;
  assert.equal(failed.value, undefined);
  assert.equal(failed.error, "That computer is not connected.");
  assert.equal(failed.loading, false);

  bOnline = true;
  await act(async () => {
    await failed.reload();
  });
  const ok = seen.at(-1)!;
  assert.deepEqual(ok.value?.map((m) => m.id), ["b-model"]);
  assert.equal(ok.error, undefined);
  assert.equal(ok.loading, false);
});

test("the avatar picker offers Automatic and regular models only, and writes its own scope to the bound computer", async (t) => {
  const models = [
    { id: "quick", name: "Quick One", provider: "codex", available: true, efforts: ["low", "high"], defaultEffort: "high" },
    { id: "router", name: "Botkins Router", provider: "botkins-router", available: true, efforts: [] },
  ];
  const { useApp, hooks } = createHooksHarness(async (_, method) => method === "models" ? models : []);
  useApp.setState({ parts: { ...useApp.getState().parts, settings: { model: { model: "quick", provider: "codex" } } } });
  const writes: unknown[][] = [];
  const access = { member: false, manage: true, chat: true, routine: true, capabilities: ["avatar-generation-v2", "generated-avatars-v1", "model-router-v1"] };
  let settings: Record<string, unknown> = { model: { model: "quick", provider: "codex" } };
  const Picker = loadModelPicker(hooks, { scope: "avatar" }, {
    "./ModelPickerHost": { usePickerHost: () => ({ id: "host-a", live: true, unified: true, settings, access }) },
    "@/state/link": { callHost: async (...args: unknown[]) => { writes.push(args); }, attempt: (p: Promise<unknown>) => p },
  });
  const { root, unmount } = await mount(el(Picker));
  t.after(unmount);
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const labels = () => root.root.findAll((n) => typeof n.props.accessibilityLabel === "string").map((n) => n.props.accessibilityLabel as string);
  const tap = (label: RegExp) => act(async () => root.root.findAll((n) => label.test(n.props.accessibilityLabel ?? ""))[0]!.props.onPress());
  const sheet = () => root.root.findByType("ModelSheet" as never).props;
  assert.ok(labels().some((l) => /^Automatic, A faster model with Low reasoning/.test(l)), "Automatic says what it does");
  assert.equal(labels().some((l) => /Botkins Router/.test(l)), false, "Router is never the avatar model");
  assert.equal(labels().includes("Fast mode"), false, "Fast belongs to chats, not the avatar model");
  await tap(/^Quick One/);
  await act(async () => root.root.findByType("ThinkingSlider" as never).props.onChange("low"));
  await act(async () => sheet().onApply());
  assert.deepEqual(writes, [["host-a", "setModel", "avatar", null, { model: "quick", provider: "codex", reasoningEffort: "low" }]]);
  await unmount();

  // Saved: choosing Automatic clears it with null.
  settings = { ...settings, avatarModel: { model: "quick", provider: "codex", reasoningEffort: "low" } };
  const again = await mount(el(Picker));
  t.after(again.unmount);
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => again.root.root.findAll((n) => /^Automatic,/.test(n.props.accessibilityLabel ?? ""))[0]!.props.onPress());
  await act(async () => again.root.root.findByType("ModelSheet" as never).props.onApply());
  assert.deepEqual(writes.at(-1), ["host-a", "setModel", "avatar", null, null]);

  // A member, or a computer without the setting, can't open it.
  for (const denied of [{ ...access, member: true, memberId: "sam" }, { ...access, capabilities: ["generated-avatars-v1"] }]) {
    const Denied = loadModelPicker(hooks, { scope: "avatar" }, { "./ModelPickerHost": { usePickerHost: () => ({ id: "host-a", live: true, settings, access: denied }) } });
    const view = await mount(el(Denied));
    assert.equal(view.root.root.findByType("EmptyState" as never).props.title, "You can't change this model");
    await view.unmount();
  }
});

test("supplemental Claude 5.6 listings show beside the 5.5 aliases and save their exact ids", async (t) => {
  const description = "Supplemental listing. Account access unverified.";
  const claude = { provider: "claude", providerName: "Claude", available: true };
  const models: ModelInfo[] = [
    { ...claude, id: "opus", name: "Claude Opus 5.5", resolvedModel: "claude-opus-5-5", efforts: ["low", "high"], defaultEffort: "high" },
    { ...claude, id: "sonnet", name: "Claude Sonnet 5.5", resolvedModel: "claude-sonnet-5-5", efforts: ["low", "high"], defaultEffort: "high" },
    { ...claude, id: "claude-opus-5-6", name: "Claude Opus 5.6", description, efforts: [], supplemental: true },
    { ...claude, id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", description, efforts: [], supplemental: true },
  ];
  const { hooks } = createHooksHarness(async (_, method) => method === "models" ? models : []);
  for (const [alias, id, name] of [["opus", "claude-opus-5-6", "Claude Opus 5.6"], ["sonnet", "claude-sonnet-5-6", "Claude Sonnet 5.6"]]) {
    await t.test(id, async (t) => {
      let settings = { model: { model: alias, provider: "claude", reasoningEffort: "low" } as ModelChoice };
      const writes: unknown[][] = [];
      const Picker = loadModelPicker(hooks, { scope: "global" }, {
        "./ModelPickerHost": { usePickerHost: () => ({ id: "host-b", live: true, unified: true, settings, access: { member: false, manage: true, capabilities: [] } }) },
        "@/state/hooks": { ...hooks, useModelsFor: () => hooks.useModelsFor("host-b"), useProvidersFor: () => hooks.useProvidersFor("host-b") },
        "@/state/link": { callHost: async (...args: unknown[]) => { writes.push(args); }, attempt: (p: Promise<unknown>) => p },
      });
      const open = async () => {
        const view = await mount(el(Picker));
        t.after(view.unmount);
        await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
        const rows = () => view.root.root.findAll((n) => (n.type as unknown) === "Tap" && n.props.accessibilityRole === "radio");
        return {
          ...view,
          rows,
          checked: () => rows().filter((n) => n.props.accessibilityState.checked).map((n) => n.props.accessibilityLabel),
          sheet: () => view.root.root.findByType("ModelSheet" as never).props,
        };
      };
      const label = `${name}, ${description}`;
      const picker = await open();
      assert.deepEqual(picker.rows().map((n) => n.props.accessibilityLabel), [
        "Claude Opus 5.5", "Claude Sonnet 5.5", `Claude Opus 5.6, ${description}`, `Claude Sonnet 5.6, ${description}`,
      ]);
      const row = picker.rows().find((n) => n.props.accessibilityLabel === label)!;
      assert.equal(row.props.accessibilityState.disabled, false);

      // Searching the exact id finds only that listing, not the alias.
      const search = (text: string) => act(async () => picker.root.root.findByType("TextInput" as never).props.onChangeText(text));
      await search(id);
      assert.deepEqual(picker.rows().map((n) => n.props.accessibilityLabel), [label]);
      await search("");

      await act(async () => picker.rows().find((n) => n.props.accessibilityLabel === label)!.props.onPress());
      assert.deepEqual(picker.checked(), [label]);
      assert.equal(picker.root.root.findAllByType("ThinkingSlider" as never).length, 0, "no reasoning levels are offered");
      assert.equal(picker.sheet().disabled, false);
      await act(async () => picker.sheet().onApply());
      // The alias's saved Low level is dropped, and the id is never swapped for the alias.
      assert.deepEqual(writes, [["host-b", "setModel", "global", null, { model: id, provider: "claude" }]]);

      // Once saved, reopening checks the same listing.
      settings = { model: writes[0][4] as ModelChoice };
      const reopened = await open();
      assert.deepEqual(reopened.checked(), [label]);
      assert.equal(reopened.sheet().disabled, true);
    });
  }
});

test("Escape in the search closes the picker, by its own way back or the chat's page beside it", async (t) => {
  const { hooks } = createHooksHarness(async () => []);
  const calls: string[] = [];
  const Picker = loadModelPicker(hooks, { scope: "global" }, {
    "expo-router": { router: { push: () => {}, back: () => calls.push("back"), dismissTo: () => {} }, useLocalSearchParams: () => ({ scope: "global" }) },
    "./ModelPickerHost": { usePickerHost: () => ({ id: "host-b", live: true, unified: true, settings: {}, access: { member: false, manage: true, capabilities: [] } }) },
    "@/state/hooks": { ...hooks, useModelsFor: () => ({ value: [{ provider: "claude", providerName: "Claude", available: true, id: "opus", name: "Claude Opus", efforts: [] }] }), useProvidersFor: () => ({ value: [] }) },
  }) as React.ComponentType<{ scope?: string; close?: () => void }>;
  for (const [props, expected] of [[{}, "back"], [{ scope: "global", close: () => calls.push("close") }, "close"]] as const) {
    calls.length = 0;
    const view = await mount(el(Picker, props));
    t.after(view.unmount);
    const press = (key: string) => act(async () => view.root.root.findByType("TextInput" as never).props.onKeyPress({ nativeEvent: { key } }));
    await press("a");
    assert.deepEqual(calls, []);
    await press("Escape");
    assert.deepEqual(calls, [expected]);
  }
});

test("quick picks first, then one filter per provider; older models wait behind a row; a quick pick keeps its level", async (t) => {
  const claude = { provider: "claude", providerName: "Claude", available: true, efforts: ["low", "high"], defaultEffort: "low" };
  const models: ModelInfo[] = [
    { ...claude, id: "claude-opus-5-6", name: "Opus 5.6" },
    { ...claude, id: "claude-opus-5-5", name: "Opus 5.5" },
    { ...claude, id: "claude-opus-4-1", name: "Opus 4.1" },
    { provider: "codex", providerName: "ChatGPT", available: true, efforts: ["medium", "high"], id: "gpt-6.3-astra", name: "Astra" },
  ];
  const providers: ProviderStatus[] = [{ id: "kiro", name: "Kiro", enabled: true, installed: true, connected: false, default: false }];
  const { hooks } = createHooksHarness(async (_, method) => method === "models" ? models : providers);
  let prefs: Record<string, unknown> = {};
  const writes: unknown[][] = [];
  const settings = { model: { model: "claude-opus-5-5", provider: "claude" } };
  const Picker = loadModelPicker(hooks, { scope: "global" }, {
    "./ModelPickerHost": { usePickerHost: () => ({ id: "host-b", live: true, unified: true, settings, access: { member: false, manage: true, capabilities: [] } }) },
    "@/state/hooks": { ...hooks, useModelsFor: () => hooks.useModelsFor("host-b"), useProvidersFor: () => hooks.useProvidersFor("host-b") },
    "@/state/link": { callHost: async (...args: unknown[]) => { writes.push(args); }, attempt: (p: Promise<unknown>) => p },
    "@/state/prefs": { setPrefs: (patch: object) => { prefs = { ...prefs, ...patch }; }, usePrefs: Object.assign((sel: (p: object) => unknown) => sel(prefs), { getState: () => prefs }) },
  });
  const open = async () => {
    const view = await mount(el(Picker));
    t.after(view.unmount);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const taps = () => view.root.root.findAll((n) => (n.type as unknown) === "Tap");
    const tap = (label: string | RegExp) => act(async () => taps().find((n) => typeof label === "string" ? n.props.accessibilityLabel === label : label.test(n.props.accessibilityLabel ?? ""))!.props.onPress());
    return {
      ...view, tap,
      rows: () => taps().filter((n) => n.props.accessibilityRole === "radio").map((n) => n.props.accessibilityLabel as string),
      filters: () => taps().filter((n) => n.props.accessibilityState && "selected" in n.props.accessibilityState && n.props.accessibilityRole === "button").map((n) => [n.props.accessibilityLabel, n.props.accessibilityState.selected]).slice(-3),
      sheet: () => view.root.root.findByType("ModelSheet" as never).props,
      text: () => JSON.stringify(view.root.toJSON()),
    };
  };

  // Nothing starred or set here yet: it opens on the current model's provider, the one in use in view.
  const first = await open();
  assert.deepEqual(first.filters(), [["Quick picks", false], ["Claude", true], ["ChatGPT", false]]);
  assert.deepEqual(first.rows(), ["Opus 5.6", "Opus 5.5"], "the chosen older model is never behind the row");
  assert.match(first.text(), /Kiro not connected\./);
  await first.tap("Show 1 older model");
  assert.deepEqual(first.rows(), ["Opus 5.6", "Opus 5.5", "Opus 4.1"]);
  await first.tap("ChatGPT");
  assert.deepEqual(first.rows(), ["Astra"], "the list changes in place");
  await first.tap("Astra");
  await act(async () => first.root.root.findByType("ThinkingSlider" as never).props.onChange("high"));
  await act(async () => first.sheet().onApply());
  assert.equal(writes.length, 1);
  assert.deepEqual(Object.values(prefs.modelPicks as object).map((p) => p.effort), ["high"]);

  // Next time it opens on the quick picks, with the provider and the level last set.
  const again = await open();
  assert.deepEqual(again.filters()[0], ["Quick picks", true]);
  assert.deepEqual(again.rows(), ["Astra, ChatGPT \u00b7 High"]);
  await again.tap(/^Astra/);
  assert.equal(again.root.root.findByType("ThinkingSlider" as never).props.value, "high");
});
