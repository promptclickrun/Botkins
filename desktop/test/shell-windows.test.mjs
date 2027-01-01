// The app's windows (desktop/shell/windows.mjs), with fakes for Electron's classes.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createWindows } from "../desktop/shell/windows.mjs";

const SCHEME = "botkins-app";
const FRAME = "11111111-1111-4111-8111-111111111111";
const HTML = "/app/dist/index.html";
const HTML_URL = pathToFileURL(HTML).href;

class FakeContents extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.loading = true;
    this.policy = null;
    this.mainFrame = { url: HTML_URL };
    this.focusedFrame = null;
    this.openHandler = null;
  }
  send(...args) {
    this.sent.push(args);
  }
  isLoading() {
    return this.loading;
  }
  isDestroyed() {
    return false;
  }
  setWindowOpenHandler(fn) {
    this.openHandler = fn;
  }
  setWebRTCIPHandlingPolicy(policy) {
    this.policy = policy;
  }
  focus() {}
}

function makeElectron() {
  const made = { windows: [], trays: [], menus: [] };
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new FakeContents();
      this.visible = false;
      this.minimized = false;
      this.focused = false;
      this.destroyedFlag = false;
      this.loaded = null;
      made.windows.push(this);
    }
    loadFile(path, options) {
      this.loaded = { path, options };
    }
    isDestroyed() {
      return this.destroyedFlag;
    }
    isVisible() {
      return this.visible;
    }
    isMinimized() {
      return this.minimized;
    }
    isFocused() {
      return this.focused;
    }
    show() {
      this.visible = true;
      this.emit("show");
    }
    showInactive() {
      this.show();
    }
    hide() {
      this.visible = false;
      this.emit("hide");
    }
    focus() {
      this.focused = true;
      this.emit("focus");
    }
    restore() {
      this.minimized = false;
    }
    destroy() {
      this.destroyedFlag = true;
      this.emit("closed");
    }
    getSize() {
      return [100, 100];
    }
    setPosition() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
  }
  class Tray {
    constructor(icon) {
      this.icon = icon;
      this.handlers = {};
      this.destroyed = false;
      made.trays.push(this);
    }
    setToolTip(text) { this.tip = text; }
    setTitle(text) { this.title = text; }
    setContextMenu(menu) {
      this.menu = menu;
    }
    on(event, fn) {
      this.handlers[event] = fn;
    }
    destroy() {
      this.destroyed = true;
    }
  }
  const image = { resize: () => image, setTemplateImage() {} };
  return {
    made,
    electron: {
      BrowserWindow,
      Tray,
      Menu: { buildFromTemplate: (template) => ({ template }) },
      nativeImage: { createFromPath: () => image },
      nativeTheme: { shouldUseDarkColors: false },
      screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }), getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    },
  };
}

function setup(over = {}) {
  const { electron, made } = makeElectron();
  const log = { seen: [], shown: 0, quits: 0, quickLoaded: 0, discard: [], attach: [], fills: [] };
  const flags = { quitting: false, updateQuit: false, ready: true, discard: true };
  const facts = { background: { keepRunning: true }, appearance: "light", ...over.facts };
  const windows = createWindows({
    electron,
    name: "Botkins",
    html: HTML,
    preload: "/app/preload.cjs",
    trayImages: { mac: "/m.png", other: "/o.png" },
    facts: () => facts,
    canvasColor: (appearance, dark) => `${appearance}/${dark}`,
    scheme: SCHEME,
    viewer: { attach: (...args) => log.attach.push(args), guard: () => {}, fill: async (...args) => (log.fills.push(args), "filled") },
    rules: {
      isViewAddress: (address) => address.startsWith(SCHEME + "://frame-"),
      frameIdOf: (address) => (address.startsWith(`${SCHEME}://frame-${FRAME}`) ? FRAME : null),
      panelKeyFromInput: (input) => input.panelKey ?? null,
      normalizePanelFrameIds: (ids) => (Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []),
    },
    quit: () => ({ quitting: flags.quitting, updateQuit: flags.updateQuit }),
    confirmDiscard: (win) => (log.discard.push(win), flags.discard),
    onSeen: (seen, extra) => log.seen.push([seen, extra]),
    onShown: () => (log.shown += 1),
    onQuickLoaded: () => (log.quickLoaded += 1),
    onQuitRequest: () => (log.quits += 1),
    pauseSharing: (target) => { log.paused = target; },
    ready: () => flags.ready,
    platform: over.platform ?? "darwin",
  });
  return { windows, made, log, flags, facts };
}

test("the main window is a sandboxed page with the preload, a bridge only for its own world, and the theme's paper", () => {
  const { windows, made } = setup();
  windows.showMain();
  const [win] = made.windows;
  const prefs = win.options.webPreferences;
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.nodeIntegrationInSubFrames, true);
  assert.equal(prefs.webviewTag, true);
  assert.equal(prefs.preload, "/app/preload.cjs");
  assert.equal(win.options.backgroundColor, "light/false");
  assert.equal(win.loaded.path, HTML);
  assert.equal(win.visible, true);
});

test("only a Mac's main window gives up its title bar, and the page is told where the window's buttons lie", () => {
  const bar = (platform) => {
    const { windows, made } = setup({ platform });
    windows.showMain();
    const { titleBarStyle, titleBarOverlay, trafficLightPosition } = made.windows[0].options;
    return { titleBarStyle, titleBarOverlay, placed: !!trafficLightPosition };
  };
  assert.deepEqual(bar("darwin"), { titleBarStyle: "hidden", titleBarOverlay: true, placed: true });
  assert.deepEqual(bar("linux"), { titleBarStyle: undefined, titleBarOverlay: undefined, placed: false });
});

test("a window that opens a window is refused, and WebRTC is limited to the proxy until a live voice asks", () => {
  const { windows, made } = setup();
  windows.showMain();
  const { webContents } = made.windows[0];
  assert.deepEqual(webContents.openHandler(), { action: "deny" });
  assert.equal(webContents.policy, "disable_non_proxied_udp");
  windows.peerToPeer(true);
  assert.equal(webContents.policy, "default_public_interface_only");
  windows.peerToPeer(false);
  assert.equal(webContents.policy, "disable_non_proxied_udp");
});

test("the page never navigates, and a frame only to a view", () => {
  const { windows, made } = setup();
  windows.showMain();
  const { webContents } = made.windows[0];
  const attempt = (event, ...args) => {
    const e = { ...event, prevented: false, preventDefault() { this.prevented = true; } };
    webContents.emit(...args, e);
    return e.prevented;
  };
  assert.equal(attempt({ url: "https://evil.example" }, "will-navigate"), true);
  assert.equal(attempt({ url: "https://evil.example", isMainFrame: false }, "will-frame-navigate"), true);
  assert.equal(attempt({ url: `${SCHEME}://frame-${FRAME}/`, isMainFrame: false }, "will-frame-navigate"), false);
  assert.equal(attempt({ url: "https://evil.example", isMainFrame: true }, "will-frame-navigate"), false);
});

test("a webview that attaches goes through the viewer's rules", () => {
  const { windows, made, log } = setup();
  windows.showMain();
  made.windows[0].webContents.emit("will-attach-webview", { a: 1 }, { b: 2 });
  assert.equal(log.attach.length, 1);
});

test("closing the window hides it while Botkins stays on, and closes it when it does not or when quitting", () => {
  const { windows, made, flags, facts } = setup();
  windows.showMain();
  const win = made.windows[0];
  const close = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    win.emit("close", event);
    return event.prevented;
  };
  assert.equal(close(), true);
  assert.equal(win.visible, false);
  assert.equal(made.trays.length, 1, "the tray is there to come back by");
  flags.quitting = true;
  assert.equal(close(), false);
  flags.quitting = false;
  facts.background.keepRunning = false;
  assert.equal(close(), false);
  facts.busy = true;
  assert.equal(close(), true, "work in the background keeps it");
});

test("nothing opens before the host has opened the workspace", () => {
  const { windows, made, flags } = setup();
  flags.ready = false;
  windows.showMain();
  windows.toggleQuick();
  windows.syncTray();
  assert.equal(made.windows.length, 0);
  assert.equal(made.trays.length, 0);
});

test("how the windows stand is told only when it changes", () => {
  const { windows, made, log } = setup();
  windows.showMain();
  const win = made.windows[0];
  const count = log.seen.length;
  win.focus();
  win.focus();
  windows.noteSeen();
  assert.deepEqual(log.seen.at(-1)[0], { open: true, visible: true, focused: true, resting: false, voice: false });
  assert.equal(log.seen.length, count, "the same standing is not told again");
  assert.equal(log.shown, 1, "the windows appeared once");
  win.hide();
  assert.deepEqual(log.seen.at(-1)[0], { open: true, visible: false, focused: false, resting: false, voice: false });
  win.minimized = true;
  win.show();
  assert.equal(windows.seenNow().visible, false, "a minimised window is not seen");
});

test("a dock at rest is seen as one, and a voice in it is heard with no main window", async () => {
  const { windows, log } = setup();
  const heard = [], page = { isDestroyed: () => false, once() {}, on() {}, send: (...message) => heard.push(message), setWebRTCIPHandlingPolicy() {} };
  const dock = { open: false, shown: () => true, live: () => dock.open, window: () => null, send: () => true, changed: (paced) => heard.push(["resting", paced]) };
  windows.setDock(dock);
  windows.noteSeen();
  assert.deepEqual(log.seen.at(-1)[0], { open: false, visible: true, focused: false, resting: true, voice: false });
  windows.sendChanged({ seq: 1 });
  assert.deepEqual(heard, [["resting", true]]);
  await windows.voicePage.run(page, "beginLiveVoice", [], async () => ({ handle: "h" }));
  dock.open = true;
  windows.noteSeen();
  assert.deepEqual(log.seen.at(-1)[0], { open: false, visible: true, focused: false, resting: false, voice: true });
  windows.sendMain("live-voice", { sessionId: "h", type: "say" });
  assert.deepEqual(heard.at(-1), ["live-voice", { sessionId: "h", type: "say" }]);
});

test("the whole state goes to the main window, and to Quick Chat only while that is shown", () => {
  const { windows, made } = setup();
  assert.equal(windows.sendChanged({ seq: 1 }), false, "no window heard");
  windows.showMain();
  windows.toggleQuick();
  const [main, quick] = made.windows;
  assert.equal(windows.sendChanged({ seq: 2 }), true);
  assert.deepEqual(main.webContents.sent.at(-1), ["changed", { seq: 2 }]);
  assert.deepEqual(quick.webContents.sent.at(-1), ["changed", { seq: 2 }]);
  windows.sendHot({ hot: 1 });
  assert.deepEqual(quick.webContents.sent.at(-1), ["changed-hot", { hot: 1 }]);
  quick.hide();
  windows.sendChanged({ seq: 3 });
  assert.deepEqual(quick.webContents.sent.at(-1), ["changed-hot", { hot: 1 }]);
  assert.deepEqual(main.webContents.sent.at(-1), ["changed", { seq: 3 }]);
});

test("what is told to a loading page is held back or dropped as asked", async () => {
  const { windows, made } = setup();
  windows.showMain();
  const { webContents } = made.windows[0];
  windows.sendMain("open-space", { a: 1 }, { evenWhileLoading: false });
  assert.equal(webContents.sent.length, 0);
  windows.sendMain("open-recipe", undefined, { evenWhileLoading: true });
  assert.deepEqual(webContents.sent, [["open-recipe"]]);
  windows.tellMain("open-chat", "c1", 7);
  assert.equal(webContents.sent.length, 1, "held until the page has loaded");
  webContents.loading = false;
  webContents.emit("did-finish-load");
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.deepEqual(webContents.sent.at(-1), ["open-chat", "c1", 7]);
});

test("a PDF with unsaved changes asks before the page leaves, and quitting does not ask", () => {
  const { windows, made, log, flags } = setup();
  windows.showMain();
  const { webContents } = made.windows[0];
  windows.pages.pdfDirty({ sender: webContents, senderFrame: webContents.mainFrame }, true);
  assert.equal(windows.pdfDirty, true);
  const leave = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    webContents.emit("will-prevent-unload", event);
    return event.prevented;
  };
  assert.equal(leave(), true, "the person said discard");
  assert.equal(log.discard.length, 1);
  flags.discard = false;
  assert.equal(leave(), false);
  webContents.emit("did-finish-load");
  assert.equal(windows.pdfDirty, false);
});

test("a PDF's dirty note from another sender or another page is ignored", () => {
  const { windows, made } = setup();
  windows.showMain();
  const { webContents } = made.windows[0];
  windows.pages.pdfDirty({ sender: {}, senderFrame: webContents.mainFrame }, true);
  windows.pages.pdfDirty({ sender: webContents, senderFrame: { url: "https://evil.example/" } }, true);
  windows.pages.pdfDirty({ sender: webContents, senderFrame: { url: HTML_URL } }, true);
  assert.equal(windows.pdfDirty, false, "only the main frame itself counts");
});

test("a view's touch is told to the page by the address its frame loaded from, never by what it said", () => {
  const { windows, made } = setup();
  windows.showMain();
  const { webContents } = made.windows[0];
  windows.pages.frameGesture({ sender: webContents, senderFrame: { url: `${SCHEME}://frame-${FRAME}/` } });
  assert.deepEqual(webContents.sent.at(-1), ["frame-gesture", { frame: FRAME }]);
  const before = webContents.sent.length;
  windows.pages.frameGesture({ sender: webContents, senderFrame: webContents.mainFrame });
  windows.pages.frameGesture({ sender: {}, senderFrame: { url: `${SCHEME}://frame-${FRAME}/` } });
  windows.pages.frameGesture({ sender: webContents, senderFrame: { url: "https://evil.example/" } });
  assert.equal(webContents.sent.length, before);
});

test("a panel key from inside the open panel is told to the page, once", () => {
  const { windows, made } = setup();
  windows.showMain();
  const { webContents } = made.windows[0];
  const frame = { url: `${SCHEME}://frame-${FRAME}/` };
  webContents.focusedFrame = frame;
  windows.pages.panelOpen({ sender: webContents, senderFrame: webContents.mainFrame }, [FRAME]);
  const input = { panelKey: "toggle" };
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  webContents.emit("before-input-event", event, input);
  assert.equal(event.prevented, true);
  assert.deepEqual(webContents.sent.at(-1), ["panel-key", { key: "toggle" }]);
  const count = webContents.sent.length;
  windows.pages.framePanelKey({ sender: webContents, senderFrame: frame }, "toggle");
  assert.equal(webContents.sent.length, count, "the same key from the frame's own preload is not told twice");
  windows.pages.framePanelKey({ sender: webContents, senderFrame: frame }, "escape");
  assert.deepEqual(webContents.sent.at(-1), ["panel-key", { key: "escape" }]);
  windows.pages.framePanelKey({ sender: webContents, senderFrame: frame }, "other");
  assert.equal(webContents.sent.length, count + 1);
});

test("no panel open, or the focus in another frame, leaves the key alone", () => {
  const { windows, made } = setup();
  windows.showMain();
  const { webContents } = made.windows[0];
  webContents.focusedFrame = { url: `${SCHEME}://frame-${FRAME}/` };
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  webContents.emit("before-input-event", event, { panelKey: "toggle" });
  assert.equal(event.prevented, false);
  windows.pages.panelOpen({ sender: webContents, senderFrame: webContents.mainFrame }, [FRAME]);
  webContents.focusedFrame = webContents.mainFrame;
  webContents.emit("before-input-event", event, { panelKey: "toggle" });
  assert.equal(event.prevented, false);
  assert.equal(webContents.sent.length, 0);
});

test("Quick Chat is a small floating window that is shown only when asked, and hides rather than closes", () => {
  const { windows, made, log, flags } = setup();
  windows.toggleQuick();
  const quick = made.windows[0];
  assert.equal(quick.options.alwaysOnTop, true);
  assert.equal(quick.options.frame, false);
  assert.equal(quick.options.show, false);
  assert.equal(quick.options.webPreferences.sandbox, true);
  assert.equal(quick.loaded.options.query.mode, "quick-chat");
  assert.equal(quick.visible, true);
  assert.equal(quick.webContents.policy, "disable_non_proxied_udp");
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  quick.emit("close", event);
  assert.equal(event.prevented, true);
  assert.equal(quick.visible, false);
  flags.quitting = true;
  const again = { prevented: false, preventDefault() { this.prevented = true; } };
  quick.emit("close", again);
  assert.equal(again.prevented, false);
  assert.equal(log.quickLoaded, 0, "told only once its page loaded, or now when it already had");
});

test("Quick Chat asks for the state once its page has loaded", () => {
  const { windows, made, log } = setup();
  windows.toggleQuick();
  const quick = made.windows[0];
  quick.webContents.loading = false;
  quick.webContents.emit("did-finish-load");
  assert.equal(log.quickLoaded, 1);
  assert.deepEqual(quick.webContents.sent.at(-1), ["quick-chat-focus"]);
});

test("open in Botkins hides Quick Chat and opens the chat in the main window", () => {
  const { windows, made } = setup();
  windows.toggleQuick();
  windows.openChatInMain(" c1 ");
  const [quick, main] = made.windows;
  assert.equal(quick.visible, false);
  main.webContents.loading = false;
  windows.openChatInMain("c2");
  assert.deepEqual(main.webContents.sent.at(-1), ["open-chat", "c2"]);
});

test("the dictation HUD is a window that cannot take focus, and holds events until its page has loaded", () => {
  const { windows, made } = setup();
  windows.holdEvent({ type: "start" });
  const hud = made.windows[0];
  assert.equal(hud.options.focusable, false);
  assert.equal(hud.options.alwaysOnTop, true);
  assert.equal(hud.loaded.options.query.mode, "dictation-capture");
  assert.equal(hud.visible, true);
  assert.equal(hud.webContents.sent.length, 0);
  hud.webContents.loading = false;
  hud.webContents.emit("did-finish-load");
  assert.deepEqual(hud.webContents.sent, [["hold-dictate-event", { type: "start" }]]);
  windows.holdEvent({ type: "partial" });
  assert.deepEqual(hud.webContents.sent.at(-1), ["hold-dictate-event", { type: "partial" }]);
});

test("the HUD hides at once or after a delay, and a new show cancels the delay", async () => {
  const { windows, made } = setup();
  windows.showHud();
  const hud = made.windows[0];
  windows.hideHud(0);
  assert.equal(hud.visible, false);
  windows.showHud();
  windows.hideHud(30);
  windows.showHud();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(hud.visible, true);
  windows.hideHud(20);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(hud.visible, false);
});

test("the tray is there while Botkins stays on, goes when it does not and a window is open, and Quit asks the app", () => {
  const { windows, made, facts, log } = setup();
  windows.showMain();
  windows.syncTray();
  assert.equal(made.trays.length, 1);
  const tray = made.trays[0];
  const labels = tray.menu.template.map((item) => item.label ?? item.type);
  assert.deepEqual(labels, ["Open Botkins", "Quick Chat", "separator", "Quit Botkins"]);
  tray.menu.template[3].click();
  assert.equal(log.quits, 1);
  // Where there can be a dock, the menu turns it on and off, and says which it is.
  const asked = [];
  windows.setDock({ supported: true, live: () => false, shown: () => false, window: () => null, show: (on) => asked.push(on) });
  for (const enabled of [false, true]) {
    facts.dock = { enabled };
    windows.syncTrayMenu();
    const item = tray.menu.template.find((one) => one.label === "Show dock");
    assert.equal(item.checked, enabled);
    item.click();
  }
  assert.deepEqual(asked, [true, false]);
  facts.background.keepRunning = false;
  windows.syncTray();
  assert.equal(tray.destroyed, true);
});

test("saved credentials are typed only into the page of the chat that is open, and only when exactly one page matches", async () => {
  const { windows, made, log } = setup();
  windows.showMain();
  const guests = [];
  const { webContents } = made.windows[0];
  const guest = (url) => Object.assign(new EventEmitter(), { isDestroyed: () => false, getURL: () => url });
  for (const g of [guest("https://a.example/login")]) {
    webContents.emit("did-attach-webview", {}, g);
    guests.push(g);
  }
  const plan = { chatId: "c1", url: "https://a.example/login" };
  await assert.rejects(windows.fillSecurePage(plan, {}), /Open the chat on this computer/);
  windows.setViewing("c1");
  assert.equal(await windows.fillSecurePage(plan, { u: 1 }), "filled");
  assert.equal(log.fills[0][0], guests[0]);
  await assert.rejects(windows.fillSecurePage({ ...plan, url: "https://other.example/" }, {}), /Open the requested page/);
  webContents.emit("did-attach-webview", {}, guest("https://a.example/login"));
  await assert.rejects(windows.fillSecurePage(plan, {}), /Open the requested page/, "two pages are one too many");
});

test("when the app ends, Quick Chat and the HUD are destroyed", () => {
  const { windows, made } = setup();
  windows.toggleQuick();
  windows.showHud();
  windows.destroyAll();
  assert.equal(made.windows[0].destroyedFlag, true);
  assert.equal(made.windows[1].destroyedFlag, true);
  assert.equal(windows.quick(), null);
});

test("show brings the window to the front with a chat or a settings tab", () => {
  const { windows, made } = setup();
  windows.show({ chat: "c1", request: 9 });
  const main = made.windows[0];
  assert.equal(main.visible, true);
  main.webContents.loading = false;
  windows.show({ settings: "voice" });
  assert.deepEqual(main.webContents.sent.at(-1), ["open-settings", "voice"]);
  windows.show({ item: { kind: "workflow", id: "run-1", more: true } });
  assert.deepEqual(main.webContents.sent.at(-1), ["open-item", { kind: "workflow", id: "run-1" }]);
  windows.show({ item: { kind: "todos" } });
  assert.deepEqual(main.webContents.sent.at(-1), ["open-item", { kind: "todos" }]);
  windows.show({});
  assert.equal(main.visible, true);
});

test("Calendar consent stays visible in the Mac menu bar and Pause targets the original connection", () => {
  const { windows, made, log } = setup({ facts: { background: { keepRunning: false } } });
  windows.showMain();
  const target = { hostId: "studio", selection: 37 };
  windows.setSharing(target);
  const tray = made.trays.at(-1);
  assert.equal(tray.title, "Calendar");
  assert.match(tray.tip, /Calendar requests enabled/);
  const pause = tray.menu.template.find(item => item.label === "Pause Calendar requests");
  windows.setSharing({ hostId: "other", selection: 38 });
  pause.click();
  assert.deepEqual(log.paused, target);
  windows.setSharing(null);
  assert.equal(tray.destroyed, true);
});
