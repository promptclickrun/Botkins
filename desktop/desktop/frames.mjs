// HTML frames: rich pages a bot puts inside a Today panel or a chat card (an "html" block).
// A frame is one self-contained HTML page plus optional data. The app draws it in a sandboxed
// frame that cannot reach the network, the app or the computer; it talks to the app through a
// small bridge (window.botkins), in the spirit of MCP Apps.
//
//   <data>/frames/<id>.html, <id>.json           the page as the bot wrote it, and its data
//   <data>/frames/<id>.db (+ -wal/-shm)          optional per-panel SQLite database (16 MiB cap)
//   <data>/frames/<id>.versions/v<n>/ + live     versioned panel builds and paired DB snapshots
//   state.frames: [{ id, owner, botId, ... }]    owner is "panel:<panel id>" or "chat:<chat id>"
//
// The page is kept out of the workspace file and out of what the app's own page receives: only
// the frame's id travels, and the frame loads from botkins-app://frame-<id>/ (desktop/main.mjs).
import { LEGACY_NAME } from "./home.mjs";
import { randomUUID } from "node:crypto";
import { closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { guardedPage, unshadow } from "./view-guard.mjs";
import { frameLook, LIGHT_VARS, lookStyle, schemeMeta } from "./link/frame-look.mjs";
import { PanelSqliteStore } from "./panel-sqlite.mjs";

export const MAX_FRAME_HTML = 300_000;
export const MAX_FRAME_DATA = 200_000;
export const MAX_FRAME_VERSIONS = 50;
export const SAFE_VERSION_ID_RE = /^v[1-9]\d*$/;

/** What a frame's page may do: run its own inline code and styles, show inline images. Nothing loads from anywhere. */
export const FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  // Sandboxed even when opened outside the app's frame: scripts only, with an origin of its own.
  "sandbox allow-scripts",
].join("; ");

// The bridge runs inside the frame, before the bot's page. It gives the page its data, the app's
// colors, and things it may ask for: its height, text for the person's message box, a web page
// opened in the browser, shared JSON state, and opt-in per-panel SQLite queries/writes.
const BRIDGE = String.raw`(() => {
  const root = document.documentElement;
  const data = __DATA__;
  const pending = new Map();
  const themed = new Set();
  const changed = new Set();
  let seq = 0;
  let mode = "light";
  // Only a page that takes the app's look (link/frame-look.mjs) is given the app's scheme: a page's own stays its own.
  const look = __LOOK__;
  const post = (type, more) => parent.postMessage({ botkins: 1, type, ...more }, "*");
  const ask = (type, more) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      post(type, { id, ...more });
    });
  addEventListener("message", (event) => {
    const m = event.data;
    if (event.source !== parent || !m || m.botkins !== 1) return;
    if (m.type === "inset" && Number.isFinite(m.top)) {
      root.style.setProperty("--inset-top", Math.max(0, Math.min(400, Math.round(m.top))) + "px");
      root.dataset.fullscreenSpace = "true";
    } else if (m.type === "theme") {
      mode = m.mode === "dark" ? "dark" : "light";
      root.dataset.theme = mode;
      if (look === "app") root.style.colorScheme = mode;
      if (look !== "own") for (const [name, value] of Object.entries(m.colors || {})) if (/^--[a-z-]+$/.test(name)) root.style.setProperty(name, String(value));
      for (const fn of themed) fn(mode);
    } else if (m.type === "state") {
      // Someone else changed this panel's saved state.
      const state = m.state && typeof m.state === "object" ? m.state : {};
      for (const fn of changed) fn(state);
    } else if (m.type === "authors") {
      credit(Array.isArray(m.names) ? m.names.map(String) : [], /^#[0-9a-f]{6}$/i.test(m.color) ? m.color : "currentColor");
    } else if (m.type === "authorsLeft") {
      pointed = null;
    } else if (m.type === "result") {
      const waiting = pending.get(m.id);
      pending.delete(m.id);
      if (waiting) m.error ? waiting.reject(new Error(String(m.error))) : waiting.resolve(m.value);
    }
  });
  const api = {
    getData: () => Promise.resolve(data),
    onData: (fn) => (fn(data), () => {}),
    sendAnswer: (text) => ask("answer", { text: String(text) }),
    openLink: (url) => ask("open", { url: String(url) }),
    theme: () => mode,
    onTheme: (fn) => (themed.add(fn), () => themed.delete(fn)),
    close: () => {},
  };
  api.sendMessage = api.sendAnswer;
  // What people change in a panel's page is kept with the panel, for everyone who can open its
  // space (desktop/spaces.mjs). The app that shows the page answers "state" with the saved
  // object and "setState" with whether the change was saved; it passes a change on only soon
  // after the person touched the page, so a page can't write in a person's name by itself. An
  // app from before this never answers: after a few seconds there is no state, and nothing was saved.
  const within = (promise, otherwise) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(otherwise), 5000))]).catch(() => otherwise);
  api.state = Object.freeze({
    get: () => within(ask("state", {}), {}).then((state) => (state && typeof state === "object" ? state : {})),
    set: (patch, label) => within(ask("setState", { patch, ...(label != null && { label: String(label) }) }), false).then((saved) => saved === true),
    onChange: (fn) => (changed.add(fn), () => changed.delete(fn)),
  });
  // Opt-in per-panel SQLite bridge (Continuity 13): query is read-only SELECT/WITH, exec is
  // allowlisted table DML/DDL gated by user interaction and host pacing.
  const db = Object.freeze({
    query: (sql, params) => ask("dbQuery", { sql: String(sql ?? ""), ...(params !== undefined && { params }) }),
    exec: (sql, params) => ask("dbExec", { sql: String(sql ?? ""), ...(params !== undefined && { params }) }),
  });
  api.db = db;
  api.query = db.query;
  api.exec = db.exec;
  // Saved pages can also use either earlier spelling of the bridge.
  Object.defineProperty(window, "botkins", { value: Object.freeze(api) });
  Object.defineProperty(window, ${JSON.stringify(LEGACY_NAME.toLowerCase())}, { value: window.botkins });
  Object.defineProperty(window, "bighelp", { value: window.botkins });
  // Work several bots made (a channel's): parts with data-author="Name" can be pointed at, focused and
  // pressed. The app starts this with an "authors" message where it can name them; elsewhere the
  // page is left as it is. Only an outline changes here, and what is pressed keeps working.
  let credited = false;
  let pointed = null;
  const part = (event) => (event.target && event.target.closest ? event.target.closest("[data-author]") : null);
  const say = (phase, el) => post("author", { phase, author: el ? el.dataset.author.slice(0, 120) : null });
  function credit(names, color) {
    if (!credited) {
      credited = true;
      const point = (event) => {
        const el = part(event);
        if (el === pointed) return;
        pointed = el;
        say(el ? "over" : "out", el);
      };
      addEventListener("pointerover", point);
      addEventListener("focusin", point);
      const leave = () => { if (pointed) { pointed = null; say("out"); } };
      root.addEventListener("pointerleave", leave);
      addEventListener("blur", leave);
      addEventListener("click", (event) => {
        const el = part(event);
        if (el && !event.target.closest("a, button, input, select, textarea, label, summary")) say("pin", el);
      });
      addEventListener("keydown", (event) => {
        if (event.key === "Escape") say("clear");
        else if ((event.key === "Enter" || event.key === " ") && event.target.dataset && event.target.dataset.author && !event.target.closest("a, button, input, select, textarea, summary")) {
          event.preventDefault();
          say("pin", event.target);
        }
      });
    }
    const wanted = names.map((name) => name.toLowerCase());
    for (const el of document.querySelectorAll("[data-author]")) {
      if (el.tabIndex < 0 && !el.hasAttribute("tabindex")) el.tabIndex = 0;
      const mine = wanted.includes(el.dataset.author.trim().toLowerCase());
      el.style.outline = mine ? "2px solid " + color : "";
      el.style.outlineOffset = mine ? "5px" : "";
    }
  }
  // The page's own height: what it needs when it is taller than the frame, and what it has when it
  // is shorter, so the frame shrinks as well as grows.
  const size = () => post("size", { height: Math.ceil(root.scrollHeight > root.clientHeight + 1 ? root.scrollHeight : Math.max(root.offsetHeight, 1)) });
  addEventListener("DOMContentLoaded", () => {
    new ResizeObserver(size).observe(root);
    if (document.body) new ResizeObserver(size).observe(document.body);
    size();
  });
  addEventListener("load", size);
  // A link to a web page asks the app instead of leaving the frame.
  addEventListener(
    "click",
    (event) => {
      const link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
      if (!link) return;
      event.preventDefault();
      if (/^https?:/i.test(link.href)) api.openLink(link.href).catch(() => {});
    },
    true,
  );
  post("ready");
})();`;

/**
 * Classifies an Electron `before-input-event` key press for an opened panel's focused frame.
 * Returns "toggle" for Cmd/Ctrl+Shift+F, "escape" for plain Escape, or null otherwise.
 * Ignores keyUp, auto-repeat, and IME composition.
 */
export function panelKeyFromInput(input) {
  if (!input || input.type !== "keyDown" || input.isAutoRepeat || input.isComposing) return null;
  if (input.key === "Escape" && !input.meta && !input.control && !input.alt && !input.shift) return "escape";
  if ((input.meta || input.control) && input.shift && !input.alt && String(input.key ?? "").toLowerCase() === "f") return "toggle";
  return null;
}

/** Validates an opened panel's active frame id reported by the renderer, or returns null. */
export function normalizePanelFrameId(frameId) {
  return typeof frameId === "string" && /^[0-9a-f-]{36}$/.test(frameId) ? frameId : null;
}

export const MAX_PANEL_OPEN_FRAMES = 4;

/** Validates a list of opened-panel frame ids reported by the renderer, deduplicated and capped. */
export function normalizePanelFrameIds(frameIds) {
  if (!Array.isArray(frameIds)) return [];
  const seen = new Set();
  for (const item of frameIds) {
    const id = normalizePanelFrameId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (seen.size >= MAX_PANEL_OPEN_FRAMES) break;
  }
  return [...seen];
}

const BASE_STYLE =
  // The Ink theme in light, until the app sends the colors in use (src/HtmlFrame.tsx).
  ":root{" + LIGHT_VARS + "}" +
  // In :where(), so any rule of the page's own wins.
  ':where(:root){font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}' +
  ":where(html,body){margin:0}" +
  ":where(html[data-fullscreen-space]){box-sizing:border-box;padding-top:var(--inset-top);scroll-padding-top:var(--inset-top)}";

/** JSON that is safe inside a <script>: no way to end the script or start a comment. */
const LINE_SEPARATORS = [String.fromCharCode(0x2028), String.fromCharCode(0x2029)];
const inline = (value) =>
  JSON.stringify(value ?? null)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .split(LINE_SEPARATORS[0])
    .join("\\u2028")
    .split(LINE_SEPARATORS[1])
    .join("\\u2029");

/** The page as the frame loads it: the bridge and base styles first, then what the bot wrote. */
export function framePage(html, data) {
  // Light and dark: the page's own colors are never overridden (link/frame-look.mjs, shared with the phone).
  const look = frameLook(html);
  const head = "<meta charset=\"utf-8\">" + schemeMeta(html) + "<style>" + BASE_STYLE + lookStyle(look) + "</style><script>" + BRIDGE.replace(/__(DATA|LOOK)__/g, (_, name) => (name === "DATA" ? inline(data) : JSON.stringify(look))) + "</script>";
  const at = /<head[^>]*>/i.exec(html) ?? /<html[^>]*>/i.exec(html);
  if (at) return html.slice(0, at.index + at[0].length) + head + html.slice(at.index + at[0].length);
  return "<!doctype html><html><head>" + head + "</head><body>" + html + "</body></html>";
}

/** Checks an html block's page and data as a bot sent them. */
export function frameFields({ html, data }) {
  if (typeof html !== "string" || !html.trim()) throw new Error("An html block needs its page in `html`.");
  if (html.length > MAX_FRAME_HTML) throw new Error("Keep an html block under " + MAX_FRAME_HTML.toLocaleString("en-US") + " characters.");
  let json = "null";
  if (data !== undefined) {
    json = JSON.stringify(data);
    if (json === undefined || json.length > MAX_FRAME_DATA) throw new Error("Keep an html block's data under " + MAX_FRAME_DATA.toLocaleString("en-US") + " characters of JSON.");
  }
  return { html, json };
}

/** Applies the desktop sandbox bridge to a local or paired host’s raw panel page. */
export function guardedFramePage(html, data) {
  return guardedPage(framePage(unshadow(html), data));
}

/** The largest HTML file the window renders as a page (a bigger one shows its source). */
export const MAX_FILE_PAGE = 16 * 1024 * 1024;

/**
 * HTML files the window shows rendered (an artifact's preview). Each is kept in memory under a
 * frame id of its own while its preview is open, and served from botkins-app://frame-<id>/ like a
 * bot's view: the same policy, guard and bridge, no data, and no chat to answer into.
 */
export class FilePages {
  constructor(limit = 8) {
    this.limit = limit;
    this.pages = new Map();
  }
  add(html) {
    if (typeof html !== "string") throw new Error("Choose an HTML file.");
    if (html.length > MAX_FILE_PAGE) throw new Error("This page is too large to show here.");
    while (this.pages.size >= this.limit) this.pages.delete(this.pages.keys().next().value);
    const id = randomUUID();
    this.pages.set(id, html);
    return id;
  }
  has(id) {
    return this.pages.has(id);
  }
  /** The page as the frame loads it, or null for an id that isn't one of these. */
  page(id) {
    const html = this.pages.get(id);
    return html === undefined ? null : guardedFramePage(html, null);
  }
  close(id) {
    this.pages.delete(id);
  }
}

const ROLLBACK_JOURNAL = "rollback.pending.json";
const ROLLBACK_STAGE = ".rollback-stage";

function writeAtomicFile(filePath, content) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  const fd = openSync(tmp, "r");
  try {
    fsyncSync(fd);
  } catch {} finally {
    closeSync(fd);
  }
  renameSync(tmp, filePath);
}

function assertVersionId(versionId) {
  if (typeof versionId !== "string" || !SAFE_VERSION_ID_RE.test(versionId)) {
    throw new Error("Invalid panel version id.");
  }
  return Number(versionId.slice(1));
}

function assertSafeChild(rootDir, childPath) {
  const rootReal = realpathSync(rootDir);
  if (!existsSync(childPath)) throw new Error("This panel version no longer exists.");
  if (lstatSync(childPath).isSymbolicLink()) throw new Error("Invalid panel version path.");
  const childReal = realpathSync(childPath);
  if (childReal !== rootReal && !childReal.startsWith(rootReal + sep)) {
    throw new Error("Invalid panel version path.");
  }
  return childReal;
}

export class Frames {
  constructor(ws) {
    this.ws = ws;
    this.dir = join(ws.dir, "frames");
    this.sqlite = new PanelSqliteStore(this.dir);
    ws.state.frames = Array.isArray(ws.state.frames) ? ws.state.frames : [];
    this.recoverAllPendingRollbacks();
  }
  /** Recovers any interrupted panel rollback journals across `<data>/frames/*.versions/`. */
  recoverAllPendingRollbacks() {
    if (!existsSync(this.dir)) return;
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.endsWith(".versions")) continue;
      const id = entry.name.slice(0, -".versions".length);
      if (/^[0-9a-f-]{36}$/.test(id)) {
        try {
          this.recoverPendingRollback(id);
        } catch {}
      }
    }
  }
  /**
   * Ensures a frame is never left split between old UI and new DB (or vice versa):
   * - If `rollback.pending.json` exists (crash AFTER the single commit point), idempotently
   *   completes applying all staged assets (`.db`, `.html`, `.json`, `live`) -> wholly NEW state.
   * - If only `.rollback-stage/` exists (crash BEFORE the commit point), removes the abandoned
   *   stage directory -> wholly OLD state.
   */
  recoverPendingRollback(id) {
    const root = this.versionsDir(id);
    if (!existsSync(root) || lstatSync(root).isSymbolicLink()) return false;
    const journalPath = join(root, ROLLBACK_JOURNAL);
    const stageDir = join(root, ROLLBACK_STAGE);
    if (!existsSync(journalPath)) {
      if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true });
      return false;
    }
    const raw = readFileSync(journalPath, "utf8");
    const journal = JSON.parse(raw);
    if (!journal || journal.frameId !== id || !SAFE_VERSION_ID_RE.test(journal.versionId)) {
      rmSync(journalPath, { force: true });
      rmSync(stageDir, { recursive: true, force: true });
      return false;
    }
    this._applyStagedRollback(id, journal);
    return true;
  }
  _applyStagedRollback(id, journal, options = {}) {
    const root = this.versionsDir(id);
    const stageDir = join(root, ROLLBACK_STAGE);
    const journalPath = join(root, ROLLBACK_JOURNAL);
    const stagedHtmlPath = join(stageDir, "index.html");
    const stagedDataPath = join(stageDir, "data.json");
    const stagedDbPath = join(stageDir, "db.sqlite");

    let restoredDb = false;
    if (journal.hasDbSnap) {
      this.sqlite.restoreFrom(id, stagedDbPath);
      restoredDb = true;
    }
    if (options._failAt === "afterDb") {
      throw new Error("Simulated interruption after database restore.");
    }

    const nextHtml = readFileSync(stagedHtmlPath, "utf8");
    writeAtomicFile(this.file(id, ".html"), nextHtml);
    if (options._failAt === "afterHtml") {
      throw new Error("Simulated interruption after HTML restore.");
    }

    const nextJson = existsSync(stagedDataPath) ? readFileSync(stagedDataPath, "utf8") : "null";
    writeAtomicFile(this.file(id, ".json"), nextJson);
    if (options._failAt === "afterJson") {
      throw new Error("Simulated interruption after data restore.");
    }

    writeAtomicFile(join(root, "live"), journal.versionId);

    // Generation is fully installed on disk: remove commit journal and staging directory.
    rmSync(journalPath, { force: true });
    rmSync(stageDir, { recursive: true, force: true });

    const frame = this.all.find((f) => f.id === id);
    if (frame) {
      const remaining = this._scanVersionEntries(id);
      if (restoredDb) frame.sqlite = true;
      frame.liveVersion = Number(journal.versionId.slice(1));
      frame.versionCount = remaining.length;
      frame.updatedAt = Date.now();
    }
    return { restoredDb };
  }
  get all() {
    return this.ws.state.frames;
  }
  get(id) {
    const frame = typeof id === "string" && /^[0-9a-f-]{36}$/.test(id) ? this.all.find((f) => f.id === id) : null;
    if (!frame) throw new Error("This view no longer exists.");
    return frame;
  }
  file(id, ext) {
    return join(this.dir, id + ext);
  }
  versionsDir(id) {
    return join(this.dir, `${id}.versions`);
  }
  hasSqlite(id) {
    try {
      const frame = this.get(id);
      return frame.sqlite === true || this.sqlite.exists(id);
    } catch {
      return false;
    }
  }
  /** Read the current `live` version id (e.g. `"v2"`) from `<frameId>.versions/live`, or null. */
  readLiveVersionId(id) {
    const liveFile = join(this.versionsDir(id), "live");
    if (!existsSync(liveFile)) return null;
    try {
      if (lstatSync(liveFile).isSymbolicLink()) return null;
      const raw = readFileSync(liveFile, "utf8").trim();
      return SAFE_VERSION_ID_RE.test(raw) ? raw : null;
    } catch {
      return null;
    }
  }
  /** List raw version directories (`v1`, `v2`, ...) sorted ascending by version number. */
  _scanVersionEntries(id) {
    const root = this.versionsDir(id);
    if (!existsSync(root) || lstatSync(root).isSymbolicLink()) return [];
    const rootReal = realpathSync(root);
    const out = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!SAFE_VERSION_ID_RE.test(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      const dirReal = realpathSync(dir);
      if (!dirReal.startsWith(rootReal + sep)) continue;
      const htmlPath = join(dir, "index.html");
      if (!existsSync(htmlPath) || lstatSync(htmlPath).isSymbolicLink()) continue;
      const versionNum = Number(entry.name.slice(1));
      let meta = {};
      const metaPath = join(dir, "version.json");
      if (existsSync(metaPath) && !lstatSync(metaPath).isSymbolicLink()) {
        try {
          const parsed = JSON.parse(readFileSync(metaPath, "utf8"));
          if (parsed && typeof parsed === "object") meta = parsed;
        } catch {}
      }
      const dbPath = join(dir, "db.sqlite");
      const hasDbSnapshot = existsSync(dbPath) && !lstatSync(dbPath).isSymbolicLink();
      const createdAt = Number(meta.createdAt) || statSync(htmlPath).mtimeMs;
      out.push({
        id: entry.name,
        version: versionNum,
        createdAt,
        ...(typeof meta.title === "string" && meta.title ? { title: meta.title } : {}),
        ...(Number.isInteger(meta.revision) ? { revision: meta.revision } : {}),
        hasDbSnapshot,
        ...(hasDbSnapshot ? { dbBytes: statSync(dbPath).size } : {}),
      });
    }
    return out.sort((a, b) => a.version - b.version);
  }
  _writeVersionDir(id, versionNum, { html, json, title, revision, createdAt, captureDb }) {
    const root = this.versionsDir(id);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const versionId = `v${versionNum}`;
    const vDir = join(root, versionId);
    mkdirSync(vDir, { recursive: true, mode: 0o700 });
    writeAtomicFile(join(vDir, "index.html"), html);
    writeAtomicFile(join(vDir, "data.json"), json ?? "null");
    let hasDbSnapshot = false;
    let dbBytes;
    if (captureDb && this.sqlite.exists(id)) {
      const snap = this.sqlite.snapshotTo(id, join(vDir, "db.sqlite"));
      hasDbSnapshot = true;
      dbBytes = snap.bytes;
    }
    const meta = {
      id: versionId,
      version: versionNum,
      createdAt,
      ...(typeof title === "string" && title ? { title } : {}),
      ...(Number.isInteger(revision) ? { revision } : {}),
      hasDbSnapshot,
      ...(dbBytes !== undefined ? { dbBytes } : {}),
    };
    writeAtomicFile(join(vDir, "version.json"), JSON.stringify(meta));
    return meta;
  }
  _captureDbIntoVersion(id, versionId) {
    if (!SAFE_VERSION_ID_RE.test(versionId) || !this.sqlite.exists(id)) return false;
    const root = this.versionsDir(id);
    const vDir = join(root, versionId);
    if (!existsSync(vDir) || lstatSync(vDir).isSymbolicLink()) return false;
    const snap = this.sqlite.snapshotTo(id, join(vDir, "db.sqlite"));
    const metaPath = join(vDir, "version.json");
    let meta = { id: versionId, version: Number(versionId.slice(1)), createdAt: Date.now() };
    if (existsSync(metaPath) && !lstatSync(metaPath).isSymbolicLink()) {
      try {
        const parsed = JSON.parse(readFileSync(metaPath, "utf8"));
        if (parsed && typeof parsed === "object") meta = parsed;
      } catch {}
    }
    meta.hasDbSnapshot = true;
    meta.dbBytes = snap.bytes;
    writeAtomicFile(metaPath, JSON.stringify(meta));
    return true;
  }
  _pruneOldVersions(id, liveId) {
    const entries = this._scanVersionEntries(id);
    if (entries.length <= MAX_FRAME_VERSIONS) return entries;
    const drop = entries.filter((e) => e.id !== liveId).slice(0, entries.length - MAX_FRAME_VERSIONS);
    const root = this.versionsDir(id);
    for (const old of drop) {
      rmSync(join(root, old.id), { recursive: true, force: true });
    }
    return this._scanVersionEntries(id);
  }
  /**
   * Stores a checked page (see frameFields) for an owner and returns the frame's id.
   * For panels (`options.versioned = true`), records v1 in `<id>.versions/v1/` with `live = "v1"`.
   * For SQLite-enabled panels (`options.sqlite = true`), initializes `<id>.db`.
   */
  create(owner, botId, { html, json }, options = {}) {
    const now = Date.now();
    const id = randomUUID();
    const sqlite = options.sqlite === true;
    const versioned = options.versioned === true;
    const frame = {
      id,
      owner,
      botId,
      createdAt: now,
      ...(sqlite ? { sqlite: true } : {}),
      ...(versioned ? { liveVersion: 1, versionCount: 1 } : {}),
    };
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeAtomicFile(this.file(id, ".html"), html);
    writeAtomicFile(this.file(id, ".json"), json ?? "null");
    if (sqlite) {
      this.sqlite.ensure(id);
    }
    this.all.push(frame);
    if (versioned) {
      this._writeVersionDir(id, 1, {
        html,
        json: json ?? "null",
        title: options.title,
        revision: options.revision ?? 1,
        createdAt: now,
        captureDb: sqlite,
      });
      writeAtomicFile(join(this.versionsDir(id), "live"), "v1");
    }
    return id;
  }
  /**
   * Updates an existing panel frame in place, preserving its `<frameId>`.
   * Captures a consistent pre-update DB snapshot into the outgoing live version when SQLite is enabled,
   * writes the new build as `v<n+1>`, and advances the `live` pointer atomically.
   */
  update(id, { html, json }, options = {}) {
    this.recoverPendingRollback(id);
    const frame = this.get(id);
    const now = Date.now();
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });

    // Backfill v1 for pre-existing frames created before versioned builds existed.
    let entries = this._scanVersionEntries(id);
    let liveId = this.readLiveVersionId(id);
    if (entries.length === 0) {
      const prevHtml = existsSync(this.file(id, ".html")) ? readFileSync(this.file(id, ".html"), "utf8") : "";
      const prevJson = existsSync(this.file(id, ".json")) ? readFileSync(this.file(id, ".json"), "utf8") : "null";
      if (prevHtml) {
        this._writeVersionDir(id, 1, {
          html: prevHtml,
          json: prevJson,
          title: options.previousTitle,
          revision: options.previousRevision,
          createdAt: frame.createdAt || now,
          captureDb: frame.sqlite === true || this.sqlite.exists(id),
        });
        writeAtomicFile(join(this.versionsDir(id), "live"), "v1");
        entries = this._scanVersionEntries(id);
        liveId = "v1";
      }
    }

    // Opt into SQLite if newly requested on update.
    if (options.sqlite === true && !frame.sqlite) {
      frame.sqlite = true;
      this.sqlite.ensure(id);
    }
    const hasDb = frame.sqlite === true || this.sqlite.exists(id);

    // Pre-update DB snapshot: capture the live DB into the outgoing live version before advancing.
    if (hasDb && liveId) {
      this._captureDbIntoVersion(id, liveId);
    }

    const nextNum = entries.length > 0 ? entries[entries.length - 1].version + 1 : 1;
    const nextId = `v${nextNum}`;
    const safeJson = json ?? "null";

    this._writeVersionDir(id, nextNum, {
      html,
      json: safeJson,
      title: options.title,
      revision: options.revision,
      createdAt: now,
      captureDb: hasDb,
    });

    writeAtomicFile(this.file(id, ".html"), html);
    writeAtomicFile(this.file(id, ".json"), safeJson);
    writeAtomicFile(join(this.versionsDir(id), "live"), nextId);

    const remaining = this._pruneOldVersions(id, nextId);
    frame.liveVersion = nextNum;
    frame.versionCount = remaining.length;
    frame.updatedAt = now;
    return {
      id,
      version: nextNum,
      versionId: nextId,
      sqlite: hasDb,
      versionCount: remaining.length,
    };
  }
  /**
   * Lists saved versions for a frame, newest first, with live indicator and DB snapshot metadata.
   */
  listVersions(id) {
    this.recoverPendingRollback(id);
    const frame = this.get(id);
    const hasSqlite = this.hasSqlite(id);
    const entries = this._scanVersionEntries(id);
    const liveId = this.readLiveVersionId(id);
    if (!entries.length) {
      const htmlPath = this.file(id, ".html");
      if (!existsSync(htmlPath)) {
        return { frameId: id, liveVersion: null, hasSqlite, versions: [] };
      }
      return {
        frameId: id,
        liveVersion: 1,
        hasSqlite,
        versions: [
          {
            id: "v1",
            version: 1,
            createdAt: frame.createdAt || statSync(htmlPath).mtimeMs,
            hasDbSnapshot: hasSqlite,
            live: true,
          },
        ],
      };
    }
    const effectiveLive = liveId ?? entries[entries.length - 1].id;
    const liveVersion = Number(effectiveLive.slice(1));
    const versions = [...entries]
      .sort((a, b) => b.version - a.version)
      .map((entry) => ({
        ...entry,
        live: entry.id === effectiveLive,
      }));
    return { frameId: id, liveVersion, hasSqlite, versions };
  }
  /**
   * Crash-atomically rolls back a frame to `versionId` (e.g. `"v1"`), restoring HTML, JSON data,
   * paired SQLite DB snapshot, and `live` pointer as one recoverable generation commit.
   */
  rollback(id, versionId, options = {}) {
    this.recoverPendingRollback(id);
    const frame = this.get(id);
    const targetNum = assertVersionId(versionId);
    const root = this.versionsDir(id);
    if (!existsSync(root) || lstatSync(root).isSymbolicLink()) {
      throw new Error("This panel has no saved versions to roll back to.");
    }
    const targetDir = join(root, versionId);
    assertSafeChild(root, targetDir);
    const htmlPath = join(targetDir, "index.html");
    assertSafeChild(targetDir, htmlPath);
    const dataPath = join(targetDir, "data.json");
    const hasData = existsSync(dataPath) && !lstatSync(dataPath).isSymbolicLink();
    if (hasData) assertSafeChild(targetDir, dataPath);

    const dbPath = join(targetDir, "db.sqlite");
    const hasDbSnap = existsSync(dbPath) && !lstatSync(dbPath).isSymbolicLink();
    if (hasDbSnap) {
      assertSafeChild(targetDir, dbPath);
      this.sqlite.verifySnapshot(dbPath);
    }

    let meta = {};
    const metaPath = join(targetDir, "version.json");
    if (existsSync(metaPath) && !lstatSync(metaPath).isSymbolicLink()) {
      try {
        meta = JSON.parse(readFileSync(metaPath, "utf8")) ?? {};
      } catch {}
    }

    const nextHtml = readFileSync(htmlPath, "utf8");
    const nextJson = hasData ? readFileSync(dataPath, "utf8") : "null";

    // Preserve outgoing live version's DB state before touching any live assets.
    const currentLive = this.readLiveVersionId(id);
    if (currentLive && currentLive !== versionId && (frame.sqlite === true || this.sqlite.exists(id))) {
      this._captureDbIntoVersion(id, currentLive);
    }

    // Stage the complete target generation in `.rollback-stage/` before the atomic commit point.
    const stageDir = join(root, ROLLBACK_STAGE);
    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    writeAtomicFile(join(stageDir, "index.html"), nextHtml);
    writeAtomicFile(join(stageDir, "data.json"), nextJson);
    if (hasDbSnap) {
      copyFileSync(dbPath, join(stageDir, "db.sqlite"));
    }

    if (options._failAt === "beforeCommit") {
      throw new Error("Simulated interruption before rollback commit.");
    }

    // Single atomic commit point: once `rollback.pending.json` is renamed into place, any crash
    // or restart deterministically completes the full generation; before this point, live files
    // are untouched and recovery discards `.rollback-stage/`.
    const journal = {
      frameId: id,
      versionId,
      version: targetNum,
      hasDbSnap,
      previousLive: currentLive,
      createdAt: Date.now(),
    };
    writeAtomicFile(join(root, ROLLBACK_JOURNAL), JSON.stringify(journal));

    const { restoredDb } = this._applyStagedRollback(id, journal, options);
    return {
      version: targetNum,
      versionId,
      restoredDb,
      ...(typeof meta.title === "string" && meta.title ? { title: meta.title } : {}),
    };
  }
  html(id) {
    this.get(id);
    this.recoverPendingRollback(id);
    return readFileSync(this.file(id, ".html"), "utf8");
  }
  data(id) {
    this.get(id);
    this.recoverPendingRollback(id);
    try {
      return JSON.parse(readFileSync(this.file(id, ".json"), "utf8"));
    } catch {
      return null;
    }
  }
  /** The page as the window's frame loads it: the guard first, then the bridge, then what the bot wrote. */
  page(id) {
    return guardedFramePage(this.html(id), this.data(id));
  }
  /** Checkpoint all open per-panel SQLite WAL files prior to taking a conversion snapshot or backup. */
  prepareBackup() {
    this.sqlite.checkpointAll();
  }
  /** Close all open per-panel SQLite handles (shutdown or before restoring a conversion snapshot). */
  closeAll() {
    this.sqlite.closeAll();
  }
  remove(ids) {
    const gone = new Set(ids);
    if (!gone.size) return;
    for (const id of gone) {
      this.sqlite.remove(id);
      rmSync(this.versionsDir(id), { recursive: true, force: true });
      rmSync(this.file(id, ".html"), { force: true });
      rmSync(this.file(id, ".json"), { force: true });
    }
    this.ws.state.frames = this.all.filter((f) => !gone.has(f.id));
  }
  /** Removes an owner's frames, except the ones in `keep`. */
  removeOwner(owner, keep = []) {
    this.remove(this.all.filter((f) => f.owner === owner && !keep.includes(f.id)).map((f) => f.id));
  }
  /**
   * The chat a frame's answer goes to: its card's chat, or the chat its panel was made in. null
   * when that chat is gone. This only looks: it makes no chat. A panel is in a space that several
   * people may open, and a chat made here would be made for whoever happened to look. An answer
   * from a panel whose chat is gone starts an ask about that panel instead (`spaces.ask`), which
   * is the asker's own chat.
   */
  chatFor(id) {
    const frame = this.get(id);
    const [kind, owner] = frame.owner.split(":");
    const exists = (chatId) => chatId && this.ws.state.chats.some((c) => c.id === chatId && !c.panelId);
    if (kind === "chat") return exists(owner) ? owner : null;
    const panel = this.ws.state.panels.find((p) => p.id === owner);
    return panel && exists(panel.chatId) ? panel.chatId : null;
  }
  /** The panel a frame is a view of, or null for a card's view in a chat. */
  panelOf(id) {
    const [kind, owner] = this.get(id).owner.split(":");
    return kind === "panel" ? (this.ws.state.panels.find((p) => p.id === owner) ?? null) : null;
  }
}
