/**
 * The dock's window: a small clear window over other apps that holds the glass drawn by src/dock/.
 * Its rules (what is saved, where it stands, where a drag ends) are desktop/dock.mjs. This file is
 * the window itself and what its page may ask of it.
 *
 * Nothing of Electron is imported and nothing of a host is known. The app passes in the classes it
 * uses and a few functions (desktop/shell/main.mjs), and Node runs this file with fakes.
 *
 * What it costs: at rest the window is the size of the glass, nothing in it moves, and it hears of a
 * change at most every two seconds, and only when there was one. While it is open it gets the same
 * live updates as the main window. There is no timer when nothing happens.
 */
import { DOCK_PAD, DOCK_PLATFORMS, dockDrop, dockField, dockHeld, dockLayout, dockShape } from "./dock.mjs";
import { fullScreenNotices } from "./dock-win32.mjs";

/** How long a dock at rest waits before it is told that something changed. */
export const RESTING_MS = 2000;
/** How long Windows' taskbar is given to get back on top, each time the dock looks. */
export const RAISE_MS = 500;
/** A bar that was let go glides to its edge in this time. */
const GLIDE_MS = 240;
const FRAME_MS = 1000 / 60;

/**
 * @param options.electron      { BrowserWindow, BaseWindow, screen }. A Mac needs BaseWindow, for the speck below.
 * @param options.name          The app's name.
 * @param options.html          The path of the page every window loads (dist/index.html).
 * @param options.preload       The path of desktop/preload.cjs.
 * @param options.setting       () → the saved setting (`settings.dock`, made whole by savedDock).
 * @param options.save          (patch) → saves a change to it. May answer later, and may refuse.
 * @param options.ready         () → whether the workspace is open.
 * @param options.ending        () → whether the app is quitting.
 * @param options.snapshot      () → the window's whole state, for a dock at rest.
 * @param options.onLive        () → void: the dock began or stopped wanting live updates (`live()`).
 * @param options.calling       () → whether a live voice is on in the dock: it stays in sight then.
 * @param options.openMain      ({ chat, settings }) → void: shows the main window, on that chat or page of Settings if one is named.
 * @param options.reducedMotion () → whether the system asks for less motion.
 * @param options.forced        Shows it on a system where it is not offered (a test on Linux).
 * @param options.notices       (window, covered) → stop: how Windows tells of an app in full screen (desktop/dock-win32.mjs).
 */
export function createDock({ electron, name, html, preload, platform = process.platform, forced = false, setting, save, ready = () => true, ending = () => false, snapshot, onLive = () => {}, calling = () => false, openMain, reducedMotion = () => false, log = () => {}, later = setTimeout, cancel = clearTimeout, now = Date.now, notices = fullScreenNotices }) {
  const { BrowserWindow, BaseWindow, screen } = electron;
  const supported = forced || DOCK_PLATFORMS.includes(platform);
  /** Only these pass a pointer's movement on to a window that lets its clicks through. */
  const passes = platform === "darwin" || platform === "win32";
  /**
   * Windows does that with a hook on every movement of the mouse, whatever app it is in. A dock at rest
   * is there all day, so its window is cut to the glass instead, and the hook is only there while it is open.
   */
  const cuts = platform === "win32";
  let win = null;
  let bots = 1;
  let open = false;
  let fitted = false;
  let drag = null;
  let gliding = null;
  let resting = null;
  let over = false;
  let speck = null;
  let unwatch = null;
  let full = false;
  let tucked = false;
  // What was just asked for and is not saved yet: the dock stays where it was put meanwhile.
  let asked = null;
  let crashes = [];

  const page = () => (win && !win.isDestroyed() ? win : null);
  const shown = () => !!page() && page().isVisible();
  const live = () => shown() && open;
  const wanted = () => supported && ready() && !ending() && current().enabled;
  const current = () => (asked ? dockField(asked, setting()) : setting());

  // ── where it stands ─────────────────────────────────────────────────────────────────────────
  function display() {
    const id = current().display;
    return (id !== null && screen.getAllDisplays().find((one) => String(one.id) === id)) || screen.getPrimaryDisplay();
  }
  const layout = () => dockLayout(current(), display().workArea, bots);
  /** What the page draws from: which way it opens, and where the glass is in a window of each size. */
  function state() {
    if (!supported) return { supported: false };
    const { rest, open: opened, dir, align, vertical } = layout();
    const inner = ({ window, bar }) => ({ width: window.width, height: window.height, bar });
    return { supported: true, style: current().style, open, dir, align, vertical, pad: DOCK_PAD, rest: inner(rest), room: inner(opened) };
  }
  function tell() {
    page()?.webContents.send("dock-state", state());
  }
  function stopGlide() {
    if (gliding) cancel(gliding.timer);
    gliding = null;
  }
  /** Cuts a resting window to the glass, and gives it back whole while the pointer is on it, for what shows beside it then. */
  function cut() {
    if (cuts && page()) win.setShape(open || over || drag ? [] : dockShape(current().style, layout().rest.bar));
  }
  /**
   * An app in full screen has the screen to itself. Windows says when one comes and goes. On a Mac a
   * panel is shown over it all the same, and Electron has no word for such a space, but an ordinary
   * window isn't shown there. So a clear speck of one lies under the glass, and the system says when
   * it goes out of sight and when it is back.
   */
  function watchSpaces() {
    if (platform === "win32") {
      try {
        unwatch = notices(win, (covered) => {
          full = covered;
          tuck();
          if (!covered) raise();
        });
      } catch (error) {
        // The dock works all the same, and stays over an app in full screen.
        log("dock: " + (error?.message ?? error));
      }
      return;
    }
    if (platform !== "darwin" || !BaseWindow) return;
    const made = new BaseWindow({ ...under(), title: name + " dock", show: false, frame: false, transparent: true, hasShadow: false, roundedCorners: false, resizable: false, focusable: false, skipTaskbar: true, hiddenInMissionControl: true });
    speck = made;
    made.setIgnoreMouseEvents(true);
    made.setAlwaysOnTop(true, "floating");
    made.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true });
    let met = false;
    const told = (seen) => {
      if (made !== speck) return;
      met ||= seen;
      // A window that is only just being shown is out of sight for a moment too.
      if (!met) return;
      full = !seen;
      tuck();
    };
    made.on("show", () => told(true));
    made.on("hide", () => told(false));
    made.showInactive();
    // Never seen at all: the dock came up beside an app in full screen. A Mac still calls such a window visible.
    later(() => {
      if (met) return;
      met = true;
      told(false);
    }, 1500);
  }
  /**
   * The taskbar is not on top while an app is in full screen, and a window put behind it then, as when
   * the dock is turned on meanwhile, is not on top either. It is put back when the screen is free, a few
   * times over in case the taskbar is still on its way. The last try doesn't ask for its company.
   */
  function raise(tries = 4) {
    if (!page() || full || win.isAlwaysOnTop()) return;
    win.setAlwaysOnTop(true, tries > 1 ? "floating" : "pop-up-menu");
    if (tries > 1 && !win.isAlwaysOnTop()) later(() => raise(tries - 1), RAISE_MS);
  }
  const under = () => {
    const { window, bar } = layout().rest;
    return { x: Math.round(window.x + bar.x + bar.width / 2), y: Math.round(window.y + bar.y + bar.height / 2), width: 2, height: 2 };
  };
  /** Out of the way of an app in full screen, unless it is open or holds a call. */
  function tuck() {
    if (!page() || !fitted || drag) return;
    const away = full && !open && !calling();
    if (away === tucked) return;
    tucked = away;
    if (away) win.hide();
    else {
      win.showInactive();
      fresh();
    }
    onLive();
  }
  /** Gives the keyboard back to the app the person came from. */
  function release() {
    if (page() && win.isFocused()) win.blur();
  }
  /** Puts the window where it belongs. `glide` moves it there from where it is. */
  function place({ glide = false } = {}) {
    if (!page() || drag) return;
    speck?.setBounds(under());
    const to = layout()[open ? "open" : "rest"].window;
    // Saving where it was let go says the same again while it is still on its way.
    if (gliding && ["x", "y", "width", "height"].every((key) => gliding.to[key] === to[key])) return;
    stopGlide();
    const from = win.getBounds();
    const far = Math.hypot(to.x - from.x, to.y - from.y) > 1;
    if (!glide || !far || !win.isVisible() || reducedMotion()) {
      win.setBounds(to);
      cut();
      return tell();
    }
    // Middle to middle, at the size it has: a roster that turns does so once it has arrived.
    const travel = { x: to.x + to.width / 2 - from.x - from.width / 2, y: to.y + to.height / 2 - from.y - from.height / 2 };
    const start = now();
    const step = () => {
      gliding = null;
      if (!page()) return;
      const part = Math.min(1, (now() - start) / GLIDE_MS);
      if (part === 1) {
        win.setBounds(to);
        cut();
        return tell();
      }
      const eased = 1 - (1 - part) ** 3;
      win.setBounds({ ...from, x: Math.round(from.x + travel.x * eased), y: Math.round(from.y + travel.y * eased) });
      gliding = { to, timer: later(step, FRAME_MS) };
    };
    step();
  }

  // ── being dragged ───────────────────────────────────────────────────────────────────────────
  /** Follows the system's own pointer, because a quick one leaves so small a window behind and its page hears no more of it. */
  function follow() {
    if (!page() || !drag) return;
    const at = screen.getCursorScreenPoint();
    if (at.x !== drag.at?.x || at.y !== drag.at?.y) {
      drag.at = at;
      drag.on = screen.getDisplayNearestPoint(at);
      drag.box = dockHeld({ ...drag.box, x: at.x - drag.grip.x, y: at.y - drag.grip.y }, drag.on.workArea);
      // Bounds, not position: on a scaled Windows screen a moved window would grow by a pixel each time.
      win.setBounds({ ...drag.window, x: drag.box.x - drag.bar.x, y: drag.box.y - drag.bar.y });
    }
    drag.timer = later(follow, FRAME_MS);
  }
  /** Ends a drag, and gives what it was. */
  function letGo() {
    const was = drag;
    if (was) cancel(was.timer);
    drag = null;
    return was;
  }

  // ── the window ──────────────────────────────────────────────────────────────────────────────
  function close() {
    stopGlide();
    if (resting !== null) cancel(resting);
    resting = null;
    letGo();
    const old = page();
    const was = live();
    win = null;
    open = false;
    fitted = false;
    over = false;
    full = tucked = false;
    const spot = speck;
    speck = null;
    spot?.destroy();
    // While the window it registered is still there.
    unwatch?.();
    unwatch = null;
    old?.destroy();
    if (was) onLive();
  }
  function make() {
    const mac = platform === "darwin";
    const made = new BrowserWindow({
      ...layout().rest.window,
      title: name + " dock",
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      roundedCorners: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      acceptFirstMouse: true,
      // The clear room round the glass may lie over the edge of the screen.
      enableLargerThanScreen: true,
      // On a Mac a panel takes the keyboard without bringing the rest of the app to the front.
      ...(mac && { type: "panel", hiddenInMissionControl: true }),
      webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    win = made;
    const contents = made.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-frame-navigate", (event) => event.preventDefault());
    // Its page is the app's, with the app's title. A screen reader and the system tell the two windows apart by name.
    made.on("page-title-updated", (event) => event.preventDefault());
    made.on("close", (event) => {
      if (!ending() && made === win) event.preventDefault();
    });
    // A dock that stopped working must not stay as a dead patch over other apps.
    contents.on("render-process-gone", (_event, details) => {
      if (made !== win || details?.reason === "clean-exit") return;
      log("dock: its page ended (" + details?.reason + ")");
      crashes = [...crashes.filter((at) => now() - at < 60_000), now()];
      close();
      if (crashes.length < 3) later(sync, 1000);
    });
    try {
      // On Windows "floating" is right behind the taskbar. Giving the keyboard back hands it to the next
      // window down, so a dock above the taskbar would hand it to the taskbar.
      made.setAlwaysOnTop(true, "floating");
      // Beside every space, but not over an app in full screen, as the system's own Dock.
      // `skipTransformProcessType`: without it the app would lose its Dock icon.
      made.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true });
    } catch {
      // Not on every system.
    }
    void made.loadFile(html, { query: { mode: "dock" } });
  }

  /** Makes the window agree with the setting, the screens and whether the app is ready. */
  function sync({ glide = false } = {}) {
    if (!wanted()) return void (page() && close());
    if (!page()) return make();
    place({ glide });
    tuck();
  }
  /** What a resting dock knows may be two seconds old. It opens on what is there now. */
  function fresh() {
    if (resting !== null) cancel(resting);
    resting = null;
    const state = snapshot();
    if (state) page()?.webContents.send("changed", state);
  }

  const screensChanged = () => sync();
  if (supported) for (const change of ["display-added", "display-removed", "display-metrics-changed"]) screen.on(change, screensChanged);

  async function keep(patch) {
    const mine = (asked = { ...asked, ...patch });
    try {
      await save(patch);
    } catch (error) {
      log("dock: " + (error?.message ?? error));
    }
    if (asked === mine) asked = null;
    sync();
  }

  // ── what its page asks ──────────────────────────────────────────────────────────────────────
  const calls = {
    /** The page has its state and says how many bots there are: only now is the window the right size to show. */
    fit(count) {
      const next = Math.max(1, Math.min(99, Math.round(Number(count)) || 1));
      const first = !fitted;
      if (!first && next === bots) return;
      bots = next;
      fitted = true;
      if (!page()) return;
      place();
      if (!first) return;
      // Windows is asked before the dock is seen: shown over an app in full screen, it would end that app's
      // hold on the screen, and hear nothing of it. The speck on a Mac goes under a dock that is there.
      if (platform === "win32") watchSpaces();
      if (!tucked) win.showInactive();
      if (platform === "win32") raise();
      else watchSpaces();
      // Some systems choose a new window's place themselves as it appears.
      later(() => place(), 120);
    },
    /** Opens it for a chat or a call, or puts it back to rest. `focus` when something is typed next. */
    open(on, { focus = false } = {}) {
      if (!page()) return;
      if (on === true && !drag) stopGlide();
      const next = on === true;
      if (next !== open) {
        open = next;
        over = false;
        if (passes) win.setIgnoreMouseEvents(false);
        place();
        onLive();
        if (next) fresh();
      }
      if (next && focus) win.focus();
      if (!next) {
        release();
        tuck();
      }
    },
    /** The person is done with it. The keyboard goes back at once, while the glass still closes. */
    leave: release,
    /** The pointer is over the glass, or over the clear room round it: clicks there belong to what is behind. */
    hit(on) {
      if (!page() || !passes || drag) return;
      over = on === true;
      if (cuts && !open) cut();
      else win.setIgnoreMouseEvents(!over, { forward: true });
    },
    /** "start", "end" or "cancel". The page says when, and where on the glass it was taken hold of; the system's own pointer says the rest. */
    drag(phase, grip) {
      if (!page()) return;
      if (phase === "start") {
        if (open) calls.open(false);
        stopGlide();
        // The window keeps the shape it has at rest, so the glass keeps its place in it.
        const { window, bar } = layout().rest;
        const box = { x: window.x + bar.x, y: window.y + bar.y, width: bar.width, height: bar.height };
        const at = screen.getCursorScreenPoint();
        letGo();
        const held = grip && Number.isFinite(grip.x) && Number.isFinite(grip.y) && Math.abs(grip.x) < 2000 && Math.abs(grip.y) < 2000;
        drag = { box, bar, window, grip: held ? { x: grip.x, y: grip.y } : { x: at.x - box.x, y: at.y - box.y }, on: display(), at: null, timer: null };
        cut();
        follow();
      } else if (drag && phase === "end") {
        cancel(drag.timer);
        follow();
        const { box, on } = letGo();
        const patch = { ...dockDrop(current().style, box, on.workArea, bots), display: String(on.id) };
        asked = { ...asked, ...patch };
        place({ glide: true });
        void keep(patch);
        release();
      } else if (drag && phase === "cancel") {
        letGo();
        place({ glide: true });
        release();
      }
    },
  };

  return {
    supported,
    window: page,
    shown,
    live,
    state,
    sync,
    calls,
    /**
     * Something changed in the workspace. A dock at rest hears of it soon, once; an open one hears it as it happens.
     * `paced`: the host sends a resting dock no more than this by itself, so it goes on at once.
     */
    changed(paced = false) {
      if (!shown() || open || resting !== null) return;
      if (paced) return void win.webContents.send("changed", snapshot());
      resting = later(() => {
        resting = null;
        if (shown() && !open) win.webContents.send("changed", snapshot());
      }, RESTING_MS);
    },
    /** A message for its page: the live state while it is open, or a call it holds. */
    send(channel, value) {
      if (!page()) return false;
      win.webContents.send(channel, value);
      return true;
    },
    openInBotkins(chatId, settings) {
      const word = (value) => (typeof value === "string" && value.length <= 400 ? value : "");
      openMain({ chat: word(chatId), settings: word(settings) });
    },
    /** From the tray or a shortcut: on or off, kept like the switch in Settings. */
    show: (on) => keep({ enabled: on === true }),
    dispose() {
      if (supported) for (const change of ["display-added", "display-removed", "display-metrics-changed"]) screen.removeListener?.(change, screensChanged);
      close();
    },
  };
}
