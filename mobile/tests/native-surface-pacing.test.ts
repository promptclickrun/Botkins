// A scripted 60 s working turn with the app in front and the chat on screen, through the real
// Live Activity (state/push.ts), Watch (state/watch.ts) and widget (state/widgets.ts) coordinators,
// with stand-ins for the native modules. It counts the calls that cross to native code: iOS hides
// the Lock Screen card and the Dynamic Island while the app is in front, and nobody reads a Watch
// glance or a widget tick by tick. Set SURFACE_COUNTS=1 to print the counts.
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";

const load = createRequire(__filename);
load.extensions[".webp"] = (module, file) => {
  module.exports = file;
};
const stood = new Set<string>();
function standIn(path: string, exports: unknown) {
  const id = load.resolve(path);
  const replacement = new Module(id);
  replacement.exports = exports;
  replacement.loaded = true;
  load.cache[id] = replacement;
  stood.add(id);
}
/** Forgets every app module, so each scenario starts its coordinators afresh. */
function fresh() {
  for (const id of Object.keys(load.cache)) if (id.includes("/mobile/src/") && !stood.has(id)) delete load.cache[id];
}

const BOT = { id: "b", name: "Patch", role: "Coding partner", look: { head: "sprig", palette: "original" } };
const DEVICE = "phone-1";
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

type Counts = { activityStart: number; activityUpdate: number; watch: number; widgets: number; widgetReloads: number; activityPhases: string[]; leaving: { updates: number; last?: string } };

async function scenario(t: import("node:test").TestContext, { cards, widgets, voice = false, leaveAt, demo = false }: { cards: "all" | "chat"; widgets: string[]; voice?: boolean; leaveAt?: number; demo?: boolean }): Promise<Counts> {
  fresh();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  const counts: Counts = { activityStart: 0, activityUpdate: 0, watch: 0, widgets: 0, widgetReloads: 0, activityPhases: [], leaving: { updates: 0 } };
  const labels: string[] = [];
  const phaseOf = (json: string) => (JSON.parse(json) as { phase: string }).phase;

  // React Native: the app is in front; AppState listeners are kept to play leaving it.
  const appListeners: ((next: string) => void)[] = [];
  const AppState = { currentState: "active", addEventListener: (_: string, listener: (next: string) => void) => (appListeners.push(listener), { remove() {} }) };
  standIn("react-native", { AppState, Platform: { OS: "ios" } });
  standIn("expo-application", { getIosPushNotificationServiceEnvironmentAsync: async () => null });
  standIn("expo-router", { router: { push() {}, navigate() {} } });
  standIn("expo-task-manager", { defineTask() {} });
  standIn("expo-notifications", {
    setNotificationHandler() {},
    addNotificationResponseReceivedListener() {},
    getLastNotificationResponse: () => null,
    addPushTokenListener() {},
    registerTaskAsync: async () => {},
    setNotificationCategoryAsync: async () => {},
    getPermissionsAsync: async () => ({ granted: false, canAskAgain: false }),
    clearLastNotificationResponse() {},
    BackgroundNotificationTaskResult: {},
  });
  standIn("../src/state/keep", { readKept: async () => JSON.stringify({ wanted: true }), keep: async () => {}, forget: async () => {} });
  standIn("../src/state/answers", { sendAnswers: async () => {}, startAnswers() {} });
  standIn("../src/state/device", { answerPendingAsks: async () => 0 });
  standIn("../src/features/chat/navigate", { openChat() {} });
  standIn("../src/data/botLook", { lookOf: () => ({ head: "sprig", palette: "original", eyes: "oval" }) });
  standIn("../src/data/downloadedFaces", { watchFaces() {} });
  standIn("../src/features/spaces/data", { readPanels: () => ({}), readSpaceOnce() {}, watchSpaceContents() {} });
  standIn("../src/state/providerUsage", { loadProviderUsage: async () => {}, providerUsageNow: () => ({ items: [], loading: false }), watchProviderUsage() {} });
  standIn("../src/state/prefs", { usePrefs: { getState: () => ({ watchPrimary: {} }), subscribe: () => () => {} } });
  standIn("../src/features/open/opening", { showChat() {} });
  const voiceState = voice ? { status: "talking", sessionId: "s", chatId: "c", muted: false, push: false, level: 0 } : { status: "idle", muted: false, push: false, level: 0 };
  standIn("../src/features/watch/voice", {
    watchVoiceState: () => voiceState,
    subscribeWatchVoice: () => () => {},
    watchPrimaryOf: () => BOT,
    endWatchVoice() {},
  });
  standIn("../src/state/link", {
    api: new Proxy({}, { get: () => async () => null }),
    attempt: async () => null,
    callHost: async () => null,
    chatOnScreen: () => "c",
    onChatOnScreen() {},
    holdBackgroundLink: () => () => {},
    isUnifiedActive: () => false,
    pooledEntries: () => [],
    restIfAway() {},
    switchComputer() {},
    syncForPush: async () => true,
    tellOthers: async () => {},
    wakeForNotification() {},
    isSavedStorageLocked: () => false,
  });
  // The native halves, counting what crosses the bridge.
  const listeners: Record<string, (event: any) => void> = {};
  let legacyWrites = 0;
  standIn("../modules/botkins-widgets", { AndroidWidgets: null });
  standIn("../modules/botkins-activity", {
    Activities: {
      enabled: () => true,
      addListener: (event: string, listener: (event: any) => void) => ((listeners[event] = listener), { remove() {} }),
      tokens: async () => [],
      running: async () => [],
      dismissEnded: async () => {},
      setPushKeys: demo ? undefined : async () => {},
      setPushKey: async () => { legacyWrites++; },
      start: async (_about: unknown, state: { phase: string }) => {
        counts.activityStart++;
        counts.activityPhases.push(state.phase);
      },
      update: async (_chatId: string, state: { phase: string; label: string; steps: number }) => {
        counts.activityUpdate++;
        labels.push(state.label + "/" + state.steps);
        counts.activityPhases.push(state.phase);
      },
      end: async () => {},
      startAllCard: async (state: string) => {
        counts.activityStart++;
        counts.activityPhases.push(phaseOf(state));
      },
      startCard: async () => {
        counts.activityStart++;
      },
      updateCard: async (_key: string, state: string) => {
        counts.activityUpdate++;
        labels.push((JSON.parse(state) as { label: string; steps: number }).label + "/" + (JSON.parse(state) as { steps: number }).steps);
        counts.activityPhases.push(phaseOf(state));
      },
      endCard: async () => {},
      setWidgetData: async () => {
        counts.widgets++;
      },
      setWidgetDataFor: async (_json: string, kinds: string[]) => {
        counts.widgets++;
        counts.widgetReloads += kinds.length;
      },
      getWidgetData: async () => null,
      syncWidgetFaces: async () => {},
      installedWidgets: async () => widgets,
    },
  });
  let reach: (event: unknown) => void = () => {};
  standIn("../modules/botkins-watch", {
    WatchCompanion: {
      start: async () => {},
      update: async () => {
        counts.watch++;
      },
      updateProgress: async () => {
        counts.watch++;
      },
      clear: async () => {},
      addListener(event: string, callback: typeof reach) {
        if (event === "reachability") reach = callback;
        return { remove() {} };
      },
    },
  });

  const { useApp } = load("../src/state/store");
  const { b64u, newKeyPair } = load("../src/link/crypto");
  const now = () => Date.now();
  const capabilities = cards === "all" ? ["activity-all-v1", "spaces-v1"] : [];
  const live = (over: Record<string, unknown> = {}) => ({ active: [], streams: {}, thinking: {}, speakers: {}, intents: {}, requests: [], queued: {}, ...over });
  const chat = (count: number, context: number) => ({ id: "c", botId: "b", title: "Fix the login", count, time: now(), context: { used: context } });
  useApp.setState({
    booted: true,
    synced: true,
    link: "online",
    hostedDemo: demo,
    pairing: { serverId: "host", deviceId: DEVICE, name: "Mac", ...(demo && { serverKey: b64u(newKeyPair().publicKey), secretKey: b64u(newKeyPair().secretKey) }) },
    pairings: demo ? [] : [{ serverId: "host", deviceId: DEVICE, name: "Mac" }],
    parts: {
      meta: { name: "Mac", capabilities },
      bots: [BOT],
      chats: [chat(2, 0)],
      runs: [],
      live: live(),
      phones: { [DEVICE]: { push: { activities: true, previews: true } } },
    },
    chats: { c: { from: 0, total: 2, messages: [{ role: "user", text: "hi", time: now() }, { role: "assistant", text: "hello", time: now() }], runs: {} } },
    texts: {},
    running: {},
  });

  const push = load("../src/state/push");
  const widgetsModule = load("../src/state/widgets");
  const watch = load("../src/state/watch");
  await push.startPush();
  await widgetsModule.startWidgets();
  await watch.startWatchCompanion();
  reach({ paired: true, installed: true, reachable: true });
  await flush();
  t.mock.timers.tick(20_000);
  await flush();
  if (demo) assert.equal(legacyWrites, 0, "the guest never replaces keys in a legacy notification extension");
  // Start counting at the turn.
  Object.assign(counts, { activityStart: 0, activityUpdate: 0, watch: 0, widgets: 0, widgetReloads: 0, activityPhases: [] });

  // ── The turn: 60 s, a text tick every 250 ms, a step every 5 s, the chat row resent with each
  // model call (its context), two interim messages, a question for 3 s, then done. ──
  const started = now();
  const run = (status: string, steps: { id: string; name: string; label: string; status: string; started: number }[], finished?: number) => ({ id: "r1", chatId: "c", title: "", time: started, status, steps, ...(finished && { finished }) });
  const steps: { id: string; name: string; label: string; status: string; started: number }[] = [];
  let count = 2;
  let text = "";
  useApp.setState((s: any) => ({ parts: { ...s.parts, runs: [run("Working", [])], live: live({ active: ["c"], streams: { c: false } }) }, running: { c: run("Working", []) } }));
  await flush();
  for (let ms = 250; ms <= (leaveAt ?? 60_000); ms += 250) {
    t.mock.timers.tick(250);
    text += " word";
    const patch: any = (s: any) => {
      const next: any = { texts: { ...s.texts, c: { stream: text, thinking: "" } } };
      if (ms % 5000 === 0) {
        for (const step of steps) step.status = "Completed";
        steps.push({ id: "s" + ms, name: "bash", label: "Run step " + ms / 5000, status: "Running", started: now() });
        next.running = { c: run("Working", steps.map((step) => ({ ...step }))) };
        next.parts = { ...s.parts, chats: [chat(count, ms)], live: live({ active: ["c"], streams: { c: true }, intents: { c: "Running step " + ms / 5000 } }) };
      }
      if (ms === 20_000 || ms === 40_000) {
        count += 1;
        text = "";
        next.parts = { ...(next.parts ?? s.parts), chats: [chat(count, ms)] };
        next.chats = { c: { ...s.chats.c, total: count, messages: [...s.chats.c.messages, { role: "assistant", text: "interim " + ms, time: now() }] } };
      }
      if (ms === 30_000) next.parts = { ...(next.parts ?? s.parts), live: live({ active: ["c"], streams: { c: true }, requests: [{ id: "q", chatId: "c", botId: "b", kind: "question", title: "Which branch?" }] }) };
      if (ms === 33_000) next.parts = { ...(next.parts ?? s.parts), live: live({ active: ["c"], streams: { c: true } }) };
      return next;
    };
    useApp.setState(patch);
    await flush();
  }
  if (leaveAt) {
    t.mock.timers.tick(5_000);
    await flush();
    const before = counts.activityUpdate;
    AppState.currentState = "background";
    for (const listener of appListeners) listener("background");
    await flush();
    counts.leaving = { updates: counts.activityUpdate - before, last: labels.at(-1) };
    watch.stopWatchCompanion();
    t.mock.timers.reset();
    if (process.env.SURFACE_COUNTS) console.log(JSON.stringify({ cards, leaveAt, leaving: counts.leaving, lastBefore: labels.at(-2) }));
    return counts;
  }
  // Done.
  count += 1;
  useApp.setState((s: any) => ({
    texts: { c: { stream: "", thinking: "" } },
    running: { c: run("Completed", steps.map((step) => ({ ...step, status: "Completed" })), now()) },
    parts: { ...s.parts, chats: [chat(count, 60_000)], runs: [run("Completed", [], now())], live: live() },
    chats: { c: { ...s.chats.c, total: count, messages: [...s.chats.c.messages, { role: "assistant", text: "Done", time: now() }] } },
  }));
  await flush();
  t.mock.timers.tick(20_000);
  await flush();
  const inFront = { ...counts, activityPhases: [...counts.activityPhases] };
  // The person leaves the app: the card is brought fully up to date once.
  AppState.currentState = "background";
  for (const listener of appListeners) listener("background");
  await flush();
  const left = counts.activityUpdate - inFront.activityUpdate;
  watch.stopWatchCompanion();
  t.mock.timers.reset();
  if (process.env.SURFACE_COUNTS) console.log(JSON.stringify({ cards, widgets, voice, inFront, leaving: { activityUpdate: left, lastPhase: counts.activityPhases.at(-1) } }));
  return { ...inFront, activityPhases: counts.activityPhases };
}

test("a hosted demo stays off the Watch, widgets, Live Activities and legacy push extension", async t => {
  const counts = await scenario(t, { cards: "all", widgets: ["BotkinsCrew"], demo: true });
  assert.equal(counts.activityStart + counts.activityUpdate + counts.widgets + counts.watch, 0);
});

test("card for all Botkins, no widgets: milestones only while in front, the full card on leaving", async (t) => {
  const counts = await scenario(t, { cards: "all", widgets: [] });
  if (process.env.SURFACE_BEFORE) return;
  assert.equal(counts.activityStart, 1, "the card starts when the turn does");
  // Milestones: needs-you, back to working, done. Nothing for each step or text tick.
  assert.ok(counts.activityUpdate <= 4, `Live Activity updates in front: ${counts.activityUpdate}`);
  assert.ok(counts.activityPhases.includes("needs-you"), "needs-you still reaches the card");
  assert.equal(counts.activityPhases.at(-1), "done", "the card ends saying done");
  assert.ok(counts.watch <= 12, `Watch snapshots: ${counts.watch}`);
  assert.equal(counts.widgets, 0, "no widget installed: nothing written while in front");
});

test("one card per chat, a Crew widget: milestones on the card, only that widget kind reloaded", async (t) => {
  const counts = await scenario(t, { cards: "chat", widgets: ["BotkinsCrew"] });
  if (process.env.SURFACE_BEFORE) return;
  assert.equal(counts.activityStart, 1);
  assert.ok(counts.activityUpdate <= 4, `Live Activity updates in front: ${counts.activityUpdate}`);
  assert.ok(counts.activityPhases.includes("needs-you"));
  assert.equal(counts.activityPhases.at(-1), "done");
  assert.ok(counts.widgets <= 8, `widget writes: ${counts.widgets}`);
  assert.ok(counts.widgetReloads <= counts.widgets, "at most the one installed kind per write");
});

test("a voice session on the Watch keeps following the reply as it streams", async (t) => {
  const counts = await scenario(t, { cards: "all", widgets: [], voice: true });
  if (process.env.SURFACE_BEFORE) return;
  assert.ok(counts.watch >= 40, `Watch snapshots in a voice session: ${counts.watch}`);
});

test("leaving the app mid-turn brings the card fully up to date once", async (t) => {
  for (const cards of ["all", "chat"] as const) {
    const counts = await scenario(t, { cards, widgets: [], leaveAt: 47_000 });
    if (process.env.SURFACE_BEFORE) continue;
    assert.equal(counts.leaving.updates, 1, `${cards}: one update as the app leaves`);
    // The milestones in front left it at 1 step; it now shows all 9, as the computer would.
    assert.match(counts.leaving.last ?? "", /\/9$/, `${cards}: the card shows every step so far`);
  }
});

test("followCards saves local and profile push keys and retries sealing when pushKey is initially absent", async (t) => {
  fresh();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  const { b64u, newKeyPair } = load("../src/link/crypto");
  const { pushKeyOf } = load("../src/link/client");
  const mkPairing = (serverId: string, deviceId: string) => ({
    serverId,
    serverKey: b64u(newKeyPair().publicKey),
    deviceId,
    secretKey: b64u(newKeyPair().secretKey),
    hosts: ["http://127.0.0.1:47610"],
    name: serverId,
  });
  const profileActive = mkPairing("host-profile", "dev-profile");
  const localOther = mkPairing("host-local", "dev-local");

  const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
  standIn("react-native", { AppState, Platform: { OS: "ios" } });
  standIn("expo-application", { getIosPushNotificationServiceEnvironmentAsync: async () => null });
  standIn("expo-router", { router: { push() {}, navigate() {} } });
  standIn("expo-task-manager", { defineTask() {} });
  standIn("expo-notifications", {
    setNotificationHandler() {},
    addNotificationResponseReceivedListener() {},
    getLastNotificationResponse: () => null,
    addPushTokenListener() {},
    registerTaskAsync: async () => {},
    setNotificationCategoryAsync: async () => {},
    getPermissionsAsync: async () => ({ granted: false, canAskAgain: false }),
    clearLastNotificationResponse() {},
    BackgroundNotificationTaskResult: {},
  });
  standIn("../src/state/keep", { readKept: async () => JSON.stringify({ wanted: true }), keep: async () => {}, forget: async () => {} });
  standIn("../src/state/answers", { sendAnswers: async () => {}, startAnswers() {} });
  standIn("../src/state/device", { answerPendingAsks: async () => 0 });
  standIn("../src/features/chat/navigate", { openChat() {} });
  standIn("../src/data/botLook", { lookOf: () => ({ head: "sprig", palette: "original", eyes: "oval" }) });
  standIn("../src/state/link", {
    api: new Proxy({}, { get: () => async () => null }),
    attempt: async () => null,
    callHost: async () => null,
    chatOnScreen: () => "c",
    onChatOnScreen() {},
    holdBackgroundLink: () => () => {},
    isUnifiedActive: () => false,
    pooledEntries: () => [],
    restIfAway() {},
    switchComputer() {},
    syncForPush: async () => true,
    tellOthers: async () => {},
    wakeForNotification() {},
    isSavedStorageLocked: () => false,
  });

  // Simulate initial keychain failure so startAllCard runs without a stored pushKey, then recover.
  let failKeychain = true;
  const storedKeys = new Map<string, string>();
  const startedStates: { state: string; detail: string | null; host: string | null; sealedAtCall: boolean }[] = [];
  const updatedStates: { state: string; detail: string | null; host: string | null; sealedAtCall: boolean }[] = [];
  standIn("../modules/botkins-activity", {
    Activities: {
      enabled: () => true,
      addListener: () => ({ remove() {} }),
      tokens: async () => [],
      running: async () => [],
      dismissEnded: async () => {},
      hasPushKey: async (host: string | null) => !!(host && storedKeys.has(host)),
      setPushKeys: async (keys: { host: string; key: string }[]) => {
        if (failKeychain) throw new Error("E_KEYCHAIN");
        storedKeys.clear();
        for (const item of keys) storedKeys.set(item.host, item.key);
      },
      startAllCard: async (state: string, detail: string | null, host: string | null) => {
        startedStates.push({ state, detail, host, sealedAtCall: !!(host && storedKeys.has(host)) });
      },
      updateCard: async (_key: string, state: string, detail: string | null, host: string | null) => {
        updatedStates.push({ state, detail, host, sealedAtCall: !!(host && storedKeys.has(host)) });
      },
      endCard: async () => {},
    },
  });

  const { registerProfilePairingsSource } = load("../src/state/pushKeys");
  registerProfilePairingsSource(() => [profileActive]);
  const { useApp } = load("../src/state/store");
  const now = Date.now();
  const run = { id: "r1", chatId: "c", title: "", time: now, status: "Working", steps: [] };
  useApp.setState({
    booted: true,
    synced: true,
    link: "online",
    pairing: profileActive,
    pairings: [localOther],
    parts: {
      meta: { name: "Profile Mac", capabilities: ["activity-all-v1"] },
      bots: [BOT],
      chats: [{ id: "c", botId: "b", title: "Fix login", count: 1, time: now }],
      runs: [run],
      live: { active: ["c"], streams: {}, thinking: {}, speakers: {}, intents: {}, requests: [], queued: {} },
      phones: { [profileActive.deviceId]: { push: { activities: true, previews: true } } },
    },
    chats: {},
    texts: {},
    running: { c: run },
  });

  const push = load("../src/state/push");
  await push.startPush();
  await flush();
  assert.equal(startedStates.length, 1, "card starts even while pushKey is transiently absent");
  assert.equal(startedStates[0]!.sealedAtCall, false);
  assert.equal((JSON.parse(startedStates[0]!.state) as { chats: { name?: string }[] }).chats[0]!.name, "Patch");
  assert.equal(updatedStates.length, 0);

  // Keychain recovers: the scheduled retry saves local + profile keys and re-seals the card.
  failKeychain = false;
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(storedKeys.get(profileActive.serverId), Buffer.from(pushKeyOf(profileActive)).toString("base64"));
  assert.equal(storedKeys.get(localOther.serverId), Buffer.from(pushKeyOf(localOther)).toString("base64"));
  assert.equal(updatedStates.length, 1, "followCards retries updateCard once pushKey is present");
  assert.equal(updatedStates[0]!.sealedAtCall, true);
  assert.ok(updatedStates[0]!.detail && updatedStates[0]!.detail.includes("Fix login"));
  t.mock.timers.reset();
});

test("a cold widget-only push waits for the saved offline computer and reports only successful writes", async t => {
  fresh();
  standIn("react-native", { AppState: { currentState: "background", addEventListener() {} }, Platform: { OS: "ios" } });
  standIn("expo-application", {});
  standIn("expo-router", { router: {} });
  let wake!: (event?: unknown) => Promise<string>;
  standIn("expo-task-manager", { defineTask: (_name: string, handler: typeof wake) => { wake = handler; } });
  standIn("expo-notifications", { BackgroundNotificationTaskResult: { NewData: "new", NoData: "none" } });
  standIn("../src/state/keep", {});
  standIn("../src/state/answers", { sendAnswers: async () => {} });
  standIn("../src/state/device", { answerPendingAsks: async () => 0 });
  standIn("../src/features/chat/navigate", {});
  standIn("../src/features/open/opening", {});
  standIn("../src/data/botLook", { lookOf: () => BOT.look });
  standIn("../src/data/downloadedFaces", { watchFaces() {} });
  standIn("../src/features/spaces/data", { readPanels: () => ({}), watchSpaceContents() {} });
  standIn("../src/state/providerUsage", { providerUsageNow: () => ({}), watchProviderUsage() {} });
  standIn("../modules/botkins-widgets", { AndroidWidgets: null });
  const restore = Promise.withResolvers<string>();
  const written: string[] = [];
  let fail = false;
  standIn("../modules/botkins-activity", { Activities: {
    getWidgetData: () => restore.promise,
    setWidgetData: async (json: string) => {
      if (fail) throw new Error("Storage unavailable");
      written.push(json);
    },
    tokens: async () => [], running: async () => [],
  } });
  const { useApp } = load("../src/state/store");
  const pairing = { serverId: "active", name: "Active" };
  const meta = { name: "Active", capabilities: ["home-widgets-v1"] };
  const parts = { meta, bots: [], chats: [], runs: [] };
  useApp.setState({ booted: true, synced: true, pairing, pairings: [pairing, { serverId: "offline" }], parts });
  let revision = 1;
  const prefetch: boolean[] = [];
  standIn("../src/state/link", {
    holdBackgroundLink: () => () => {}, restIfAway() {}, isSavedStorageLocked: () => false, isUnifiedActive: () => false,
    syncForPush: async (_ms: number, { prefetchChats = true } = {}) => {
      prefetch.push(prefetchChats);
      useApp.setState({ parts: { ...parts, homeWidgets: [{ id: "agenda", revision }] } });
      return true;
    },
  });
  load("../src/state/push");
  const starting = load("../src/state/widgets").startWidgets();
  const first = wake({ data: { notification: null, data: { w: 2 }, aps: { "content-available": 1 } } });
  await flush();
  const offline = { name: "Away", at: 1, bots: [], chats: {}, models: {}, widgets: [{ id: "saved" }] };
  restore.resolve(JSON.stringify({ v: 1, computers: { offline } }));
  await starting;
  const result = await first;
  assert.equal(written.length, 1);
  assert.deepEqual(JSON.parse(written[0]!).computers.offline, offline);
  assert.equal(result, "new");
  assert.equal(await wake(), "none");
  assert.deepEqual(prefetch, [false, true], "only an explicitly widget-only push skips chat downloads");
  revision++;
  assert.equal(await wake(), "new", "the store subscription can finish the write during sync");
  t.mock.method(console, "warn", () => {});
  fail = true;
  revision++;
  assert.equal(await wake(), "none");
  fail = false;
  assert.equal(await wake(), "new", "a failed write must be retryable");
});

test("widgets.ts pins snapshot.inUse to the active host in unified mode", async (t) => {
  fresh();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  const appListeners: ((next: string) => void)[] = [];
  const AppState = { currentState: "active", addEventListener: (_: string, listener: (next: string) => void) => (appListeners.push(listener), { remove() {} }) };
  standIn("react-native", { AppState, Platform: { OS: "ios" } });
  standIn("../src/data/botLook", { lookOf: () => ({ head: "sprig", palette: "original", eyes: "oval" }) });
  standIn("../src/data/downloadedFaces", { watchFaces() {} });
  standIn("../src/features/spaces/data", { readPanels: () => ({}), readSpaceOnce() {}, watchSpaceContents() {} });
  standIn("../src/state/providerUsage", { loadProviderUsage: async () => {}, providerUsageNow: () => ({ items: [], loading: false }), watchProviderUsage() {} });

  const hostA = { serverId: "host-a", deviceId: "d-a", name: "Active Mac" };
  const hostB = { serverId: "host-b", deviceId: "d-b", name: "Secondary Box" };
  const emptyLive = { active: [], streams: {}, thinking: {}, speakers: {}, intents: {}, requests: [], queued: {} };
  standIn("../src/state/link", {
    isUnifiedActive: () => true,
    isSavedStorageLocked: () => false,
    pooledEntries: () => [
      {
        pairing: hostA,
        synced: true,
        parts: { meta: { name: "Active Mac", capabilities: [] }, bots: [{ ...BOT, id: "alfie", name: "Alfie" }], chats: [], runs: [], live: emptyLive },
      },
      {
        pairing: hostB,
        link: "online",
        synced: true,
        parts: {
          meta: { serverId: hostB.serverId, name: "Secondary Box", capabilities: ["home-widgets-v1"] },
          homeWidgets: [{ id: "custom", chatId: "raw" }], bots: [{ ...BOT, id: "rh~host-b~gordie", name: "Gordie" }],
          chats: [{ id: "rh~host-b~raw", botId: "rh~host-b~gordie", title: "raw", main: true, time: Date.now() }], runs: [],
          live: { ...emptyLive, streams: { "rh~host-b~raw": "" } },
        },
      },
    ],
  });

  const written: string[] = [];
  standIn("../modules/botkins-widgets", { AndroidWidgets: null });
  standIn("../modules/botkins-activity", {
    Activities: {
      setWidgetData: async (json: string) => written.push(json),
      setWidgetDataFor: async (json: string) => written.push(json),
      getWidgetData: async () => null,
      syncWidgetFaces: async () => {},
      installedWidgets: async () => ["BotkinsCrew"],
    },
  });

  const { useApp } = load("../src/state/store");
  useApp.setState({
    booted: true,
    synced: true,
    link: "online",
    pairing: hostA,
    pairings: [hostA, hostB],
    parts: { meta: { name: "Active Mac", capabilities: [] }, bots: [BOT], chats: [], runs: [], live: emptyLive },
  });

  const widgetsModule = load("../src/state/widgets");
  await widgetsModule.startWidgets();
  await flush();
  AppState.currentState = "background";
  for (const listener of appListeners) listener("background");
  await flush();
  assert.ok(written.length >= 1, "snapshot written");
  const snapshot = JSON.parse(written.at(-1)!) as { inUse?: string; computers: Record<string, { bots: { id: string; name: string }[] }> };
  assert.equal(snapshot.inUse, "host-a", "inUse stays pinned to the active host, not the last pooled host");
  assert.deepEqual(Object.keys(snapshot.computers).sort(), ["host-a", "host-b"]);
  assert.equal(snapshot.computers["host-a"]!.bots[0]!.name, "Alfie");
  assert.equal(snapshot.computers["host-b"]!.bots[0]!.id, "gordie");
  assert.equal(snapshot.computers["host-b"]!.bots[0]!.name, "Gordie");
  assert.deepEqual(JSON.parse(written.at(-1)!).computers["host-b"].widgets, [{ id: "custom", chatId: "raw" }]);
  const mission = JSON.parse(written.at(-1)!).mission;
  assert.equal(mission.state, "working");
  assert.equal(mission.focus.host, hostB.serverId);
  assert.equal(mission.focus.target.id, "raw");
  assert.equal(mission.focus.bot, snapshot.computers["host-b"]!.bots[0]!.name);
  t.mock.timers.reset();
});
