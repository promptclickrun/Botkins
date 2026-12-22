// Mission Control tap routing: host-scoped sync wait in Unified mode, sharedReview task routing,
// bounded fallback when a target host stays unsynced, and strict refusal of cross-host routing.
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { createElement as el } from "react";
import { test } from "node:test";
import { act } from "react-test-renderer";
import {
  missionRoute,
  type MissionAppState,
  type MissionPoolEntry,
  resolveMissionStep,
  shouldSwitchMissionHost,
  waitForMissionTarget,
} from "../src/features/open/missionRoute";
import * as realMissionRoute from "../src/features/open/missionRoute";
import { idForHost, scopeId, scopePartsForHost } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

const load = createRequire(__filename);
const live = (requests: unknown[] = []) => ({ streams: {}, thinking: {}, intents: {}, speakers: {}, queued: {}, requests, active: [] }) as any;
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

async function until(done: () => boolean, ms = 1500) {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  assert.ok(done());
}

test("missionRoute resolves sharedReview tasks to /work/tasks with host-scoped projectId and rejects cross-host references", () => {
  const scopedTask = scopeId("b", "t1");
  const scopedProject = scopeId("b", "p1");
  const scopedChat = scopeId("b", "c1");

  // Single-host member shared review task routes to shared-task with raw projectId.
  const singleParts = {
    meta: { serverId: "b", name: "Team", capabilities: [] },
    tasks: [{ id: "t1", projectId: "p1", sharedReview: true }, { id: "t2", projectId: "p1", sharedReview: false }],
  } as any;
  assert.deepEqual(
    missionRoute({ host: "b", kind: "task", id: "t1" }, "b", false, singleParts),
    { kind: "shared-task", id: "t1", projectId: "p1" },
  );
  assert.deepEqual(
    missionRoute({ host: "b", kind: "task", id: "t2" }, "b", false, singleParts),
    { kind: "task", id: "t2" },
  );

  // Unified secondary shared review task keeps both task and project scoped to host b.
  const unifiedParts = {
    tasks: [
      { id: "t1", projectId: "p1", sharedReview: true, hostId: "a" },
      { id: scopedTask, projectId: scopedProject, sharedReview: true, hostId: "b" },
      { id: scopeId("b", "no-proj"), sharedReview: true, hostId: "b" },
      { id: scopeId("b", "bad-proj"), projectId: "p1", sharedReview: true, hostId: "b" },
      { id: scopeId("b", "other-proj"), projectId: scopeId("c", "p1"), sharedReview: true, hostId: "b" },
      { id: scopeId("b", "wrong-tag"), hostId: "a" },
    ],
    live: live([
      { id: scopeId("b", "r-ok"), chatId: scopedChat, hostId: "b" },
      { id: scopeId("b", "r-unscoped-chat"), chatId: "c1", hostId: "b" },
      { id: scopeId("b", "r-foreign-chat"), chatId: scopeId("c", "c1"), hostId: "b" },
    ]),
    workflowRuns: [
      { id: scopeId("b", "w-ok"), workflowId: scopeId("b", "wf"), hostId: "b" },
      { id: scopeId("b", "w-foreign"), workflowId: scopeId("c", "wf"), hostId: "b" },
    ],
  } as any;
  assert.deepEqual(
    missionRoute({ host: "b", kind: "task", id: "t1" }, "a", true, unifiedParts),
    { kind: "shared-task", id: scopedTask, projectId: scopedProject },
  );
  assert.deepEqual(
    missionRoute({ host: "b", kind: "task", id: "no-proj" }, "a", true, unifiedParts),
    { kind: "shared-task", id: scopeId("b", "no-proj") },
  );
  assert.equal(missionRoute({ host: "b", kind: "task", id: "bad-proj" }, "a", true, unifiedParts), undefined);
  assert.equal(missionRoute({ host: "b", kind: "task", id: "other-proj" }, "a", true, unifiedParts), undefined);
  assert.equal(missionRoute({ host: "b", kind: "task", id: "wrong-tag" }, "a", true, unifiedParts), undefined);
  assert.equal(missionRoute({ host: "b", kind: "task", id: "rh~broken" }, "a", true, unifiedParts), undefined);

  // Requests never cross hosts via an unscoped or foreign chatId; workflows reject foreign scoped IDs.
  assert.deepEqual(
    missionRoute({ host: "b", kind: "request", id: "r-ok" }, "a", true, unifiedParts),
    { kind: "request", id: scopeId("b", "r-ok"), chatId: scopedChat },
  );
  assert.equal(missionRoute({ host: "b", kind: "request", id: "r-unscoped-chat" }, "a", true, unifiedParts), undefined);
  assert.equal(missionRoute({ host: "b", kind: "request", id: "r-foreign-chat" }, "a", true, unifiedParts), undefined);
  assert.deepEqual(
    missionRoute({ host: "b", kind: "workflow", id: "w-ok" }, "a", true, unifiedParts),
    { kind: "workflow", id: scopeId("b", "wf"), runId: scopeId("b", "w-ok") },
  );
  assert.equal(missionRoute({ host: "b", kind: "workflow", id: "w-foreign" }, "a", true, unifiedParts), undefined);

  // Single-host mode rejects stale parts carrying another computer's meta.serverId.
  assert.equal(
    missionRoute({ host: "b", kind: "task", id: "t1" }, "b", false, {
      meta: { serverId: "a", name: "Wrong", capabilities: [] },
      tasks: [{ id: "t1" }],
    } as any),
    undefined,
  );
});

test("resolveMissionStep and waitForMissionTarget wait for the target unified host, ignore boot cache, handle merge tick gap, and fall back boundedly", async () => {
  const key = scopeId("b", "same");
  const listeners = new Set<() => void>();
  const notify = () => { for (const fn of [...listeners]) fn(); };

  let state: MissionAppState = {
    booted: true,
    pairing: { serverId: "a" },
    pairings: [{ serverId: "a" }, { serverId: "b" }],
    unified: true,
    link: "online",
    synced: true, // Host A synced first; host B has NOT synced yet and still holds boot-cached parts.
    parts: {
      tasks: [{ id: "same" }, { id: key }] as any,
    },
  };
  let pooled: MissionPoolEntry[] = [
    { pairing: { serverId: "a" }, link: "online", synced: true, parts: { meta: { serverId: "a", name: "A", capabilities: [] }, tasks: [{ id: "same" }] as any } },
    { pairing: { serverId: "b" }, link: "connecting", synced: false, parts: { meta: { serverId: "b", name: "B", capabilities: [] }, tasks: [{ id: key }] as any } },
  ];

  // Even though state.synced is true and state.parts has B's boot-cached task, wait until B's live sync arrives.
  assert.deepEqual(resolveMissionStep({ host: "b", kind: "task", id: "same" }, state, pooled), { status: "wait" });

  // Excluded or unpaired host falls back immediately without waiting.
  assert.deepEqual(resolveMissionStep({ host: "c", kind: "task", id: "same" }, state, pooled), { status: "fallback" });

  // Waiting for host B handles the refreshUnifiedStatus() -> pushMergedUnifiedParts() two-step commit.
  state = { ...state, parts: { tasks: [{ id: "same" }] as any } };
  pooled[1] = { ...pooled[1], parts: {} };
  const waiting = waitForMissionTarget(
    { host: "b", kind: "task", id: "same" },
    {
      getState: () => state,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      getPooled: () => pooled,
    },
    200,
  );

  // Step 1 (refreshUnifiedStatus): entry B is synced with live parts, but state.parts has not merged B yet.
  pooled[1] = {
    pairing: { serverId: "b" },
    link: "online",
    synced: true,
    parts: { meta: { serverId: "b", name: "B", capabilities: [] }, tasks: [{ id: key, hostId: "b" }] as any },
  };
  assert.deepEqual(resolveMissionStep({ host: "b", kind: "task", id: "same" }, state, pooled), { status: "wait" });
  notify();

  // Step 2 (pushMergedUnifiedParts): merged state.parts now carries B's task.
  state = { ...state, parts: { tasks: [{ id: "same", hostId: "a" }, { id: key, hostId: "b" }] as any } };
  notify();

  assert.deepEqual(await waiting, { kind: "task", id: key });
  assert.equal(listeners.size, 0, "subscription cleaned up after routing");

  // If host B syncs live without the item (deleted while A still has the same local ID), fall back immediately.
  pooled[1] = {
    pairing: { serverId: "b" },
    link: "online",
    synced: true,
    parts: { meta: { serverId: "b", name: "B", capabilities: [] }, tasks: [] },
  };
  state = { ...state, parts: { tasks: [{ id: "same", hostId: "a" }] as any } };
  assert.deepEqual(resolveMissionStep({ host: "b", kind: "task", id: "same" }, state, pooled), { status: "fallback" });

  // Reverse race: host B synced first, primary host A has not synced yet -> wait for A, then route raw ID.
  pooled[0] = { pairing: { serverId: "a" }, link: "connecting", synced: false, parts: {} };
  assert.deepEqual(resolveMissionStep({ host: "a", kind: "task", id: "same" }, state, pooled), { status: "wait" });
  pooled[0] = {
    pairing: { serverId: "a" },
    link: "online",
    synced: true,
    parts: { meta: { serverId: "a", name: "A", capabilities: [] }, tasks: [{ id: "same", hostId: "a" }] as any },
  };
  assert.deepEqual(resolveMissionStep({ host: "a", kind: "task", id: "same" }, state, pooled), { status: "route", target: { kind: "task", id: "same" } });

  // Bounded timeout: host B never syncs -> returns undefined after timeout and cleans up listener.
  pooled[1] = { pairing: { serverId: "b" }, link: "offline", synced: false, parts: {} };
  const timedOut = await waitForMissionTarget(
    { host: "b", kind: "task", id: "same" },
    {
      getState: () => state,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      getPooled: () => pooled,
    },
    20,
  );
  assert.equal(timedOut, undefined);
  assert.equal(listeners.size, 0, "subscription cleaned up after timeout");

  // Revocation while waiting stops immediately without waiting for timeout.
  const revokedWait = waitForMissionTarget(
    { host: "b", kind: "task", id: "same" },
    {
      getState: () => state,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      getPooled: () => pooled,
    },
    5_000,
  );
  pooled[1] = { pairing: { serverId: "b" }, link: "revoked", synced: false, parts: {} };
  notify();
  assert.equal(await revokedWait, undefined);
  assert.equal(listeners.size, 0);

  // AbortSignal stops waiting immediately and leaves zero subscriptions behind.
  pooled[1] = { pairing: { serverId: "b" }, link: "connecting", synced: false, parts: {} };
  const controller = new AbortController();
  const abortedWait = waitForMissionTarget(
    { host: "b", kind: "task", id: "same" },
    {
      getState: () => state,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      getPooled: () => pooled,
    },
    5_000,
    controller.signal,
  );
  controller.abort();
  assert.equal(await abortedWait, undefined);
  assert.equal(listeners.size, 0);
});

test("shouldSwitchMissionHost only switches in single-host mode for a paired host and never disables Unified", () => {
  const paired = { pairing: { serverId: "a" }, pairings: [{ serverId: "a" }, { serverId: "b" }], unified: false };
  assert.equal(shouldSwitchMissionHost("b", paired, false), true);
  assert.equal(shouldSwitchMissionHost("a", paired, false), false);
  assert.equal(shouldSwitchMissionHost("c", paired, false), false);
  // Unified preference enabled with only one included host: never disable Unified to switch to an excluded host.
  assert.equal(shouldSwitchMissionHost("b", paired, true), false);
  assert.equal(shouldSwitchMissionHost("b", { ...paired, unified: true }, true), false);
});

test("OpenMission waits for second unified computer, routes sharedReview tasks, enforces bounded fallback, and never crosses hosts", async () => {
  type Listener = () => void;
  const listeners = new Set<Listener>();
  let state: MissionAppState = {
    booted: true,
    pairing: { serverId: "home" },
    pairings: [{ serverId: "home" }, { serverId: "work" }],
    unified: true,
    link: "online",
    synced: true,
    parts: { tasks: [{ id: "same", title: "Home task", hostId: "home" }] as any },
  };
  let pooled: MissionPoolEntry[] = [
    {
      pairing: { serverId: "home" },
      link: "online",
      synced: true,
      parts: { meta: { serverId: "home", name: "Home", capabilities: [] }, tasks: [{ id: "same", title: "Home task", hostId: "home" }] as any },
    },
    { pairing: { serverId: "work" }, link: "offline", synced: false, parts: {} },
  ];
  let unifiedPref = true;
  let params: Record<string, string | undefined> = {};
  const replaced: unknown[] = [];
  const pushed: unknown[] = [];
  const chatsOpened: unknown[] = [];
  const switched: (string | undefined)[] = [];
  const woken: string[] = [];

  const setState = (next: Partial<MissionAppState>) => {
    state = { ...state, ...next };
    for (const fn of [...listeners]) fn();
  };

  const OpenMission = phoneModule("../src/features/open/OpenMission", {
    "expo-router": {
      router: {
        replace: (href: unknown) => replaced.push(href),
        push: (href: unknown) => pushed.push(href),
      },
      useLocalSearchParams: () => params,
    },
    "@/features/chat/navigate": {
      openChat: (id: string, extra?: unknown, options?: unknown) => chatsOpened.push({ id, extra, options }),
    },
    "@/state/link": {
      pooledEntries: () => pooled,
      wakeShortcutHost: (host: string) => woken.push(host),
    },
    "@/state/prefs": {
      usePrefs: { getState: () => ({ unifiedHosts: unifiedPref }) },
    },
    "@/state/store": {
      useApp: {
        getState: () => state,
        subscribe: (fn: Listener) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
    },
    "@/ui": { Loading: () => null },
    "./missionRoute": { ...realMissionRoute, MISSION_SYNC_TIMEOUT_MS: 30 },
    "./opening": {
      showStart: () => replaced.push("/"),
      switchToHost: async (host: string | undefined) => {
        switched.push(host);
        if (host) setState({ pairing: { serverId: host }, synced: false, parts: {} });
      },
    },
  }).default;

  const reset = () => {
    replaced.length = 0;
    pushed.length = 0;
    chatsOpened.length = 0;
    switched.length = 0;
    woken.length = 0;
  };

  // 1. Confirmed tap race: primary "home" is synced with same local ID, secondary "work" syncs later.
  params = { host: "work", kind: "task", id: "same" };
  let screen = await mount(el(OpenMission));
  await settle();
  assert.deepEqual(switched, [], "unified mode never calls switchToHost");
  assert.deepEqual(woken, ["work"], "wakes the target offline host");
  assert.deepEqual(replaced, [], "waits for work instead of falling back early");
  assert.deepEqual(pushed, [], "never routes to home's identically named task");

  const scopedWork = scopePartsForHost(
    { meta: { serverId: "work", name: "Work", capabilities: [] }, tasks: [{ id: "same", title: "Work task" }] },
    "work",
    "Work",
    "home",
  ) as MissionAppState["parts"];
  pooled[1] = { pairing: { serverId: "work" }, link: "online", synced: true, parts: scopedWork };
  setState({ parts: { tasks: [...(state.parts.tasks ?? []), ...(scopedWork.tasks ?? [])] } });
  await until(() => pushed.length === 1);
  assert.deepEqual(replaced, ["/"]);
  assert.deepEqual(pushed, [{ pathname: "/task/[id]", params: { id: idForHost("work", "same", "home") } }]);
  await screen.unmount();

  // 2. Shared review task in unified mode routes to /work/tasks with scoped projectId & taskId.
  reset();
  const sharedWork = scopePartsForHost(
    {
      meta: { serverId: "work", name: "Work", capabilities: [] },
      tasks: [{ id: "rev1", projectId: "proj1", title: "Review me", status: "review", sharedReview: true }],
    },
    "work",
    "Work",
    "home",
  ) as MissionAppState["parts"];
  pooled[1] = { pairing: { serverId: "work" }, link: "online", synced: true, parts: sharedWork };
  setState({ parts: { tasks: [...(state.parts.tasks ?? []), ...(sharedWork.tasks ?? [])] } });
  params = { host: "work", kind: "task", id: "rev1" };
  screen = await mount(el(OpenMission));
  await until(() => pushed.length === 1);
  assert.deepEqual(replaced, ["/"]);
  assert.deepEqual(pushed, [{
    pathname: "/work/tasks",
    params: { projectId: idForHost("work", "proj1", "home"), taskId: idForHost("work", "rev1", "home") },
  }]);
  await screen.unmount();

  // 3. Bounded fallback when second unified computer never syncs (never opens primary's item).
  reset();
  pooled[1] = { pairing: { serverId: "work" }, link: "connecting", synced: false, parts: {} };
  setState({ parts: { tasks: [{ id: "same", title: "Home task", hostId: "home" }] as any } });
  params = { host: "work", kind: "task", id: "same" };
  screen = await mount(el(OpenMission));
  await until(() => replaced.length === 1);
  assert.deepEqual(replaced, ["/"]);
  assert.deepEqual(pushed, []);
  await screen.unmount();

  // 4. Unified preference on with excluded computer (only 1 included host -> state.unified is false):
  // never calls switchToHost or disables Unified; falls back to Home immediately.
  reset();
  unifiedPref = true;
  pooled = [];
  setState({ unified: false, pairing: { serverId: "home" }, synced: true, parts: { tasks: [{ id: "same" }] as any } });
  params = { host: "work", kind: "task", id: "same" };
  screen = await mount(el(OpenMission));
  await until(() => replaced.length === 1);
  assert.deepEqual(switched, []);
  assert.deepEqual(woken, []);
  assert.deepEqual(replaced, ["/"]);
  assert.deepEqual(pushed, []);
  await screen.unmount();

  // 5. Single-host mode: switches to paired target host, waits for its live sync, and routes sharedReview + chat.
  reset();
  unifiedPref = false;
  setState({
    unified: false,
    pairing: { serverId: "home" },
    synced: true,
    parts: { meta: { serverId: "home", name: "Home", capabilities: [] }, tasks: [{ id: "rev1", projectId: "p-home", sharedReview: true }] as any },
  });
  params = { host: "work", kind: "task", id: "rev1" };
  screen = await mount(el(OpenMission));
  await settle();
  assert.deepEqual(switched, ["work"]);
  assert.deepEqual(replaced, [], "waits for switched host live sync");
  setState({
    synced: true,
    parts: { meta: { serverId: "work", name: "Work", capabilities: [] }, tasks: [{ id: "rev1", projectId: "p-work", sharedReview: true }] as any },
  });
  await until(() => pushed.length === 1);
  assert.deepEqual(replaced, ["/"]);
  assert.deepEqual(pushed, [{ pathname: "/work/tasks", params: { projectId: "p-work", taskId: "rev1" } }]);
  await screen.unmount();

  // 6. Unmounting while waiting cancels cleanly without routing on late sync.
  reset();
  setState({ unified: false, pairing: { serverId: "work" }, synced: false, parts: {} });
  params = { host: "work", kind: "chat", id: "c1", at: "0" };
  screen = await mount(el(OpenMission));
  await settle();
  await screen.unmount();
  setState({
    synced: true,
    parts: {
      meta: { serverId: "work", name: "Work", capabilities: [] },
      chats: [{ id: "c1", inboxActions: [{ at: 0, kind: "question", time: 1, key: "k" }] }] as any,
    },
  });
  await settle();
  assert.deepEqual(replaced, []);
  assert.deepEqual(pushed, []);
  assert.deepEqual(chatsOpened, []);
});

test("OpenMission works end-to-end against the real Unified pool in link.ts without dropping a slow second host", async (t) => {
  function stub(path: string, exports: unknown) {
    const id = load.resolve(path);
    const mod = new Module(id);
    mod.exports = exports;
    mod.loaded = true;
    load.cache[id] = mod;
  }

  type Peer = { onParts(parts: Record<string, unknown>): void; onState(link: string): void };
  const peers = new Map<string, Peer>();
  let stops = 0;
  const prefs = { unifiedHosts: true, primaryHost: null, excludedUnifiedHosts: [], settingsHost: null };

  stub("react-native", { AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) }, Platform: { OS: "ios" } });
  stub("expo-device", {});
  stub("expo-network", {});
  stub("expo-crypto", { getRandomBytes: (n: number) => new Uint8Array(n) });
  stub("expo/fetch", { fetch: async () => { throw Error("unexpected network"); } });
  stub("../src/state/nearby", {});
  stub("../src/state/presence", {});
  stub("../modules/botkins-cipher", { nativeCipher: null });
  stub("../src/state/bootCache", { readBootCache: () => null, writeBootCache: async () => {}, forgetBootCache() {} });
  stub("../src/state/prefs", { usePrefs: { getState: () => prefs, subscribe: () => () => {} }, loadPrefs: async () => {}, setPrefs: () => assert.fail("unexpected setPrefs") });
  stub("../src/state/chatPrefs", { useChatPrefs: { subscribe() {}, getState: () => ({ textStreaming: true }) }, loadChatPrefs: async () => {}, textMode: () => "chunks" });
  stub("../src/state/keep", {
    keep: async () => {},
    forget: async () => {},
    readKept: async (key: string) => {
      const ids = ["home", "work"];
      if (key === "botkins.computers.v1") return JSON.stringify({ current: "home", ids });
      const serverId = ids.find((id) => key.endsWith(id));
      return serverId ? JSON.stringify({ serverId, secretKey: "s", serverKey: "k", name: serverId, deviceId: "phone", hosts: ["localhost"] }) : null;
    },
  });
  stub("../src/link/client", {
    LinkError: class extends Error {},
    LinkClient: class {
      state = "connecting";
      constructor(private pairing: { serverId: string }, options: Peer) { peers.set(pairing.serverId, options); }
      start() {}
      stop() { stops++; }
      watch() {}
      watchReasoning() {}
      textStreamingChanged() {}
      rest() {}
      wake() {}
    },
  });

  const { boot, pooledEntries, wakeShortcutHost } = load("../src/state/link");
  const { useApp } = load("../src/state/store");
  await boot();

  const home = peers.get("home")!;
  const work = peers.get("work")!;
  assert.ok(home && work);

  // Primary "home" syncs first with an identically named task "same".
  home.onState("online");
  home.onParts({
    meta: { serverId: "home", name: "Home", capabilities: [] },
    bots: [],
    chats: [],
    tasks: [{ id: "same", title: "Home task", status: "review" }],
    live: live(),
  });
  assert.equal(useApp.getState().synced, true);
  assert.equal(useApp.getState().unified, true);

  const replaced: unknown[] = [];
  const pushed: unknown[] = [];
  const OpenMission = phoneModule("../src/features/open/OpenMission", {
    "expo-router": {
      router: {
        replace: (href: unknown) => replaced.push(href),
        push: (href: unknown) => pushed.push(href),
      },
      useLocalSearchParams: () => ({ host: "work", kind: "task", id: "same" }),
    },
    "@/features/chat/navigate": { openChat: () => assert.fail("unexpected openChat") },
    "@/state/link": { pooledEntries, wakeShortcutHost },
    "@/state/prefs": { usePrefs: { getState: () => prefs } },
    "@/state/store": { useApp },
    "@/ui": { Loading: () => null },
    "./missionRoute": realMissionRoute,
    "./opening": { showStart: () => replaced.push("/"), switchToHost: async () => assert.fail("must not switch hosts in unified mode") },
  }).default;

  const screen = await mount(el(OpenMission));
  t.after(() => screen.unmount());
  await settle();
  assert.deepEqual(replaced, [], "still waiting for work to sync");
  assert.deepEqual(pushed, [], "did not route to home's task");

  // Secondary "work" syncs live now (triggers refreshUnifiedStatus then pushMergedUnifiedParts).
  work.onState("online");
  work.onParts({
    meta: { serverId: "work", name: "Work", capabilities: [] },
    bots: [],
    chats: [],
    tasks: [{ id: "same", title: "Work task", status: "review" }],
    live: live(),
  });

  await until(() => pushed.length === 1);
  assert.deepEqual(replaced, ["/"]);
  assert.deepEqual(pushed, [{ pathname: "/task/[id]", params: { id: idForHost("work", "same", "home") } }]);
  assert.equal(useApp.getState().unified, true);
  assert.equal(useApp.getState().pairing?.serverId, "home");
  assert.equal(stops, 0);
});
