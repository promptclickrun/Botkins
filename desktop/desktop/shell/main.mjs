import { neuService } from "./neu.mjs";
import { localAsr } from "./tiny-asr.mjs";
// The desktop app as a shell around the Botkins host (rust/crates/bk-proto/src/shell.rs).
//
// This is what desktop/desktop/main.mjs is when the workspace lives in another program: windows,
// the tray icon, shortcuts, dialogs, notifications, the system's key store, pictures of the screen,
// the pages the app serves to its own windows, media, sharing. Everything else is the host's. A call
// of a page comes through the same name as ever; the shell answers it only when it touches nothing
// but its own things (shell/routes.mjs), and otherwise passes it on as `window.call`.
//
// The pieces that hold the logic import nothing of Electron, so that Node tests them. This file is
// where Electron's parts are handed to them.
import {
  app,
  autoUpdater,
  BaseWindow,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  safeStorage,
  screen,
  session,
  ShareMenu,
  shell,
  systemPreferences,
  Tray,
  WebContentsView,
} from "electron";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_SCHEME, AppWindows, registerAppScheme } from "../app-window.mjs";
import { ArtifactMedia } from "../artifact-media.mjs";
import { canvasColor } from "../window-color.mjs";
import { FilePages, normalizePanelFrameIds, panelKeyFromInput } from "../frames.mjs";
import { electronVideoRecorder } from "../host/electron-video.mjs";
import { pdfOf, snapshotOf } from "../host/electron.mjs";
import { adoptFolder, APP_NAME, dataHome, env } from "../home.mjs";
import { createHoldDictateManager, SYSTEM_SETTINGS_URLS } from "../hold-dictate.mjs";
import { hasEarlierKeychain, openWithEarlierKeychain } from "../keychain.mjs";
import { createQuickChatManager, quickChatField } from "../quick-chat.mjs";
import { readClipboardFilePaths } from "../copied-files.mjs";
import { recipeLinkFrom } from "../recipe-link.mjs";
import { screenAdapter } from "../screenshare.mjs";
import { HIDDEN_FLAG, loginItem, startedHidden } from "../startup.mjs";
import { attachViewer, fillSecurePage, guardGuest, guardViewerSession, VIEWER_PARTITION } from "../webviewer.mjs";
import { HostProcess, hostBinary } from "./host-process.mjs";
import { notConnected } from "./ipc.mjs";
import { createLinks, spaceUrlFrom, teamUrlFrom } from "./links.mjs";
import { createWindows } from "./windows.mjs";
import { appCache, createOwnCalls } from "./own-calls.mjs";
import { appProtocol, frameIdOf, isViewAddress, permissionHandlers, requestFilter, viewIdOf } from "./protocol.mjs";
import { checkDockCall, savedDock } from "../dock.mjs";
import { createDock } from "../dock-window.mjs";
import { allowed, callNamesOf, decodeBytes, encodeBytes, routeOf, senderOf } from "./routes.mjs";
import { createKeys, createServices } from "./services.mjs";
import { ShellState } from "./state.mjs";
import { createUpdates } from "./updates.mjs";

const DESKTOP = new URL("../", import.meta.url);
const here = (path) => fileURLToPath(new URL(path, DESKTOP));
const html = fileURLToPath(new URL("../../dist/index.html", import.meta.url));

// Use the Botkins path for an existing installation. A development run never changes it.
if (app.isPackaged && !env("DATA_DIR")) adoptFolder({ appData: app.getPath("appData") });
const home = dataHome({ appData: app.getPath("appData"), override: env("DATA_DIR") });
app.setName(APP_NAME);
app.setPath("userData", home.dir);
registerAppScheme();

// A trial run (a data folder of its own: the tests, a development copy) never reads or writes
// anything of the person's in the system keychain, its "run at startup" entry stays inside that folder,
// and links go on to the app that the person uses. BOTKINS_TRIAL=0 makes a host like any other of such a
// folder: phones find it on the network and away from home, and get its notifications.
const own = home.from === "override";
const trial = own && process.env.BOTKINS_TRIAL !== "0";
if (!own) app.setAsDefaultProtocolClient("botkins");
/** A Mac app in its place is replaced by a newer release (updates.mjs), but not a copy that someone made for their own Mac. */
const updatesItself = app.isPackaged && !own && process.platform === "darwin" && JSON.parse(readFileSync(here("../package.json"), "utf8")).updates !== false;
const startup = loginItem(app.isPackaged && !own ? { electron: app } : { home: join(home.dir, "startup") });

const flags = { quitting: false, updateQuit: false, ready: false };
/** What `shell.facts` last said: what the shell needs to know for its own part. */
let facts = { version: "", appearance: null, background: null, quickChat: null, holdDictate: null, dock: null, busy: false, selection: 0 };
const state = new ShellState();
let hostProcess = null;
let windows = null;
let quickChatManager = null;
let holdDictateManager = null;
let appWindows = null;
/** The dock over other apps (desktop/dock-window.mjs). */
let dock = null;
const appliedShortcuts = { quickChat: undefined, holdDictate: undefined };

const livePeer = () => {
  const peer = hostProcess?.peer;
  if (!peer || peer.isClosed || !hostProcess.attached) throw notConnected();
  return peer;
};
/** The connection for what the shell asks the host itself. Throws, with a sentence, while there is none. */
const host = { request: (method, params, options) => livePeer().request(method, params, options) };
/** A workspace that crashed is back within a second or two. A call that is made in between waits for it. */
const PATIENCE = 15_000;
/** A call of a page, on to the host. Bytes in its arguments go as base64 text, and those it answers with come back as bytes. */
const callHost = async (name, args, from = "main") => {
  if (hostProcess && !hostProcess.attached) await hostProcess.attachedWithin(PATIENCE);
  return decodeBytes(name, await host.request("window.call", { from, name, args: encodeBytes(args) }));
};
const tellHost = (method, params) => {
  try {
    hostProcess?.peer?.event(method, params);
  } catch {
    // Not connected: the attach says it all again.
  }
};

const dialogs = {
  save: async (options) => {
    const win = windows?.main();
    const { canceled, filePath } = await (win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options));
    return canceled || !filePath ? null : filePath;
  },
  open: async (options) => {
    const win = windows?.main();
    const result = await (win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options));
    return result.canceled ? null : result.filePaths;
  },
  ask: async (options) => {
    const win = windows?.main();
    return (await (win?.isVisible() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))).response;
  },
  error: (title, text) => dialog.showMessageBox({ type: "error", message: title, detail: text, buttons: ["OK"] }),
};

/** Whether the system's key store guards this run's keys (a run on a folder of its own never asks it, unless BOTKINS_KEYCHAIN=1 does). */
const guarded = () => app.isPackaged && (!own || env("KEYCHAIN") === "1") && safeStorage.isEncryptionAvailable();

/** Applies a Quick Chat or hold-to-dictate setting, and remembers which one it was. */
const applyQuickChat = (value) => {
  appliedShortcuts.quickChat = JSON.stringify(value ?? null);
  return quickChatManager.apply(value);
};
const applyHoldDictate = (value, options) => {
  appliedShortcuts.holdDictate = JSON.stringify(value ?? null);
  return holdDictateManager.apply(value, options);
};

/** What `shell.facts` says. A shortcut that changed is set again, and the tray follows the settings. */
function takeFacts(value) {
  facts = { ...facts, ...value };
  if (!flags.ready) return;
  syncShortcuts();
  windows.syncTray();
  syncDock();
}
let dockSaid = "";
/** Makes the dock and the tray's menu agree with the setting, whoever changed it: this window, a phone or the command line. */
function syncDock() {
  const now = JSON.stringify(facts.dock ?? null);
  if (!dock || now === dockSaid) return;
  dockSaid = now;
  dock.sync({ glide: true });
  windows.noteSeen();
  windows.syncTrayMenu();
}
function syncShortcuts() {
  try {
    if (JSON.stringify(facts.quickChat ?? null) !== appliedShortcuts.quickChat) applyQuickChat(facts.quickChat);
  } catch (error) {
    console.error("Quick Chat shortcut:", error?.message ?? error);
  }
  try {
    if (facts.holdDictate?.enabled && JSON.stringify(facts.holdDictate) !== appliedShortcuts.holdDictate) applyHoldDictate(facts.holdDictate, { quickChat: facts.quickChat });
  } catch (error) {
    console.error("Hold-to-dictate:", error?.message ?? error);
  }
}

const broadcast = {
  quick() {
    if (!quickChatManager) return;
    const status = quickChatManager.status();
    windows.main()?.webContents.send("quick-chat-status", status);
    windows.quick()?.webContents.send("quick-chat-status", status);
  },
  hold() {
    if (!holdDictateManager) return;
    windows.main()?.webContents.send("hold-dictate-status", holdDictateManager.status());
  },
};

// ── the start ───────────────────────────────────────────────────────────────────────────────────

if (!app.requestSingleInstanceLock()) app.quit();
else {
  const links = createLinks({
    showMain: () => windows?.showMain(),
    sendMain: (channel, value, options) => windows?.sendMain(channel, value, options),
  });
  app.on("open-url", (event, url) => {
    event.preventDefault();
    links.openSystemLink(url);
  });
  app.whenReady().then(async () => {
    const windowReady = Promise.withResolvers();
    // Opening Botkins while it runs shows its window. A second start by the computer at sign-in stays quiet.
    app.on("second-instance", (_event, argv) => {
      if (links.openRecipe(recipeLinkFrom(argv))) return;
      const teamUrl = teamUrlFrom(argv);
      const spaceUrl = spaceUrlFrom(argv);
      if (!teamUrl && !spaceUrl && !argv.includes(HIDDEN_FLAG)) void windowReady.promise.then(() => windows.showMain());
      if (teamUrl) links.openTeamJoin(teamUrl);
      if (spaceUrl) links.openSpace(spaceUrl);
    });
    app.on("activate", () => windows.showMain());

    const media = new ArtifactMedia(APP_SCHEME);
    const filePages = new FilePages();
    const apps = appCache(host);
    const keys = createKeys({
      available: guarded,
      own: {
        wrap: (text) => safeStorage.encryptString(text).toString("base64"),
        unwrap: (data) => {
          try {
            return safeStorage.decryptString(Buffer.from(data, "base64"));
          } catch {
            return null;
          }
        },
      },
      earlier: {
        has: hasEarlierKeychain,
        // Said first, so the system's question that follows makes sense. Once is enough: this start saves both keys under Botkins' own keychain entry.
        confirm: async () => {
          const { response } = await dialog.showMessageBox({
            type: "info",
            buttons: ["Continue", "Not now"],
            defaultId: 0,
            cancelId: 1,
            message: "Allow Botkins to use your saved keys",
            detail: "Your credentials and paired phones are protected by a keychain entry from an earlier version. macOS will ask whether Botkins may use it. Enter your password and choose Allow.\n\nIf you choose Not now, they stay locked and untouched, and Botkins asks again next time.",
          });
          return response === 0;
        },
        open: (items) => openWithEarlierKeychain(items, { args: app.isPackaged ? [] : [app.getAppPath()] }),
      },
    });

    windows = createWindows({
      endVoice: (id) => {
        windows.noteSeen();
        return callHost("endLiveVoice", [id]);
      },
      electron: { BrowserWindow, Tray, Menu, nativeImage, nativeTheme, screen },
      name: APP_NAME,
      html,
      preload: here("preload.cjs"),
      trayImages: { mac: fileURLToPath(new URL("../../dist/trayTemplate.png", import.meta.url)), other: fileURLToPath(new URL("../../dist/tray.png", import.meta.url)) },
      facts: () => facts,
      canvasColor,
      scheme: APP_SCHEME,
      viewer: { attach: attachViewer, guard: guardGuest, fill: fillSecurePage },
      rules: { isViewAddress, frameIdOf, panelKeyFromInput, normalizePanelFrameIds },
      quit: () => ({ quitting: flags.quitting, updateQuit: flags.updateQuit }),
      confirmDiscard: (win) =>
        dialog.showMessageBoxSync(win, {
          type: "warning", message: "Discard unsaved PDF changes?", detail: "Save a copy first to keep your edits.",
          buttons: ["Keep editing", "Discard changes"], defaultId: 0, cancelId: 0,
        }) === 1,
      ready: () => flags.ready,
      onQuitRequest: () => app.quit(),
      pauseSharing: (target) => void callHost("localDevice", [{ ...target, op: "pause" }]).catch(() => windows.showMain()),
      measured: (name, fields) => tellHost("shell.measured", { name, fields }),
      onSeen: (seen) => tellHost("window.seen", seen),
      // The windows came into sight: the state they hold may be old. The host sent nothing while they were hidden.
      onShown: () => void whole().catch(() => {}),
      onQuickLoaded: () => void whole().catch(() => {}),
      onFocus: () => {
        if (!holdDictateManager || !facts.holdDictate?.enabled) return;
        try {
          applyHoldDictate(facts.holdDictate, { quickChat: facts.quickChat });
        } catch {
          // The key is the person's; a failure here is the manager's status.
        }
        broadcast.hold();
      },
    });
    dock = createDock({
      electron: { BrowserWindow, BaseWindow, screen },
      name: APP_NAME,
      html,
      preload: here("preload.cjs"),
      forced: env("DOCK") === "on",
      setting: () => savedDock(facts.dock),
      calling: () => !!windows.voicePage.page() && windows.voicePage.page() === dock?.window()?.webContents,
      save: (patch) => callHost("setPreferences", [{ dock: patch }]),
      ready: () => flags.ready,
      ending: () => flags.quitting || flags.updateQuit,
      snapshot: () => state.whole(),
      onLive: () => {
        windows.noteSeen();
        void whole().catch(() => {});
      },
      openMain: ({ chat, settings }) => windows.show({ chat, settings }),
      reducedMotion: () => systemPreferences.getAnimationSettings().prefersReducedMotion,
      log: (line) => console.error(line),
    });
    windows.setDock(dock);
    appWindows = new AppWindows(apps, {
      onAnswer: (appInfo, text) => {
        const fresh = !windows.main();
        windows.showMain();
        // A window that is just opening picks the answer up when its page asks for it.
        if (fresh || windows.main()?.webContents.isLoading()) links.prefill({ chatId: appInfo.chatId, text });
        else windows.main()?.webContents.send("prefill", { chatId: appInfo.chatId, text });
      },
    });

    /** Asks the host for the state again, as a whole: it comes as `shell.state` (to the visible windows) before the answer. */
    const whole = () => host.request("window.whole", null);
    const visible = () => windows.seenNow().visible;
    let sharing = false;
    const services = createServices({
      host: () => hostProcess?.peer ?? null,
      state,
      windows: {
        changed: (held, patch) => {
          if (visible()) windows.sendChanged(held, patch);
        },
        changedHot: (message) => {
          if (visible()) windows.sendHot(message);
        },
        tell: (channel, value) => {
          if (channel !== "local-device-sharing") return windows.sendMain(channel, value);
          windows.setSharing(value);
          // A status check can itself stop sharing. Only wake the page on a transition.
          if (sharing === !!value) return;
          sharing = !!value;
          windows.sendMain(channel);
        },
        show: (options) => windows.show(options),
        dictate: () => windows.dictate(),
        peerToPeer: (on) => windows.peerToPeer(on),
        fillSecurePage: (plan, values, signal) => windows.fillSecurePage(plan, values, signal),
      },
      keys,
      Notification,
      dialogs,
      clipboard: { writeText: (text) => clipboard.writeText(text), readFilePaths: () => readClipboardFilePaths(clipboard, process.platform) },
      shell: { openExternal: (url) => shell.openExternal(url), openPath: (path) => shell.openPath(path), showItemInFolder: (path) => shell.showItemInFolder(path) },
      theme: { set: (source) => (nativeTheme.themeSource = source) },
      background: {
        /** Makes the system agree with Settings › General: what starts with the computer, and the icon. */
        apply(setting) {
          facts = { ...facts, background: { ...facts.background, ...setting } };
          startup.set(setting?.runAtStartup === true);
          windows.syncTray();
        },
      },
      cache: { size: () => session.defaultSession.getCacheSize(), clear: () => session.defaultSession.clearCache() },
      pdf: pdfOf,
      picture: snapshotOf,
      nativeImage,
      screen: screenAdapter({
        screen,
        desktopCapturer,
        systemPreferences,
        recordVideo: electronVideoRecorder({ WebContentsView, session, screen }),
        openExternal: (url) => shell.openExternal(url),
      }),
      updates: updatesItself
        ? createUpdates({
            native: autoUpdater,
            failed: (error) => {
              flags.updateQuit = false;
              console.error("Update:", error?.message ?? error);
              void dialogs.error("Botkins update", "Botkins couldn't be updated. Check for the update again to retry.");
            },
          })
        : null,
      facts: takeFacts,
      apps,
    });

    quickChatManager = createQuickChatManager({ globalShortcut, platform: process.platform, onTrigger: () => windows.toggleQuick() });
    holdDictateManager = createHoldDictateManager({
      platform: process.platform,
      systemPreferences,
      openExternal: (url) => shell.openExternal(url),
      getQuickChatConfig: () => facts.quickChat,
      onKeyDown: (info) => windows.holdEvent({ type: "start", key: info?.key, selection: facts.selection }),
      onKeyUp: (info) => windows.holdEvent({ type: "stop", key: info?.key }),
      onStatusChange: () => broadcast.hold(),
      onError: (message) => {
        broadcast.hold();
        windows.holdEvent({ type: "cancel", error: message });
        windows.hideHud(3200);
      },
    });

    const own = createOwnCalls({
      dock: () => dock,
      host: () => host,
      callHost,
      facts: () => facts,
      links,
      media,
      filePages,
      apps,
      appWindows,
      dialogs,
      paths: { documents: () => app.getPath("documents"), downloads: () => app.getPath("downloads"), temp: () => app.getPath("temp") },
      dataDir: join(home.dir, "data"),
      capturePage: async (rect) => {
        const win = windows.main();
        if (!win) throw new Error("Window is unavailable.");
        return (await win.webContents.capturePage(rect)).toPNG();
      },
      shareMenu:
        process.platform === "darwin" && typeof ShareMenu === "function" ? (path) => new ShareMenu({ filePaths: [path] }).popup({ window: windows.main() ?? undefined }) : undefined,
      shell: { openExternal: (url) => shell.openExternal(url), openPath: (path) => shell.openPath(path), showItemInFolder: (path) => shell.showItemInFolder(path) },
      pdf: pdfOf,
      windows: {
        showMain: () => windows.showMain(),
        mainWindow: () => windows.main() ?? undefined,
        hideQuick: () => windows.hideQuick(),
        openChatInMain: (id) => windows.openChatInMain(id),
        setViewing: (chat) => windows.setViewing(chat),
        showHud: () => windows.showHud(),
        hideHud: (delay) => windows.hideHud(delay),
        emoji: () => {
          if (app.isEmojiPanelSupported()) app.showEmojiPanel();
        },
        // The window's base for the small updates that follow: asked of the host, which sends it as `shell.state`.
        snapshot: async () => {
          await whole();
          const held = state.whole();
          if (!held) throw notConnected();
          return held;
        },
      },
      quick: { status: () => quickChatManager.status(), apply: applyQuickChat },
      quickField: quickChatField,
      systemPreferences,
      notifies: () => Notification.isSupported(),
      hold: { status: () => holdDictateManager.status(), apply: applyHoldDictate, requestPermission: (kind) => holdDictateManager.requestPermission(kind), deliverTranscript: (text) => holdDictateManager.deliverTranscript(text), systemSettings: SYSTEM_SETTINGS_URLS },
      broadcast,
    });

    // ── the pages the app serves, and what they may load ──────────────────────────────────────
    const filter = requestFilter({
      scheme: APP_SCHEME,
      reaches: async (view, url) => (await host.request("window.reaches", { id: view, url })) === true,
    });
    session.defaultSession.protocol.handle(
      APP_SCHEME,
      appProtocol({
        scheme: APP_SCHEME,
        host: { frame: (id) => host.request("window.frame", { id }), view: (id) => host.request("window.view", { id }) },
        media,
        filePages,
        pdfEditor: () => readFile(new URL("../../dist/pdf-editor.html", import.meta.url)),
        viewOpened: (view) => filter.forget(view),
      }),
    );
    session.defaultSession.webRequest.onBeforeRequest(filter);
    // A website in the side pane's viewer gets no permission and downloads nothing.
    guardViewerSession(session.fromPartition(VIEWER_PARTITION));
    const ownAudioPage = (contents, url) => {
      if (!contents) return false;
      const address = String(url ?? "");
      const { main, dictation } = windows.windows();
      return (
        (!!main && contents === main.webContents && address === windows.urls.main) ||
        (!!dictation && contents === dictation.webContents && address === windows.urls.dictation) ||
        (contents === dock?.window()?.webContents && address === windows.urls.dock)
      );
    };
    const permissions = permissionHandlers({ ownAudioPage });
    session.defaultSession.setPermissionRequestHandler(permissions.request);
    session.defaultSession.setPermissionCheckHandler(permissions.check);

    // ── the calls of the pages ────────────────────────────────────────────────────────────────
    const neu = neuService({
      bin: app.isPackaged ? join(process.resourcesPath, "neutts") : here("../native/neutts/build"),
      root: join(app.getPath("userData"), "NeuTTS"), dialog, safeStorage,
    });
    ipcMain.handle("local-neu", (event, request) => {
      if (senderOf(event, windows.windows(), windows.urls) !== "main") throw new Error("Only available in the main window.");
      return neu(event.sender, request);
    });
    const asr = localAsr(hostBinary(), join(app.getPath("userData"), "TinyASR"));
    ipcMain.handle("tiny-asr", (event, request) => {
      if (senderOf(event, windows.windows(), windows.urls) !== "main") throw new Error("Only available in the main window.");
      return asr(event.sender, request);
    });
    for (const name of callNamesOf(readFileSync(here("preload.cjs"), "utf8"))) {
      ipcMain.handle(name, async (event, ...args) => {
        const from = senderOf(event, windows.windows(), windows.urls);
        const verdict = allowed(from, name);
        if (!verdict.ok) throw new Error(verdict.message);
        if (from === "dock") checkDockCall(name, args);
        try {
          return await windows.voicePage.run(event.sender, name, args, async () => {
            const route = routeOf(name);
            if (route === "shell") return own.calls[name](...args);
            // To the host the dock is another small window of this app, like Quick Chat.
            const as = from === "dock" ? "quick" : from;
            if (route === "first") return own.first[name](args, () => callHost(name, args, as));
            return callHost(name, args, as);
          });
        } finally {
          // A dock that stayed in sight for its call may go out of an app's way now.
          if (name === "endLiveVoice") dock?.sync();
          if (/LiveVoice$/.test(name) || name === "dockFit") windows.noteSeen();
        }
      });
    }
    ipcMain.on("frame-gesture", windows.pages.frameGesture);
    ipcMain.on("frame-panel-key", windows.pages.framePanelKey);
    ipcMain.on("pdf-dirty", windows.pages.pdfDirty);
    ipcMain.on("panel-open", windows.pages.panelOpen);

    // ── the host ──────────────────────────────────────────────────────────────────────────────
    autoUpdater.on("before-quit-for-update", () => {
      flags.updateQuit = true;
      void hostProcess?.stop();
    });
    powerMonitor.on("resume", () => tellHost("shell.resumed", null));
    powerMonitor.on("on-battery", () => tellHost("shell.battery", { on: true }));
    powerMonitor.on("on-ac", () => tellHost("shell.battery", { on: false }));

    hostProcess = new HostProcess({
      program: hostBinary(),
      root: home.dir,
      trial,
      version: app.getVersion(),
      // Beside the app's other files, so that a trial on a folder of its own leaves nothing elsewhere.
      logDir: join(home.dir, "logs"),
      handlers: { request: (method, params, context) => services.request(method, params, context), event: (method, params) => services.event(method, params) },
      attach: () => ({
        version: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        packaged: app.isPackaged,
        updates: updatesItself,
        program: app.getPath("exe"),
        inApplications: typeof app.isInApplicationsFolder === "function" ? app.isInApplicationsFolder() : null,
        guarded: guarded(),
        adopted: keys.adopted,
        documents: app.getPath("documents"),
        notifies: Notification.isSupported(),
        onBattery: powerMonitor.isOnBatteryPower?.() ?? false,
        screen: { video: true, pointer: process.platform !== "linux" || process.env.XDG_SESSION_TYPE !== "wayland", superKey: process.platform === "linux" || process.platform === "win32", permissions: true },
        window: windows.seenNow(),
      }),
      onAttached: ({ facts: opened }) => {
        // A workspace that was started again sends its state from the start.
        state.clear();
        facts = { ...facts, ...opened };
        const first = !flags.ready;
        flags.ready = true;
        if (first) {
          // "Run at startup" names this program by its path: said again on every start, so an app that was moved or updated keeps starting.
          try {
            startup.set(facts.background?.runAtStartup === true);
          } catch (error) {
            console.error("Run at startup:", error.message);
          }
          // The managed desktop and login items start quietly. A request that arrived during startup opens the window.
          if (links.hasRecipe || !startedHidden()) windows.openMain();
          syncDock();
          windowReady.resolve();
          // How long from the process starting to the workspace being ready.
          tellHost("shell.measured", { name: "perf.launch", fields: { ms: Math.max(0, Math.min(Math.round(process.uptime() * 1000), 86_400_000)) } });
        }
        // Arm the saved Quick Chat shortcut and Hold-to-Dictate monitor without prompting for OS permissions at boot.
        syncShortcuts();
        windows.syncTray();
        // It sends the messages of the chat on screen, and only the last one of any other.
        if (windows.viewing) void callHost("viewing", [windows.viewing]).catch(() => {});
        if (visible()) void whole().catch(() => {});
      },
      onDetached: () => {
        if (sharing) windows.sendMain("local-device-sharing");
        sharing = false;
        windows.setSharing(null);
        services.detached();
      },
      onProblem: ({ kind, text, fatal, log }) => {
        console.error("Botkins host:", kind);
        if (kind === "slow") return;
        void dialog
          .showMessageBox({ type: "error", message: "Botkins can't run right now", detail: text, buttons: log ? ["Quit Botkins", "Show the log file"] : ["Quit Botkins"], defaultId: 0, cancelId: 0 })
          .then(({ response }) => {
            if (response === 1 && log) shell.showItemInFolder(log);
            if (fatal) app.quit();
          });
      },
    });
    void hostProcess.start();

    app.on("will-quit", () => cleanup());
    app.on("window-all-closed", () => {
      // After a start with no window, turning the dock off closes the last one there was. The tray icon stays.
      if (!flags.updateQuit && !(facts.background && windows.keepInBackground())) app.quit();
    });
    app.on("before-quit", (event) => {
      if (flags.quitting) return;
      if (!windows.allowPdfDiscard()) return event.preventDefault();
      flags.quitting = true;
      cleanup();
      dock?.dispose();
      windows.destroyAll();
      appWindows?.closeAll();
      event.preventDefault();
      // The host saves and stops (shell.quit, its input, a signal: about 13 seconds at the most); the app leaves when it has.
      const force = setTimeout(() => app.exit(), 15_000);
      Promise.resolve(hostProcess?.stop())
        .catch(() => {})
        .finally(() => {
          clearTimeout(force);
          app.quit();
        });
    });
    function cleanup() {
      quickChatManager?.dispose();
      holdDictateManager?.dispose();
    }
  });
}
