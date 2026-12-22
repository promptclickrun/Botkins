// Cross-device settings sync tests:
// - Downloadable faces auto-download (`ensure`) on desktop
// - Synced `chatDisplay` and `carouselOrder` preferences (validation, persistence, legacy flags, CLI coverage)
// - Menu layout (`sidebar <-> mobile bar/allOrder`) mapping and round-trip
// - Appearance mapping (`desktop <-> mobile`)
// - Remote host `splitPreferences` / `snapshotOf` behavior for synced vs local-only settings
// - Desktop `rowBots` (Home's roster) canonical carousel ordering across single-host and unified mode
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { downloadedFaces } from "../desktop/downloaded-faces.mjs";
import { MARKET, faceId } from "../desktop/link/face-market.mjs";
import {
  applyCanonicalCarouselOrder,
  canonicalBotRef,
  carouselOrderField,
  CHAT_DISPLAY_SWITCHES_CAP,
  chatDisplayField,
  DEFAULT_CHAT_DISPLAY,
  hostAppearanceToMobilePrefs,
  missingDownloadedFaceIds,
  mobileMenuToSidebar,
  mobilePrefsToHostAppearance,
  sidebarToMobileMenu,
  SYNC_SETTINGS_CAP,
} from "../desktop/link/settings-sync.mjs";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";
import { splitPreferences, snapshotOf } from "../desktop/remotehosts.mjs";
import { linkCapabilities } from "../desktop/runtime.mjs";
import { PREFERENCES } from "../desktop/terminal/control-prefs.mjs";
import { orderedRowBots } from "../src/botRowOrder.ts";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";

test("sync-settings-v1 is advertised and preferences validate chatDisplay and carouselOrder", (t) => {
  assert.ok(linkCapabilities().includes(SYNC_SETTINGS_CAP));
  assert.ok(linkCapabilities().includes(CHAT_DISPLAY_SWITCHES_CAP));
  assert.ok("chatDisplay.steps" in PREFERENCES);
  assert.ok("chatDisplay.thinking" in PREFERENCES);
  assert.ok("chatDisplay.showThinking" in PREFERENCES);
  assert.ok("chatDisplay.tools" in PREFERENCES);
  assert.ok("chatDisplay.botTap" in PREFERENCES);
  assert.ok("carouselOrder" in PREFERENCES);

  const switchesNext = changeSettings(defaultSettings, {
    chatDisplay: { work: "full", updates: false, showThinking: false, tools: true },
  });
  assert.equal(switchesNext.chatDisplay.work, "full");
  assert.equal(switchesNext.chatDisplay.updates, false);
  assert.equal(switchesNext.chatDisplay.showThinking, false);
  assert.equal(switchesNext.chatDisplay.tools, true);
  assert.equal(switchesNext.showUpdates, false);
  assert.equal(switchesNext.showThinking, false);
  assert.throws(() => changeSettings(defaultSettings, { chatDisplay: { showThinking: "nope" } }), /showThinking/);
  assert.throws(() => changeSettings(defaultSettings, { chatDisplay: { tools: "nope" } }), /tools/);

  const next = changeSettings(defaultSettings, {
    chatDisplay: { steps: "folded", thinking: "hidden", updates: false, completionPosition: "beginning", botTap: "latest", timestamps: true },
    carouselOrder: ["srv1::pip", "srv2::scout", "srv1::pip"],
  });
  assert.equal(next.chatDisplay.steps, "folded");
  assert.equal(next.chatDisplay.thinking, "hidden");
  assert.equal(next.chatDisplay.updates, false);
  assert.equal(next.chatDisplay.completionPosition, "beginning");
  assert.equal(next.chatDisplay.botTap, "latest");
  assert.equal(next.chatDisplay.timestamps, true);
  // Legacy flags stay aligned for older clients.
  assert.equal(next.showUpdates, false);
  assert.equal(next.showThinking, false);
  // Duplicates are stripped in carouselOrder.
  assert.deepEqual(next.carouselOrder, ["srv1::pip", "srv2::scout"]);

  assert.throws(() => changeSettings(defaultSettings, { chatDisplay: { steps: "invalid" } }), /steps/);
  assert.throws(() => changeSettings(defaultSettings, { carouselOrder: "not-an-array" }), /carousel order/);

  // Persists across workspace reload.
  const dir = tempDir(t);
  const ws = new Workspace(dir, fakeClient().client, () => {});
  ws.setPreferences({ chatDisplay: { steps: "failed", botTap: "new" }, carouselOrder: ["a", "b"] });
  const reloaded = new Workspace(dir, fakeClient().client, () => {});
  assert.equal(reloaded.state.settings.chatDisplay.steps, "failed");
  assert.equal(reloaded.state.settings.chatDisplay.botTap, "new");
  assert.deepEqual(reloaded.state.settings.carouselOrder, ["a", "b"]);

  ws.setPreferences({ chatDisplay: { work: "lines", updates: false, showThinking: false, tools: true } });
  const reloadedSwitches = new Workspace(dir, fakeClient().client, () => {});
  assert.equal(reloadedSwitches.state.settings.chatDisplay.work, "lines");
  assert.equal(reloadedSwitches.state.settings.chatDisplay.updates, false);
  assert.equal(reloadedSwitches.state.settings.chatDisplay.showThinking, false);
  assert.equal(reloadedSwitches.state.settings.chatDisplay.tools, true);
});

test("splitPreferences sends synced settings to both local and remote, while keeping local-only settings local", () => {
  const split = splitPreferences({
    appearance: { theme: "dark" },
    sidebar: { order: ["Home", "Work", "Chats"], hidden: ["Market"] },
    chatDisplay: { steps: "folded" },
    carouselOrder: ["srv::a", "srv::b"],
    background: { keepRunning: false },
    approval: "read",
  });
  assert.deepEqual(Object.keys(split.own).sort(), ["appearance", "background", "carouselOrder", "chatDisplay", "sidebar"]);
  assert.deepEqual(Object.keys(split.theirs).sort(), ["appearance", "approval", "carouselOrder", "chatDisplay", "sidebar"]);

  const snap = snapshotOf(
    {
      settings: {
        appearance: { theme: "dark" },
        sidebar: { order: ["Home", "Work"], hidden: [] },
        chatDisplay: { steps: "folded" },
        carouselOrder: ["srv::b", "srv::a"],
        background: { keepRunning: true },
      },
    },
    {
      appearance: { theme: "light" },
      background: { keepRunning: false },
      onboarded: true,
    },
  );
  assert.equal(snap.settings.appearance.theme, "dark", "host synced appearance wins");
  assert.deepEqual(snap.settings.carouselOrder, ["srv::b", "srv::a"], "host synced carouselOrder wins");
  assert.equal(snap.settings.background.keepRunning, false, "local background stays local");
  assert.equal(snap.settings.onboarded, true, "local onboarded stays local");
});

test("menu layout maps cleanly between desktop sidebar and mobile bar/allOrder", () => {
  const sidebar = {
    order: ["Home", "Market", "Work", "Chats", "Wiki", "Projects", "Spaces", "Tasks", "Routines", "Activity", "Usage", "Today"],
    hidden: ["Today", "Chats", "Projects", "Tasks", "Routines", "Wiki", "Activity", "Usage"],
  };
  const mobile = sidebarToMobileMenu(sidebar, { allOrder: ["models", "tools", "skills", "settings"] });
  assert.deepEqual(mobile.bar, ["market", "work", "spaces"]);
  assert.deepEqual(mobile.allOrder.slice(0, 5), ["market", "work", "chats", "wiki", "projects"]);
  assert.ok(mobile.allOrder.includes("models") && mobile.allOrder.includes("settings"));

  // Round-trip mobile bar change back to desktop sidebar preserves Home/Today and updates pinned tabs + order.
  const updatedSidebar = mobileMenuToSidebar({ bar: ["chats", "market"], allOrder: ["chats", "market", "work", "wiki"] }, sidebar);
  assert.equal(updatedSidebar.hidden.includes("Chats"), false);
  assert.equal(updatedSidebar.hidden.includes("Market"), false);
  assert.equal(updatedSidebar.hidden.includes("Work"), true);
  assert.equal(updatedSidebar.hidden.includes("Spaces"), true);
  assert.ok(updatedSidebar.order.indexOf("Chats") < updatedSidebar.order.indexOf("Market"));
  assert.ok(updatedSidebar.order.indexOf("Market") < updatedSidebar.order.indexOf("Work"));
});

test("appearance maps cleanly between desktop and mobile", () => {
  const mobile = hostAppearanceToMobilePrefs({
    theme: "dark",
    colorTheme: "fern",
    darkColorTheme: "bluebell",
    themePicked: true,
    backdrop: "mesh",
    font: "lora",
    fontPicked: true,
    textSize: "large",
    agentMessages: "bubbles",
    agentBubble: "#2563EB",
    avatarAnimations: false,
  });
  assert.deepEqual(mobile, {
    mode: "dark",
    lightTheme: "fern",
    darkTheme: "bluebell",
    themePicked: true,
    backdrop: "mesh",
    font: "lora",
    fontPicked: true,
    textSize: 18,
    textSizePicked: true,
    agentMessages: "bubbles",
    agentBubbleColor: "#2563eb",
  }, "Animations stays per device and is not mapped");

  const back = mobilePrefsToHostAppearance(
    { mode: "light", lightTheme: "tidepool", darkTheme: "tidepool", backdrop: "grid", font: "mono", textSize: 14, agentMessages: "canvas", agentBubbleColor: "theme", avatarAnimations: true },
    { lightTheme: "fern", darkTheme: "bluebell" },
  );
  assert.deepEqual(back, {
    theme: "light",
    colorTheme: "tidepool",
    darkColorTheme: null,
    backdrop: "grid",
    font: "mono",
    textSize: "small",
    agentMessages: "canvas",
    agentBubble: "theme",
  });
});

test("desktop roster applies synced canonical carouselOrder across single-host and unified mode", () => {
  const bots = [
    { id: "pip", name: "Pip", hostId: "local" },
    { id: "scout", name: "Scout", hostId: "local" },
    { id: "rh~srv2~glory", name: "Glory", hostId: "srv2" },
  ];
  const unifiedState = {
    bots,
    sections: [],
    remote: { unified: true, localServerId: "srv1", using: null, hosts: [] },
    settings: { carouselOrder: [canonicalBotRef("srv2", "glory"), canonicalBotRef("srv1", "scout"), canonicalBotRef("srv1", "pip")] },
  };
  assert.deepEqual(orderedRowBots(bots, unifiedState).map((b) => b.id), ["rh~srv2~glory", "scout", "pip"]);

  // Single-host mode still keeps primary first while reordering the rest.
  const singleBots = [
    { id: "pip", name: "Pip" },
    { id: "scout", name: "Scout" },
    { id: "patch", name: "Patch" },
  ];
  const singleState = {
    remote: { unified: false, localServerId: "srv1", using: null, hosts: [] },
    settings: { carouselOrder: [canonicalBotRef("srv1", "patch"), canonicalBotRef("srv1", "scout")] },
  };
  assert.deepEqual(orderedRowBots(singleBots, singleState).map((b) => b.id), ["pip", "patch", "scout"]);

  // Pure helper sanity check.
  assert.deepEqual(
    applyCanonicalCarouselOrder(["a", "b", "c"], ["c", "a"], (x) => [x], false),
    ["c", "a", "b"],
  );
  assert.deepEqual(chatDisplayField({ steps: "show", thinking: "hide" }), {
    ...chatDisplayField(),
    steps: "open",
    thinking: "hidden",
  });
  assert.deepEqual(carouselOrderField(["x", "y", "x"]), ["x", "y"]);
});

test("downloadedFaces.ensure auto-installs missing face IDs referenced by synced bots and deduplicates requests", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "botkins-face-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const files = new Map();
  function publish(name, value, folder = "assets") {
    const bytes = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const url = "/" + folder + "/" + sha256 + "/" + name;
    files.set(url, bytes);
    return { url, bytes: bytes.length, sha256 };
  }
  const vector = publish("head.svg", "<svg><title>Aster</title></svg>");
  const preview = publish("aster.webp", "preview");
  const pack = publish("aster.zip", "package", "downloads");
  const key = faceId(pack.sha256);
  const doc = {
    schemaVersion: 1,
    renderer: "botkins-head-v1",
    id: "aster",
    name: "Aster",
    vector: "head.svg",
    original: "original.webp",
    layers: { shell: "layers/shell.webp" },
    geometry: { tx: 0, ty: 0, scale: 1, left: 90, right: 130, y: 120 },
    colors: { shell: "#777777", ink: "#111111", own: ["#111111", "#222222", "#333333", "#444444"] },
    files: { "head.svg": vector },
    package: pack,
  };
  const manifest = publish("aster.json", doc);
  const collection = publish("bloubs.json", {
    schemaVersion: 1,
    id: "bloubs",
    version: 1,
    heads: [{ ...doc, download: pack, manifest, preview }],
  });
  files.set(
    "/v1/catalog.json",
    Buffer.from(JSON.stringify({ schemaVersion: 1, collections: [{ id: "bloubs", version: 1, name: "Bloubs", manifest: collection }] })),
  );

  let catalogFetches = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(new URL(url).origin, MARKET);
    const path = new URL(url).pathname;
    if (path === "/v1/catalog.json") catalogFetches++;
    return new Response(files.get(path), { status: files.has(path) ? 200 : 404 });
  });

  const store = downloadedFaces(root);
  const bots = [{ id: "b1", look: { head: key, palette: "original" } }, { id: "b2", look: { head: "pip", palette: "original" } }];
  const missing = missingDownloadedFaceIds(bots, new Set());
  assert.deepEqual(missing, [key]);

  // First ensure fetches catalog once and installs the missing face.
  const installed = await store.ensure(missing);
  assert.equal(installed.length, 1);
  assert.equal(installed[0].id, key);
  assert.equal(catalogFetches, 1);

  // Calling ensure again for an already-installed face makes zero network calls.
  await store.ensure([key]);
  assert.equal(catalogFetches, 1);
  assert.deepEqual(missingDownloadedFaceIds(bots, new Set([key])), []);
});

test("Tool calls off then on gives back the steps Work in chat set, so Full stays open", () => {
  let s = chatDisplayField({ work: "full" }, DEFAULT_CHAT_DISPLAY);
  s = chatDisplayField({ tools: false }, s);
  assert.equal(s.steps, "folded");
  s = chatDisplayField({ tools: true }, s);
  assert.equal(s.work, "full");
  assert.equal(s.steps, "open");
  s = chatDisplayField({ work: "lines" }, s);
  s = chatDisplayField({ tools: true }, s);
  assert.equal(s.steps, "folded");
});
