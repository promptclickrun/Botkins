// The calls of a page that the shell answers itself (routes.mjs, SHELL_CALLS), and the two it
// takes a part of before they go on (SHELL_FIRST). They are the ones that main.mjs used to answer
// in handlers: about this app's windows, its dialogs and the files it copies, shares and plays.
// What each one needs of the workspace it asks the host for: a file of a chat comes in pieces
// (`window.file`, `window.filePart`) and an app's page as `window.app`.
//
// Nothing of Electron is imported: the app passes in the parts a call uses (`ports`).
import { createComputerAccess } from "../computer-access.mjs";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { copyArtifact, safeFileName } from "../artifact-download.mjs";
import { fileDetails, openChatPath } from "../artifact-files.mjs";
import { readHeldKeys } from "../hold-keys.mjs";
import { exportPdf } from "../pdf-export.mjs";

const slugOf = (text, fallback) =>
  String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || fallback;

const FILE = "window.file";
const FILE_PART = "window.filePart";
const APP = "window.app";

/**
 * A file of a chat, read in the parts the old code read, as the host gives them.
 * @returns { info, read(offset, length) } where `read` answers as `artifacts.read` did
 *   ({ artifact, offset, data, nextOffset }), so ArtifactMedia and copyArtifact are used as they are.
 */
export async function fileReader(host, selection, { id, path }) {
  const where = { id, ...(typeof path === "string" && path && { path }), selection };
  const info = await host.request(FILE, where);
  if (!info || typeof info.name !== "string" || !Number.isSafeInteger(info.size)) throw new Error("This file is unavailable.");
  const artifact = { name: info.name, mime: info.mime, size: info.size, version: info.version };
  const read = async (offset, length) => {
    const { bytes } = await host.request(FILE_PART, { ...where, version: info.version, offset, length }, { withBytes: true });
    const end = offset + bytes.length;
    return { artifact, offset, data: Buffer.from(bytes).toString("base64"), nextOffset: bytes.length && end < info.size ? end : null };
  };
  return { info, read };
}

/**
 * The bots' HTML apps, as the shell holds them for the windows of their own (desktop/app-window.mjs,
 * AppWindows, which asks for exactly this: `get`, `data`, `page`, and tells of changes by `onChange`
 * and `onRemove`).
 */
export function appCache(host) {
  const held = new Map();
  const cache = {
    onChange: () => {},
    onRemove: () => {},
    get(id) {
      const app = held.get(id);
      if (!app) throw new Error("Unknown app.");
      return app;
    },
    data: (id) => cache.get(id).data,
    page: (id) => cache.get(id).html,
    /** Asks the host for an app and keeps it. */
    async fetch(id) {
      const app = await host.request(APP, { id });
      if (!app || typeof app.id !== "string") throw new Error("Unknown app.");
      held.set(app.id, app);
      return app;
    },
    /** `shell.app`: a bot changed its app, or it is gone. */
    async changed({ id, html, data, closed }) {
      if (Array.isArray(closed) && closed.length) {
        for (const gone of closed) held.delete(gone);
        cache.onRemove(closed);
      }
      if (typeof id !== "string" || !held.has(id)) return;
      if (html === true) {
        const app = await cache.fetch(id).catch(() => null);
        if (app) cache.onChange(app, { html: true });
      } else if (data !== undefined) {
        const app = held.get(id);
        app.data = data;
        cache.onChange(app, { data: true });
      }
    },
  };
  return cache;
}

/**
 * @param ports.host        () → the connection: { request(method, params, options) }. Throws when there is none.
 * @param ports.callHost    (name, args) → the host's answer to a call of the page, as `window.call` sends it.
 * @param ports.facts       () → the latest `shell.facts`.
 * @param ports.links       the pending links (links.mjs).
 * @param ports.media       ArtifactMedia.
 * @param ports.filePages   FilePages.
 * @param ports.apps        appCache(...), and AppWindows (`windows.show(id, parent)`) in `ports.appWindows`.
 * @param ports.dialogs     { save(options) → path | null }.
 * @param ports.paths       { documents(), downloads(), temp() }.
 * @param ports.dataDir     the app's data folder (for the PDF copies it shares).
 * @param ports.capturePage (rect) → PNG bytes of the main window.
 * @param ports.shareMenu   (path) → void, or absent where there is none.
 * @param ports.shell       { openExternal, openPath, showItemInFolder }.
 * @param ports.pdf         (html) → PDF bytes.
 * @param ports.windows     { showMain(), tellMain(channel, value), mainWindow(), snapshot(), hideQuick(), openChatInMain(id), setViewing(chat),
 *                            showHud(), hideHud(delay), emoji() }.
 * @param ports.quick       the Quick Chat manager (desktop/quick-chat.mjs), and `quickField`.
 * @param ports.hold        the hold-to-dictate manager (desktop/hold-dictate.mjs), `systemSettings`: URL by kind.
 * @param ports.systemPreferences  Electron's, and `notifies()`: whether the system shows notifications.
 * @param ports.broadcast   { quick(), hold() }: tell the pages the status.
 * @param ports.platform
 */
export function createOwnCalls(ports) {
  const { links, media, filePages, windows, dialogs, paths, platform = process.platform } = ports;
  const peer = () => ports.host();
  const reader = (id, path) => fileReader(peer(), ports.facts().selection, { id, path });
  const checkId = (id) => {
    if (typeof id !== "string" || !id || id.length > 4096) throw new Error("Choose a file.");
  };
  const checkPath = (path) => {
    if (path !== undefined && path !== null && path !== "" && (typeof path !== "string" || path.length > 4096)) throw new Error("Choose a file.");
    return typeof path === "string" && path ? path : undefined;
  };

  /** A file of a chat, copied into a folder of its own in the temporary folder. */
  async function copyToTemp(read, name) {
    const folder = join(paths.temp(), "Botkins artifacts", randomUUID());
    await mkdir(folder, { recursive: true });
    const target = join(folder, name);
    await copyArtifact(read, target);
    return target;
  }

  async function saveFile({ title, name, extension, label, data }) {
    const filePath = await dialogs.save({ title, defaultPath: join(paths.documents(), name), filters: [{ name: label, extensions: [extension] }] });
    if (!filePath) return { saved: false };
    await writeFile(filePath, data);
    return { saved: true, path: filePath };
  }

  // This computer's own permissions, whichever computer the window shows: the host answers what it
  // needs for computer use and the Mac's tools, and the shell what only it can see.
  const askHost = (op, id) => ports.callHost("computerAccess", [{ op, ...(id && { id }) }]);
  const access = createComputerAccess({
    platform,
    computerUse: { status: (scope) => askHost("status", scope === "screen" ? scope : undefined), requestPermission: (id) => askHost("request", id) },
    dictation: () => ({ status: () => ports.hold.status(), requestPermission: (kind) => ports.hold.requestPermission(kind), openPermissionSettings: (kind) => calls.holdDictateOpenPermissionSettings(kind) }),
    mac: { available: async () => (await askHost("status")).mac === true, detect: { fullDisk: async () => (await askHost("status")).fullDisk === true }, grant: (id) => askHost("request", id) },
    systemPreferences: ports.systemPreferences,
    notifications: { supported: () => ports.notifies?.() === true, test: () => askHost("request", "notifications") },
    openExternal: (url) => ports.shell.openExternal(url),
  });

  const calls = {
    snapshot: () => windows.snapshot(),
    takeTeamJoin: () => links.takeTeamJoin(),
    takeOpenRecipe: () => links.takeOpenRecipe(),
    takeOpenSpace: () => links.takeOpenSpace(),
    takePrefill: () => links.takePrefill(),
    previewStudioFile: (raw) => links.previewStudioFile(raw),

    openApp: async (id) => {
      if (typeof id !== "string" || !id) throw new Error("Unknown app.");
      await ports.apps.fetch(id);
      ports.appWindows.show(id, windows.mainWindow());
    },

    quickChatStatus: () => ports.quick.status(),
    quickChatHide: () => {
      windows.hideQuick();
    },
    quickChatOpenInBotkins: (chatId) => {
      windows.openChatInMain(chatId);
    },
    dockState: () => ports.dock().state(),
    dockFit: (count) => ports.dock().calls.fit(count),
    dockOpen: (on, options) => ports.dock().calls.open(on, options),
    dockDrag: (phase, grip) => ports.dock().calls.drag(phase, grip),
    dockHit: (over) => ports.dock().calls.hit(over),
    dockLeave: () => ports.dock().calls.leave(),
    dockOpenInBotkins: (chatId, settings) => ports.dock().openInBotkins(chatId, settings),
    computerAccess: (scope) => access.status(scope),
    requestComputerAccess: (id, scope) => access.request(id, scope),
    holdDictateStatus: () => ports.hold.status(),
    holdDictateRequestPermission: async (kind) => {
      const result = await ports.hold.requestPermission(kind);
      const settings = ports.facts();
      if (settings.holdDictate?.enabled) ports.hold.apply(settings.holdDictate, { quickChat: settings.quickChat });
      ports.broadcast.hold();
      return { granted: Boolean(result?.ok), status: ports.hold.status() };
    },
    holdDictateOpenPermissionSettings: async (kind) => {
      const url = ports.hold.systemSettings[kind];
      if (!url || platform !== "darwin") return false;
      await ports.shell.openExternal(url);
      return true;
    },
    holdDictatePause: (on) => ports.hold.pause(on === true),
    holdDictateKeys: (held) => readHeldKeys(held),
    holdDictatePhase: (payload) => {
      const phase = String(payload?.phase ?? "offline");
      const detail = typeof payload?.detail === "string" ? payload.detail.trim() : "";
      if (phase === "offline") {
        if (detail) {
          windows.showHud();
          windows.hideHud(3200);
        } else windows.hideHud(0);
      } else windows.showHud();
    },
    holdDictateComplete: async (payload) => {
      if (payload?.cancelled) {
        windows.hideHud(0);
        return { ok: true, inserted: false };
      }
      const text = typeof payload?.text === "string" ? payload.text : "";
      if (!text.trim()) {
        windows.hideHud(payload?.error ? 3200 : 200);
        return { ok: !payload?.error, inserted: false, ...(payload?.error && { error: String(payload.error) }) };
      }
      windows.hideHud(0);
      const result = await ports.hold.deliverTranscript(text);
      if (!result.ok) ports.broadcast.hold();
      return result;
    },

    saveCardImage: async (rect, suggestedName) => {
      const x = Math.max(0, Math.round(Number(rect?.x ?? 0)));
      const y = Math.max(0, Math.round(Number(rect?.y ?? 0)));
      const width = Math.max(1, Math.round(Number(rect?.width ?? 0)));
      const height = Math.max(1, Math.round(Number(rect?.height ?? 0)));
      const png = await ports.capturePage({ x, y, width, height });
      return saveFile({ title: "Save card as image", name: `${slugOf(suggestedName, "card")}.png`, extension: "png", label: "PNG Image", data: png });
    },
    saveMessagePdf: async (htmlContent, title) => {
      const pdf = await ports.pdf(String(htmlContent ?? ""));
      return saveFile({ title: "Save message as PDF", name: `${slugOf(title, "message")}.pdf`, extension: "pdf", label: "PDF Document", data: pdf });
    },
    // A chat's transcript ("chat-export-v1"), saved on this computer whichever computer holds the chat:
    // the window first asks that computer for the file (`exportChatText`), then this opens the save dialog.
    saveChatExport: async (file) => {
      const name = typeof file?.name === "string" ? file.name.replace(/[\\/:*?"<>|\0-\x1f]+/g, "-").slice(0, 120) : "";
      const kind = { md: ["Markdown", "md"], txt: ["Plain text", "txt"], csv: ["CSV", "csv"] }[name.split(".").pop()];
      if (!kind || typeof file.text !== "string" || file.text.length > 40_000_000) throw new Error("There is nothing to export.");
      const filePath = await dialogs.save({ title: "Export chat", defaultPath: join(paths.documents(), name), filters: [{ name: kind[0], extensions: [kind[1]] }] });
      if (!filePath) return { saved: false };
      await writeFile(filePath, file.text, "utf8");
      return { saved: true, path: filePath };
    },
    showEmojiPanel: () => windows.emoji(),

    // A media file to play: the window reads it in ranges from the host, behind a handle only the app's pages can use.
    artifactMedia: async (id, localPath) => {
      const { info, read } = await reader(id, checkPath(localPath));
      return media.add(info.mime, info.size, read, info.version);
    },
    closeArtifactMedia: (url) => media.close(url),
    // An HTML file's preview: its page, read by the window, drawn in a view's sandbox (frames.mjs FilePages).
    openFilePage: (html) => filePages.add(html),
    closeFilePage: (id) => filePages.close(id),
    exportPdf: (name, bytes, action) =>
      exportPdf(name, bytes, action, {
        downloads: paths.downloads(),
        dataDir: ports.dataDir,
        save: dialogs.save,
        shareMenu: ports.shareMenu,
        reveal: (path) => openChatPath(ports.shell, path, "reveal"),
      }),

    // A file a bot made, copied to this computer: "open" opens the copy (kept in a temporary
    // folder), "save" asks where to put it. Works for a file on a paired computer too.
    artifactCopy: async (id, action, localPath) => {
      checkId(id);
      if (action !== "open" && action !== "save") throw new Error("Unknown file action.");
      const { info, read } = await reader(id, checkPath(localPath));
      const name = safeFileName(info.name);
      if (action === "save") {
        const target = await dialogs.save({ title: "Save a copy", defaultPath: join(paths.downloads(), name) });
        if (!target) return { saved: false };
        await copyArtifact(read, target);
        return { saved: true, path: target };
      }
      const target = await copyToTemp(read, name);
      await openChatPath(ports.shell, target, "open");
      return { saved: true, path: target };
    },
    // Shares a media file or artifact via the native macOS ShareMenu, or reveals a local copy on other platforms.
    artifactShare: async (id, localPath) => {
      checkId(id);
      const { info, read } = await reader(id, checkPath(localPath));
      // A file that is on this computer is shared where it is; any other is copied first.
      const target = info.path && fileDetails(info.path) ? info.path : await copyToTemp(read, safeFileName(info.name));
      if (ports.shareMenu) {
        ports.shareMenu(target);
        return { shared: true, method: "share-menu" };
      }
      await openChatPath(ports.shell, target, "reveal");
      return { shared: true, method: "reveal", path: target };
    },
  };

  /**
   * The two calls the shell does a part of, and sends on. `forward()` is the host's answer.
   * Each is given the arguments and what sends the call on as it is.
   */
  const first = {
    // A link to a recipe or a space is the window's own; any other goes on to the host.
    openLink: (args, forward) => (links.open(args[0]) ? undefined : forward()),
    // The page says which chat is open in the window (or none): the host learns it as it is, and the
    // shell keeps it for typing a saved credential into that chat's page.
    viewing: (args, forward) => {
      windows.setViewing(typeof args[0] === "string" && args[0] ? args[0] : null);
      return forward();
    },
    setPreferences: async (args, forward) => {
      const patch = args[0];
      const settings = ports.facts();
      const asked = patch && typeof patch === "object";
      const previous = { quickChat: settings.quickChat, holdDictate: settings.holdDictate };
      let appliedQuickChat = false;
      if (asked && Object.hasOwn(patch, "quickChat")) {
        const applied = ports.quick.apply(ports.quickField(patch.quickChat, previous.quickChat ?? undefined));
        if (!applied.ok) {
          ports.broadcast.quick();
          throw new Error(applied.error);
        }
        appliedQuickChat = true;
      }
      let result;
      try {
        result = await forward();
      } catch (error) {
        if (appliedQuickChat) {
          ports.quick.apply(previous.quickChat);
          ports.broadcast.quick();
        }
        throw error;
      }
      if (asked && (Object.hasOwn(patch, "quickChat") || Object.hasOwn(patch, "holdDictate"))) {
        if (Object.hasOwn(patch, "quickChat")) ports.broadcast.quick();
        const now = ports.facts();
        const applied = ports.hold.apply(now.holdDictate, { quickChat: now.quickChat });
        if (!applied.ok && applied.conflict && Object.hasOwn(patch, "holdDictate")) {
          await ports.callHost("setPreferences", [{ holdDictate: previous.holdDictate }]);
          ports.hold.apply(previous.holdDictate, { quickChat: ports.facts().quickChat });
          ports.broadcast.hold();
          throw new Error(applied.error);
        }
        ports.broadcast.hold();
      }
      return result;
    },
  };

  return { calls, first };
}
