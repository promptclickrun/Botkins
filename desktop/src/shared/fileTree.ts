// The file explorer's plain logic, shared by the desktop app's Files tab (src/FilesPanel.tsx) and the
// phone's Files screen (mobile/src/features/files/): the rows of a lazy tree under the folder at its
// top, the path bar and the folder above, the keyboard, what is remembered of a chat's view, find
// results, a file's id for a read and the words of a cut file. Every path is whole, as the computer
// names it ("workspace-files-v1"). Pure: no React, DOM or native code.
//
// The rows and their flattening are after T3 Code's mobile file tree (apps/mobile/src/features/files/
// fileTree.ts) and the marked letters after its project file picker (apps/web/src/components/files/
// ProjectFilePicker.logic.ts), both MIT; see THIRD-PARTY-NOTICES.txt.

/** One entry of a folder, as `files.list` answers it. */
export type TreeEntry = {
  name: string;
  /** Whole, as the computer names it. */
  path: string;
  kind: "file" | "folder";
  size: number | null;
  mtime: number;
  hidden?: boolean;
  ignored?: boolean;
  link?: boolean;
};
/** A quick place to jump to: the chat's working folder, its project's folders, home, a drive. */
export type FilePlace = { path: string; name: string; kind: "working" | "project" | "home" | "disk" };
export type FileListing = { path: string; name: string; parent: string | null; repo: boolean; entries: TreeEntry[]; omitted: number };
/** Where a folder's next page starts: after this entry, in the list's order (folders first, then names). */
export type PageAfter = { kind: "file" | "folder"; name: string };
/**
 * What is known of one folder: being read, read (with how many entries were left out, and the entry the
 * next page starts after when the computer pages: `next`), or not readable (the computer's words).
 */
export type FolderState = { status: "loading" } | { status: "ready"; entries: TreeEntry[]; omitted: number; next?: PageAfter; loadingMore?: boolean } | { status: "error"; error: string };

export type TreeRow =
  | { type: "entry"; key: string; name: string; depth: number; expanded: boolean; loading: boolean; entry: TreeEntry }
  | { type: "note"; key: string; depth: number; tone: "muted" | "error"; text: string; more?: string };

/** The entries one request asks for (the computer's LIST_PAGE, link/workspace-paths.mjs). A computer from before pages answers up to 2,000 and ignores it. */
export const LIST_PAGE = 500;

const afterOf = (entry: TreeEntry | undefined): PageAfter | undefined => (entry ? { kind: entry.kind, name: entry.name } : undefined);

/**
 * A folder's first page as read: `next` is the entry the next page starts after, only when the computer
 * paged (it answered no more than was asked and left some out). Pages go by the last entry shown, never
 * by a count: an entry removed or renamed above it then moves nothing out of sight.
 */
export function readyFolder(listing: Pick<FileListing, "entries" | "omitted">, limit = LIST_PAGE): FolderState {
  const paged = listing.entries.length > 0 && listing.entries.length <= limit && listing.omitted > 0;
  return { status: "ready", entries: listing.entries, omitted: listing.omitted, ...(paged && { next: afterOf(listing.entries.at(-1)) }) };
}

/**
 * A folder with a later page merged in, in the list's order (one already there is not shown twice).
 * `after` is the entry the page was asked after. A page that no longer starts where the folder now
 * pages from (a refresh moved `next` while it was on its way) still merges by order, so no entry it
 * holds lands out of place, and the folder pages on from its own last entry, never past an unseen one.
 */
export function withPage(state: FolderState | undefined, listing: Pick<FileListing, "entries" | "omitted">, limit = LIST_PAGE, after?: PageAfter): FolderState {
  if (state?.status !== "ready") return readyFolder(listing, limit);
  const entries = mergeInOrder(state.entries, listing.entries);
  const stale = after !== undefined && state.next !== undefined && pageOrder(after, state.next) !== 0;
  const last = afterOf(entries.at(-1));
  // A page from where the folder still pages: what it left out is what is left. A stale one says nothing
  // sure of the rest, so the folder keeps paging from its own last entry while anything may be left.
  const left = stale ? Math.max(1, state.omitted - listing.entries.length) : listing.omitted;
  const more = left > 0 && last !== undefined;
  return { status: "ready", entries, omitted: more ? left : 0, ...(more && { next: last }) };
}

/** Two lists in the list's order merged into one, by path, the second's entry kept when both have it. */
function mergeInOrder(a: TreeEntry[], b: TreeEntry[]): TreeEntry[] {
  const byPath = new Map(a.map((entry) => [entry.path, entry]));
  for (const entry of b) byPath.set(entry.path, entry);
  return [...byPath.values()].sort(pageOrder);
}

/**
 * A folder read again (a background refresh, a cached first page shown again) on top of what is shown.
 * With only the first page shown, the fresh page replaces it. With later pages already shown, the fresh
 * first page takes the place of the old rows it covers and the later pages stay, so a refresh never takes
 * back rows the person paged to. A "Show more" on its way keeps going (loadingMore stays), and the folder
 * keeps a way to page on while anything is left out.
 */
export function freshFirstPage(state: FolderState | undefined, listing: Pick<FileListing, "entries" | "omitted">, limit = LIST_PAGE): FolderState {
  const fresh = readyFolder(listing, limit);
  if (state?.status !== "ready" || fresh.status !== "ready") return fresh;
  const loading = state.loadingMore ? { loadingMore: true } : {};
  // Nothing past the fresh page was shown: the page is the folder, with a page on its way kept going.
  if (fresh.next === undefined || !state.entries.some((entry) => pageOrder(entry, fresh.next!) > 0)) {
    // A page on its way asked after the old last entry: page on from there, so nothing between is skipped.
    if (state.loadingMore && state.next !== undefined && fresh.next !== undefined) return { ...fresh, ...loading, next: state.next };
    return { ...fresh, ...loading };
  }
  // Where the fresh page ends, in the list's order: the old rows after it are the later pages.
  const end = fresh.next;
  const later = state.entries.filter((entry) => pageOrder(entry, end) > 0);
  const entries = mergeInOrder(listing.entries, later);
  // The rows past the fresh page still out of sight: at least one while the computer left any out, as the
  // later rows shown may be gone or new ones may sit among them. Paging on from the last row settles it.
  const left = listing.omitted > 0 ? Math.max(1, listing.omitted - later.length) : 0;
  const more = left > 0;
  return { status: "ready", entries, omitted: more ? left : 0, ...(more && { next: afterOf(entries.at(-1)) }), ...loading };
}

const pageNames = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
/** The list's order (link/workspace-paths.mjs, byFolderThenName): folders first, then names in natural order, case aside. */
export const pageOrder = (a: PageAfter, b: PageAfter) => (a.kind === b.kind ? 0 : a.kind === "folder" ? -1 : 1) || pageNames.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** The folders a Mac asks the person about before an app may read them (Files and Folders), under a home folder. */
const GUARDED = ["Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures"];
/**
 * Whether a folder may be read ahead of a click (a hover prefetch). Never one a Mac guards with a
 * question, or anything inside one, or a disk under /Volumes: reading it would put the system's
 * question on screen with no click, and on a computer used from afar, on that computer's screen.
 */
export function prefetchable(path: string, home?: string): boolean {
  const parts = path.split(/[\\/]/).filter(Boolean);
  if (path.startsWith("/Volumes/") || path === "/Volumes" || path.startsWith("/System/Volumes")) return false;
  const top = home ? home.split(/[\\/]/).filter(Boolean) : parts[0] === "Users" ? parts.slice(0, 2) : null;
  if (!top) return true;
  const under = top.every((part, index) => parts[index] === part) ? parts.slice(top.length) : null;
  return !(under && under.length > 0 && GUARDED.includes(under[0]!));
}

const NOTE = "\u0000";

/**
 * The rows to show, top to bottom: the entries of the folder at the top, and under each open folder
 * that has been read, its own. An open folder being read shows `loading` on its own row; once read,
 * its entries follow it, then a note for what was left out, an empty folder, or the computer's words
 * for one it could not read. Rows are keyed by whole path.
 */
export function flattenTree({ top, folders, expanded }: { top: string; folders: Readonly<Record<string, FolderState | undefined>>; expanded: ReadonlySet<string> }): TreeRow[] {
  const rows: TreeRow[] = [];
  const children = (path: string, depth: number) => {
    const state = folders[path];
    if (!state || state.status === "loading") return;
    if (state.status === "error") {
      rows.push({ type: "note", key: path + NOTE + "error", depth, tone: "error", text: state.error });
      return;
    }
    if (!state.entries.length) rows.push({ type: "note", key: path + NOTE + "empty", depth, tone: "muted", text: "Empty folder" });
    for (const entry of state.entries) {
      const open = entry.kind === "folder" && expanded.has(entry.path);
      rows.push({ type: "entry", key: entry.path, name: entry.name, depth, expanded: open, loading: open && (!folders[entry.path] || folders[entry.path]!.status === "loading"), entry });
      if (open) children(entry.path, depth + 1);
    }
    if (state.omitted > 0)
      rows.push(
        state.loadingMore
          ? { type: "note", key: path + NOTE + "more", depth, tone: "muted", text: "Loading more…" }
          : state.next !== undefined
            ? { type: "note", key: path + NOTE + "more", depth, tone: "muted", text: "Show more (" + state.omitted.toLocaleString("en-US") + " left)", more: path }
            : { type: "note", key: path + NOTE + "more", depth, tone: "muted", text: state.omitted + " more not shown" },
      );
  };
  children(top, 0);
  return rows;
}

/** The folders that are open, with one more opened or closed. */
export function toggleExpanded(expanded: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(expanded);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

const isWindows = (path: string) => /^[A-Za-z]:[\\/]/.test(path);
const sepOf = (path: string) => (isWindows(path) ? "\\" : "/");

/** The folder above, or null at the top of a disk ("/", "C:\"). */
export function parentOf(path: string): string | null {
  const sep = sepOf(path);
  const trimmed = path.length > (isWindows(path) ? 3 : 1) ? path.replace(/[\\/]+$/, "") : path;
  if (trimmed === "/" || /^[A-Za-z]:[\\/]?$/.test(trimmed)) return null;
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (cut < 0) return null;
  const head = trimmed.slice(0, cut);
  if (!head) return "/";
  return /^[A-Za-z]:$/.test(head) ? head + sep : head;
}

export type Crumb = { name: string; path: string };
/** The path bar: each folder from the top of the disk down to this one. */
export function crumbs(path: string): Crumb[] {
  const out: Crumb[] = [];
  for (let at: string | null = path; at; at = parentOf(at)) {
    const top = parentOf(at) === null;
    const name = top ? (isWindows(at) ? at.slice(0, 2) : "/") : at.replace(/[\\/]+$/, "").split(/[\\/]/).pop()!;
    out.unshift({ name, path: top && isWindows(at) ? at.slice(0, 2) + "\\" : at });
  }
  return out;
}

/** A long path bar with its middle folded into one item: the top of the disk, then "…", then the last folders. */
export function foldCrumbs(list: Crumb[], max: number): (Crumb | { name: "…"; hidden: Crumb[] })[] {
  if (list.length <= max || max < 3) return list;
  const tail = max - 2;
  return [list[0]!, { name: "…", hidden: list.slice(1, list.length - tail) }, ...list.slice(list.length - tail)];
}

/** What a key does on a row: move the focus, open or close a folder, or open a file. Nothing for a key it doesn't know. */
export type TreeMove = { focus?: string; expand?: string; collapse?: string; open?: string };

/** The tree's keyboard: arrows move and open, Home and End jump, Enter opens a file or toggles a folder. */
export function treeKeyMove(rows: readonly TreeRow[], focus: string | undefined, key: string): TreeMove {
  const list = rows.filter((row) => row.type === "entry");
  if (!list.length) return {};
  const at = list.findIndex((row) => row.key === focus);
  if (at < 0) return ["ArrowDown", "ArrowUp", "Home", "End"].includes(key) ? { focus: (key === "End" || key === "ArrowUp" ? list.at(-1) : list[0])!.key } : {};
  const row = list[at]!;
  const folder = row.entry.kind === "folder";
  switch (key) {
    case "ArrowDown":
      return at + 1 < list.length ? { focus: list[at + 1]!.key } : {};
    case "ArrowUp":
      return at > 0 ? { focus: list[at - 1]!.key } : {};
    case "Home":
      return at > 0 ? { focus: list[0]!.key } : {};
    case "End":
      return at < list.length - 1 ? { focus: list.at(-1)!.key } : {};
    case "ArrowRight": {
      if (!folder) return {};
      if (!row.expanded) return { expand: row.key };
      const next = list[at + 1];
      return next && next.depth > row.depth ? { focus: next.key } : {};
    }
    case "ArrowLeft": {
      if (folder && row.expanded) return { collapse: row.key };
      for (let i = at - 1; i >= 0; i--) if (list[i]!.depth < row.depth) return { focus: list[i]!.key };
      return {};
    }
    case "Enter":
    case " ":
      if (folder) return row.expanded ? { collapse: row.key } : { expand: row.key };
      return { open: row.key };
    default:
      return {};
  }
}

const MAX_SAVED = 200;
const wholePath = (value: unknown): value is string => typeof value === "string" && value.length <= 4096 && (value.startsWith("/") || isWindows(value)) && !value.split(/[\\/]/).includes("..") && !/[\0\r\n]/.test(value);
/** Where a chat's tree was and what was open, to keep (at most 200 open folders). */
export const savedView = (top: string, expanded: ReadonlySet<string>) => ({ top, expanded: [...expanded].slice(0, MAX_SAVED) });
/** A kept view back: the top folder when it is a sound whole path, and the open folders that are. */
export function restoreView(saved: unknown): { top: string | undefined; expanded: Set<string> } {
  const view = saved !== null && typeof saved === "object" ? (saved as { top?: unknown; expanded?: unknown }) : {};
  const expanded = new Set(Array.isArray(view.expanded) ? view.expanded.slice(0, MAX_SAVED).filter(wholePath) : []);
  return { top: wholePath(view.top) ? view.top : undefined, expanded };
}

/**
 * The id to read a file by: its whole path, scoped to the chat's computer when the chat is another
 * computer's in a joined view (ids that start "rh~<host>~"), so the read goes to that computer.
 */
export function scopedFileId(chatId: string, absolute: string): string {
  if (!chatId.startsWith("rh~")) return absolute;
  const end = chatId.indexOf("~", 3);
  return end > 3 ? chatId.slice(0, end + 1) + absolute : absolute;
}

export type FoundItem = { name: string; path: string; kind: "file" | "folder" };
export type FindRow = FoundItem & { key: string; folder: string };
/** Find results as one flat list, each with its folder (under the folder searched) beside it. */
export function findRows(found: { path: string; items: readonly FoundItem[] }): FindRow[] {
  const base = found.path.replace(/[\\/]+$/, "");
  return found.items.map((item) => {
    const rest = item.path.startsWith(base) ? item.path.slice(base.length).replace(/^[\\/]+/, "") : item.path;
    const cut = Math.max(rest.lastIndexOf("/"), rest.lastIndexOf("\\"));
    return { ...item, key: item.path, folder: cut < 0 ? "" : rest.slice(0, cut).split("\\").join("/") };
  });
}

/** The letters of `text` that a query marks, as [start, end) ranges: a run where it is held whole, else its letters in order. */
export function matchRanges(query: string, text: string): [number, number][] {
  const q = query.toLowerCase().replace(/\s+/g, "");
  const t = text.toLowerCase();
  if (!q || t.length !== text.length) return [];
  const whole = t.indexOf(q);
  if (whole >= 0) return [[whole, whole + q.length]];
  const ranges: [number, number][] = [];
  let from = 0;
  for (const letter of q) {
    const at = t.indexOf(letter, from);
    if (at < 0) return [];
    const last = ranges.at(-1);
    if (last && last[1] === at) last[1] = at + 1;
    else ranges.push([at, at + 1]);
    from = at + 1;
  }
  return ranges;
}

/** A long name cut in the middle, so its ending (the kind of file) still shows. */
export function middleEllipsis(text: string, max: number): string {
  if (text.length <= max || max < 5) return text;
  const dot = text.lastIndexOf(".");
  const tail = Math.min(Math.max(dot > 0 ? text.length - dot + 4 : Math.floor((max - 1) / 2), Math.floor((max - 1) / 2)), max - 4);
  return text.slice(0, max - 1 - tail) + "…" + text.slice(text.length - tail);
}

// The languages both apps' highlight.js registers (mobile/src/ui/highlight.ts; the desktop's common set).
const LANGUAGES: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", json5: "json",
  py: "python", rb: "ruby", go: "go", rs: "rust", swift: "swift", kt: "kotlin", kts: "kotlin", java: "java",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", m: "c", mm: "cpp", cs: "csharp", php: "php",
  css: "css", scss: "scss", sass: "scss", less: "css",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", plist: "xml", xhtml: "xml",
  md: "markdown", markdown: "markdown", mdx: "markdown",
  yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", cfg: "ini", conf: "ini", env: "ini",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash",
  sql: "sql", diff: "diff", patch: "diff",
};
const NAMED: Record<string, string> = { dockerfile: "dockerfile", makefile: "bash", ".bashrc": "bash", ".zshrc": "bash", ".env": "ini", ".gitignore": "bash" };

/** The highlight.js language of a file, from its name, or undefined for plain text and anything else. */
export function codeLanguage(name: string): string | undefined {
  const base = (name.split(/[\\/]/).pop() ?? "").toLowerCase();
  if (NAMED[base]) return NAMED[base];
  const dot = base.lastIndexOf(".");
  return dot > 0 ? LANGUAGES[base.slice(dot + 1)] : undefined;
}

/** A size in short words: "512 B", "64 KB", "3 MB". */
export function shortSize(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return (value >= 10 || Number.isInteger(value) ? Math.round(value) : Math.round(value * 10) / 10) + " " + units[unit];
}

/** The note under a file that is shown only in part, or null when all of it shows (or its size is unknown). */
export function cutNote(shown: number, size: number | null | undefined): string | null {
  if (size === null || size === undefined || !(shown < size)) return null;
  return "Showing the first " + shortSize(shown) + " of " + shortSize(size) + ".";
}
