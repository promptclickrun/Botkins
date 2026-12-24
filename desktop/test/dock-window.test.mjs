// The dock's window (desktop/dock-window.mjs) with a stand-in for Electron: when it is there, where it
// stands, what a drag saves, what it is told, and what happens when something goes wrong.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkDockCall, DOCK_CALLS, DOCK_PAD, defaultDock, dockField, dockLayout, dockShape } from "../desktop/dock.mjs";
import { createDock, RAISE_MS, RESTING_MS } from "../desktop/dock-window.mjs";
import { allowed } from "../desktop/shell/routes.mjs";

const HOME = { id: 1, workArea: { x: 0, y: 33, width: 1512, height: 889 } };
const SECOND = { id: 2, workArea: { x: 1512, y: 0, width: 1920, height: 1040 } };
const settled = () => new Promise((resolve) => setImmediate(resolve));

function lab({ platform = "darwin", dock = {}, displays = [HOME], save, less = false, ready = true, speck = false, notices = () => () => {} } = {}) {
  let time = 0, id = 0;
  const timers = new Map(), windows = [], sent = [], opened = [], said = [];
  const heard = { live: 0 };
  let setting = { ...defaultDock(), enabled: true, ...dock };
  const world = { pointer: { x: 0, y: 0 }, displays, ready, ending: false, calling: false, specks: [], taskbar: true };
  const screenListeners = new Map();
  class BrowserWindow {
    constructor(options) {
      this.options = options;
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.on = (name, fn) => (this.handlers[name] = fn);
      this.handlers = {};
      this.calls = [];
      this.page = {};
      this.webContents = { on: (name, fn) => (this.page[name] = fn), send: (...message) => sent.push(message), setWindowOpenHandler: (fn) => (this.popup = fn()), setWebRTCIPHandlingPolicy: (policy) => (this.policy = policy) };
      windows.push(this);
    }
    isDestroyed() { return !!this.gone; }
    isVisible() { return !!this.shown && !this.gone; }
    destroy() { this.gone = true; }
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    showInactive() { this.shown = true; this.shows = (this.shows ?? 0) + 1; }
    hide() { this.shown = false; }
    focus() { this.focused = true; this.calls.push("focus"); }
    blur() { this.focused = false; this.calls.push("blur"); }
    isFocused() { return !!this.focused; }
    setShape(rects) { this.shape = rects; }
    setIgnoreMouseEvents(...args) { this.ignores = args; }
    /** Windows puts a "floating" window behind the taskbar, on top only if the taskbar is. */
    setAlwaysOnTop(...args) {
      this.top = args;
      this.onTop = args[1] !== "floating" || platform !== "win32" || world.taskbar;
    }
    isAlwaysOnTop() { return !!this.onTop; }
    setVisibleOnAllWorkspaces(...args) { this.spaces = args; }
    loadFile(...args) { this.file = args; }
  }
  /** An ordinary window, which a Mac doesn't show beside an app in full screen. */
  class BaseWindow {
    constructor(options) {
      this.options = options;
      this.handlers = {};
      this.seen = true;
      world.specks.push(this);
    }
    on(name, fn) { this.handlers[name] = fn; }
    setBounds(bounds) { this.bounds = bounds; }
    showInactive() {}
    isVisible() { return this.seen; }
    destroy() { this.gone = true; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    /** The system shows another space. */
    shows(seen) { this.seen = seen; this.handlers[seen ? "show" : "hide"](); }
  }
  const near = (point) => world.displays.find(({ workArea: a }) => point.x >= a.x && point.x < a.x + a.width) ?? world.displays[0];
  const made = createDock({
    electron: { BrowserWindow, ...(speck && { BaseWindow }), screen: { getAllDisplays: () => world.displays, getPrimaryDisplay: () => world.displays[0], getDisplayNearestPoint: near, getCursorScreenPoint: () => world.pointer, on: (name, fn) => screenListeners.set(name, fn), removeListener: (name) => screenListeners.delete(name) } },
    name: "Botkins", html: "/app/dist/index.html", preload: "/app/preload.cjs", platform,
    setting: () => setting,
    save: save ?? (async (patch) => { setting = dockField(patch, setting); }),
    ready: () => world.ready, ending: () => world.ending,
    snapshot: () => ({ whole: true }),
    onLive: () => heard.live++,
    calling: () => world.calling,
    openMain: (where) => opened.push(where),
    reducedMotion: () => less,
    log: (line) => said.push(line),
    notices,
    later: (fn, ms) => (timers.set(++id, { at: time + ms, fn }), id), cancel: (timer) => timers.delete(timer), now: () => time,
  });
  return {
    dock: made, windows, sent, opened, said, heard, world, timers, screenListeners,
    get win() { return windows.at(-1); },
    get setting() { return setting; },
    set: (patch) => (setting = dockField(patch, setting)),
    /** Lets time pass, timer by timer. */
    pass(ms) {
      const end = time + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        time = next[1].at;
        next[1].fn();
      }
      time = end;
    },
    glass() {
      const { rest, open } = dockLayout(setting, (world.displays.find((one) => String(one.id) === setting.display) ?? world.displays[0]).workArea, 6);
      const { bar } = this.win.bounds.width === open.window.width ? open : rest;
      return { x: this.win.bounds.x + bar.x, y: this.win.bounds.y + bar.y };
    },
  };
}

test("there is no window until the person turns the dock on, and none is left when it is off", () => {
  const t = lab({ dock: { enabled: false } });
  t.dock.sync();
  assert.equal(t.windows.length, 0);
  t.set({ enabled: true });
  t.dock.sync();
  t.dock.calls.fit(6);
  assert.equal(t.dock.shown(), true);
  t.set({ enabled: false });
  t.dock.sync();
  assert.deepEqual([t.win.gone, t.dock.shown(), t.dock.window()], [true, false, null]);
  t.pass(10_000);
  assert.equal(t.timers.size, 0);
});

test("a system that places windows itself has no dock", () => {
  const t = lab({ platform: "linux" });
  t.dock.sync();
  assert.deepEqual([t.windows.length, t.dock.supported, t.dock.state(), t.screenListeners.size], [0, false, { supported: false }, 0]);
  assert.equal(lab({ platform: "win32" }).dock.supported, true);
});

test("the window is a clear, quiet one that takes the keyboard only when asked", () => {
  const t = lab();
  t.dock.sync();
  const { options } = t.win;
  assert.deepEqual([options.transparent, options.frame, options.skipTaskbar, options.alwaysOnTop, options.show, options.type, options.hasShadow], [true, false, true, true, false, "panel", false]);
  assert.deepEqual(options.webPreferences, { preload: "/app/preload.cjs", sandbox: true, contextIsolation: true, nodeIntegration: false });
  assert.deepEqual([t.win.popup, t.win.policy, t.win.file], [{ action: "deny" }, "disable_non_proxied_udp", ["/app/dist/index.html", { query: { mode: "dock" } }]]);
  // Not over an app in full screen, and the app keeps its own icon in the Mac's Dock.
  assert.deepEqual([t.win.top, t.win.spaces], [[true, "floating"], [true, { skipTransformProcessType: true }]]);
  let kept = false;
  t.win.handlers["page-title-updated"]({ preventDefault: () => (kept = true) });
  assert.deepEqual([options.title, kept], ["Botkins dock", true]);
  // Shown once the page has something to show, and without the focus.
  assert.equal(t.dock.shown(), false);
  t.dock.calls.fit(3);
  assert.deepEqual([t.dock.shown(), t.win.calls], [true, []]);
  t.dock.calls.open(true, { focus: true });
  assert.deepEqual(t.win.calls, ["focus"]);
  // A panel is a Mac's kind of window.
  const pc = lab({ platform: "win32" });
  pc.dock.sync();
  assert.equal("type" in pc.win.options, false);
});

test("opening makes room and moves nothing", () => {
  for (const style of ["droplet", "composer", "roster"]) for (const place of ["top", "left", "bottom-right"]) {
    const t = lab({ dock: { style, place } });
    t.dock.sync();
    t.dock.calls.fit(6);
    const before = t.glass();
    t.dock.calls.open(true);
    assert.deepEqual([t.glass(), t.dock.live(), t.heard.live], [before, true, 1], style + " " + place);
    t.dock.calls.open(false);
    assert.deepEqual([t.glass(), t.dock.live(), t.heard.live], [before, false, 2]);
  }
});

test("a drag follows the system's pointer, also when the page hears nothing of it, and stays where it is let go", async () => {
  const t = lab({ dock: { style: "droplet" } });
  t.dock.sync();
  t.dock.calls.fit(6);
  const at = t.glass();
  t.world.pointer = { x: at.x + 90, y: at.y + 60 };
  // Taken hold of at (30, 20) on the glass: a quick pointer is further on when the word comes.
  t.dock.calls.drag("start", { x: 30, y: 20 });
  t.world.pointer = { x: 500, y: 600 };
  t.pass(40);
  assert.deepEqual([t.win.bounds.x + DOCK_PAD, t.win.bounds.y + DOCK_PAD], [470, 580]);
  t.dock.calls.drag("end");
  t.pass(1000);
  await settled();
  assert.deepEqual([t.glass().x, t.glass().y, t.setting.display], [470, 580, "1"]);
  assert.equal(t.timers.size, 0);
});

test("a bar glides to its edge, and to a second screen, and saving it does not make it jump", async () => {
  const t = lab({ dock: { style: "composer" }, displays: [HOME, SECOND] });
  t.dock.sync();
  t.dock.calls.fit(6);
  t.pass(200);
  t.dock.calls.drag("start", { x: 10, y: 10 });
  t.world.pointer = { x: 2600, y: 300 };
  t.pass(40);
  t.dock.calls.drag("end");
  const from = t.win.bounds.y;
  await settled();
  // Saved, and still on its way.
  t.dock.sync({ glide: true });
  t.pass(60);
  assert.ok(t.win.bounds.y < from && t.win.bounds.y > SECOND.workArea.y - DOCK_PAD, String(t.win.bounds.y));
  t.pass(400);
  assert.deepEqual([t.setting.place, t.setting.display, t.win.bounds.y], ["top", "2", SECOND.workArea.y + 10 - DOCK_PAD]);
  // That screen is unplugged: it comes back to the one there is.
  t.world.displays = [HOME];
  t.screenListeners.get("display-removed")();
  assert.ok(t.win.bounds.x < 1512);
});

test("with less motion it is at its edge at once", async () => {
  const t = lab({ dock: { style: "composer" }, less: true });
  t.dock.sync();
  t.dock.calls.fit(1);
  t.dock.calls.drag("start", { x: 10, y: 10 });
  t.world.pointer = { x: 700, y: 200 };
  t.pass(20);
  t.dock.calls.drag("end");
  assert.equal(t.win.bounds.y, HOME.workArea.y + 10 - DOCK_PAD);
  await settled();
});

test("a place that can't be saved is given back", async () => {
  const t = lab({ save: async () => { throw new Error("The workspace is closed."); } });
  t.dock.sync();
  t.dock.calls.fit(1);
  const before = t.glass();
  t.dock.calls.drag("start", { x: 5, y: 5 });
  t.world.pointer = { x: 900, y: 700 };
  t.pass(20);
  t.dock.calls.drag("end");
  await settled();
  t.pass(500);
  assert.deepEqual([t.glass(), t.said], [before, ["dock: The workspace is closed."]]);
});

test("at rest it hears of a change once every two seconds at most, and open it leaves that to the live updates", () => {
  const t = lab();
  t.dock.sync();
  t.dock.calls.fit(1);
  t.sent.length = 0;
  t.pass(60_000);
  assert.equal(t.sent.filter(([channel]) => channel === "changed").length, 0, "nothing happened");
  for (let i = 0; i < 100; i++) {
    t.dock.changed();
    t.pass(50);
  }
  t.pass(RESTING_MS);
  assert.equal(t.sent.filter(([channel]) => channel === "changed").length, 3);
  t.sent.length = 0;
  t.dock.changed(true);
  assert.equal(t.sent.length, 1, "a host that paces itself is passed on");
  // What happened in the last two seconds is there when it opens.
  t.dock.changed();
  t.sent.length = 0;
  t.dock.calls.open(true);
  assert.deepEqual(t.sent.filter(([channel]) => channel === "changed"), [["changed", { whole: true }]]);
  t.sent.length = 0;
  t.dock.changed();
  t.pass(RESTING_MS * 2);
  assert.equal(t.sent.length, 0);
});

test("clicks beside the glass go to what is behind, and come back when it opens", () => {
  const t = lab();
  t.dock.sync();
  t.dock.calls.fit(1);
  t.dock.calls.hit(false);
  assert.deepEqual(t.win.ignores, [true, { forward: true }]);
  t.dock.calls.hit(true);
  assert.deepEqual(t.win.ignores, [false, { forward: true }]);
  t.dock.calls.hit(false);
  t.dock.calls.open(true);
  assert.deepEqual(t.win.ignores, [false]);
});

test("a dock that closes gives the keyboard back, at once and only if it has it", () => {
  const t = lab();
  t.dock.sync();
  t.dock.calls.fit(1);
  t.dock.calls.open(true, { focus: true });
  t.dock.calls.leave();
  assert.deepEqual([t.win.calls, t.dock.live()], [["focus", "blur"], true], "while the glass still closes");
  t.dock.calls.open(false);
  assert.deepEqual(t.win.calls, ["focus", "blur"]);
  t.dock.calls.open(true, { focus: true });
  t.dock.calls.open(false);
  assert.deepEqual(t.win.calls.slice(2), ["focus", "blur"]);
  // Taking hold of it brought it the focus: it goes back when the dock is let go.
  t.win.focused = true;
  t.dock.calls.drag("start", { x: 5, y: 5 });
  t.dock.calls.drag("end");
  assert.equal(t.win.focused, false);
});

test("a resting dock is out of the way of an app in full screen on a Mac, and an open one or a call is not", () => {
  const t = lab({ speck: true });
  t.dock.sync();
  assert.equal(t.world.specks.length, 0, "not before the dock is there");
  t.dock.calls.fit(1);
  const [speck] = t.world.specks;
  assert.deepEqual([speck.options.focusable, speck.options.width], [false, 2]);
  // On its way to the screen it is out of sight for a moment. That is no app in full screen.
  speck.shows(false);
  assert.equal(t.dock.shown(), true);
  speck.shows(true);
  speck.shows(false);
  assert.equal(t.dock.shown(), false);
  t.sent.length = 0;
  t.dock.changed();
  t.pass(RESTING_MS * 2);
  assert.deepEqual(t.sent.filter(([channel]) => channel === "changed"), [], "nobody sees it, so it hears nothing");
  t.sent.length = 0;
  speck.shows(true);
  assert.deepEqual([t.dock.shown(), t.sent], [true, [["changed", { whole: true }]]], "back, with what happened meanwhile");
  // Open, it stays until it is closed.
  t.dock.calls.open(true);
  speck.shows(false);
  assert.equal(t.dock.shown(), true);
  t.dock.calls.open(false);
  assert.equal(t.dock.shown(), false);
  speck.shows(true);
  // A call stays in sight, also at rest, and goes with its end.
  t.world.calling = true;
  speck.shows(false);
  assert.equal(t.dock.shown(), true);
  t.world.calling = false;
  t.dock.sync();
  assert.equal(t.dock.shown(), false);
  // Turned off, nothing of it is left.
  t.set({ enabled: false });
  t.dock.sync();
  assert.equal(speck.gone, true);
  // Beside an app in full screen from the start: the system says nothing about the speck, and still calls it visible.
  const late = lab({ speck: true });
  late.dock.sync();
  late.dock.calls.fit(1);
  assert.equal(late.world.specks[0].isVisible(), true);
  late.pass(2000);
  assert.equal(late.dock.shown(), false);
  late.world.specks[0].shows(true);
  assert.equal(late.dock.shown(), true);
  // Seen and then covered within that first moment, it stays out of the way.
  const soon = lab({ speck: true });
  soon.dock.sync();
  soon.dock.calls.fit(1);
  soon.world.specks[0].shows(true);
  soon.world.specks[0].handlers.hide();
  soon.pass(2000);
  assert.equal(soon.dock.shown(), false);
});

test("on Windows the system says when an app has the screen, and the dock is out of its way until then", () => {
  let tell = null, stopped = 0;
  const t = lab({ platform: "win32", notices: (_, covered) => ((tell = covered), () => stopped++) });
  t.dock.sync();
  assert.equal(tell, null, "not before the dock is there");
  t.dock.calls.fit(1);
  tell(true);
  assert.equal(t.dock.shown(), false);
  tell(false);
  assert.equal(t.dock.shown(), true);
  // A call stays in sight, and goes with its end.
  t.world.calling = true;
  tell(true);
  assert.equal(t.dock.shown(), true);
  t.world.calling = false;
  t.dock.sync();
  assert.equal(t.dock.shown(), false);
  // Turned off, it takes its name off the system's list.
  t.set({ enabled: false });
  t.dock.sync();
  assert.equal(stopped, 1);
  // Turned on beside an app in full screen, the system answers while the dock registers. It asks before it is
  // shown: a dock over that app would end its full screen, and never hear of it.
  const late = lab({ platform: "win32", notices: (_, covered) => (covered(true), () => {}) });
  late.dock.sync();
  late.dock.calls.fit(1);
  late.pass(2000);
  assert.deepEqual([late.dock.shown(), late.win.shows], [false, undefined]);
  // Where the system's library can't be loaded the dock is there all the same, and the log says why.
  const bare = lab({ platform: "win32", notices: () => { throw new Error("no shell32"); } });
  bare.dock.sync();
  bare.dock.calls.fit(1);
  assert.deepEqual([bare.dock.shown(), bare.said], [true, ["dock: no shell32"]]);
});

test("on Windows a dock made while an app had the screen is put back on top, behind the taskbar once that is", () => {
  const made = () => {
    let tell = null;
    const t = lab({ platform: "win32", notices: (_, covered) => ((tell = covered), covered(true), () => {}) });
    // The taskbar isn't on top beside an app in full screen.
    t.world.taskbar = false;
    t.dock.sync();
    t.dock.calls.fit(1);
    assert.deepEqual([t.dock.shown(), t.win.isAlwaysOnTop()], [false, false]);
    tell(false);
    return t;
  };
  const t = made();
  // Still on its way back: asked again shortly.
  assert.equal(t.win.isAlwaysOnTop(), false);
  t.world.taskbar = true;
  t.pass(RAISE_MS);
  assert.deepEqual([t.dock.shown(), t.win.isAlwaysOnTop(), t.win.top], [true, true, [true, "floating"]]);
  // A taskbar that stays down: the dock is on top all the same, and the asking ends.
  const bare = made();
  bare.pass(RAISE_MS * 10);
  assert.deepEqual([bare.win.isAlwaysOnTop(), bare.win.top], [true, [true, "pop-up-menu"]]);
  // Made just as the app gave the screen back, it is told nothing more, and looks for itself.
  const soon = lab({ platform: "win32" });
  soon.world.taskbar = false;
  soon.dock.sync();
  soon.dock.calls.fit(1);
  soon.world.taskbar = true;
  soon.pass(RAISE_MS);
  assert.deepEqual([soon.dock.shown(), soon.win.isAlwaysOnTop()], [true, true]);
});

test("at rest on Windows the window is cut to the glass, and nothing watches the mouse", () => {
  const t = lab({ platform: "win32", dock: { style: "roster" } });
  t.dock.sync();
  t.dock.calls.fit(3);
  const { bar, window } = dockLayout(t.setting, HOME.workArea, 3).rest;
  const inside = (x, y) => t.win.shape.some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
  assert.ok(inside(bar.x + 1, bar.y + bar.height / 2) && inside(bar.x + bar.width - 1, bar.y + bar.height / 2) && inside(bar.x + bar.width / 2, bar.y));
  assert.ok(!inside(2, 2) && !inside(bar.x + bar.width / 2, window.height - 4), "the room for a name belongs to the app behind");
  t.dock.calls.hit(false);
  assert.equal(t.win.ignores, undefined);
  // The pointer is on it: whole, for the name beside it, and still nothing is watched.
  t.dock.calls.hit(true);
  assert.deepEqual([t.win.shape, t.win.ignores], [[], undefined]);
  t.dock.calls.hit(false);
  assert.ok(t.win.shape.length > 0);
  t.dock.calls.open(true);
  t.dock.calls.hit(false);
  assert.deepEqual([t.win.shape, t.win.ignores], [[], [true, { forward: true }]], "open, it needs to hear the pointer come back");
  t.dock.calls.open(false);
  assert.deepEqual([t.win.shape.length > 0, t.win.ignores], [true, [false]]);
  // A Mac has no such hook, and no shapes.
  const mac = lab();
  mac.dock.sync();
  mac.dock.calls.fit(1);
  assert.equal(mac.win.shape, undefined);
});

test("the cut follows the glass of every style, and stays in its window", () => {
  for (const style of ["droplet", "composer", "roster"]) for (const place of ["top", "left", "bottom-right"]) {
    const { bar, window } = dockLayout({ ...defaultDock(), style, place }, HOME.workArea, 6).rest;
    const rows = dockShape(style, bar);
    assert.ok(rows.length < 200 && rows.every((r) => Number.isInteger(r.x) && r.width > 0 && r.x >= 0 && r.y >= 0 && r.x + r.width <= window.width && r.y + r.height <= window.height), style + " " + place);
  }
  // Beside the bot standing on the message box there is clear room.
  const { bar } = dockLayout({ ...defaultDock(), style: "composer" }, HOME.workArea, 6).rest;
  assert.equal(dockShape("composer", bar).some((r) => bar.x + 60 >= r.x && bar.x + 60 < r.x + r.width && bar.y + 30 >= r.y && bar.y + 30 < r.y + r.height), false);
});

test("a page that ends is replaced, and not for ever", () => {
  const t = lab();
  t.dock.sync();
  for (let i = 0; i < 5; i++) {
    t.win.page["render-process-gone"]?.({}, { reason: "crashed" });
    t.pass(1000);
  }
  assert.equal(t.windows.length, 3);
  assert.ok(t.windows.every((win) => win.gone));
  // Turning it off and on tries again.
  t.pass(120_000);
  t.dock.sync();
  assert.equal(t.dock.window()?.gone, undefined);
});

test("quitting takes it away, and before the workspace is open there is none", () => {
  const t = lab({ ready: false });
  t.dock.sync();
  assert.equal(t.windows.length, 0);
  t.world.ready = true;
  t.dock.sync();
  let kept = false;
  t.win.handlers.close({ preventDefault: () => (kept = true) });
  assert.equal(kept, true);
  t.world.ending = true;
  t.dock.dispose();
  assert.deepEqual([t.win.gone, t.screenListeners.size, t.timers.size], [true, 0, 0]);
});

test("its page makes only the calls it needs, and every one of them is there", () => {
  const preload = readFileSync(new URL("../desktop/preload.cjs", import.meta.url), "utf8");
  for (const name of DOCK_CALLS) assert.match(preload, new RegExp('"' + name.replace(".", "\\.") + '"'), name);
  for (const never of ["setPreferences", "approve", "saveCredential", "walletProfile.get", "openChatPath", "artifacts.read"]) assert.equal(DOCK_CALLS.has(never), false, never);
  for (const name of DOCK_CALLS) assert.equal(allowed("dock", name).ok, true, name);
  assert.equal(allowed("dock", "setPreferences").ok, false);
  const main = readFileSync(new URL("../desktop/shell/main.mjs", import.meta.url), "utf8");
  assert.match(main, /if \(from === "dock"\) checkDockCall\(name, args\);/);
  checkDockCall("copyText", ["words"]);
  checkDockCall("openLink", ["https://botkins.app/docs"]);
  assert.throws(() => checkDockCall("setPreferences"), /Unknown window/);
  for (const link of ["botkins://join/team", "file:///etc/hosts", "javascript:alert(1)", "", undefined]) assert.throws(() => checkDockCall("openLink", [link]), /Open this link in Botkins/);
});

test("nothing of Electron or of a host is loaded, so the Rust host's shell can use the same file", () => {
  const uses = { "dock.mjs": [], "dock-win32.mjs": ["node:module"], "dock-window.mjs": ["./dock.mjs", "./dock-win32.mjs"] };
  for (const [file, expected] of Object.entries(uses)) {
    const imports = [...readFileSync(new URL("../desktop/" + file, import.meta.url), "utf8").matchAll(/^import .* from "(.+)";/gm)].map((one) => one[1]);
    assert.deepEqual(imports, expected, file);
  }
});
