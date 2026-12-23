import {
  app,
  autoUpdater,
  BaseWindow,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  screen,
  ShareMenu,
  shell,
  Notification,
  systemPreferences,
  Tray,
  nativeImage,
  nativeTheme,
  session,
} from "electron";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { chunk, fileDetails, openChatPath, publicFile } from "./artifact-files.mjs";
import { copyArtifact, safeFileName } from "./artifact-download.mjs";
import { exportPdf } from "./pdf-export.mjs";
import { ArtifactMedia } from "./artifact-media.mjs";
import { downloadedFaces } from "./downloaded-faces.mjs";
import { renderGeneratedFace } from "./avatar-studio.mjs";
import { AI_OFF_ERROR, carriesToAI } from "./link/ai-sharing.mjs";
import { createComputerAccess } from "./computer-access.mjs";
import { HERE, RemoteHosts, SYNCED_SETTINGS, splitPreferences, syncRemotePreferences, windowPreferences } from "./remotehosts.mjs";
import { remoteWindow } from "./remote-window.mjs";
import { askable, eachHost, fleetHosts, LOCAL_FLEET_ID, updateTargets } from "./fleet.mjs";
import { qrPath } from "./link/index.mjs";
import { SHOP_WALLET_METHODS, WALLET_PROFILE_METHODS } from "./link/methods.mjs";
import {
  activeSettingsHostId,
  checkSettingsTarget,
  checkLearningTarget,
  settingsViewFor,
  combineMergedDesktopSpaceContent,
  composeUnifiedDesktopState,
  hostOfId,
  LOCAL_HOST_ID,
  parseMergedBuiltinSpaceId,
  parseScopedId,
  rescopeResult,
  routeUnifiedCall,
  unscopeId,
} from "./unified-hosts.mjs";
import { adminModeStore, hasAdminMode, ownerWindowView } from "./admin-view.mjs";
import { fillSecurePage, VIEWER_PARTITION, attachViewer, guardGuest, guardViewerSession } from "./webviewer.mjs";
import { APP_SCHEME, AppWindows, registerAppScheme } from "./app-window.mjs";
import { FilePages, FRAME_CSP, guardedFramePage, normalizePanelFrameIds, panelKeyFromInput } from "./frames.mjs";
import { guardedPage, unshadow } from "./view-guard.mjs";
import { adoptFolder, APP_NAME, dataHome, env } from "./home.mjs";
import { canvasColor } from "./preferences.mjs";
import { titleBarOptions } from "./title-bar.mjs";
import { computerName } from "./nearby.mjs";
import { HIDDEN_FLAG, loginItem, startedHidden } from "./startup.mjs";
import { parseJoinUrl } from "./remote/link-client.mjs";
import { parseSpaceDeepLink } from "./link/a2ui.mjs";
import { recipeLinkFrom, studioLink, studioPreview } from "./recipe-link.mjs";
// The workspace, its calls and the phone link are built in desktop/runtime.mjs, on a host. This
// file is the desktop app around them: Electron's start, the window, the tray icon, what a page in
// the window may load, and the calls only this window makes.
import { createRuntime, isSplitHost } from "./runtime.mjs";
import { withOwnerChatSections } from "./chat-sections-ipc.mjs";
import { electronHost } from "./host/electron.mjs";
import { createWindowPush } from "./window-push.mjs";
import { installTeamworkPeers } from "./teamwork-peers.mjs";
import { ProfileManager } from "./profile.mjs";
import { asPerson } from "./device-call.mjs";
import { createQuickChatManager, quickChatField } from "./quick-chat.mjs";
import { checkDockCall, savedDock } from "./dock.mjs";
import { createDock } from "./dock-window.mjs";
import { createVoicePage } from "./voice-page.mjs";
import { createHoldDictateManager, holdDictateField, SYSTEM_SETTINGS_URLS } from "./hold-dictate.mjs";
import { readHeldKeys } from "./hold-keys.mjs";

// Use the Botkins path for an existing installation. A development run never changes it.
if (app.isPackaged && !env("DATA_DIR")) adoptFolder({ appData: app.getPath("appData") });
const home = dataHome({ appData: app.getPath("appData"), override: env("DATA_DIR") });
app.setName(APP_NAME);
app.setPath("userData", home.dir);
registerAppScheme();
app.setAsDefaultProtocolClient("botkins");
let appWindows;
let pendingPrefill = null;
let pendingTeamJoin = null;
let pendingOpenSpace = null;
let pendingRecipe = recipeLinkFrom(process.argv) ?? null;
/** This computer's own Admin mode choice (desktop/admin-view.mjs). */
let adminMode = null;
const html = fileURLToPath(new URL("../dist/index.html", import.meta.url));
const artifactMedia = new ArtifactMedia(APP_SCHEME);
// HTML files shown rendered in the window (an artifact's preview), served like a bot's view.
const filePages = new FilePages();
let win,
  quickChatWin,
  dictationWin,
  // The dock over other apps (desktop/dock-window.mjs).
  dock,
  // Which page a live voice is on: this window's, or the dock's (desktop/voice-page.mjs).
  voicePage,
  quickChatManager,
  computerAccess,
  holdDictateManager,
  dictationHideTimer = null,
  pendingHoldEvents = [],
  tray,
  workspace,
  // The workspace as one running thing (desktop/runtime.mjs): its calls, the model providers and the phone link.
  runtime,
  // Other computers' Botkins this app is paired to, and the one the window shows (desktop/remotehosts.mjs).
  remote,
  // Phone access (desktop/link): the runtime's LinkHost.
  link,
  // Hosted profile identity and the profile directory (main process only).
  profile,
  panelOpenFrames = new Set(),
  lastBeforeInputKey = null,
  quitting = false;
// "Run at startup" is asked of the system only by the installed app on its own data. A trial run
// (a test, a development build on a folder of its own) writes its entry inside that folder instead,
// so it never changes what starts with this computer.
const startup = loginItem(app.isPackaged && home.from !== "override" ? { electron: app } : { home: join(home.dir, "startup") });
let updateQuit = false;
let pdfDirty = false;
function allowPdfDiscard() {
  if (!pdfDirty || !win || win.isDestroyed()) return true;
  if (!win.isVisible() || win.isMinimized()) showWindow();
  return dialog.showMessageBoxSync(win, {
    type: "warning", message: "Discard unsaved PDF changes?", detail: "Save a copy first to keep your edits.",
    buttons: ["Keep editing", "Discard changes"], defaultId: 0, cancelId: 0,
  }) === 1;
}
// The control socket of this app (desktop/terminal/control-start.mjs), or null while it is off or did not start.
let control = null;
autoUpdater.on("before-quit-for-update", () => {
  updateQuit = true;
  workspace?.save();
});

// The chat open in the window, as the page last said (handlers.viewing).
let viewingChat = null;
// Which host Settings / host-scoped actions target while operating all computers in one view.
let settingsHost = LOCAL_HOST_ID;
/**
 * Tells the other computer(s) in use whether this window is in front, and with which chat, so that
 * they don't ping a phone for a reply the person is reading here. Said again whenever the window
 * comes to the front or leaves it: a window left behind must not keep a phone quiet.
 */
function tellWatching() {
  const front = !!win && !win.isDestroyed() && win.isVisible() && win.isFocused();
  if (remote?.isUnified()) {
    remote.presenceUnified(front, viewingChat ?? undefined);
    return;
  }
  if (!remote?.inUse()) return;
  void remote.call("link.push.presence", [front, viewingChat ?? undefined]).catch(() => {});
}
const viewerGuests = new Set();
/**
 * What the window shows: this computer's workspace, all included computers combined (unified mode),
 * or the state of one other computer in use (with this window's own look). `remote` says which,
 * and lists the computers this app is paired to.
 */
const withLocalHostMeta = (state) => {
  if (!link) return state;
  const invites = typeof link.chatInvites === "function" ? link.chatInvites() : null;
  const chats = invites
    ? (state.chats ?? []).map((chat) => (invites[chat.id]?.length ? { ...chat, invited: invites[chat.id] } : chat))
    : state.chats;
  return {
    ...state,
    chats,
    ...(typeof link.typingSnapshot === "function" && { typing: link.typingSnapshot() }),
  };
};
const appSnapshot = () => {
  const using = remote?.inUse() ?? null;
  const unified = remote?.isUnified() ?? false;
  const localName = link?.status?.().name || computerName() || "This computer";
  const localServerId = link?.store?.data?.serverId || undefined;
  if (unified) {
    const localView = withOwnerChatSections(ownerWindowView(withLocalHostMeta(workspace.snapshot()), link, adminMode?.get() === true), link);
    const remotes = remote.unifiedEntries(workspace.state.settings);
    const composed = composeUnifiedDesktopState(localView, { localName, remotes });
    // unifiedEntries() rows carry the host as `host.id`. Reading a `hostId` that isn't there always
    // fell back to this computer, so choosing another one in "Applying to computer" never stuck.
    const activeSettingsHost = activeSettingsHostId(settingsHost, remotes);
    settingsHost = activeSettingsHost;
    const localBots = Array.isArray(localView.bots) ? localView.bots.length : 0;
    const localRequests = Array.isArray(localView.requests) ? localView.requests.length : 0;
    return {
      ...composed,
      ...(link ? { team: link.team() } : {}),
      phones: { revision: runtime.phoneRevision() },
      remote: {
        using: null,
        unified: true,
        unifiedEnabled: true,
        localName,
        localServerId,
        settingsHost: activeSettingsHost,
        settingsView: settingsViewFor(activeSettingsHost, remotes),
        unifiedHosts: [
          { id: LOCAL_HOST_ID, name: localName, state: "online", local: true, bots: localBots, requests: localRequests, providersRevision: localView.providers?.revision ?? 0 },
          ...remote.unifiedHostsStatus(),
        ],
        hosts: remote.list(),
        selection: remote.selection,
      },
      ...(profile && { profile: profile.status({ existing: !!workspace?.state?.bots?.length || !!workspace?.state?.chats?.length || !!workspace?.nodeHost?.enabled || !!remote?.list?.().length }) }),
    };
  }
  return {
    // This computer's own workspace goes to its window as the owner is shown it: the owner's view
    // of the spaces, and with Admin mode off only what the owner is part of (desktop/admin-view.mjs).
    // The chats left come with the owner's own sections, which the link keeps ("chat-sections-v1").
    // Another computer's snapshot is already cut for this device by that computer's link.
    ...(using ? remote.snapshot(workspace.state.settings) : withOwnerChatSections(ownerWindowView(withLocalHostMeta(workspace.snapshot()), link, adminMode?.get() === true), link)),
    ...(!using && link ? { team: link.team() } : {}),
    phones: { revision: runtime.phoneRevision() },
    remote: { using, unified: false, unifiedEnabled: remote?.unifiedEnabled() ?? false, localName, localServerId, settingsHost: LOCAL_HOST_ID, unifiedHosts: [], hosts: remote?.list() ?? [], selection: remote?.selection ?? 0 },
    ...(profile && { profile: profile.status({ existing: !!workspace?.state?.bots?.length || !!workspace?.state?.chats?.length || !!workspace?.nodeHost?.enabled || !!remote?.list?.().length }) }),
  };
};
const pdfEditor = `${APP_SCHEME}://pdf-editor/`;
/** Only a packaged editor, an HTML block or an MCP App may appear in these frames. */
const isViewAddress = (address) => address === pdfEditor || address.startsWith(APP_SCHEME + "://frame-") || address.startsWith(APP_SCHEME + "://mcpview-");
/** The card of the MCP App view whose frame loaded from this address, or null. */
function viewIdOf(address) {
  try {
    const url = new URL(address);
    return url.protocol === APP_SCHEME + ":" ? (/^mcpview-([0-9a-f-]{36})$/.exec(url.hostname)?.[1] ?? null) : null;
  } catch {
    return null;
  }
}
/** The id of the custom view whose frame loaded from this address, or null. */
function frameIdOf(address) {
  try {
    const url = new URL(address);
    return url.protocol === APP_SCHEME + ":" ? (/^frame-([0-9a-f-]{36})$/.exec(url.hostname)?.[1] ?? null) : null;
  } catch {
    return null;
  }
}
/**
 * The window hears of a change at most every 35 ms: the whole state, or while a bot streams only the
 * live parts of it (desktop/window-push.mjs).
 */
const windowPush = createWindowPush({
  visible: () =>
    (!!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()) ||
    (!!quickChatWin && !quickChatWin.isDestroyed() && quickChatWin.isVisible()) ||
    !!dock?.live(),
  snapshot: () => appSnapshot(),
  send: (state) => {
    let sent = false;
    if (win && !win.isDestroyed()) {
      win.webContents.send("changed", state);
      sent = true;
    }
    if (quickChatWin && !quickChatWin.isDestroyed() && quickChatWin.isVisible()) {
      quickChatWin.webContents.send("changed", state);
      sent = true;
    }
    if (dock?.live()) sent = dock.send("changed", state) || sent;
    return sent ? undefined : false;
  },
  sendHot: (message) => {
    let sent = false;
    if (win && !win.isDestroyed()) {
      win.webContents.send("changed-hot", message);
      sent = true;
    }
    if (quickChatWin && !quickChatWin.isDestroyed() && quickChatWin.isVisible()) {
      quickChatWin.webContents.send("changed-hot", message);
      sent = true;
    }
    if (dock?.live()) sent = dock.send("changed-hot", message) || sent;
    return sent ? undefined : false;
  },
});
const push = (change) => {
  windowPush.push(change);
  dock?.changed();
};
function openTeamJoin(value) {
  const url = String(value ?? "").trim();
  if (!parseJoinUrl(url)) return false;
  pendingTeamJoin = url;
  showWindow();
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
    win.webContents.send("open-team-join", url);
  }
  return true;
}
function openRecipe(value) {
  if (!recipeLinkFrom([value])) return false;
  pendingRecipe = value;
  showWindow();
  if (win && !win.isDestroyed()) win.webContents.send("open-recipe");
  return true;
}
function openSpaceDeepLink(value) {
  const target = parseSpaceDeepLink(value);
  if (!target) return false;
  pendingOpenSpace = target;
  showWindow();
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
    win.webContents.send("open-space", target);
  }
  return true;
}
function showWindow() {
  // Asked for before the app has started (a Dock click while the keychain's question is open):
  // the window opens by itself when the start is done.
  if (!workspace) return;
  if (!win || win.isDestroyed()) openWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function openChatInMainWindow(chatId) {
  hideQuickChat();
  showWindow();
  const id = typeof chatId === "string" && chatId.trim() ? chatId.trim() : "";
  if (!id || !win || win.isDestroyed()) return;
  if (win.webContents.isLoading()) {
    win.webContents.once("did-finish-load", () => {
      if (win && !win.isDestroyed()) win.webContents.send("open-chat", id);
    });
  } else {
    win.webContents.send("open-chat", id);
  }
}
function positionQuickChat(target) {
  try {
    const cursor = screen.getCursorScreenPoint();
    const { workArea } = screen.getDisplayNearestPoint(cursor);
    const [width, height] = target.getSize();
    const x = Math.round(workArea.x + (workArea.width - width) / 2);
    const y = Math.round(workArea.y + Math.max(48, Math.min(140, (workArea.height - height) * 0.22)));
    target.setPosition(x, y, false);
  } catch {}
}
function openQuickChatWindow() {
  if (quickChatWin && !quickChatWin.isDestroyed()) return quickChatWin;
  quickChatWin = new BrowserWindow({
    width: 560,
    height: 360,
    minWidth: 420,
    minHeight: 220,
    maxWidth: 760,
    maxHeight: 680,
    title: APP_NAME + " Quick Chat",
    backgroundColor: canvasColor(workspace?.state.settings.appearance, nativeTheme.shouldUseDarkColors),
    frame: false,
    show: false,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  quickChatWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  quickChatWin.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  quickChatWin.webContents.on("will-navigate", (e) => e.preventDefault());
  quickChatWin.webContents.on("will-frame-navigate", (e) => e.preventDefault());
  quickChatWin.on("close", (event) => {
    if (!quitting && !updateQuit) {
      event.preventDefault();
      quickChatWin.hide();
    }
  });
  quickChatWin.on("closed", () => {
    quickChatWin = null;
    windowPush.visibilityChanged();
  });
  for (const change of ["show", "hide"]) quickChatWin.on(change, windowPush.visibilityChanged);
  quickChatWin.webContents.on("did-finish-load", () => {
    if (!quickChatWin || quickChatWin.isDestroyed()) return;
    const snap = windowPush.whole();
    quickChatWin.webContents.send("changed", snap);
    if (win && !win.isDestroyed() && win.isVisible()) win.webContents.send("changed", snap);
    if (quickChatWin.isVisible()) quickChatWin.webContents.send("quick-chat-focus");
  });
  quickChatWin.loadFile(html, { query: { mode: "quick-chat" } });
  return quickChatWin;
}
function hideQuickChat() {
  if (quickChatWin && !quickChatWin.isDestroyed() && quickChatWin.isVisible()) {
    quickChatWin.hide();
  }
}
function toggleQuickChat() {
  if (!workspace) return;
  if (quickChatWin && !quickChatWin.isDestroyed() && quickChatWin.isVisible() && quickChatWin.isFocused()) {
    quickChatWin.hide();
    return;
  }
  const target = openQuickChatWindow();
  positionQuickChat(target);
  try {
    target.setAlwaysOnTop(true, "floating");
    target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } catch {}
  target.show();
  target.focus();
  windowPush.visibilityChanged();
  if (!target.webContents.isLoading()) {
    const snap = windowPush.whole();
    target.webContents.send("changed", snap);
    if (win && !win.isDestroyed() && win.isVisible()) win.webContents.send("changed", snap);
    target.webContents.send("quick-chat-focus");
  }
}
function positionDictationHud(target) {
  try {
    const cursor = screen.getCursorScreenPoint();
    const { workArea } = screen.getDisplayNearestPoint(cursor);
    const [width, height] = target.getSize();
    const x = Math.round(workArea.x + (workArea.width - width) / 2);
    const y = Math.round(workArea.y + workArea.height - height - 28);
    target.setPosition(x, y, false);
  } catch {}
}
function ensureDictationWindow() {
  if (dictationWin && !dictationWin.isDestroyed()) return dictationWin;
  dictationWin = new BrowserWindow({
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
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  dictationWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  dictationWin.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  dictationWin.webContents.on("will-navigate", (e) => e.preventDefault());
  dictationWin.webContents.on("will-frame-navigate", (e) => e.preventDefault());
  dictationWin.on("close", (event) => {
    if (!quitting && !updateQuit) {
      event.preventDefault();
      dictationWin.hide();
    }
  });
  dictationWin.on("closed", () => {
    dictationWin = null;
    pendingHoldEvents = [];
  });
  dictationWin.webContents.on("did-finish-load", () => {
    if (!dictationWin || dictationWin.isDestroyed()) return;
    const queued = pendingHoldEvents.splice(0);
    for (const ev of queued) dictationWin.webContents.send("hold-dictate-event", ev);
  });
  dictationWin.loadFile(html, { query: { mode: "dictation-capture" } });
  return dictationWin;
}
function showDictationHud() {
  if (dictationHideTimer) {
    clearTimeout(dictationHideTimer);
    dictationHideTimer = null;
  }
  const target = ensureDictationWindow();
  positionDictationHud(target);
  try {
    target.setAlwaysOnTop(true, "floating");
    target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    target.setIgnoreMouseEvents(true);
  } catch {}
  if (!target.isVisible()) target.showInactive();
}
function scheduleHideDictationHud(delayMs = 0) {
  if (dictationHideTimer) {
    clearTimeout(dictationHideTimer);
    dictationHideTimer = null;
  }
  const hideNow = () => {
    dictationHideTimer = null;
    if (dictationWin && !dictationWin.isDestroyed() && dictationWin.isVisible()) dictationWin.hide();
  };
  if (delayMs <= 0) hideNow();
  else dictationHideTimer = setTimeout(hideNow, delayMs);
}
function sendHoldDictateEvent(event) {
  const target = ensureDictationWindow();
  if (event.type === "start" || event.type === "stop") showDictationHud();
  if (target.webContents.isLoading()) pendingHoldEvents.push(event);
  else target.webContents.send("hold-dictate-event", event);
}
function broadcastQuickChatStatus() {
  if (!quickChatManager) return;
  const status = quickChatManager.status();
  if (win && !win.isDestroyed()) win.webContents.send("quick-chat-status", status);
  if (quickChatWin && !quickChatWin.isDestroyed()) quickChatWin.webContents.send("quick-chat-status", status);
}
function broadcastHoldDictateStatus() {
  if (!holdDictateManager) return;
  const status = holdDictateManager.status();
  if (win && !win.isDestroyed()) win.webContents.send("hold-dictate-status", status);
}
/** Closing the window leaves Botkins running: when the person keeps it on (Settings › General), or while there is work to do. */
function keepInBackground() {
  return (
    workspace.state.settings.background?.keepRunning !== false ||
    workspace.active.size > 0 ||
    workspace.panels.all.some((p) => p.routine?.enabled) ||
    workspace.state.chats.some((c) =>
      c.schedules?.some((s) => s.enabled !== false && s.nextAt != null),
    )
  );
}
function ensureTray() {
  if (tray) return;
  // One Botkin face. In the macOS menu bar it is a template image (one color, tinted by the system,
  // with a sharper copy beside it for Retina screens); elsewhere it is in color.
  const mac = process.platform === "darwin";
  const image = nativeImage.createFromPath(fileURLToPath(new URL(mac ? "../dist/trayTemplate.png" : "../dist/tray.png", import.meta.url)));
  const icon = mac ? image : image.resize({ width: 20, height: 20 });
  if (mac) icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip(APP_NAME);
  syncTrayMenu();
  tray.on("click", showWindow);
}
/** The icon's menu, made again when the dock is turned on or off elsewhere. */
function syncTrayMenu() {
  const on = workspace.state.settings.dock?.enabled === true;
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open " + APP_NAME, click: showWindow },
      { label: "Quick Chat", click: toggleQuickChat },
      ...(dock?.supported ? [{ label: "Show dock", type: "checkbox", checked: on, click: () => void dock.show(!on) }] : []),
      { type: "separator" },
      { label: "Quit " + APP_NAME, click: () => app.quit() },
    ]),
  );
}
/** Makes the dock and the icon's menu agree with the setting, whoever changed it: this window, a phone or the command line. */
let dockSaid = "";
function syncDock() {
  if (!dock) return;
  const now = JSON.stringify(workspace.state.settings.dock ?? null);
  if (now === dockSaid) return;
  dockSaid = now;
  dock.sync({ glide: true });
  syncTrayMenu();
}
/** The icon is there while Botkins is set to stay on, and whenever it runs with no window to come back to. */
function syncTray() {
  const windowOpen = !!win && !win.isDestroyed() && win.isVisible();
  if (workspace.state.settings.background?.keepRunning !== false || !windowOpen) ensureTray();
  else if (tray) {
    tray.destroy();
    tray = null;
  }
}
function openWindow() {
  win = new BrowserWindow({
    width: 1190,
    height: 830,
    minWidth: 480,
    minHeight: 400,
    title: APP_NAME,
    // The theme's own paper, so the window never flashes another color while its page loads.
    backgroundColor: canvasColor(workspace?.state.settings.appearance, nativeTheme.shouldUseDarkColors),
    autoHideMenuBar: true,
    ...titleBarOptions(),
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // The preload also runs inside each custom view's frame, in a world of its own that the
      // view's page cannot reach. There it does one thing: it says when the person touched,
      // clicked or pressed a key in that view (desktop/preload.cjs, "frame-gesture" below). The
      // window cannot see input in a frame of another origin, and the page's word for it is not
      // enough. The frame gets no bridge and no call: the preload gives the app's bridge to the
      // main frame only, and every call below is refused unless the window's own page made it.
      nodeIntegrationInSubFrames: true,
      // The side pane's website viewer is a guest of this window. What a guest may be is decided
      // below, in the main process (desktop/webviewer.mjs), whatever the page asks for.
      webviewTag: true,
    },
  });
  win.webContents.on("will-attach-webview", attachViewer);
  win.webContents.on("did-attach-webview", (_event, guest) => {
    guardGuest(guest);
    viewerGuests.add(guest);
    guest.once("destroyed", () => viewerGuests.delete(guest));
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // A page a bot wrote (an html block) must not talk peer to peer. This stops UDP for the whole
  // window. It does not stop TCP, and the window itself needs WebRTC for live voice, so a view's
  // page has the ways to open such a connection taken away in the page (desktop/view-guard.mjs).
  win.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.on("will-prevent-unload", event => {
    // Electron cancels a renderer's beforeunload without showing a browser prompt.
    if (quitting || (pdfDirty && allowPdfDiscard())) event.preventDefault();
  });
  // A frame never navigates away from a permitted view.
  win.webContents.on("will-frame-navigate", (event) => {
    if (!event.isMainFrame && !isViewAddress(event.url)) event.preventDefault();
  });
  panelOpenFrames = new Set();
  lastBeforeInputKey = null;
  win.webContents.on("did-finish-load", () => { pdfDirty = false; });
  win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      remote?.stopScreen();
      panelOpenFrames = new Set();
      lastBeforeInputKey = null;
    }
  });
  // Real keyboard input from inside the opened panel's focused iframe cannot be forged by page
  // scripts. Only Cmd/Ctrl+Shift+F inside that panel's frames is prevented so other frames keep
  // their own keys.
  win.webContents.on("before-input-event", (event, input) => {
    const key = panelKeyFromInput(input);
    if (!key || panelOpenFrames.size === 0) return;
    const focused = win.webContents.focusedFrame;
    const focusedId = focused ? frameIdOf(focused.url) : null;
    if (!focused || focused === win.webContents.mainFrame || !focusedId || !panelOpenFrames.has(focusedId)) return;
    if (key === "toggle") event.preventDefault();
    lastBeforeInputKey = { key, at: Date.now() };
    win.webContents.send("panel-key", { key });
  });
  win.on("close", (event) => {
    if (!quitting && !updateQuit && keepInBackground()) {
      ensureTray();
      event.preventDefault();
      win.hide();
    }
  });
  const closing = win;
  win.on("closed", () => {
    // A dock doesn't keep the app running: with "Keep running" off, it goes with the last window beside it.
    const left = BrowserWindow.getAllWindows().filter((one) => one !== closing && !one.isDestroyed());
    if (!quitting && !updateQuit && left.length && left.every((one) => one === dock?.window())) app.quit();
    pdfDirty = false;
    remote?.stopScreen();
    panelOpenFrames = new Set();
    lastBeforeInputKey = null;
    win = null;
    windowPush.visibilityChanged();
  });
  for (const change of ["show", "hide", "restore", "minimize"]) win.on(change, windowPush.visibilityChanged);
  win.on("show", syncTray);
  win.on("focus", () => {
    if (!holdDictateManager || !workspace?.state.settings.holdDictate?.enabled) return;
    try {
      holdDictateManager.apply(workspace.state.settings.holdDictate, { quickChat: workspace.state.settings.quickChat });
    } catch {}
    broadcastHoldDictateStatus();
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    remote?.stopScreen();
    // Usage and diagnostics: the reason is one of Electron's fixed words ("crashed", "oom"…), never page text.
    if (details?.reason && details.reason !== "clean-exit") runtime?.telemetry?.record("crash", { kind: "renderer", reason: String(details.reason).replace(/-/g, "_") });
  });
  // A window that stops answering for a few seconds (Electron's own "unresponsive" signal) counts as a hang.
  let stuckSince = 0;
  win.on("unresponsive", () => (stuckSince = Date.now()));
  win.on("responsive", () => {
    if (stuckSince) runtime?.telemetry?.record("hang", { kind: "renderer", durationMs: Math.min(Date.now() - stuckSince, 86_400_000) });
    stuckSince = 0;
  });
  win.on("hide", () => remote?.stopScreen());
  win.on("minimize", () => remote?.stopScreen());
  win.on("hide", syncTray);
  for (const change of ["focus", "blur", "show", "hide"]) win.on(change, tellWatching);
  win.loadFile(html);
}
const teamUrlFrom = (argv) => argv.find((value) => typeof value === "string" && parseJoinUrl(value));
const spaceUrlFrom = (argv) => argv.find((value) => typeof value === "string" && parseSpaceDeepLink(value));
pendingTeamJoin = teamUrlFrom(process.argv) ?? null;
pendingOpenSpace = parseSpaceDeepLink(spaceUrlFrom(process.argv)) ?? null;
app.on("open-url", (event, url) => {
  event.preventDefault();
  if (!openRecipe(url) && !openTeamJoin(url)) openSpaceDeepLink(url);
});
if (!app.requestSingleInstanceLock()) app.quit();
else
  app.whenReady().then(async () => {
    const windowReady = Promise.withResolvers();
    // Opening Botkins while it runs shows its window. A second start by the computer at sign-in stays quiet.
    app.on("second-instance", (_event, argv) => {
      if (openRecipe(recipeLinkFrom(argv))) return;
      const teamUrl = teamUrlFrom(argv);
      const spaceUrl = spaceUrlFrom(argv);
      if (!teamUrl && !spaceUrl && !argv.includes(HIDDEN_FLAG)) void windowReady.promise.then(showWindow);
      if (teamUrl) openTeamJoin(teamUrl);
      if (spaceUrl) openSpaceDeepLink(spaceUrl);
    });
    app.on("activate", showWindow);
    const dataDir = join(app.getPath("userData"), "data");
    // A trial run (a data folder of its own: the tests, a development copy) never reads or writes
    // anything of the person's in the system keychain, browses a folder of its own and stays quiet
    // on the network (desktop/runtime.mjs says what each environment variable asks for instead).
    const trial = home.from === "override";
    voicePage = createVoicePage({
      main: () => (win && !win.isDestroyed() ? win.webContents : null),
      end: async (id) => (await remoteHere.call("endLiveVoice", [id], LOCAL_HOST_ID)).handled || runtime.handlers.endLiveVoice(id),
    });
    const host = electronHost({
      window: () => win,
      showWindow,
      voicePage,
      viewing: () => viewingChat,
      // A saved credential is typed into the page a chat's website viewer shows, and only there.
      fillSecurePage: (plan, values, signal) => {
        if (remote?.inUse() || viewingChat !== plan.chatId) throw new Error("Open the chat on this computer.");
        const matches = [...viewerGuests].filter(g => !g.isDestroyed() && g.getURL() === plan.url);
        if (matches.length !== 1) throw new Error("Open the requested page in this chat.");
        return fillSecurePage(matches[0], plan, values, signal);
      },
      startup,
      syncTray,
    });
    // Other computers this app is paired to. Each credential is wrapped like the vault's key: by the
    // system keychain's key in the installed app, and kept in a trial run's own folder otherwise.
    const profileProtection = host.protect({ trial, profile: true });
    remote = new RemoteHosts({
      file: join(dataDir, "remote-hosts.json"),
      protect: host.protect({ trial }),
      persistProfileKeys: !!profileProtection,
      lib: await import("./remote/link-client.mjs"),
      device: { name: computerName(), platform: process.platform },
      changed: () => push(),
      onEvent: (event) => runtime?.notifier?.consider(event),
      log: (line) => console.error(line),
      // What this computer does itself for speech, for a window on another computer's chats ("This computer" dictation).
      localDevice: () => ({ stt: runtime?.deviceStt?.() === true }),
    });
    // The app opens on the computer it was on when it was closed: this one, or a paired one.
    remote.resume();
    // Admin mode is each owner device's own. This window's choice is this computer's, off at first.
    adminMode = adminModeStore(join(dataDir, "window.json"));
    runtime = await createRuntime({ host, dataDir, trial, pushed: (change) => (push(change), syncDock(), control?.changed()) });
    // Usage and diagnostics: how long from the process starting to the workspace being ready.
    runtime.telemetry.record("perf.launch", { ms: Math.max(0, Math.min(Math.round(process.uptime() * 1000), 86_400_000)) });
    ({ workspace, link } = runtime);
    profile = new ProfileManager({
      file: join(dataDir, "profile.json"),
      protect: profileProtection,
      lib: remote.lib,
      local: () => link,
      remote: () => remote,
      workspace: () => !!workspace.state.bots.length || !!workspace.state.chats.length || !!workspace.nodeHost?.enabled,
      fetch: host.fetch,
      device: { name: computerName(), platform: process.platform, kind: "desktop" },
      changed: () => push(),
      log: (line) => console.error(line),
    });
    // The first real local bot (or setting up as a node host) is the point at which a signed-in installation becomes a host.
    // Keep the automatic LAN enable one-shot and remember an explicit phone-link disable.
    installTeamworkPeers(runtime, profile, remote.transport());
    const originalAddBot = runtime.handlers.addBot;
    runtime.handlers.addBot = (data, person) => {
      const result = originalAddBot(data, person);
      if (profile.token()) void profile.ensureLocalHost({ existing: true }).catch((error) => console.error("Profile local host:", error.message));
      return result;
    };
    const originalNodeSetup = runtime.handlers.nodeSetup;
    runtime.handlers.nodeSetup = async (input) => {
      const result = await originalNodeSetup(input);
      if (profile.token()) void profile.ensureLocalHost({ existing: true }).catch((error) => console.error("Profile local host:", error.message));
      return result;
    };
    const originalNodeConvertRun = runtime.handlers.nodeConvertRun;
    runtime.handlers.nodeConvertRun = async (input) => {
      const result = await originalNodeConvertRun(input);
      if (result?.job?.status === "completed" && profile.token()) {
        void profile.ensureLocalHost({ existing: true }).catch((error) => console.error("Profile local host:", error.message));
      }
      return result;
    };
    const originalNodeConvertUndo = runtime.handlers.nodeConvertUndo;
    runtime.handlers.nodeConvertUndo = async (input) => {
      const result = await originalNodeConvertUndo(input);
      if (profile.token()) void profile.ensureLocalHost({ existing: true }).catch((error) => console.error("Profile local host:", error.message));
      return result;
    };
    const originalNodeDisconnect = runtime.handlers.nodeDisconnect;
    runtime.handlers.nodeDisconnect = async () => {
      if (profile.token()) await profile.disconnectLocal().catch((error) => console.error("Profile disconnect:", error.message));
      return originalNodeDisconnect();
    };
    const originalSetPhoneLink = runtime.handlers.setPhoneLink;
    runtime.handlers.setPhoneLink = async (enabled) => {
      const result = await originalSetPhoneLink(enabled);
      profile.noteLocalLinkSetting(enabled === true);
      if (enabled === true && profile.token()) void profile.ensureLocalHost({ existing: true }).catch((error) => console.error("Profile local host:", error.message));
      return result;
    };
    // Load the hosted directory once on boot, then retry profile bindings for hosts that were
    // offline. This is an explicit startup attempt, never an idle poll.
    void profile.refresh({ retry: true }).catch((error) => console.error("Profile refresh:", error.message));
    link.on?.("status", () => {
      if (profile?.token()) void profile.bindAll().catch((error) => console.error("Profile bind:", error.message));
      push();
    });
    // An app's answer goes into its chat's message box for the person to review and send.
    appWindows = new AppWindows(workspace.apps, {
      onAnswer: (appInfo, text) => {
        const fresh = !win || win.isDestroyed();
        showWindow();
        // A window that is just opening picks the answer up when its page asks for it.
        if (fresh || win.webContents.isLoading()) pendingPrefill = { chatId: appInfo.chatId, text };
        else win.webContents.send("prefill", { chatId: appInfo.chatId, text });
      },
    });
    // Html blocks of panels and cards load from botkins-app://frame-<id>/ into sandboxed frames
    // in the app's window (desktop/frames.mjs), with rules of their own.
    session.defaultSession.protocol.handle(APP_SCHEME, async (request) => {
      const url = new URL(request.url);
      if (url.hostname.startsWith("media-")) return artifactMedia.response(request);
      if (url.href === pdfEditor) {
        const page = await readFile(new URL("../dist/pdf-editor.html", import.meta.url));
        return new Response(page, { headers: {
          "content-type": "text/html; charset=utf-8", "content-security-policy": "sandbox allow-scripts",
          "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
        } });
      }
      // An MCP App's view, with the policy made from what its server declared (desktop/mcp-apps.mjs).
      const view = /^mcpview-([0-9a-f-]{36})$/.exec(url.hostname)?.[1];
      if (view) {
        try {
          if (url.pathname !== "/" && url.pathname !== "/index.html") throw new Error("Not found");
          const page = workspace.mcpApps.page(view);
          return new Response(guardedPage(unshadow(page.html)), {
            headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": page.csp, "cache-control": "no-store", "x-content-type-options": "nosniff", "x-dns-prefetch-control": "off", "referrer-policy": "no-referrer" },
          });
        } catch {
          return new Response("Not found", { status: 404 });
        }
      }
      const id = /^frame-([0-9a-f-]{36})$/.exec(url.hostname)?.[1];
      try {
        if (!id || (url.pathname !== "/" && url.pathname !== "/index.html")) throw new Error("Not found");
        const client = remote.client;
        let html;
        if (filePages.has(id)) html = filePages.page(id);
        else if (remote.inUse()) {
          const page = await remote.call("link.frame.page", [id]);
          if (remote.client !== client) throw new Error("The paired computer changed.");
          html = guardedFramePage(page.html, page.data);
        } else if (remote.isUnified()) {
          try {
            html = workspace.frames.page(id);
          } catch {
            for (const [hostId, slot] of remote.pool) {
              if (slot.state !== "online") continue;
              try {
                const page = await remote.callHost(hostId, "link.frame.page", [id]);
                html = guardedFramePage(page.html, page.data);
                break;
              } catch {}
            }
            if (!html) throw new Error("Not found");
          }
        } else html = workspace.frames.page(id);
        return new Response(html, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": FRAME_CSP,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "x-dns-prefetch-control": "off",
            "referrer-policy": "no-referrer",
          },
        });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    });
    const htmlUrl = pathToFileURL(html).href;
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      // Check every subframe request, whoever asks.
      if (details.resourceType === "subFrame" && !isViewAddress(details.url)) return callback({ cancel: true });
      const from = details.frame?.url ?? "";
      // An MCP App's view reaches itself, inline data, and the https origins its server declared (desktop/mcp-apps.mjs).
      const view = viewIdOf(from);
      if (view) {
        const own = from.split("/").slice(0, 3).join("/") + "/";
        return callback({ cancel: !(details.url.startsWith(own) || /^(data|blob):/i.test(details.url) || workspace.mcpApps.reaches(view, details.url)) });
      }
      // Belt and braces with the frame's own rules: it loads itself and inline data, nothing else.
      if (from.startsWith(APP_SCHEME + "://")) {
        const own = from.split("/").slice(0, 3).join("/") + "/";
        return callback({ cancel: !(details.url.startsWith(own) || /^(data|blob):/i.test(details.url)) });
      }
      callback({});
    });
    // A website in the side pane's viewer gets no permission and downloads nothing.
    guardViewerSession(session.fromPartition(VIEWER_PARTITION));
    // The microphone is for the app's own main page (dictation and Live Voice), the dictation
    // capture window and the dock (Live Voice), and only for sound: no camera, and never for a frame or guest webview.
    const quickChatUrl = htmlUrl + "?mode=quick-chat";
    const dockUrl = htmlUrl + "?mode=dock";
    const dictationCaptureUrl = htmlUrl + "?mode=dictation-capture";
    const ownAudioPage = (contents, url) => {
      if (!contents) return false;
      const cleanUrl = String(url ?? "");
      if (win && !win.isDestroyed() && contents === win.webContents && cleanUrl === htmlUrl) return true;
      if (dictationWin && !dictationWin.isDestroyed() && contents === dictationWin.webContents && cleanUrl === dictationCaptureUrl) return true;
      return contents === dock?.window()?.webContents && cleanUrl === dockUrl;
    };
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      // Nothing in this window asks where the computer is.
      if (permission === "geolocation") return callback(false);
      if (permission !== "media") return callback(true);
      const kinds = details?.mediaTypes ?? [];
      callback(ownAudioPage(contents, details?.requestingUrl) && details?.isMainFrame !== false && kinds.length > 0 && kinds.every((kind) => kind === "audio"));
    });
    session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) => {
      if (permission === "geolocation") return false;
      if (permission !== "media") return true;
      return !!contents && ownAudioPage(contents, details?.requestingUrl ?? contents.getURL()) && details?.isMainFrame !== false && details?.mediaType !== "video";
    });
    const faces = downloadedFaces(dataDir);
    // Reads an artifact in parts from the computer that has it: the paired computer in use, the
    // host a unified ID names, this computer, or (an older unscoped ID) any online unified host.
    const artifactReader = async (id) => {
      const usingId = remote.inUse()?.id;
      if (usingId) return (offset, length) => {
        if (remote.inUse()?.id !== usingId) throw new Error("The paired computer changed.");
        return remote.call("artifacts.read", [id, { offset, length }]);
      };
      const scoped = remote.isUnified() ? parseScopedId(id) : null;
      if (scoped) return (offset, length) => remote.callHost(scoped.hostId, "artifacts.read", [scoped.rawId, { offset, length }]);
      const info = workspace.artifacts.open(id)?.info;
      if (info) return (offset, length) => chunk(info, publicFile(info), { offset, length });
      if (remote.isUnified()) {
        for (const [remoteHostId, slot] of remote.pool) {
          if (slot.state !== "online") continue;
          const read = (offset, length) => remote.callHost(remoteHostId, "artifacts.read", [id, { offset, length }]);
          try { await read(0, 1); return read; } catch {}
        }
      }
      throw new Error("This file is unavailable.");
    };
    // The fleet as the window shows it, with each computer's update (or why it couldn't be asked).
    const fleetView = async (ask) => {
      const bots = {};
      for (const row of remote.unifiedHostsStatus()) bots[row.id] = row.bots;
      const localPhone = link ? runtime.handlers.phoneLink() : null;
      const hosts = fleetHosts({
        localName: link?.status?.().name || computerName() || "This computer",
        localVersion: host.info().version,
        localBots: (workspace.state.bots ?? []).filter((b) => !b.hidden).length,
        localCanPair: !!localPhone && !localPhone.locked && !localPhone.managed,
        hosts: remote.list(),
        bots,
      });
      const answers = await eachHost(hosts.filter(askable), ask);
      const updates = {};
      const errors = {};
      for (const [id, answer] of Object.entries(answers)) {
        if (answer.update) updates[id] = answer.update;
        else errors[id] = answer.error;
      }
      return { hosts, updates, errors };
    };
    const handlers = {
      ...runtime.handlers,
      openLink: (url) => (openRecipe(url) || openSpaceDeepLink(url) ? undefined : runtime.handlers.openLink(url)),
      installedFaces: faces.installed,
      renderGeneratedFace,
      faceCatalog: faces.browse,
      installFace: faces.install,
      ensureFaces: faces.ensure,
      removeFace: faces.remove,
      purgeFaces: faces.purge,
      saveCardImage: async (rect, suggestedName) => {
        if (!win || win.isDestroyed()) throw new Error("Window is unavailable.");
        const x = Math.max(0, Math.round(Number(rect?.x ?? 0)));
        const y = Math.max(0, Math.round(Number(rect?.y ?? 0)));
        const width = Math.max(1, Math.round(Number(rect?.width ?? 0)));
        const height = Math.max(1, Math.round(Number(rect?.height ?? 0)));
        const image = await win.webContents.capturePage({ x, y, width, height });
        const png = image.toPNG();
        const slug = String(suggestedName ?? "")
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 64) || "card";
        const filePath = await host.dialogs.save({
          title: "Save card as image",
          defaultPath: join(host.paths.documents(), `${slug}.png`),
          filters: [{ name: "PNG Image", extensions: ["png"] }],
        });
        if (!filePath) return { saved: false };
        await writeFile(filePath, png);
        return { saved: true, path: filePath };
      },
      saveMessagePdf: async (htmlContent, title) => {
        const pdf = await host.pdf(String(htmlContent ?? ""));
        const slug = String(title ?? "")
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 64) || "message";
        const filePath = await host.dialogs.save({
          title: "Save message as PDF",
          defaultPath: join(host.paths.documents(), `${slug}.pdf`),
          filters: [{ name: "PDF Document", extensions: ["pdf"] }],
        });
        if (!filePath) return { saved: false };
        await writeFile(filePath, pdf);
        return { saved: true, path: filePath };
      },
      // A chat's transcript ("chat-export-v1"), saved on this computer whichever computer holds the chat:
      // the window first asks that computer for the file (`exportChatText`), then this opens the save dialog.
      saveChatExport: async (file) => {
        const name = typeof file?.name === "string" ? file.name.replace(/[\\/:*?"<>|\0-\x1f]+/g, "-").slice(0, 120) : "";
        const kind = { md: ["Markdown", "md"], txt: ["Plain text", "txt"], csv: ["CSV", "csv"] }[name.split(".").pop()];
        if (!kind || typeof file.text !== "string" || file.text.length > 40_000_000) throw new Error("There is nothing to export.");
        const filePath = await host.dialogs.save({
          title: "Export chat",
          defaultPath: join(host.paths.documents(), name),
          filters: [{ name: kind[0], extensions: [kind[1]] }],
        });
        if (!filePath) return { saved: false };
        await writeFile(filePath, file.text, "utf8");
        return { saved: true, path: filePath };
      },
      "link.pullRequests": (where, query) => runtime.link.prs.lookup(where, query),
      "link.pullRequest": (input) => runtime.link.prs.panel(input),
      "link.pullRequestDiff": (input) => runtime.link.prs.panel(input, true),
      // The calls only this window makes: about the window itself, and about the other computers
      // it can show. None is in REMOTE_METHODS (desktop/link/methods.mjs), so a phone makes none.
      takeTeamJoin: () => {
        const url = pendingTeamJoin;
        pendingTeamJoin = null;
        return url;
      },
      previewStudioFile: studioPreview,
      takeOpenRecipe: () => {
        const url = pendingRecipe;
        pendingRecipe = null;
        return url ? studioLink(url) : null;
      },
      takeOpenSpace: () => {
        const target = pendingOpenSpace;
        pendingOpenSpace = null;
        return target;
      },
      findTeamInvite: (input) => remote.findTeamInvite(input),
      startTeamJoin: (target) => remote.startTeamJoin(target, profile.status().profile?.name),
      checkTeamJoin: async (id) => {
        const result = await remote.checkTeamJoin(id);
        if (result?.status === "approved") void profile.bindRemote(result.id).catch((error) => console.error("Profile bind:", error.message));
        return result;
      },
      teamJoins: () => remote.teamJoins(),
      cancelTeamJoin: (id) => remote.cancelTeamJoin(id),
      // The page says which chat is open in the window (or none), so a phone isn't pinged for a
      // reply the person is already looking at.
      viewing: (chatId) => {
        viewingChat = typeof chatId === "string" && chatId ? chatId : null;
        // While another computer is in use (or all computers in unified mode): it sends the
        // messages of the chat on screen, and learns that this window has it in front.
        if (remote.isUnified()) remote.watchUnified(viewingChat ? [viewingChat] : []);
        else if (remote.inUse()) remote.watch(viewingChat ? [viewingChat] : []);
        tellWatching();
      },
      // Other computers' Botkins this app uses (Settings › Computers and teams, the first launch and the switcher). A phone can't make these calls.
      remoteHosts: () => ({ using: remote.inUse(), unified: remote.isUnified(), unifiedEnabled: remote.unifiedEnabled(), hosts: remote.list(), selection: remote.selection }),
      cancelPausedUpload: id => remote.cancelPausedUpload(id),
      remoteScreen: (hostId, viewerId, operation, ...args) => {
        if (operation === "tab" && hostId === LOCAL_HOST_ID) {
          if (remote.inUse() && args[0] !== "stop") throw new Error("Choose this computer first.");
          const tab = runtime.link.screen.tab;
          return tab.call(tab.local, args[0], args[1]);
        }
        if (operation === "start" && hostId === runtime.link.status().serverId) throw new Error("This is the computer you are using. Choose This computer to manage screen sharing.");
        return remote.screenRequest(hostId, viewerId, operation, ...args);
      },
      pairRemoteHost: async (input) => {
        const result = await remote.pair({ link: input?.link, address: input?.address, code: input?.code, name: profile.status().profile?.name });
        if (profile.token()) void profile.bindRemote(result.id).catch((error) => console.error("Profile bind:", error.message));
        return result;
      },
      useRemoteHost: (id) => {
        const using = remote.use(typeof id === "string" && id ? id : null);
        settingsHost = LOCAL_HOST_ID;
        if (using && viewingChat) viewingChat = null;
        return using;
      },
      setUnifiedHosts: (enabled) => {
        const on = remote.setUnified(enabled === true);
        if (!on) settingsHost = LOCAL_HOST_ID;
        if (remote.isUnified()) remote.watchUnified(viewingChat ? [viewingChat] : []);
        else if (remote.inUse()) remote.watch(viewingChat ? [viewingChat] : []);
        tellWatching();
        return on;
      },
      setUnifiedHostIncluded: (id, included) => {
        const hostId = String(id);
        const ok = remote.setHostIncluded(hostId, included === true);
        if (!included && settingsHost === hostId) settingsHost = LOCAL_HOST_ID;
        return ok;
      },
      setSettingsHost: (id) => {
        settingsHost = typeof id === "string" && id && id !== LOCAL_HOST_ID && remote.hosts.some((h) => h.id === id) ? id : LOCAL_HOST_ID;
        push();
        return settingsHost;
      },
      forgetRemoteHost: (id) => {
        if (settingsHost === String(id)) settingsHost = LOCAL_HOST_ID;
        return remote.forget(String(id));
      },
      renameRemoteHost: async (id, name) => {
        const result = await remote.rename(String(id), name);
        if (profile?.token()) void profile.bindAll().catch((error) => console.error("Profile bind:", error.message));
        return result;
      },
      // This computer's own name: the one its phones, paired computers and the profile directory show.
      renameLocalHost: (name) => {
        const clean = String(name ?? "").trim();
        if (!clean || clean.length > 60 || /[\u0000-\u001f\u007f]/.test(clean)) throw new Error("Give the computer a name of up to 60 characters.");
        if (!link || link.store.data.locked) throw new Error("This computer's name can't be changed right now.");
        link.renameHost(clean);
        return link.status().name;
      },
      // Settings › Computers (desktop/fleet.mjs): every computer and its update, asked of each over
      // its link. Update all installs on the others first and on this computer last, as it restarts.
      fleetStatus: () => fleetView((h) => (h.local ? runtime.handlers.appUpdateStatus() : remote.callHost(h.id, "appUpdateStatus"))),
      fleetCheck: () => fleetView((h) => (h.local ? runtime.handlers.checkAppUpdate() : remote.callHost(h.id, "checkAppUpdate"))),
      fleetInstall: async (ids) => {
        const view = await fleetView((h) => (h.local ? runtime.handlers.appUpdateStatus() : remote.callHost(h.id, "appUpdateStatus")));
        const wanted = Array.isArray(ids) ? new Set(ids.map(String)) : null;
        // One at a time, this computer last: its install restarts the window that asked.
        for (const h of updateTargets(view.hosts, view.updates).filter((t) => !wanted || wanted.has(t.id))) {
          try {
            view.updates[h.id] = await (h.local ? runtime.handlers.installAppUpdate() : remote.callHost(h.id, "installAppUpdate"));
            delete view.errors[h.id];
          } catch (error) {
            view.errors[h.id] = String(error?.message ?? error);
          }
        }
        return view;
      },
      fleetSetAuto: async (id, on) => {
        const hostId = String(id);
        if (hostId === LOCAL_FLEET_ID) return runtime.handlers.setAppUpdateAuto(on === true);
        return remote.callHost(hostId, "setAppUpdateAuto", [on === true]);
      },
      fleetPairStart: async (id) => {
        const hostId = String(id);
        if (hostId === LOCAL_FLEET_ID) {
          if (!link) throw new Error("Phone access isn't available on this computer.");
          const phone = runtime.handlers.phoneLink();
          if (phone.managed) throw new Error("Pair new devices from this computer's own host.");
          if (phone.locked) throw new Error("Phone access was set up by the installed Botkins app. Pair devices there.");
          if (!phone.enabled) await runtime.handlers.setPhoneLink(true);
          const started = link.startRemotePairing();
          return { ...started, qr: qrPath(started.url) };
        }
        const started = await remote.callHost(hostId, "link.devices.pairStart");
        return { ...started, qr: qrPath(started.url) };
      },
      fleetPairCancel: async (id) => {
        const hostId = String(id);
        if (hostId === LOCAL_FLEET_ID) {
          if (link) link.cancelPairing();
          return { ok: true };
        }
        return remote.callHost(hostId, "link.devices.pairCancel");
      },
      fleetDevices: async (id) => {
        const hostId = String(id);
        if (hostId === LOCAL_FLEET_ID) return link ? link.devices() : [];
        return remote.callHost(hostId, "link.devices.list");
      },
      // Hosted profile identity.  Only the public status/directory crosses into the page; the
      // bearer token and browser verifier remain in ProfileManager's protected file.
      profileStatus: () => profile.status({ existing: !!workspace.state.bots.length || !!workspace.state.chats.length || !!workspace.nodeHost?.enabled || !!remote.list().length }),
      profileStart: async (label) => {
        const attempt = await profile.start(label);
        return attempt;
      },
      profileOpen: async () => {
        const url = profile.pendingUrl();
        if (!url || !url.startsWith("https://profile.botkins.app/#")) throw new Error("Start profile setup first.");
        await host.shell.openExternal(url);
      },
      profileFinish: async () => {
        return profile.finish();
      },
      profileRefresh: () => profile.refresh({ retry: true }),
      profileHome: () => profile.home(),
      profileUpdate: (name, avatar) => profile.update(name, avatar),
      profileDisconnect: () => profile.disconnectLocal(),
      profileReconnect: () => profile.reconnectLocal(),
      profileDeleteAccount: (email) => profile.deleteAccount(email),
      profileOptOut: () => profile.optOut(),
      profileSignOut: () => profile.signOut(),
      profileApprove: (id, code) => profile.approve(id, code),
      profileRevoke: (id) => profile.revoke(id),
      profileConnect: (id) => profile.connect(id),
      profileMarkMigrationPrompted: () => profile.markMigrationPrompted(),
      artifactMedia: async (id, localPath) => {
        if (localPath) {
          if (remote.inUse()) throw new Error("Choose an artifact on the paired computer.");
          const info = fileDetails(localPath);
          if (!info) throw new Error("This file is unavailable.");
          return artifactMedia.add(info.mime, info.size, (offset, length) => chunk(info, publicFile(info), { offset, length }), info.version);
        }
        const read = await artifactReader(id);
        const { artifact } = await read(0, 1);
        return artifactMedia.add(artifact.mime, artifact.size, read, artifact.version);
      },
      closeArtifactMedia: (url) => artifactMedia.close(url),
      // An HTML file's preview: its page, read by the window, drawn in a view's sandbox (frames.mjs FilePages).
      openFilePage: (html) => filePages.add(html),
      closeFilePage: (id) => filePages.close(id),
      exportPdf: (name, bytes, action) => exportPdf(name, bytes, action, {
        downloads: app.getPath("downloads"), dataDir, save: host.dialogs.save,
        shareMenu: process.platform === "darwin" && typeof ShareMenu === "function"
          ? path => new ShareMenu({ filePaths: [path] }).popup({ window: win && !win.isDestroyed() ? win : undefined })
          : undefined,
        reveal: path => openChatPath(host.shell, path, "reveal"),
      }),
      // A file a bot made, copied to this computer: "open" opens the copy (kept in a temporary
      // folder), "save" asks where to put it. Works for a file on a paired computer too.
      artifactCopy: async (id, action, localPath, guard) => {
        if (typeof id !== "string" || !id || id.length > 4096) throw new Error("Choose a file.");
        if (action !== "open" && action !== "save") throw new Error("Unknown file action.");
        let read;
        let name;
        if (typeof localPath === "string" && localPath.length > 0) {
          if (localPath.length > 4096) throw new Error("Choose a file.");
          if (remote.inUse()) throw new Error("Choose an artifact on the paired computer.");
          const info = fileDetails(localPath);
          if (!info) throw new Error("This file is unavailable.");
          read = (offset, length) => chunk(info, publicFile(info), { offset, length });
          name = safeFileName(info.name);
        } else {
          // A reader already knows the source. Never look for the same path on another computer.
          read = guard ? async (offset, length) => (await remoteHere.call("artifacts.read", [id, { offset, length }, guard])).value : await artifactReader(id);
          const { artifact } = await read(0, 1);
          name = safeFileName(artifact.name);
        }
        if (action === "save") {
          const target = await host.dialogs.save({ title: "Save a copy", defaultPath: join(app.getPath("downloads"), name) });
          if (!target) return { saved: false };
          await copyArtifact(read, target);
          return { saved: true, path: target };
        }
        const folder = join(app.getPath("temp"), "Botkins artifacts", randomUUID());
        await mkdir(folder, { recursive: true });
        const target = join(folder, name);
        await copyArtifact(read, target);
        await openChatPath(host.shell, target, "open");
        return { saved: true, path: target };
      },
      // Shares a media file or artifact via the native macOS ShareMenu, or reveals a local copy on other platforms.
      artifactShare: async (id, localPath) => {
        if (typeof id !== "string" || !id || id.length > 4096) throw new Error("Choose a file.");
        let target;
        if (typeof localPath === "string" && localPath.length > 0) {
          if (localPath.length > 4096) throw new Error("Choose a file.");
          if (remote.inUse()) throw new Error("Choose an artifact on the paired computer.");
          const info = fileDetails(localPath);
          if (!info) throw new Error("This file is unavailable.");
          target = info.path;
        } else {
          const localEntry = !remote.inUse() && !(remote.isUnified() && parseScopedId(id)) ? workspace.artifacts.entry(id)?.info : null;
          if (localEntry?.path && fileDetails(localEntry.path)) {
            target = localEntry.path;
          } else {
            const read = await artifactReader(id);
            const { artifact } = await read(0, 1);
            const folder = join(app.getPath("temp"), "Botkins artifacts", randomUUID());
            await mkdir(folder, { recursive: true });
            target = join(folder, safeFileName(artifact.name));
            await copyArtifact(read, target);
          }
        }
        if (process.platform === "darwin" && typeof ShareMenu === "function") {
          const shareMenu = new ShareMenu({ filePaths: [target] });
          shareMenu.popup({ window: win && !win.isDestroyed() ? win : undefined });
          return { shared: true, method: "share-menu" };
        }
        await openChatPath(host.shell, target, "reveal");
        return { shared: true, method: "reveal", path: target };
      },
      childWorkDetail: (chatId, id) => {
        if (remote.inUse()) return remote.call("childWorkDetail", [String(chatId), String(id)]);
        const parsed = remote.isUnified() ? parseScopedId(String(chatId)) : null;
        if (parsed) return remote.callHost(parsed.hostId, "childWorkDetail", [parsed.rawId, String(id)]);
        return runtime.handlers.childWorkDetail(chatId, id);
      },
      stepDetail: (chatId, runId, stepId) => {
        if (remote.inUse()) return remote.call("link.step", [String(chatId), String(runId), String(stepId)]);
        // Unified mode: a remote host's chat and run carry scoped IDs. Ask the host that owns them.
        const parsed = remote.isUnified() ? parseScopedId(String(chatId)) : null;
        if (parsed) return remote.callHost(parsed.hostId, "link.step", [parsed.rawId, unscopeId(String(runId)), unscopeId(String(stepId))]);
        return runtime.handlers.stepDetail(chatId, runId, stepId);
      },
      showEmojiPanel: () => { if (app.isEmojiPanelSupported()) app.showEmojiPanel(); },
      artifactMessagePage: async (chatId, index) => {
        if (typeof chatId !== "string" || !Number.isSafeInteger(index) || index < 0) throw new Error("Choose a message on the paired computer.");
        if (remote.inUse()) return remote.call("link.messages", [chatId, index + 11, 32]);
        if (remote.isUnified()) {
          const parsed = parseScopedId(chatId);
          if (parsed) {
            const result = await remote.callHost(parsed.hostId, "link.messages", [parsed.rawId, index + 11, 32]);
            return rescopeResult("link.messages", parsed.hostId, result);
          }
        }
        throw new Error("Choose a message on the paired computer.");
      },
      // The window's base for the small updates that follow (desktop/window-push.mjs).
      snapshot: () => {
        const state = windowPush.whole();
        if (win && !win.isDestroyed() && win.isVisible()) win.webContents.send("changed", state);
        if (quickChatWin && !quickChatWin.isDestroyed() && quickChatWin.isVisible()) quickChatWin.webContents.send("changed", state);
        if (dock?.live()) dock.send("changed", state);
        return state;
      },
      setPreferences: async (patch) => {
        const prevQuickChat = workspace.state.settings.quickChat;
        const prevHoldDictate = workspace.state.settings.holdDictate;
        let appliedQuickChat = false;
        if (patch && typeof patch === "object" && Object.hasOwn(patch, "quickChat")) {
          const candidate = quickChatField(patch.quickChat, prevQuickChat);
          const applied = quickChatManager.apply(candidate);
          if (!applied.ok) {
            broadcastQuickChatStatus();
            throw new Error(applied.error);
          }
          appliedQuickChat = true;
        }
        try {
          await runtime.handlers.setPreferences(patch);
        } catch (error) {
          if (appliedQuickChat) {
            quickChatManager.apply(prevQuickChat);
            broadcastQuickChatStatus();
          }
          throw error;
        }
        if (patch && typeof patch === "object" && (Object.hasOwn(patch, "quickChat") || Object.hasOwn(patch, "holdDictate"))) {
          if (Object.hasOwn(patch, "quickChat")) broadcastQuickChatStatus();
          const holdRes = holdDictateManager.apply(workspace.state.settings.holdDictate, {
            quickChat: workspace.state.settings.quickChat,
          });
          if (!holdRes.ok && holdRes.conflict && Object.hasOwn(patch, "holdDictate")) {
            workspace.setPreferences({ holdDictate: prevHoldDictate });
            holdDictateManager.apply(prevHoldDictate, { quickChat: workspace.state.settings.quickChat });
            broadcastHoldDictateStatus();
            throw new Error(holdRes.error);
          }
          broadcastHoldDictateStatus();
        }
      },
      dockState: () => dock.state(),
      dockFit: (count) => dock.calls.fit(count),
      dockOpen: (on, options) => dock.calls.open(on, options),
      dockDrag: (phase, grip) => dock.calls.drag(phase, grip),
      dockHit: (over) => dock.calls.hit(over),
      dockLeave: () => dock.calls.leave(),
      dockOpenInBotkins: (chatId, settings) => dock.openInBotkins(chatId, settings),
      quickChatStatus: () => quickChatManager.status(),
      quickChatHide: () => {
        hideQuickChat();
      },
      quickChatOpenInBotkins: (chatId) => {
        openChatInMainWindow(chatId);
      },
      computerAccess: () => computerAccess.status(),
      requestComputerAccess: (id) => computerAccess.request(id),
      holdDictateStatus: () => holdDictateManager.status(),
      holdDictateRequestPermission: async (kind) => {
        const res = await holdDictateManager.requestPermission(kind);
        if (workspace.state.settings.holdDictate?.enabled) {
          holdDictateManager.apply(workspace.state.settings.holdDictate, {
            quickChat: workspace.state.settings.quickChat,
          });
        }
        broadcastHoldDictateStatus();
        return { granted: Boolean(res?.ok), status: holdDictateManager.status() };
      },
      holdDictateOpenPermissionSettings: async (kind) => {
        const url = SYSTEM_SETTINGS_URLS[kind];
        if (!url || process.platform !== "darwin") return false;
        await shell.openExternal(url);
        return true;
      },
      holdDictateKeys: (held) => readHeldKeys(held),
      holdDictatePause: (on) => holdDictateManager.pause(on === true),
      holdDictatePhase: (payload) => {
        const phase = String(payload?.phase ?? "offline");
        const detail = typeof payload?.detail === "string" ? payload.detail.trim() : "";
        if (phase === "offline") {
          if (detail) {
            showDictationHud();
            scheduleHideDictationHud(3200);
          } else {
            scheduleHideDictationHud(0);
          }
        } else {
          showDictationHud();
        }
      },
      holdDictateComplete: async (payload) => {
        if (payload?.cancelled) {
          scheduleHideDictationHud(0);
          return { ok: true, inserted: false };
        }
        const text = typeof payload?.text === "string" ? payload.text : "";
        if (!text.trim()) {
          scheduleHideDictationHud(payload?.error ? 3200 : 200);
          return { ok: !payload?.error, inserted: false, ...(payload?.error && { error: String(payload.error) }) };
        }
        scheduleHideDictationHud(0);
        const res = await holdDictateManager.deliverTranscript(text);
        if (!res.ok) broadcastHoldDictateStatus();
        return res;
      },
      openApp: (id) => appWindows.show(id, win),
      takePrefill: () => {
        const value = pendingPrefill;
        pendingPrefill = null;
        return value;
      },
      // The link's name for the call, so the window says the same thing on this computer and when
      // it uses another (there the name goes to that computer, which keeps the choice for this device).
      "link.team.setAdminMode": (on) => {
        if (!hasAdminMode(link)) throw new Error("Admin mode needs a newer phone link than this copy of Botkins has.");
        const now = adminMode.set(on === true);
        push();
        return now;
      },
    };
    // A real touch, click or key press inside a custom view (desktop/preload.cjs). The view is named
    // by the address its frame loaded from, never by what was sent; anything else is not heard.
    // The window is told which view, and decides what that allows (a save of an app panel's state).
    ipcMain.on("frame-gesture", (event) => {
      const frame = event.senderFrame;
      if (!win || win.isDestroyed() || event.sender !== win.webContents || !frame || frame === win.webContents.mainFrame) return;
      const id = frameIdOf(frame.url);
      if (id) win.webContents.send("frame-gesture", { frame: id });
    });
    // Trusted panel key observed by the view frame's isolated preload when input bypasses
    // before-input-event (e.g., CDP keyboard dispatch). Deduplicated against before-input-event.
    ipcMain.on("frame-panel-key", (event, key) => {
      const frame = event.senderFrame;
      const frameId = frame ? frameIdOf(frame.url) : null;
      if (
        panelOpenFrames.size === 0 ||
        (key !== "toggle" && key !== "escape") ||
        !win ||
        win.isDestroyed() ||
        event.sender !== win.webContents ||
        !frame ||
        frame === win.webContents.mainFrame ||
        frame !== win.webContents.focusedFrame ||
        !frameId ||
        !panelOpenFrames.has(frameId)
      )
        return;
      if (lastBeforeInputKey && lastBeforeInputKey.key === key && Date.now() - lastBeforeInputKey.at < 200) {
        lastBeforeInputKey = null;
        return;
      }
      win.webContents.send("panel-key", { key });
    });
    ipcMain.on("pdf-dirty", (event, dirty) => {
      if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== pathToFileURL(html).href) return;
      pdfDirty = dirty === true;
    });
    // The main window's own renderer reports the opened space panel's active frame ids so
    // `before-input-event` only intercepts Cmd/Ctrl+Shift+F inside that panel's frames.
    ipcMain.on("panel-open", (event, frameIds) => {
      if (
        !win ||
        win.isDestroyed() ||
        event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame ||
        event.senderFrame?.url !== pathToFileURL(html).href
      )
        return;
      const next = normalizePanelFrameIds(frameIds);
      const changed = next.length !== panelOpenFrames.size || next.some((id) => !panelOpenFrames.has(id));
      if (next.length === 0 || changed) lastBeforeInputKey = null;
      panelOpenFrames = new Set(next);
    });
    const handleUnifiedMergedSpaceCall = async (name, args, localFn) => {
      const snap = appSnapshot();
      const allSpaces = Array.isArray(snap.spaces) ? snap.spaces : [];
      const findMerged = (id) =>
        typeof id === "string" && parseMergedBuiltinSpaceId(id) ? allSpaces.find((s) => s.id === id) : undefined;

      if (name === "spaces.read") {
        const space = findMerged(args[0]);
        if (!space?.merged) throw new Error("This space no longer exists.");
        const { sources, offlineCount } = space.merged;
        const responses = await Promise.all(
          sources.map(async (src) => {
            try {
              if (src.hostId === LOCAL_HOST_ID) {
                const raw = await localFn(...asPerson("spaces.read", [src.rawSpaceId]));
                return { hostId: src.hostId, hostName: src.hostName, content: raw };
              }
              const raw = await remote.callHost(src.hostId, "spaces.read", [src.rawSpaceId]);
              const content = rescopeResult("spaces.read", src.hostId, raw);
              return { hostId: src.hostId, hostName: src.hostName, content };
            } catch {
              return { hostId: src.hostId, hostName: src.hostName, failed: true };
            }
          }),
        );
        const anySucceeded = responses.some((r) => !r.failed && r.content);
        if (!anySucceeded && sources.length > 0) throw new Error("Couldn't reach any computer for this space.");
        return combineMergedDesktopSpaceContent(space.id, space.rev, responses, offlineCount);
      }

      if (name === "link.spaces.seen") {
        const space = findMerged(args[0]);
        if (!space?.merged) return null;
        const itemId = typeof args[1] === "string" ? args[1] : undefined;
        if (itemId) {
          const targetHost = hostOfId(itemId);
          const src = space.merged.sources.find((s) => s.hostId === targetHost);
          if (!src) return null;
          if (src.hostId === LOCAL_HOST_ID) return localFn(...asPerson("link.spaces.seen", [src.rawSpaceId, unscopeId(itemId)]));
          return remote.callHost(src.hostId, "link.spaces.seen", [src.rawSpaceId, unscopeId(itemId)]).catch(() => null);
        }
        await Promise.all(
          space.merged.sources.map((src) => {
            if (src.hostId === LOCAL_HOST_ID) return Promise.resolve(localFn(...asPerson("link.spaces.seen", [src.rawSpaceId]))).catch(() => {});
            return remote.callHost(src.hostId, "link.spaces.seen", [src.rawSpaceId]).catch(() => {});
          }),
        );
        return null;
      }

      if (name === "link.spaces.here") {
        const id = args[0];
        const panelId = typeof args[1] === "string" ? args[1] : undefined;
        if (id === null) {
          await Promise.all([
            Promise.resolve(localFn(...asPerson("link.spaces.here", [null]))).catch(() => {}),
            ...remote.includedHosts().map((h) => remote.callHost(h.id, "link.spaces.here", [null]).catch(() => {})),
          ]);
          return null;
        }
        const space = findMerged(id);
        if (!space?.merged) return null;
        const panelHost = panelId ? hostOfId(panelId) : null;
        await Promise.all(
          space.merged.sources.map((src) => {
            const rawPanel = panelId && panelHost === src.hostId ? unscopeId(panelId) : undefined;
            if (src.hostId === LOCAL_HOST_ID) return Promise.resolve(localFn(...asPerson("link.spaces.here", [src.rawSpaceId, rawPanel]))).catch(() => {});
            return remote.callHost(src.hostId, "link.spaces.here", [src.rawSpaceId, rawPanel]).catch(() => {});
          }),
        );
        return null;
      }

      if (name === "link.spaces.notify") {
        const space = findMerged(args[0]);
        if (!space?.merged) return null;
        await Promise.all(
          space.merged.sources.map((src) => {
            if (src.hostId === LOCAL_HOST_ID) return Promise.resolve(localFn(...asPerson("link.spaces.notify", [src.rawSpaceId, args[1]]))).catch(() => {});
            return remote.callHost(src.hostId, "link.spaces.notify", [src.rawSpaceId, args[1]]).catch(() => {});
          }),
        );
        return null;
      }

      if (name === "link.spaces.arrange" && args[0] && typeof args[0] === "object") {
        const input = args[0];
        const mergedById = new Map(allSpaces.filter((s) => s.merged).map((s) => [s.id, s]));
        const localServerId = link?.status?.()?.serverId ?? null;
        const perHost = new Map();
        const ensure = (hid) => {
          let b = perHost.get(hid);
          if (!b) {
            b = { order: [], pinned: [] };
            perHost.set(hid, b);
          }
          return b;
        };
        const pushList = (ids, field) => {
          for (const id of Array.isArray(ids) ? ids : []) {
            const m = mergedById.get(id);
            if (m?.merged) {
              for (const src of m.merged.sources) {
                const b = ensure(src.hostId);
                if (!b[field].includes(src.rawSpaceId)) b[field].push(src.rawSpaceId);
              }
            } else if (typeof id === "string" && id) {
              const hid = hostOfId(id);
              const raw = unscopeId(id);
              const b = ensure(hid);
              if (!b[field].includes(raw)) b[field].push(raw);
            }
          }
        };
        pushList(input.order, "order");
        pushList(input.pinned, "pinned");
        // Build canonical cross-host pinOrder so desktop and phone sync the exact pinned order across all hosts.
        const pinOrder = [];
        for (const id of Array.isArray(input.pinned) ? input.pinned : []) {
          const m = mergedById.get(id);
          const key = m?.builtin
            ? "builtin:" + m.builtin
            : typeof id === "string" && id
              ? (() => {
                  const hid = hostOfId(id);
                  const raw = unscopeId(id);
                  const sid = hid === LOCAL_HOST_ID ? localServerId : hid;
                  return sid ? "host:" + sid + ":" + raw : raw;
                })()
              : null;
          if (key && !pinOrder.includes(key)) pinOrder.push(key);
        }
        await Promise.all(
          [...perHost.entries()].map(([hid, plan]) => {
            const withCanonical = { ...plan, pinOrder };
            if (hid === LOCAL_HOST_ID) return Promise.resolve(localFn(...asPerson("link.spaces.arrange", [withCanonical]))).catch(() => {});
            return remote.callHost(hid, "link.spaces.arrange", [withCanonical]).catch(() => {});
          }),
        );
        return null;
      }

      if ((name === "spaces.newPanel" || name === "spaces.ask") && args[0] && typeof args[0] === "object") {
        const input = args[0];
        const space = findMerged(input.spaceId);
        if (space?.merged) {
          const explicitHost = typeof input.hostId === "string" && input.hostId ? input.hostId : null;
          const panelHost = typeof input.panelId === "string" && input.panelId ? hostOfId(input.panelId) : null;
          const botHost = typeof input.botId === "string" && input.botId ? hostOfId(input.botId) : null;
          const desiredHost = explicitHost ?? panelHost ?? botHost ?? settingsHost ?? LOCAL_HOST_ID;
          const src = space.merged.sources.find((s) => s.hostId === desiredHost) ?? space.merged.sources[0];
          if (!src) throw new Error("No online computer available for this space.");
          const { hostId: _strip, ...rest } = input;
          const nextPayload = {
            ...rest,
            spaceId: src.rawSpaceId,
            ...(typeof rest.botId === "string" && { botId: unscopeId(rest.botId) }),
            ...(typeof rest.panelId === "string" && { panelId: unscopeId(rest.panelId) }),
            ...(typeof rest.projectId === "string" && { projectId: unscopeId(rest.projectId) }),
          };
          if (src.hostId === LOCAL_HOST_ID) return localFn(...asPerson(name, [nextPayload]));
          const r = await remote.callHost(src.hostId, name, [nextPayload]);
          return rescopeResult(name, src.hostId, r);
        }
      }

      if (name === "spaces.movePanel" && typeof args[0] === "string" && args[1] && typeof args[1] === "object") {
        const to = args[1];
        const space = findMerged(to.spaceId);
        if (space?.merged) {
          const panelHost = hostOfId(args[0]);
          const src = space.merged.sources.find((s) => s.hostId === panelHost);
          if (!src) throw new Error("A panel can only move to a space on the same computer.");
          const nextTo = {
            spaceId: src.rawSpaceId,
            ...(to.standalone && { standalone: true }),
            before: typeof to.before === "string" && hostOfId(to.before) === src.hostId ? unscopeId(to.before) : null,
          };
          if (src.hostId === LOCAL_HOST_ID) return localFn(...asPerson("spaces.movePanel", [unscopeId(args[0]), nextTo]));
          return rescopeResult(name, src.hostId, await remote.callHost(src.hostId, "spaces.movePanel", [unscopeId(args[0]), nextTo]));
        }
      }

      return undefined;
    };

    quickChatManager = createQuickChatManager({
      globalShortcut,
      platform: process.platform,
      onTrigger: toggleQuickChat,
    });
    computerAccess = createComputerAccess({
      platform: process.platform,
      computerUse: workspace.computerUse,
      dictation: () => holdDictateManager,
      mac: workspace.mac,
      systemPreferences,
      notifications: { supported: () => Notification.isSupported(), test: () => runtime.handlers.testNotification() },
      openExternal: (url) => shell.openExternal(url),
    });
    holdDictateManager = createHoldDictateManager({
      platform: process.platform,
      systemPreferences,
      openExternal: (url) => shell.openExternal(url),
      getQuickChatConfig: () => workspace.state.settings.quickChat,
      onKeyDown: (info) => sendHoldDictateEvent({ type: "start", key: info?.key, selection: remote.selection }),
      onKeyUp: (info) => sendHoldDictateEvent({ type: "stop", key: info?.key }),
      onStatusChange: () => broadcastHoldDictateStatus(),
      onError: (message) => {
        broadcastHoldDictateStatus();
        sendHoldDictateEvent({ type: "cancel", error: message });
        scheduleHideDictationHud(3200);
      },
    });
    const DICTATION_IPC_ALLOWLIST = new Set([
      "snapshot",
      "voiceSettings",
      "beginDictation",
      "endDictation",
      "transcribe",
      "holdDictateComplete",
      "holdDictatePhase",
      "holdDictateStatus",
    ]);
    // What this computer answers itself while another computer is in use: file dialogs, live voice, a picked skill file.
    const remoteHere = remoteWindow({ remote, host, local: (name, args) => handlers[name](...asPerson(name, args)) });
    for (const [name, fn] of Object.entries(handlers)) {
      const answer = async (args, isMainSender) => {
        if (!isMainSender && (WALLET_PROFILE_METHODS.includes(name) || SHOP_WALLET_METHODS.includes(name))) throw new Error("Open Wallet in the main window.");
        // Nothing a person writes, says or shares here leaves for an AI provider, on this computer or
        // another, before they allowed it in this window (src/AIConsent.tsx).
        if (workspace.state.settings.aiSharing !== "allow" && carriesToAI(name, args)) throw new Error(AI_OFF_ERROR);
        // While another computer is in use, the window's calls go there. Calls about this window
        // itself stay here; synced settings update both local and remote hosts.
        const here = await remoteHere.call(name, args, settingsHost);
        if (here.handled) return here.value;
        if (name === "providerCliSetup" || name === "installProvider") {
          const expected = args[name === "providerCliSetup" ? 2 : 1];
          const target = remote.inUse()?.id ?? (remote.isUnified() ? settingsHost : LOCAL_HOST_ID);
          if (expected !== target) throw new Error("The selected computer changed. Reopen this setting and try again.");
          const inputs = args.slice(0, -1);
          if (remote.inUse()) return remote.bind().call(name, inputs);
          if (target !== LOCAL_HOST_ID) return remote.bindHost(target).call(name, inputs);
          return fn(...inputs);
        }
        if (name === "chat.a2uiAction" && args[1]?.name === "payment_wallet") {
          const target = args.length === 3 && args.pop();
          if (!target || target.hostId !== (remote.inUse()?.id ?? null) || target.unified !== remote.isUnified()) {
            throw new Error("The computer changed. Review this order again.");
          }
          if (remote.inUse()) return remote.bind().call(name, args);
        }
        // A stale Studio dialog must never send the draft to a newly selected host.
        // Only the local window supplies the guard. Strip it before Link routing.
        if ((name === "market.recipeDraftPreview" && args.length === 2) ||
            (name === "market.recipeDraftInstall" && args.length === 3)) {
          const expected = args.pop();
          const target = remote.inUse()?.id ?? (remote.isUnified() ? settingsHost : LOCAL_HOST_ID);
          if (expected !== target) throw new Error("The selected computer changed. Reopen the recipe to review it there.");
        }
        if (name === "setLearningPolicy") {
          const using = remote.inUse();
          const unified = !using && remote.isUnified();
          checkLearningTarget(args, using?.id ?? (unified ? settingsHost : LOCAL_HOST_ID), unified);
        }
        if (((name === "setPreferences" || name === "workspacePrune") && args.length === 2) || (name === "clearCache" && args.length === 1)) {
          const guard = args.pop();
          if (guard) {
            const using = remote.inUse();
            const target = using?.id ?? (remote.isUnified() ? settingsHost : LOCAL_HOST_ID);
            const local = workspace.state.settings;
            const own = target === LOCAL_HOST_ID || SYNCED_SETTINGS.includes(guard.area);
            const shown = using ? windowPreferences(remote.parts, local) : own ? local : remote.pool.get(target)?.parts?.settings;
            const member = using?.member || remote.hosts.some((h) => h.id === target && h.member);
            checkSettingsTarget(guard, target, shown, member);
          }
        }
        if (remote.inUse() && !HERE.has(name)) {
          if (name !== "setPreferences") return remote.call(name, args);
          const bound = remote.bind();
          const { own, theirs } = splitPreferences(args[0]);
          if (own) await fn(own);
          return syncRemotePreferences(bound, theirs);
        }
        // In unified mode, route each call to the host that owns the referenced scoped ID (or the
        // selected target host for host-scoped Settings / creation calls), unscoping arguments and
        // rescoping the result seamlessly.
        if (remote.isUnified() && !HERE.has(name)) {
          // Usage exports in unified mode: keep the OS save dialog local, but fetch the export file from
          // the currently selected settingsHost (fail without writing if that remote computer is offline).
          if ((name === "exportUsage" || name === "saveUsageExport") && settingsHost !== LOCAL_HOST_ID) {
            return remoteHere.exportUsageForHost(settingsHost, name, args);
          }
          if (name === "setPreferences") {
            const target = settingsHost;
            const patch = args[0] && typeof args[0] === "object" ? args[0] : {};
            const syncedPatch = Object.fromEntries(Object.entries(patch).filter(([k]) => SYNCED_SETTINGS.includes(k)));
            const hasSynced = Object.keys(syncedPatch).length > 0;
            if (target === LOCAL_HOST_ID) {
              const res = await fn(...asPerson(name, args));
              if (hasSynced) {
                await Promise.allSettled(
                  [...remote.pool.entries()]
                    .filter(([, slot]) => slot.state === "online")
                    .map(([hostId]) => remote.callHost(hostId, name, [syncedPatch])),
                );
              }
              return res;
            }
            const { own, theirs } = splitPreferences(patch);
            const bound = theirs && remote.bindHost(target);
            if (own) await fn(own);
            if (target !== settingsHost) throw new Error("The selected computer changed. Reopen this setting and try again.");
            const res = await syncRemotePreferences(bound, theirs);
            if (hasSynced) {
              await Promise.allSettled(
                [...remote.pool.entries()]
                  .filter(([hostId, slot]) => hostId !== target && slot.state === "online")
                  .map(([hostId]) => remote.callHost(hostId, name, [syncedPatch])),
              );
            }
            return res;
          }
          if (
            name === "link.spaces.arrange" ||
            (name === "link.spaces.here" && (args[0] === null || parseMergedBuiltinSpaceId(args[0]) !== null)) ||
            ((name === "spaces.read" || name === "link.spaces.seen" || name === "link.spaces.notify") && parseMergedBuiltinSpaceId(args[0]) !== null) ||
            ((name === "spaces.newPanel" || name === "spaces.ask") && args[0] && typeof args[0] === "object" && parseMergedBuiltinSpaceId(args[0].spaceId) !== null) ||
            (name === "spaces.movePanel" && args[1] && typeof args[1] === "object" && parseMergedBuiltinSpaceId(args[1].spaceId) !== null)
          ) {
            return handleUnifiedMergedSpaceCall(name, args, fn);
          }
          const availableHostIds = [...remote.pool.entries()].filter(([, slot]) => slot.state === "online").map(([hostId]) => hostId);
          const route = routeUnifiedCall(name, args, { settingsHost, availableHostIds });
          if (route.kind === "unavailable") {
            throw new Error(route.error || "Computer is not connected.");
          }
          if (route.kind === "remote") {
            const result = await remote.callHost(route.hostId, route.name, route.args);
            return rescopeResult(name, route.hostId, result);
          }
          if (route.kind === "fanout") {
            const results = await Promise.all(
              route.calls.map(async (c) => {
                if (c.hostId === LOCAL_HOST_ID) return fn(...asPerson(c.name, c.args));
                const r = await remote.callHost(c.hostId, c.name, c.args);
                return rescopeResult(c.name, c.hostId, r);
              }),
            );
            return results[0];
          }
          return fn(...asPerson(name, route.args));
        }
        // The window is the person: what they send, or send again, may be a script command (desktop/device-call.mjs).
        return fn(...asPerson(name, args));
      };
      ipcMain.handle(name, async (event, ...args) => {
        const senderUrl = event.senderFrame?.url ?? "";
        const isMainSender =
          !!win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame && senderUrl === htmlUrl;
        const isQuickChatSender =
          !!quickChatWin &&
          !quickChatWin.isDestroyed() &&
          event.sender === quickChatWin.webContents &&
          event.senderFrame === quickChatWin.webContents.mainFrame &&
          senderUrl === quickChatUrl;
        const isDictationSender =
          !!dictationWin &&
          !dictationWin.isDestroyed() &&
          event.sender === dictationWin.webContents &&
          event.senderFrame === dictationWin.webContents.mainFrame &&
          senderUrl === dictationCaptureUrl &&
          DICTATION_IPC_ALLOWLIST.has(name);
        const dockPage = dock?.window()?.webContents;
        const isDockSender = !!dockPage && event.sender === dockPage && event.senderFrame === dockPage.mainFrame && senderUrl === dockUrl;
        if (isDockSender) checkDockCall(name, args);
        if (!isMainSender && !isQuickChatSender && !isDictationSender && !isDockSender)
          throw new Error("Unknown window");
        if (name !== "endLiveVoice") return voicePage.run(event.sender, name, args, () => answer(args, isMainSender));
        // A dock that stayed in sight for its call may go out of an app's way now.
        return voicePage.run(event.sender, name, args, () => answer(args, isMainSender)).finally(() => dock?.sync());
      });
    }
    // "Run at startup" names this program by its path: said again on every start, so an app that was
    // moved or updated keeps starting. A refusal here is not worth stopping for.
    try {
      startup.set(workspace.state.settings.background?.runAtStartup === true);
    } catch (error) {
      console.error("Run at startup:", error.message);
    }
    // The managed desktop and login items start quietly. A menu request that arrived during
    // startup can open the window once the renderer's handlers and the workspace are ready.
    // Over other apps, on systems that let a window choose its place. BOTKINS_DOCK=on shows it anywhere, for a test.
    dock = createDock({
      electron: { BrowserWindow, BaseWindow, screen },
      name: APP_NAME,
      html,
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      forced: env("DOCK") === "on",
      setting: () => savedDock(workspace.state.settings.dock),
      save: (patch) => runtime.handlers.setPreferences({ dock: patch }),
      ending: () => quitting || updateQuit,
      snapshot: appSnapshot,
      onLive: () => windowPush.visibilityChanged(),
      calling: () => !!voicePage.page() && voicePage.page() === dock?.window()?.webContents,
      openMain: ({ chat, settings }) => (settings ? host.window.openSettings(settings) : openChatInMainWindow(chat)),
      reducedMotion: () => systemPreferences.getAnimationSettings().prefersReducedMotion,
      log: (line) => console.error(line),
    });
    if (pendingRecipe || !startedHidden()) openWindow();
    // After the main window, which is the app's first.
    syncDock();
    windowReady.resolve();
    syncTray();
    // The control socket, and the `botkins` command for a bot's shell (desktop/terminal/reach.mjs). A trial
    // run (tests, a development copy) has none, except the workspace of the two-container host, which is
    // a trial run by its folder and whose bots need the command. A socket that does not start is one line in
    // the log and never stops the app, so the import is inside the try.
    if (!trial || isSplitHost()) {
      try {
        const { startAppControl } = await import("./terminal/control-start.mjs");
        control = await startAppControl({ runtime, profile, remote, root: home.dir, version: app.getVersion(), keys: () => (app.isPackaged && !trial ? { source: "keychain", where: "system keychain" } : null), say: (line) => console.error(line) });
      } catch (error) {
        console.error("Control socket: not started (" + error.message + ").");
      }
    }
    runtime.begin();
    // Arm saved Quick Chat shortcut and Hold-to-Dictate monitor without prompting for OS permissions at boot.
    try {
      quickChatManager.apply(workspace.state.settings.quickChat);
    } catch (error) {
      console.error("Quick Chat shortcut:", error?.message ?? error);
    }
    if (workspace.state.settings.holdDictate?.enabled) {
      try {
        holdDictateManager.apply(workspace.state.settings.holdDictate, {
          quickChat: workspace.state.settings.quickChat,
        });
      } catch (error) {
        console.error("Hold-to-dictate:", error?.message ?? error);
      }
    }
    const cleanupShortcuts = () => {
      quickChatManager?.dispose();
      holdDictateManager?.dispose();
      if (dictationHideTimer) {
        clearTimeout(dictationHideTimer);
        dictationHideTimer = null;
      }
    };
    app.on("will-quit", cleanupShortcuts);
    app.on("window-all-closed", () => { if (!updateQuit) app.quit(); });
    app.on("before-quit", (event) => {
      if (quitting) return;
      if (!allowPdfDiscard()) return event.preventDefault();
      quitting = true;
      cleanupShortcuts();
      if (quickChatWin && !quickChatWin.isDestroyed()) quickChatWin.destroy();
      if (dictationWin && !dictationWin.isDestroyed()) dictationWin.destroy();
      dock?.dispose();
      appWindows?.closeAll();
      event.preventDefault();
      const force = setTimeout(() => app.exit(), 5000);
      Promise.resolve(control?.close()).catch(() => {}).then(() => remote?.stopAll()).then(() => runtime.stop()).finally(() => {
        clearTimeout(force);
        app.quit();
      });
    });
  });
