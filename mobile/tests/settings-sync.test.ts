// Cross-device settings sync on mobile:
// - Host -> phone sync for appearance, chatDisplay and downloadable faces. Navigation stays local.
// - Phone -> host sync without echo loops
// - Unified multi-host fan-out for synced preferences
// - Member-safe per-person storage for chatDisplay and carouselOrder over LinkHost
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { create } from "zustand";
import {
  applyCanonicalCarouselOrder,
  canonicalBotRef,
  hostAppearanceToMobilePrefs,
  missingDownloadedFaceIds,
  mobileMenuToSidebar,
  mobilePrefsToHostAppearance,
  sidebarToMobileMenu,
  SYNC_SETTINGS_CAP,
} from "../link-host/settings-sync.mjs";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import { routeMobileCall } from "../src/state/unified";
import { useApp } from "../src/state/store";
import { getFaces, setFaces } from "../src/data/downloadedFaces";
import type { AvatarLayers } from "../../desktop/src/shared/generatedAvatar";
import { phoneModule } from "./render-phone";

test("mobile unified routing fans out synced preferences to all pooled hosts", () => {
  const routed = routeMobileCall("setPreferences", [{ appearance: { theme: "dark" }, approval: "read" }], {
    primaryId: "hostA",
    settingsHostId: "hostB",
    poolIds: ["hostA", "hostB"],
  });
  assert.equal(routed.kind, "fanout");
  assert.deepEqual(routed.calls, [
    { hostId: "hostA", args: [{ appearance: { theme: "dark" } }] },
    { hostId: "hostB", args: [{ appearance: { theme: "dark" }, approval: "read" }] },
  ]);

  const carouselRouted = routeMobileCall("setPreferences", [{ carouselOrder: ["hostB::b1", "hostA::a1"] }], {
    primaryId: "hostA",
    settingsHostId: null,
    poolIds: ["hostA", "hostB"],
  });
  assert.equal(carouselRouted.kind, "fanout");
  assert.deepEqual(carouselRouted.calls, [
    { hostId: "hostA", args: [{ carouselOrder: ["hostB::b1", "hostA::a1"] }] },
    { hostId: "hostB", args: [{ carouselOrder: ["hostB::b1", "hostA::a1"] }] },
  ]);
});

test("mobile settingsSync reconciles incoming host settings, auto-downloads missing faces, and pushes local changes without echo loops", async (t) => {
  const pushed: unknown[] = [];
  const ensured: string[][] = [];
  const installed: string[] = [];
  const prefsStore = create(() => ({
    mode: "system" as "system" | "light" | "dark",
    lightTheme: "ink",
    darkTheme: "ink",
    themePicked: false,
    backdrop: "clean" as const,
    thinkingStyle: "bands",
    textSize: 16,
    font: "system" as const,
    fontPicked: false,
    agentMessages: "canvas" as "canvas" | "bubbles",
    agentBubbleColor: "theme",
    avatarAnimations: true,
    bar: ["chats", "work"] as ("chats" | "spaces" | "work" | "market")[],
    allOrder: ["chats", "work", "spaces", "market", "projects", "tasks", "routines", "activity", "models", "tools", "skills", "wiki", "usage", "settings"],
    allHidden: [] as string[],
  }));
  const chatStore = create(() => ({
    realtimeReactions: true,
    work: "full" as "off" | "lines" | "full",
    updates: true,
    completionPosition: "latest" as "latest" | "beginning",
    botTap: "main" as "main" | "latest" | "new",
    richCards: true,
    markdown: true,
    highlight: true,
    wrapCode: false,
    timestamps: false,
  }));
  const prefsListeners = new Set<(patch: Record<string, unknown>, before: Record<string, unknown>) => void>();
  const chatListeners = new Set<(patch: Record<string, unknown>) => void>();
  const prefsStub = {
    usePrefs: prefsStore,
    setPrefs: (patch: Record<string, unknown>) => {
      const before = prefsStore.getState();
      prefsStore.setState(patch);
      for (const l of prefsListeners) l(patch, before);
    },
    onPrefsPatch: (l: (patch: Record<string, unknown>, before: Record<string, unknown>) => void) => {
      prefsListeners.add(l);
      return () => prefsListeners.delete(l);
    },
  };
  const chatStub = {
    useChatPrefs: chatStore,
    setChatPrefs: (patch: Record<string, unknown>) => {
      chatStore.setState(patch);
      for (const l of chatListeners) l(patch);
    },
    onChatPrefsPatch: (l: (patch: Record<string, unknown>) => void) => {
      chatListeners.add(l);
      return () => chatListeners.delete(l);
    },
  };
  const syncMod = phoneModule("../src/state/settingsSync", {
    "@/data/downloadedFaces": { getFaces: () => new Map() },
    "@/state/faceFiles": { ensureFaces: async (ids: string[]) => void ensured.push(ids), installAvatar: async (id: string) => installed.push(id) },
    "@/state/link": {
      api: { setPreferences: async (patch: unknown) => void pushed.push(patch) },
      callHost: async (id: string, method: string) => method === "avatars.read" && id === "home" ? { id: faceKey } : undefined,
      pooledEntries: () => [],
    },
    "@/state/prefs": prefsStub,
    "@/state/chatPrefs": chatStub,
    "@/state/store": { useApp },
  }) as typeof import("../src/state/settingsSync");

  t.after(() => {
    useApp.setState({ synced: false, link: "offline", parts: {} } as never);
    syncMod.resetSettingsSyncCursors();
  });

  const faceKey = "face-" + "a".repeat(64);
  syncMod.startSettingsSync();

  // Incoming host update applies appearance and chatDisplay without pushing back.
  useApp.setState({
    synced: true,
    link: "online",
    unified: false,
    pairing: { serverId: "srv1" } as never,
    parts: {
      meta: { capabilities: [SYNC_SETTINGS_CAP], you: { kind: "owner" } },
      bots: [{ id: "pip", name: "Pip", look: { head: faceKey, palette: "original" } }],
      settings: {
        appearance: {
          theme: "dark",
          colorTheme: "fern",
          darkColorTheme: "bluebell",
          themePicked: true,
          backdrop: "mesh",
          thinkingStyle: "crew",
          font: "lora",
          fontPicked: true,
          textSize: "large",
          agentMessages: "bubbles",
          agentBubble: "#2563eb",
          avatarAnimations: false,
        },
        sidebar: {
          order: ["Home", "Market", "Chats", "Work", "Spaces", "Wiki", "Projects", "Tasks", "Routines", "Activity", "Usage", "Today"],
          hidden: ["Today", "Work", "Spaces", "Wiki", "Projects", "Tasks", "Routines", "Activity", "Usage"],
          collapsed: true,
        },
        chatDisplay: {
          realtimeReactions: false,
          steps: "folded",
          thinking: "hidden",
          updates: false,
          foldFinishedSteps: false,
          completionPosition: "beginning",
          botTap: "new",
          richCards: false,
          markdown: false,
          highlight: false,
          wrapCode: true,
          timestamps: true,
        },
      },
    },
  } as never);

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ensured, [[faceKey]], "missing downloadable face is queued for automatic install");
  syncMod.applyHostSettingsSync({ ...useApp.getState(), pairing: { serverId: "home" }, parts: {
    bots: [{ look: { head: faceKey } }], meta: { you: { kind: "owner" }, capabilities: ["generated-avatars-v1"] },
  } } as never);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(installed, [faceKey]);
  assert.equal(ensured.length, 1, "private generated artwork did not use the public catalog");
  assert.equal(pushed.length, 0, "applying host settings must not echo back to host");
  assert.equal(prefsStore.getState().mode, "dark");
  assert.equal(prefsStore.getState().lightTheme, "fern");
  assert.equal(prefsStore.getState().darkTheme, "bluebell");
  assert.equal(prefsStore.getState().backdrop, "mesh");
  assert.equal(prefsStore.getState().thinkingStyle, "crew");
  assert.equal(prefsStore.getState().textSize, 18);
  assert.equal(prefsStore.getState().agentMessages, "bubbles");
  assert.equal(prefsStore.getState().agentBubbleColor, "#2563eb");
  assert.equal(prefsStore.getState().avatarAnimations, true, "Animations stays per device: the computer's switch never moves the phone's");
  assert.deepEqual(prefsStore.getState().bar, ["chats", "work"]);
  assert.equal(prefsStore.getState().allOrder[0], "chats");
  prefsStub.setPrefs({ bar: ["chats"], allOrder: ["market", "work"] });
  assert.deepEqual(pushed, [], "mobile navigation never edits the desktop sidebar");
  assert.equal(chatStore.getState().work, "lines", "an older computer's pair (folded steps, hidden thinking) is Work in chat Lines");
  assert.equal(chatStore.getState().updates, false);
  assert.equal(chatStore.getState().botTap, "new");
  assert.equal(chatStore.getState().richCards, true, "an old host cannot switch back to title-only history");
  assert.equal(chatStore.getState().timestamps, true);
  assert.equal(chatStore.getState().realtimeReactions, false);

  // User changes on mobile push back to the host.
  chatStub.setChatPrefs({ defaultProject: "rh~work~p" });
  assert.equal(pushed.length, 0, "the default project stays on this phone");
  prefsStub.setPrefs({ mode: "light", backdrop: "grid", thinkingStyle: "juggle", avatarAnimations: false });
  chatStub.setChatPrefs({ work: "off", updates: true, realtimeReactions: true });
  assert.equal(pushed.length, 2);
  assert.deepEqual(pushed[0], { appearance: { theme: "light", backdrop: "grid", thinkingStyle: "juggle" } }, "the phone's Animations switch is not sent");
  assert.deepEqual(pushed[1], { chatDisplay: { steps: "folded", thinking: "hidden", updates: true, realtimeReactions: true }, showUpdates: true }, "a computer from before Work in chat gets the old pair");

  // That computer sends the pair back: Off has no pair of its own, and the phone keeps it.
  const settings = (useApp.getState().parts as { settings: Record<string, unknown> }).settings;
  useApp.setState({ parts: { ...useApp.getState().parts, settings: { ...settings, chatDisplay: { ...(settings.chatDisplay as object), steps: "folded", thinking: "hidden", updates: true } } } } as never);
  assert.equal(chatStore.getState().work, "off");

  // A computer with "work-in-chat-v1" gets the one choice, and its own choice comes back as it is.
  useApp.setState({ parts: { ...useApp.getState().parts, meta: { capabilities: [SYNC_SETTINGS_CAP, "work-in-chat-v1"], you: { kind: "owner" } } } } as never);
  chatStub.setChatPrefs({ work: "full" });
  assert.deepEqual(pushed[2], { chatDisplay: { work: "full" } });
  const now = (useApp.getState().parts as { settings: Record<string, unknown> }).settings;
  useApp.setState({ parts: { ...useApp.getState().parts, settings: { ...now, chatDisplay: { ...(now.chatDisplay as object), work: "lines", steps: "folded", thinking: "folded" } } } } as never);
  assert.equal(chatStore.getState().work, "lines", "another device chose Lines");
  assert.equal(pushed.length, 3, "applying it sends nothing back");

  // Older host (work-in-chat-v1 only, no chat-display-switches-v1): toggling Tool calls never sends an unknown key.
  chatStub.setChatPrefs({ tools: false });
  assert.equal(pushed.length, 3, "older host without chat-display-switches-v1 is not sent chatDisplay.tools");

  // Newer host with chat-display-switches-v1 round-trips showThinking and tools alongside work without echo loops.
  useApp.setState({ parts: { ...useApp.getState().parts, meta: { capabilities: [SYNC_SETTINGS_CAP, "work-in-chat-v1", "chat-display-switches-v1"], you: { kind: "owner" } } } } as never);
  chatStub.setChatPrefs({ showThinking: false });
  assert.deepEqual(pushed[3], { chatDisplay: { showThinking: false }, showThinking: false });
  chatStub.setChatPrefs({ tools: true });
  assert.deepEqual(pushed[4], { chatDisplay: { tools: true } });
  const withSwitches = (useApp.getState().parts as { settings: Record<string, unknown> }).settings;
  useApp.setState({
    parts: {
      ...useApp.getState().parts,
      settings: {
        ...withSwitches,
        chatDisplay: { ...(withSwitches.chatDisplay as object), work: "full", updates: false, showThinking: true, tools: false },
      },
    },
  } as never);
  assert.equal(chatStore.getState().work, "full");
  assert.equal(chatStore.getState().updates, false);
  assert.equal(chatStore.getState().showThinking, true);
  assert.equal(chatStore.getState().tools, false);
  assert.equal(pushed.length, 5, "applying synced switches sends nothing back");
});

test("a failed private avatar stays private, and a late owner host retries only its own faces", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  const [broken, good, market, late] = ["a", "b", "c", "d"].map(char => "face-" + char.repeat(64));
  const bots = [broken, good, market, late].map(head => ({ hostId: head === late ? "second" : "first", look: { head } }));
  const meta = { capabilities: ["generated-avatars-v1"], you: { kind: "owner" } };
  const first = { pairing: { serverId: "first" }, link: "online", synced: true, parts: { meta } };
  const second = { pairing: { serverId: "second" }, link: "offline", synced: false, parts: { meta } };
  const reads: string[] = [], downloads: string[] = [], installed: string[] = [];
  const store = create(() => ({ synced: true, unified: true, pendingBaselines: ["second"], unifiedHosts: [], parts: { bots } }));
  const sync = phoneModule("../src/state/settingsSync", {
    "@/state/store": { useApp: store },
    "@/state/prefs": { onPrefsPatch() {} },
    "@/state/chatPrefs": { onChatPrefsPatch() {} },
    "@/data/downloadedFaces": { getFaces: () => new Map() },
    "@/state/faceFiles": { ensureFaces: async (ids: string[]) => downloads.push(...ids), installAvatar: async (id: string) => installed.push(id) },
    "@/state/link": {
      pooledEntries: () => [first, second],
      callHost: async (host: string, _method: string, { id }: { id: string }) => {
        reads.push(host + ":" + id[5]);
        if (id === broken) throw Error("damaged face");
        return id === market ? null : { id };
      },
    },
  }) as typeof import("../src/state/settingsSync");
  sync.startSettingsSync();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(installed, [good]);
  assert.deepEqual(downloads, [market]);
  second.link = "online";
  second.synced = true;
  store.setState({ unifiedHosts: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(installed, [good], "wait for the live baseline instead of using cached metadata");
  store.setState({ pendingBaselines: [] });
  await new Promise(resolve => setImmediate(resolve));
  store.setState({ parts: { bots: [...bots] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(installed, [good, late]);
  assert.deepEqual(reads, ["first:a", "first:b", "first:c", "second:d"]);
  assert.equal(warnings.mock.calls.filter(call => call.arguments[1]?.message === "damaged face").length, 1);
  assert.deepEqual(downloads, [market]);
});

test("mobile loadChatPrefs defaults new users to all three switches on and migrates from each Work in chat value", async () => {
  const loadWith = async (saved: Record<string, unknown> | null) => {
    const mod = phoneModule("../src/state/chatPrefs", {
      "react-native": { Platform: { OS: "ios" } },
      "@/state/keep": { readKept: async () => (saved ? JSON.stringify(saved) : null), keep: async () => {} },
    }) as typeof import("../src/state/chatPrefs");
    await mod.loadChatPrefs();
    return mod.useChatPrefs.getState();
  };
  const fresh = await loadWith(null);
  assert.deepEqual([fresh.work, fresh.updates, fresh.showThinking, fresh.tools], ["lines", true, true, true]);
  const off = await loadWith({ work: "off", updates: false });
  assert.deepEqual([off.work, off.updates, off.showThinking, off.tools], ["off", false, true, true]);
  const lines = await loadWith({ work: "lines", updates: true });
  assert.deepEqual([lines.work, lines.updates, lines.showThinking, lines.tools], ["lines", true, true, true]);
  const full = await loadWith({ work: "full", updates: false });
  assert.deepEqual([full.work, full.updates, full.showThinking, full.tools], ["full", false, true, true]);
});

test("an old saved chat record takes the new completion position, and a chosen one is kept", async () => {
  const loadWith = async (saved: Record<string, unknown> | null) => {
    const kept: Record<string, unknown>[] = [];
    const mod = phoneModule("../src/state/chatPrefs", {
      "react-native": { Platform: { OS: "ios" } },
      "@/state/keep": { readKept: async () => (saved ? JSON.stringify(saved) : null), keep: async (_key: string, value: string) => { kept.push(JSON.parse(value)); } },
    }) as typeof import("../src/state/chatPrefs");
    await mod.loadChatPrefs();
    return { mod, kept, position: () => mod.useChatPrefs.getState().completionPosition };
  };
  assert.equal((await loadWith(null)).position(), "beginning");
  // The whole record was written, so this "latest" is the old default.
  const old = await loadWith({ work: "lines", completionPosition: "latest" });
  assert.equal(old.position(), "beginning");
  assert.equal((await loadWith({ completionPosition: "beginning" })).position(), "beginning");
  assert.equal((await loadWith({ completionPosition: "latest", completionPicked: true })).position(), "latest");
  // A choice made now is marked, and survives the next start.
  old.mod.setChatPrefs({ completionPosition: "latest" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await loadWith(old.kept.at(-1)!)).position(), "latest");
});

test("mobile ensureFaces downloads missing faces once and works offline afterward", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "botkins-mobile-ensure-"));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    setFaces([]);
  });
  class Path {
    uri: string;
    constructor(dir: string | Path, name: string) {
      this.uri = join(typeof dir === "string" ? dir : dir.uri, name);
    }
    get name() { return basename(this.uri); }
    get exists() { return existsSync(this.uri); }
    delete() { rmSync(this.uri, { recursive: true, force: true }); }
  }
  class Directory extends Path {
    create() { mkdirSync(this.uri, { recursive: true }); }
    list() { return readdirSync(this.uri).map((name) => new Directory(this, name)); }
    async move(dest: Directory) { renameSync(this.uri, dest.uri); this.uri = dest.uri; }
  }
  class File extends Path {
    create() { writeFileSync(this.uri, ""); }
    async write(bytes: string | Uint8Array) { writeFileSync(this.uri, bytes); }
    textSync() { return readFileSync(this.uri, "utf8"); }
  }
  const key = "face-" + "b".repeat(64);
  let listCalls = 0;
  let fileCalls = 0;
  const store = phoneModule("../src/state/faceFiles", {
    "expo-file-system": { Directory, File, Paths: { document: home } },
    "expo-crypto": {},
    "../../link-host/face-market.mjs": {
      isFaceId: (v: string) => /^face-[0-9a-f]{64}$/.test(v),
      listFaces: async () => {
        listCalls++;
        return [{ key, slug: "bud", name: "Bud", collection: "Bloubs", preview: "https://example/p.webp", manifest: {} }];
      },
      readFace: async () => ({
        name: "Bud",
        geometry: { tx: 0, ty: 0, scale: 1, left: 90, right: 140, y: 120 },
        colors: { ink: "#111111", shell: "#555555", own: ["#111111", "#222222", "#333333", "#444444"] },
        original: "original.webp",
        layers: { shell: "layers/shell.webp" },
      }),
      faceFile: async () => {
        fileCalls++;
        return new Uint8Array([1, 2, 3]);
      },
    },
    "@/data/downloadedFaces": { getFaces, setFaces },
  }) as typeof import("../src/state/faceFiles");

  await store.ensureFaces([key]);
  assert.equal(listCalls, 1);
  assert.equal(fileCalls, 2);
  assert.equal(getFaces().get(key)?.head.name, "Bud");

  // Re-ensuring an already installed face makes zero network requests.
  await store.ensureFaces([key]);
  assert.equal(listCalls, 1);
  assert.equal(fileCalls, 2);

  const privateId = "face-" + "c".repeat(64);
  const webp = "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQvfIXpP+BiOh/AAA=";
  const face: AvatarLayers = {
    id: privateId, name: "New face", original: webp, layers: { shell: webp, paper: webp },
    geometry: { tx: 0, ty: 0, scale: 1, left: 80, right: 140, y: 120 },
    colors: { shell: "#112233", ink: "#222222", own: ["#112233", "#445566", "#ffffcc", "#222222"] },
  };
  await assert.rejects(store.installAvatar(privateId, { ...face, original: btoa("<svg/>") }), /Unsupported avatar image/);
  await store.installAvatar(privateId, face);
  await store.purgeFaces();
  setFaces([]);
  store.loadFaces();
  assert.ok(getFaces().get(privateId)?.generated, "clearing downloads keeps the private library after restart");
  assert.ok(!getFaces().has(key));
});

test("end-to-end LinkHost syncs appearance, sidebar, chatDisplay, and carouselOrder across two paired owner clients", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-sync-e2e-"));
  const backend = new MockBackend({ speed: 0.05 });
  const host = new LinkHost({ relay: false, dir, port: 0, backend, extraHosts: ["127.0.0.1"] });
  await host.setEnabled(true);
  t.after(async () => {
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const fetcher = fetch as unknown as FetchLike;
  const loopback = "127.0.0.1:" + host.port;

  const pairDevice = async (name: string, platform: string) => {
    const code = host.startPairing().code;
    return pair(fetcher, { hosts: [loopback], code }, { name, platform });
  };
  const phonePairing = await pairDevice("Colt iPhone", "ios");
  const desktopPairing = await pairDevice("Colt Mac", "darwin");

  const phoneParts: Record<string, unknown> = {};
  const desktopParts: Record<string, unknown> = {};
  const phone = new LinkClient(phonePairing, {
    fetch: fetcher,
    onParts: (p) => Object.assign(phoneParts, p),
    onState: () => {},
  });
  const desktop = new LinkClient(desktopPairing, {
    fetch: fetcher,
    onParts: (p) => Object.assign(desktopParts, p),
    onState: () => {},
  });
  t.after(() => {
    phone.stop();
    desktop.stop();
  });
  phone.start();
  desktop.start();

  const waitFor = async (check: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for sync");
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  await waitFor(() => !!phoneParts.settings && !!desktopParts.settings);

  // Phone changes appearance, menu sidebar, chatDisplay, and carouselOrder -> desktop receives all four.
  await phone.call("setPreferences", {
    appearance: { theme: "dark", colorTheme: "fern", backdrop: "mesh", thinkingStyle: "juggle" },
    sidebar: { order: ["Home", "Market", "Work", "Chats", "Today", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Activity", "Usage"], hidden: ["Today", "Chats", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Activity", "Usage"] },
    chatDisplay: { steps: "folded", thinking: "hidden", botTap: "latest", timestamps: true, realtimeReactions: false },
    carouselOrder: [canonicalBotRef("srv1", "scout"), canonicalBotRef("srv1", "pip")],
  });

  await waitFor(() => {
    const s = desktopParts.settings as Record<string, any> | undefined;
    return (
      s?.appearance?.theme === "dark" &&
      s?.appearance?.colorTheme === "fern" &&
      s?.appearance?.thinkingStyle === "juggle" &&
      s?.sidebar?.order?.[1] === "Market" &&
      s?.chatDisplay?.steps === "folded" &&
      s?.chatDisplay?.botTap === "latest" &&
      s?.chatDisplay?.realtimeReactions === false &&
      s?.carouselOrder?.[0] === "srv1::scout"
    );
  });

  // Verify pure shared helper exports stay consistent.
  assert.ok(Array.isArray(missingDownloadedFaceIds([], new Set())));
  assert.ok(hostAppearanceToMobilePrefs({ theme: "dark" })?.mode === "dark");
  assert.ok(mobilePrefsToHostAppearance({ mode: "light" })?.theme === "light");
  // A computer from before these styles keeps an old one, which the phone leaves alone.
  assert.equal(hostAppearanceToMobilePrefs({ theme: "dark", thinkingStyle: "orbit" })?.thinkingStyle, undefined);
  assert.ok(sidebarToMobileMenu({ order: ["Home", "Work"], hidden: [] })?.bar.includes("work"));
  assert.ok(mobileMenuToSidebar({ bar: ["work"], allOrder: ["work"] }).order.includes("Work"));
  assert.deepEqual(applyCanonicalCarouselOrder(["a", "b"], ["b", "a"], (x) => [x]), ["b", "a"]);
});
