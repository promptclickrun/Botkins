// A chat's workspace files, read-only ("workspace-files-v1"; desktop/link/CONTRACT.md, "A chat's
// workspace files"): a file browser beside a chat. It opens at the chat's working folder and may go up
// to the top of the disk, and into any folder the system lets the app read. The calls are
// `files.places`, `files.list` and `files.find`, the owner's alone (link/team.mjs): the same reach the
// owner already has through `artifacts.read` with a whole path (artifacts.mjs, direct). File contents
// are read through `artifacts.read`, as every preview is. Nothing here writes, renames or deletes.
//
//   - a path is a whole path, checked as artifact-files.mjs checks one (absoluteFilePath): no "..", no
//     network share, no reserved Windows name, at most 4,096 characters;
//   - a folder is read once at a time and waited on for 5 seconds, as the folder browser does
//     (folders.mjs): a Mac can hold the first look into Documents until the person answers its
//     question. A refusal is said in plain words and remembered for 30 seconds, so the system is not
//     asked again and again;
//   - a list is one folder level and never reads a file's contents. The folder is read once with its
//     entries' types and sorted by name; only the page asked for (`offset`, `limit`) is looked at, one
//     stat for each entry, all at once;
//   - hidden entries are listed and marked; the ignored mark comes from one `git check-ignore` per
//     page with a time limit, run beside the stats with the settings that keep a repository's own
//     config from running programs (projects.mjs, SAFE). No git, or no repository, marks nothing;
//   - find reads `git ls-files` inside a repository, else walks, following links but never into a
//     folder it has been in, bounded by depth, a count of files and a time, and on a Mac never into a
//     folder the system guards unless it starts inside one.
//
// The ranking of a find is link/workspace-paths.mjs.
import { execFile } from "node:child_process";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { absoluteFilePath } from "./artifact-files.mjs";
import { ENV, SAFE } from "./projects.mjs";
import { isGroup } from "./groups.mjs";
import { byFolderThenName, DEFAULT_FIND_RESULTS, firstAfter, foldersOf, MAX_FIND_DEPTH, MAX_FIND_RESULTS, MAX_FIND_SCAN, MAX_LIST_ENTRIES, rankFound, WORKSPACE_FILE_METHODS, WORKSPACE_FILES } from "./link/workspace-paths.mjs";

export { WORKSPACE_FILES, WORKSPACE_FILE_METHODS };

/** How long a folder may take to be read: a Mac can hold it until the person answers its question. */
const WAIT_MS = 5000;
const GIT_MS = 4000;
const FIND_MS = 8000;
/** How long a refusal is remembered before the system is asked again. */
const REFUSED_MS = 30_000;
/** How long, and for how many folders, a sorted read is kept for the folder's later pages. */
const SORTED_MS = 60_000;
const SORTED_KEPT = 4;
// `git check-ignore` refuses the literal-pathspec setting the other git reads use; it takes the names on
// its standard input as plain paths anyway, and this module passes git no other paths.
const { GIT_LITERAL_PATHSPECS: _literal, ...GIT_ENV } = ENV;
/** Folders a find's walk never goes into: by name anywhere, and the system's own at the top of a Linux disk. */
const SKIP_WALK = new Set(["node_modules"]);
const SKIP_SYSTEM = new Set(["/proc", "/sys", "/dev"]);
/** On a Mac, the folders the system guards with a question (Files and Folders), by their place under the home folder. */
const GUARDED_HOME = ["Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures"];

const toSlashes = (path) => (sep === "/" ? path : path.split(sep).join("/"));
const timed = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => (timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), ms)))]).finally(() => clearTimeout(timer));
};
const within = (path, folder) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/** A whole path as the computer takes one, or a refusal in words. */
function wholePath(raw) {
  const path = typeof raw === "string" && !raw.startsWith("~") ? absoluteFilePath(raw) : null;
  if (!path) throw new Error("That folder can't be shown.");
  return path;
}

/**
 * Where a chat's browser starts and its quick places: { start, places: [{ path, kind, name? }] }, the
 * working folder first, then the project's other folders, then the home folder. Throws for a chat that
 * isn't here. They are checked on disk by WorkspaceFiles (one that is gone drops out).
 */
export function chatPlaces(ws, chatId, { home = homedir(), platform = process.platform } = {}) {
  const chat = typeof chatId === "string" ? ws.chat(chatId) : undefined;
  if (!chat) throw new Error("This chat isn't on this computer.");
  // The folder a turn of this chat works in (workspace.mjs, openSession), as far as it is the chat's.
  const working = (chat.subagent && chat.folder) || ws.projects.folderFor(chat) || (!isGroup(chat) && !chat.botIds?.length && chat.botId ? join(ws.dir, "files", chat.botId) : null);
  const places = [];
  if (working) places.push({ path: working, kind: "working" });
  for (const folder of ws.projects.projectOf(chat)?.folders ?? []) places.push({ path: folder, kind: "project" });
  places.push({ path: home, kind: "home", name: "Home" });
  if (platform === "win32") for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZ") places.push({ path: letter + ":\\", kind: "disk", name: letter + ":" });
  return { start: working, places };
}

export class WorkspaceFiles {
  /**
   * @param options.places  (chatId) => { start, places } for the chat; chatPlaces in the app.
   * @param options.git     The git program (a path that isn't there is "no git").
   * @param options.read    For tests: async (path) => a folder's entries (readdir with types).
   * @param options.maxEntries, maxScan, maxDepth, gitMs, findMs, waitMs  For tests: smaller limits.
   */
  constructor({ places, git = "git", read = (path) => readdir(path, { withFileTypes: true }), home = homedir(), platform = process.platform, maxEntries = MAX_LIST_ENTRIES, maxScan = MAX_FIND_SCAN, maxDepth = MAX_FIND_DEPTH, gitMs = GIT_MS, findMs = FIND_MS, waitMs = WAIT_MS }) {
    Object.assign(this, { placesOf: places, git, read, home, platform, maxEntries, maxScan, maxDepth, gitMs, findMs, waitMs });
    /** Reads of a folder still waiting, by path: a second look waits on the same one. */
    this.pending = new Map();
    /** Folders the system refused lately: path → { at, message }. */
    this.refused = new Map();
    /** The last few folders read, sorted, for their later pages: path → { mtime, at, rows }. */
    this.sorted = new Map();
  }

  /** git in a folder, with the safe settings and a time limit: { code, stdout }, or null when it couldn't run or took too long. */
  run(cwd, args, { input, ms = this.gitMs } = {}) {
    return new Promise((resolve) => {
      let child;
      try {
        child = execFile(this.git, ["-C", cwd, ...SAFE, ...args], { env: GIT_ENV, timeout: ms, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
          if (!error) return resolve({ code: 0, stdout });
          resolve(typeof error.code === "number" && !error.killed ? { code: error.code, stdout } : null);
        });
      } catch {
        return resolve(null);
      }
      child.on("error", () => resolve(null));
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
  }

  /** `files.places(chatId)`: { start, places: [{ path, name, kind }] } with what exists, each once; `start` falls back to home. */
  async places(chatId) {
    const { start, places } = await this.placesOf(chatId);
    const out = [];
    for (const place of places) {
      const path = await realpath(place.path).catch(() => null);
      if (!path || out.some((item) => item.path === path) || !(await stat(path).then((s) => s.isDirectory(), () => false))) continue;
      out.push({ path, name: place.name || basename(path) || path, kind: place.kind });
    }
    const begin = (start && (await realpath(start).catch(() => null))) || out.find((place) => place.kind === "home")?.path || (await realpath(this.home).catch(() => this.home));
    return { start: begin, places: out };
  }

  /** A folder's entries, waited on as the folder browser waits, with a refusal in plain words. */
  async readFolder(path) {
    const name = basename(path) || path;
    const refused = this.refused.get(path);
    if (refused && Date.now() - refused.at < REFUSED_MS) throw new Error(refused.message);
    let pending = this.pending.get(path);
    if (!pending) {
      pending = Promise.resolve().then(() => this.read(path));
      this.pending.set(path, pending);
      pending.then(() => this.pending.delete(path), () => this.pending.delete(path));
    }
    try {
      return await timed(pending, this.waitMs);
    } catch (error) {
      if (error?.code === "ETIMEDOUT") throw new Error("The computer is still asking whether Botkins may open “" + name + "”. Answer on the computer, then try again.");
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw new Error("That folder doesn't exist any more.");
      if (error?.code === "EPERM" || error?.code === "EACCES") {
        const message = "Botkins can't open “" + name + "”: the computer doesn't allow it." + (this.platform === "darwin" ? " To allow it, turn Botkins on under System Settings › Privacy & Security › Files and Folders (or Full Disk Access)." : "");
        this.refused.set(path, { at: Date.now(), message });
        throw new Error(message);
      }
      throw new Error("That folder can't be read.");
    }
  }

  /**
   * `files.list({ chatId, path?, after?, offset?, limit?, prefetch? })`: { path, name, parent, repo, entries,
   * omitted }. Without a path, the chat's start. One folder level and never a file's contents: the folder
   * is read once with its entries' types, sorted by name, and only the page's entries are looked at (one
   * stat each, all at once, while git marks the ignored ones). `limit` is at most 2,000 (the most without
   * it). A page starts after the entry `after` ({ kind, name }, the last one shown), so an entry removed
   * or renamed above it hides nothing; `offset` (skip that many) stays for apps from before `after`.
   * `omitted` counts the entries after the page. `prefetch` is a read ahead of a click: a folder a Mac
   * guards with a question is refused unread, so no question shows without a click.
   */
  async list({ chatId, path: raw, after, offset = 0, limit = this.maxEntries, prefetch = false } = {}) {
    // A whole path needs no look at the chat's places: only that the chat is here.
    const path = raw === undefined || raw === null || raw === "" ? (await this.places(chatId)).start : (await this.placesOf(chatId), wholePath(raw));
    // Checked on the path and on where it leads (a link to ~/Documents): realpath reads only the links on the way.
    // A chat's own places (its start, its project's folders) were opened already, as a find's walk from
    // inside one goes on in it: Botkins' data folder under ~/Library and a project in ~/Documents read ahead.
    if (prefetch) {
      const real = await realpath(path).catch(() => path);
      const { start, places } = await this.places(chatId);
      const own = [start, ...places.map((place) => place.path)].filter(Boolean);
      const unasked = (folder) => this.guarded(folder, "/") && !own.some((place) => within(folder, place) && !this.guarded(folder, place));
      if (unasked(path) || unasked(real)) throw new Error("That folder is read when it is opened.");
    }
    const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, this.maxEntries) : this.maxEntries;
    const folder = await stat(path).catch(() => null);
    if (!folder?.isDirectory()) throw new Error("That folder doesn't exist any more.");
    const paging = !!after || (Number.isInteger(offset) && offset > 0);
    const rows = await this.sortedRows(path, folder.mtimeMs, paging);
    const from = after ? firstAfter(rows, after) : Number.isInteger(offset) && offset > 0 ? offset : 0;
    const kept = rows.slice(from, from + size);
    const [marks, infos] = await Promise.all([this.ignored(path, kept), Promise.all(kept.map((row) => (row.link ? row.info : stat(row.full).catch(() => null))))]);
    const entries = kept.map((row, index) => {
      const info = infos[index];
      return {
        name: row.name,
        path: row.full,
        kind: row.kind,
        size: row.kind === "file" && info && !row.broken ? info.size : null,
        mtime: info ? Math.floor(info.mtimeMs) : 0,
        ...(row.name.startsWith(".") && { hidden: true }),
        ...(marks.ignored.has(row.name) && { ignored: true }),
        ...(row.link && { link: true }),
      };
    });
    const parent = dirname(path) === path ? null : dirname(path);
    return { path, name: basename(path) || path, parent, repo: marks.repo, entries, omitted: Math.max(0, rows.length - from - kept.length) };
  }

  /**
   * A folder's entries in the list's order: [{ name, full, kind, link?, info?, broken? }]. A link is
   * looked at (all at once) to say whether it leads to a folder. A later page of the same folder, unchanged
   * since (its own mtime) and asked within a minute, reuses the last read rather than reading and sorting it again.
   */
  async sortedRows(path, mtime, reuse) {
    const held = this.sorted.get(path);
    if (reuse && held && held.mtime === mtime && Date.now() - held.at < SORTED_MS) return held.rows;
    const dirents = await this.readFolder(path);
    const rows = [];
    const links = [];
    for (const dirent of dirents) {
      const full = join(path, dirent.name);
      if (dirent.isSymbolicLink()) {
        const row = { name: dirent.name, full, kind: "file", link: true };
        rows.push(row);
        links.push(row);
      } else if (dirent.isDirectory() || dirent.isFile()) rows.push({ name: dirent.name, full, kind: dirent.isDirectory() ? "folder" : "file" });
    }
    // A link is listed as what it leads to; one that leads nowhere is a plain file.
    await Promise.all(links.map(async (row) => {
      row.info = await stat(row.full).catch(() => null);
      row.broken = !row.info;
      if (row.info?.isDirectory()) row.kind = "folder";
    }));
    rows.sort(byFolderThenName);
    this.sorted.delete(path);
    this.sorted.set(path, { mtime, at: Date.now(), rows });
    if (this.sorted.size > SORTED_KEPT) this.sorted.delete(this.sorted.keys().next().value);
    return rows;
  }

  /** Which of a folder's entries its git repository ignores: { repo, ignored: names }. Not inside `.git` itself. */
  async ignored(folder, rows) {
    const none = { repo: false, ignored: new Set() };
    if (folder.split(/[\\/]/).includes(".git")) return none;
    // A link to a folder is a file to git: with a "/" on it, git stops with "beyond a symbolic link" (exit 128) and nothing in the folder would be marked.
    const names = rows.filter((row) => row.name !== ".git").map((row) => row.name + (row.kind === "folder" && !row.link ? "/" : ""));
    // Exit 0 is "these are", 1 is "none of them"; 128 is "not a repository", which marks nothing.
    const out = await this.run(folder, ["check-ignore", "-z", "--stdin"], { input: names.join("\0") + (names.length ? "\0" : "") });
    if (!out || (out.code !== 0 && out.code !== 1)) return none;
    return { repo: true, ignored: new Set(out.stdout.split("\0").filter(Boolean).map((name) => name.replace(/\/$/, ""))) };
  }

  /** Whether a walk from `from` may go into `folder`: never a folder a Mac guards, unless the walk started inside it. */
  guarded(folder, from) {
    if (this.platform !== "darwin") return false;
    const guarded = [...GUARDED_HOME.map((name) => join(this.home, name)), "/Volumes", "/System/Volumes"];
    return guarded.some((place) => within(folder, place) && !within(from, place));
  }

  /** `files.find({ chatId, path?, query, limit? })`: { path, query, items, more, partial }. Under the folder shown. */
  async find({ chatId, path: raw, query, limit = DEFAULT_FIND_RESULTS } = {}) {
    if (typeof query !== "string" || !query.trim()) throw new Error("Type something to find.");
    const cap = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), MAX_FIND_RESULTS) : DEFAULT_FIND_RESULTS;
    const { start } = await this.places(chatId);
    const from = raw === undefined || raw === null || raw === "" ? start : wholePath(raw);
    if (!(await stat(from).then((s) => s.isDirectory(), () => false))) throw new Error("That folder doesn't exist any more.");
    const started = Date.now();
    let partial = false;
    let files = [];
    let folders = [];
    const listed = this.findMs > 0 && !from.split(/[\\/]/).includes(".git") ? await this.run(from, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { ms: this.findMs }) : null;
    if (listed?.code === 0) {
      files = [...new Set(listed.stdout.split("\0").filter(Boolean))].map(toSlashes);
      if (files.length > this.maxScan) {
        files = files.slice(0, this.maxScan);
        partial = true;
      }
      folders = [...foldersOf(files)];
    } else {
      // Not a repository (or no git): a walk, a level at a time, that never goes into a folder twice.
      const seen = new Set([await realpath(from).catch(() => from)]);
      let level = [""];
      walk: for (let depth = 0; level.length; depth++) {
        if (depth >= this.maxDepth) {
          partial = true;
          break;
        }
        const next = [];
        for (const rel of level) {
          if (Date.now() - started >= this.findMs) {
            partial = true;
            break walk;
          }
          const here = rel ? join(from, ...rel.split("/")) : from;
          let dirents;
          try {
            dirents = await this.readFolder(here);
          } catch {
            continue;
          }
          for (const dirent of dirents) {
            const path = rel ? rel + "/" + dirent.name : dirent.name;
            let folder = dirent.isDirectory();
            if (dirent.isSymbolicLink()) folder = await stat(join(here, dirent.name)).then((s) => s.isDirectory(), () => false);
            if (folder) {
              const full = join(here, dirent.name);
              if (dirent.name.startsWith(".") || SKIP_WALK.has(dirent.name) || SKIP_SYSTEM.has(full)) continue;
              const real = await realpath(full).catch(() => null);
              if (!real || seen.has(real) || this.guarded(full, from) || this.guarded(real, from)) continue;
              seen.add(real);
              folders.push(path);
              next.push(path);
            } else if (dirent.isFile() || dirent.isSymbolicLink()) {
              if (files.length >= this.maxScan) {
                partial = true;
                break walk;
              }
              files.push(path);
            }
          }
        }
        level = next;
      }
    }
    const candidates = [...files.map((path) => ({ path, kind: "file" })), ...folders.map((path) => ({ path, kind: "folder" }))];
    const { items, more } = rankFound(query, candidates, cap);
    return { path: from, query, items: items.map((item) => ({ ...item, path: join(from, ...item.path.split("/")) })), more, partial };
  }
}
