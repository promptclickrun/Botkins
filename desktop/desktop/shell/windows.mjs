// The app's windows: the main window, Quick Chat, the dictation HUD and the tray icon. What each
// window may do is what desktop/desktop/main.mjs set up before, line for line: a sandbox, no
// navigation, no new windows, no peer-to-peer connection unless a live voice asks for one, and
// pages that make calls only from their own address.
//
// Nothing of Electron is imported: the app passes in the classes and functions it uses
// (`electron`), so that Node can run this with fakes.
import { dockLeftAlone } from "../dock.mjs";
import { createVoicePage } from "../voice-page.mjs";
import { pathToFileURL } from "node:url";
import { titleBarOptions } from "../title-bar.mjs";
import { RpcError } from "./ipc.mjs";

const pageOf = (win) => (win && !win.isDestroyed() ? win : null);

/**
 * @param options.electron   { BrowserWindow, Tray, Menu, nativeImage, nativeTheme, screen }.
 * @param options.name       The app's name.
 * @param options.html       The path of the page every window loads (dist/index.html).
 * @param options.preload    The path of desktop/preload.cjs.
 * @param options.trayImages { mac, other }: the paths of the icon.
 * @param options.facts      () → the latest `shell.facts`.
 * @param options.canvasColor (appearance, dark) → the window's paper (desktop/window-color.mjs).
 * @param options.platform
 * @param options.scheme     "botkins-app".
 * @param options.viewer     { attach, guard, fill } from desktop/webviewer.mjs: attachViewer, guardGuest, fillSecurePage.
 * @param options.rules      { isViewAddress(address, scheme), frameIdOf(address, scheme), panelKeyFromInput, normalizePanelFrameIds }.
 * @param options.quit       () → { quitting, updateQuit }: whether the app is ending.
 * @param options.confirmDiscard (win) → whether unsaved PDF changes may go (a question to the person).
 * @param options.onSeen     (seen) → void: how the windows stand changed.
 * @param options.onShown    () → void: the windows became visible, and the state they show may be old.
 * @param options.onQuickLoaded () → void: Quick Chat's page has loaded, and takes the state.
 * @param options.onFocus    () → void: the main window took the focus.
 * @param options.ready      () → whether the host has opened the workspace (a window can be opened).
 * @param options.onQuitRequest () → void: the tray's Quit.
 * @param options.measured   (name, fields) → void: a crash or a hang of a page, for the diagnostics.
 */
export function createWindows(options) {
  const { electron, name, html, preload, trayImages, facts, canvasColor, scheme, viewer, rules, quit, confirmDiscard, onSeen, onShown, ready, platform = process.platform } = options;
  const { BrowserWindow, Tray, Menu, nativeImage, nativeTheme, screen } = electron;
  const htmlUrl = pathToFileURL(html).href;
  const urls = { dock: htmlUrl + "?mode=dock", main: htmlUrl, quick: htmlUrl + "?mode=quick-chat", dictation: htmlUrl + "?mode=dictation-capture" };
  const state = {
    win: null,
    quick: null,
    dictation: null,
    tray: null,
    sharing: null,
    hudTimer: null,
    pendingHold: [],
    panelOpen: new Set(),
    lastKey: null,
    pdfDirty: false,
    viewing: null,
    seen: null,
    guests: new Set(),
  };
  const webPreferences = (extra) => ({ preload, sandbox: true, contextIsolation: true, nodeIntegration: false, ...extra });
  const paper = () => canvasColor(facts().appearance, nativeTheme.shouldUseDarkColors);

  // ── what the windows are ──────────────────────────────────────────────────────────────────────
  const main = () => pageOf(state.win);
  const quick = () => pageOf(state.quick);
  const dictation = () => pageOf(state.dictation);
  const mainShown = () => !!main() && main().isVisible() && !main().isMinimized();
  /** Which page a live voice is on, this window's or the dock's (desktop/voice-page.mjs). */
  const voicePage = createVoicePage({ main: () => main()?.webContents ?? null, end: (id) => options.endVoice?.(id) });
  /** The dock (desktop/dock-window.mjs), once the app has made it. */
  let dock = null;
  const quickShown = () => !!quick() && quick().isVisible();

  /** How the windows stand: the host sends nothing to windows that nobody sees. */
  function seenNow() {
    const win = main();
    const near = mainShown() || quickShown() || !!dock?.live();
    return {
      open: !!win, visible: near || !!dock?.shown(), focused: !!win && win.isVisible() && win.isFocused(),
      // Only a dock at rest: the host tells it of a change at most every two seconds.
      resting: !near && !!dock?.shown(),
      // A page holds a live voice, which can be the dock's with no main window.
      voice: !!voicePage.page(),
    };
  }
  let mainVisible = false, quickVisible = false;
  function noteSeen() {
    const now = seenNow();
    const before = state.seen;
    const resumed = (mainShown() && !mainVisible) || (quickShown() && !quickVisible);
    mainVisible = mainShown();
    quickVisible = quickShown();
    // The other page may have kept the host visible while this one missed patches.
    if (resumed && before?.visible) onShown();
    if (before && Object.keys(now).every((key) => before[key] === now[key])) return;
    state.seen = now;
    onSeen(now, { appeared: now.visible && !before?.visible });
    if (now.visible && !before?.visible) onShown();
  }
  const visibilityChanged = noteSeen;

  // ── what the pages are told ───────────────────────────────────────────────────────────────────
  /** The shell keeps the whole for snapshot(). A page with a base needs only the patch. */
  function sendChanged(whole, patch) {
    if (patch?.base) return sendHot({ seq: patch.seq, base: patch.base, patch });
    let sent = false;
    if (mainShown()) {
      main().webContents.send("changed", whole);
      sent = true;
    }
    if (quickShown()) {
      quick().webContents.send("changed", whole);
      sent = true;
    }
    if (dock?.live()) sent = dock.send("changed", whole) || sent;
    else dock?.changed(seenNow().resting);
    return sent;
  }
  function sendHot(message) {
    let sent = false;
    if (mainShown()) {
      main().webContents.send("changed-hot", message);
      sent = true;
    }
    if (quickShown()) {
      quick().webContents.send("changed-hot", message);
      sent = true;
    }
    if (dock?.live()) sent = dock.send("changed-hot", message) || sent;
    else dock?.changed(seenNow().resting);
    return sent;
  }
  /** Told to the main window's page as it is. A page still loading hears it when it has loaded, or never when `evenWhileLoading` is false. */
  function sendMain(channel, value, { evenWhileLoading = true } = {}) {
    // A call's words go to the page the call is on, which may be the dock's.
    const speaks = channel === "live-voice" && voicePage.page();
    if (speaks) return speaks.send(channel, value);
    const win = main();
    if (!win) return;
    if (win.webContents.isLoading() && !evenWhileLoading) return;
    if (value === undefined) win.webContents.send(channel);
    else win.webContents.send(channel, value);
  }

  // ── the main window ───────────────────────────────────────────────────────────────────────────
  function showMain() {
    // Asked for before the host has opened the workspace (a Dock click while the keychain's question
    // is open): the window opens by itself when the start is done.
    if (!ready()) return;
    if (!main()) openMain();
    const win = main();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  /** Shows the window and tells its page, once the page can hear. */
  function tellMain(channel, ...values) {
    showMain();
    const win = main();
    if (!win) return;
    const deliver = () => main()?.webContents.send(channel, ...values);
    if (win.webContents.isLoading()) win.webContents.once("did-finish-load", () => setTimeout(deliver, 300));
    else deliver();
  }

  function openMain() {
    const win = new BrowserWindow({
      width: 1190,
      height: 830,
      minWidth: 480,
      minHeight: 400,
      title: name,
      // The theme's own paper, so the window never flashes another color while its page loads.
      backgroundColor: paper(),
      autoHideMenuBar: true,
      ...titleBarOptions(platform),
      webPreferences: webPreferences({
        // The preload also runs inside each custom view's frame, in a world of its own that the
        // view's page cannot reach (desktop/preload.cjs). There it only says when the person
        // touched, clicked or pressed a key in that view. The frame gets no bridge, and every call
        // is refused unless the window's own page made it.
        nodeIntegrationInSubFrames: true,
        // The side pane's website viewer is a guest of this window. What a guest may be is decided
        // in the main process (desktop/webviewer.mjs), whatever the page asks for.
        webviewTag: true,
      }),
    });
    state.win = win;
    const contents = win.webContents;
    contents.on("will-attach-webview", viewer.attach);
    contents.on("did-attach-webview", (_event, guest) => {
      viewer.guard(guest);
      state.guests.add(guest);
      guest.once("destroyed", () => state.guests.delete(guest));
    });
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    // A page a bot wrote (an html block) must not talk peer to peer. This stops UDP for the whole
    // window. It does not stop TCP, and the window itself needs WebRTC for live voice, so a view's
    // page has the ways to open such a connection taken away in the page (desktop/view-guard.mjs).
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-prevent-unload", (event) => {
      // Electron cancels a renderer's beforeunload without showing a browser prompt.
      if (quit().quitting || (state.pdfDirty && allowPdfDiscard())) event.preventDefault();
    });
    // A frame never navigates away from a permitted view.
    contents.on("will-frame-navigate", (event) => {
      if (!event.isMainFrame && !rules.isViewAddress(event.url, scheme)) event.preventDefault();
    });
    state.panelOpen = new Set();
    state.lastKey = null;
    contents.on("did-finish-load", () => {
      state.pdfDirty = false;
    });
    contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        state.panelOpen = new Set();
        state.lastKey = null;
      }
    });
    // Real keyboard input from inside the opened panel's focused iframe cannot be forged by page
    // scripts. Only Cmd/Ctrl+Shift+F inside that panel's frames is prevented so other frames keep their own keys.
    contents.on("before-input-event", (event, input) => {
      const key = rules.panelKeyFromInput(input);
      if (!key || state.panelOpen.size === 0) return;
      const focused = contents.focusedFrame;
      const focusedId = focused ? rules.frameIdOf(focused.url, scheme) : null;
      if (!focused || focused === contents.mainFrame || !focusedId || !state.panelOpen.has(focusedId)) return;
      if (key === "toggle") event.preventDefault();
      state.lastKey = { key, at: Date.now() };
      contents.send("panel-key", { key });
    });
    win.on("close", (event) => {
      const { quitting, updateQuit } = quit();
      if (!quitting && !updateQuit && keepInBackground()) {
        ensureTray();
        event.preventDefault();
        win.hide();
      }
    });
    win.on("closed", () => {
      // A dock doesn't keep the app running: with "Keep running" off, it goes with the last window beside it.
      const { quitting, updateQuit } = quit();
      const left = BrowserWindow.getAllWindows?.().filter((one) => one !== win && !one.isDestroyed()) ?? [];
      if (!quitting && !updateQuit && dockLeftAlone(left, dock?.window() ?? null, [quick(), dictation()])) options.onQuitRequest();
      state.pdfDirty = false;
      state.panelOpen = new Set();
      state.lastKey = null;
      state.win = null;
      noteSeen();
    });
    for (const change of ["show", "hide", "restore", "minimize", "focus", "blur"]) win.on(change, noteSeen);
    win.on("show", syncTray);
    win.on("hide", syncTray);
    // The reason is one of Electron's fixed words ("crashed", "oom"…), never a page's text.
    win.webContents.on("render-process-gone", (_event, details) => {
      if (details?.reason && details.reason !== "clean-exit") options.measured?.("crash", { kind: "renderer", reason: String(details.reason).replace(/-/g, "_") });
    });
    // A window that stops answering for a few seconds (Electron's own "unresponsive" signal) counts as a hang.
    let stuckSince = 0;
    win.on("unresponsive", () => (stuckSince = Date.now()));
    win.on("responsive", () => {
      if (stuckSince) options.measured?.("hang", { kind: "renderer", durationMs: Math.min(Date.now() - stuckSince, 86_400_000) });
      stuckSince = 0;
    });
    win.on("focus", () => options.onFocus?.());
    win.loadFile(html);
    noteSeen();
    return win;
  }

  function allowPdfDiscard() {
    const win = main();
    if (!state.pdfDirty || !win) return true;
    if (!win.isVisible() || win.isMinimized()) showMain();
    return confirmDiscard(win);
  }

  /** The window's calls that tell about its own page. */
  const pages = {
    /** A real touch, click or key press inside a custom view (desktop/preload.cjs). The view is named by the address its frame loaded from, never by what was sent. */
    frameGesture(event) {
      const win = main();
      const frame = event.senderFrame;
      if (!win || event.sender !== win.webContents || !frame || frame === win.webContents.mainFrame) return;
      const id = rules.frameIdOf(frame.url, scheme);
      if (id) win.webContents.send("frame-gesture", { frame: id });
    },
    /** A panel key seen by the view frame's isolated preload when input bypasses before-input-event; deduplicated against it. */
    framePanelKey(event, key) {
      const win = main();
      const frame = event.senderFrame;
      const frameId = frame ? rules.frameIdOf(frame.url, scheme) : null;
      if (
        state.panelOpen.size === 0 ||
        (key !== "toggle" && key !== "escape") ||
        !win ||
        event.sender !== win.webContents ||
        !frame ||
        frame === win.webContents.mainFrame ||
        frame !== win.webContents.focusedFrame ||
        !frameId ||
        !state.panelOpen.has(frameId)
      )
        return;
      if (state.lastKey && state.lastKey.key === key && Date.now() - state.lastKey.at < 200) {
        state.lastKey = null;
        return;
      }
      win.webContents.send("panel-key", { key });
    },
    pdfDirty(event, dirty) {
      const win = main();
      if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== htmlUrl) return;
      state.pdfDirty = dirty === true;
    },
    /** The opened space panel's active frame ids, so `before-input-event` only intercepts Cmd/Ctrl+Shift+F inside them. */
    panelOpen(event, frameIds) {
      const win = main();
      if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || event.senderFrame?.url !== htmlUrl) return;
      const next = rules.normalizePanelFrameIds(frameIds);
      const changed = next.length !== state.panelOpen.size || next.some((id) => !state.panelOpen.has(id));
      if (next.length === 0 || changed) state.lastKey = null;
      state.panelOpen = new Set(next);
    },
  };

  // ── the tray ──────────────────────────────────────────────────────────────────────────────────
  /** Closing the window leaves Botkins running: when the person keeps it on (Settings › General), or while there is work to do. */
  const keepInBackground = () => facts().background?.keepRunning !== false || facts().busy === true;

  function ensureTray() {
    if (state.tray) return;
    // The two Botkins. In the macOS menu bar they are a template image (one color, tinted by the
    // system, with a sharper copy beside it for Retina screens); elsewhere the app icon in color.
    const mac = platform === "darwin";
    const image = nativeImage.createFromPath(mac ? trayImages.mac : trayImages.other);
    const icon = mac ? image : image.resize({ width: 20, height: 20 });
    if (mac) icon.setTemplateImage(true);
    const tray = new Tray(icon);

    tray.on("click", showMain);
    state.tray = tray;
    syncTrayMenu();
  }
  /** The icon's menu, made again when the dock is turned on or off elsewhere. */
  function syncTrayMenu() {
    const on = facts().dock?.enabled === true;
    const target = state.sharing;
    state.tray?.setToolTip(target ? name + " • Calendar requests enabled" : name);
    if (platform === "darwin") state.tray?.setTitle?.(target ? "Calendar" : "");
    state.tray?.setContextMenu(
      Menu.buildFromTemplate([
        ...(target ? [{ label: "Pause Calendar requests", click: () => options.pauseSharing(target) }, { type: "separator" }] : []),
        { label: "Open " + name, click: showMain },
        { label: "Quick Chat", click: toggleQuick },
        ...(dock?.supported ? [{ label: "Show dock", type: "checkbox", checked: on, click: () => void dock.show(!on) }] : []),
        { type: "separator" },
        { label: "Quit " + name, click: () => options.onQuitRequest() },
      ]),
    );
  }
  /** The icon is there while Botkins is set to stay on, and whenever it runs with no window to come back to. */
  function syncTray() {
    if (!ready()) return;
    const windowOpen = !!main() && main().isVisible();
    if (state.sharing || facts().background?.keepRunning !== false || !windowOpen) ensureTray();
    else if (state.tray) {
      state.tray.destroy();
      state.tray = null;
    }
  }

  // ── Quick Chat ────────────────────────────────────────────────────────────────────────────────
  function place(target, y) {
    try {
      const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const [width, height] = target.getSize();
      target.setPosition(Math.round(workArea.x + (workArea.width - width) / 2), Math.round(y(workArea, height)), false);
    } catch {
      // A position is a nicety.
    }
  }
  const quietWindow = (win, onClose) => {
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.webContents.on("will-frame-navigate", (event) => event.preventDefault());
    win.on("close", (event) => {
      const { quitting, updateQuit } = quit();
      if (!quitting && !updateQuit) {
        event.preventDefault();
        win.hide();
      }
    });
    win.on("closed", onClose);
  };

  function openQuick() {
    if (quick()) return quick();
    const win = new BrowserWindow({
      width: 560,
      height: 360,
      minWidth: 420,
      minHeight: 220,
      maxWidth: 760,
      maxHeight: 680,
      title: name + " Quick Chat",
      backgroundColor: paper(),
      frame: false,
      show: false,
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      autoHideMenuBar: true,
      webPreferences: webPreferences({}),
    });
    state.quick = win;
    quietWindow(win, () => {
      state.quick = null;
      noteSeen();
    });
    for (const change of ["show", "hide"]) win.on(change, noteSeen);
    win.webContents.on("did-finish-load", () => {
      if (!quick()) return;
      options.onQuickLoaded?.();
      if (win.isVisible()) win.webContents.send("quick-chat-focus");
    });
    win.loadFile(html, { query: { mode: "quick-chat" } });
    return win;
  }
  function hideQuick() {
    if (quickShown()) quick().hide();
  }
  function toggleQuick() {
    if (!ready()) return;
    if (quickShown() && quick().isFocused()) return quick().hide();
    const target = openQuick();
    place(target, (area, height) => area.y + Math.max(48, Math.min(140, (area.height - height) * 0.22)));
    try {
      target.setAlwaysOnTop(true, "floating");
      target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch {
      // Not on every system.
    }
    target.show();
    target.focus();
    noteSeen();
    if (!target.webContents.isLoading()) {
      options.onQuickLoaded?.();
      target.webContents.send("quick-chat-focus");
    }
  }
  function openChatInMain(chatId) {
    hideQuick();
    showMain();
    const id = typeof chatId === "string" && chatId.trim() ? chatId.trim() : "";
    const win = main();
    if (!id || !win) return;
    if (win.webContents.isLoading()) win.webContents.once("did-finish-load", () => main()?.webContents.send("open-chat", id));
    else win.webContents.send("open-chat", id);
  }

  // ── the dictation HUD ─────────────────────────────────────────────────────────────────────────
  function ensureDictation() {
    if (dictation()) return dictation();
    const win = new BrowserWindow({
      width: 360,
      height: 84,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      alwaysOnTop: true,
      focusable: false,
      skipTaskbar: true,
      show: false,
      webPreferences: webPreferences({}),
    });
    state.dictation = win;
    quietWindow(win, () => {
      state.dictation = null;
      state.pendingHold = [];
    });
    win.webContents.on("did-finish-load", () => {
      if (!dictation()) return;
      for (const event of state.pendingHold.splice(0)) win.webContents.send("hold-dictate-event", event);
    });
    win.loadFile(html, { query: { mode: "dictation-capture" } });
    return win;
  }
  function showHud() {
    if (state.hudTimer) {
      clearTimeout(state.hudTimer);
      state.hudTimer = null;
    }
    const target = ensureDictation();
    place(target, (area, height) => area.y + area.height - height - 28);
    try {
      target.setAlwaysOnTop(true, "floating");
      target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      target.setIgnoreMouseEvents(true);
    } catch {
      // Not on every system.
    }
    if (!target.isVisible()) target.showInactive();
  }
  function hideHud(delayMs = 0) {
    if (state.hudTimer) {
      clearTimeout(state.hudTimer);
      state.hudTimer = null;
    }
    const hide = () => {
      state.hudTimer = null;
      if (dictation()?.isVisible()) dictation().hide();
    };
    if (delayMs <= 0) hide();
    else state.hudTimer = setTimeout(hide, delayMs);
  }
  function holdEvent(event) {
    const target = ensureDictation();
    if (event.type === "start" || event.type === "stop") showHud();
    if (target.webContents.isLoading()) state.pendingHold.push(event);
    else target.webContents.send("hold-dictate-event", event);
  }

  return {
    urls,
    htmlUrl,
    pages,
    // what is there
    main,
    quick,
    dictation,
    windows: () => ({ main: main(), quick: quick(), dictation: dictation(), dock: dock?.window() ?? null }),
    voicePage,
    setDock(made) {
      dock = made;
    },
    /** The dock came, went, opened or closed, or a call began or ended. */
    noteSeen,
    quickShown,
    mainShown,
    guests: () => [...state.guests].filter((guest) => !guest.isDestroyed()),
    // what they are told
    sendChanged,
    sendHot,
    sendMain,
    tellMain,
    /** `shell.show`: the window comes to the front and shows a chat, a Settings tab, or something without a chat (a flow that waits, a goal's letter, the to-dos). */
    show({ chat, request, settings, item }) {
      if (typeof chat === "string" && chat) tellMain("open-chat", chat, request);
      if (typeof settings === "string" && settings) tellMain("open-settings", settings);
      if (typeof item?.kind === "string") tellMain("open-item", { kind: item.kind, ...(typeof item.id === "string" && { id: item.id }) });
      if (!chat && !settings && !item) showMain();
    },
    // what they do
    showMain,
    openMain,
    toggleQuick,
    hideQuick,
    openChatInMain,
    showHud,
    hideHud,
    holdEvent,
    setSharing(target) {
      state.sharing = target;
      syncTray();
      syncTrayMenu();
    },
    syncTray,
    syncTrayMenu,
    ensureTray,
    visibilityChanged,
    keepInBackground,
    /** The system's dictation starts in the field that has the focus. */
    dictate() {
      const win = main();
      if (!win) return;
      win.focus();
      win.webContents.focus();
      Menu.sendActionToFirstResponder?.("startDictation:");
    },
    /** Nothing in the window talks peer to peer, except a live voice over WebRTC while it is open. */
    peerToPeer(on) {
      voicePage.peerToPeer(on);
    },
    /** A saved credential is typed into the page a chat's website viewer shows, and only there. */
    async fillSecurePage(plan, values, signal) {
      if (state.viewing !== plan?.chatId) throw new RpcError("Open the chat on this computer.");
      const matches = [...state.guests].filter((guest) => !guest.isDestroyed() && guest.getURL() === plan.url);
      if (matches.length !== 1) throw new RpcError("Open the requested page in this chat.");
      return viewer.fill(matches[0], plan, values, signal);
    },
    setViewing(chat) {
      state.viewing = chat;
    },
    get viewing() {
      return state.viewing;
    },
    get pdfDirty() {
      return state.pdfDirty;
    },
    allowPdfDiscard,
    /** The app ends: its other windows go. */
    destroyAll() {
      if (state.hudTimer) clearTimeout(state.hudTimer);
      state.hudTimer = null;
      quick()?.destroy();
      dictation()?.destroy();
    },
    paper,
    seenNow,
    noteSeen,
  };
}

