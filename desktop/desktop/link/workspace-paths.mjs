// A chat's workspace files ("workspace-files-v1"; docs/link-contract.md, "A chat's workspace files"):
// what the link checks and what both computers share. The browser opens at the chat's working folder
// and may go up to the top of the disk, so a path is any whole path the link lets through. The app on
// the computer lists and finds (desktop/workspace-files.mjs); the demo computer does the same with a
// made-up disk (mock-backend.mjs). Both rank a find with `rankFound` here, and the link (methods.mjs)
// cuts each call to its shape with `workspaceFileArgs`.
//
// The ranking is after T3 Code's project file picker (apps/web/src/components/files/
// ProjectFilePicker.logic.ts, MIT): a name or path that holds the query, else its letters in order.

/** The capability the computer's app names. */
export const WORKSPACE_FILES = "workspace-files-v1";
/** The calls, by their wire names. All three are the owner's (team.mjs). */
export const WORKSPACE_FILE_METHODS = ["files.places", "files.list", "files.find"];
/** The most entries one folder lists; `omitted` counts the rest. */
export const MAX_LIST_ENTRIES = 2000;
/** The page an app asks for (`limit`) so a big folder's first rows come back at once; `offset` asks for the next. */
export const LIST_PAGE = 500;
export const DEFAULT_FIND_RESULTS = 50;
export const MAX_FIND_RESULTS = 200;
export const MAX_FIND_QUERY = 200;
/** The most files one find looks at, and how many folders deep its walk goes. */
export const MAX_FIND_SCAN = 50_000;
export const MAX_FIND_DEPTH = 12;
const MAX_PATH = 4096;

/**
 * A folder's path as the link carries it: whole, from the top of a disk ("/…", or "C:\…" on Windows),
 * at most 4,096 characters, with no ".." step, no NUL and no line break. Not a network share ("//…",
 * "\\\\…") and not "~". The computer checks it again (artifact-files.mjs, absoluteFilePath).
 */
export const cleanAbsolute = (value) =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_PATH && !/[\0\r\n]/.test(value) && !/^(?:\\\\|\/\/)/.test(value) && !value.split(/[\\/]/).includes("..") && /^(\/|[A-Za-z]:[\\/])/.test(value);

const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
/** Folders first, then names in natural order ("a2" before "a10"), case aside. */
export const byFolderThenName = (a, b) => (a.kind === b.kind ? 0 : a.kind === "folder" ? -1 : 1) || names.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
/** Where a page that starts after `after` ({ kind, name }) begins in rows sorted by byFolderThenName: the first row past it, whether or not `after` is still there. */
export function firstAfter(rows, after) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (byFolderThenName(rows[mid], after) <= 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

const lastName = (path) => path.slice(path.lastIndexOf("/") + 1);

/** How many letters lie between the query's letters, in order, in `text`; null when they aren't all there. */
function gaps(query, text) {
  let at = -1;
  let gap = 0;
  for (const letter of query) {
    const next = text.indexOf(letter, at + 1);
    if (next < 0) return null;
    if (at >= 0) gap += next - at - 1;
    at = next;
  }
  return gap;
}

/**
 * How well a query names a path, higher is better, or null for no match. Case and spaces aside: the
 * name itself, then a name that starts with it, then a name that holds it, then a path that holds it
 * (a query with "/" in it is matched against the path), then the name's letters in order, then the
 * path's. Shorter wins within each.
 */
export function nameScore(query, path) {
  const q = String(query ?? "").toLowerCase().replace(/\s+/g, "").replace(/^\.\//, "");
  if (!q || typeof path !== "string" || !path) return null;
  const p = path.toLowerCase();
  const name = lastName(p);
  if (!q.includes("/")) {
    if (name === q) return 10_000;
    if (name.startsWith(q)) return 8000 - Math.min(name.length, 999);
    const inName = name.indexOf(q);
    if (inName >= 0) return 6000 - Math.min(inName * 10 + name.length, 1999);
  }
  const inPath = p.indexOf(q);
  if (inPath >= 0) return 4000 - Math.min(p.length, 1999);
  if (!q.includes("/")) {
    const nameGap = gaps(q, name);
    if (nameGap !== null) return 2000 - Math.min(nameGap * 10 + name.length, 999);
  }
  const pathGap = gaps(q, p);
  return pathGap === null ? null : 1000 - Math.min(pathGap + Math.floor(p.length / 10), 999);
}

/**
 * The candidates ({ path, kind }) that match, best first, at most `limit`: { items: [{ name, path, kind }], more }.
 * Ties go to the shorter path, then to the path in order.
 */
export function rankFound(query, candidates, limit = DEFAULT_FIND_RESULTS) {
  const scored = [];
  for (const candidate of candidates) {
    const score = nameScore(query, candidate.path);
    if (score !== null) scored.push({ score, candidate });
  }
  scored.sort((a, b) => b.score - a.score || a.candidate.path.length - b.candidate.path.length || (a.candidate.path < b.candidate.path ? -1 : 1));
  return {
    items: scored.slice(0, limit).map(({ candidate }) => ({ name: lastName(candidate.path), path: candidate.path, kind: candidate.kind })),
    more: scored.length > limit,
  };
}

/** The folders on the way to each path ("a/b/c.ts" gives "a" and "a/b"), each once, so a find names folders too. */
export function foldersOf(paths) {
  const seen = new Set();
  for (const path of paths) {
    for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) seen.add(path.slice(0, at));
  }
  return seen;
}

/**
 * The arguments of one of the calls, cut to their shape, or null for another call. A chat id (it says
 * which computer, and where the browser starts), a whole path (left out: the chat's start), a query of
 * 1 to 200 characters and a limit of 1 to 200. A list may name a page: `after` (the last entry shown,
 * { kind, name }), `offset` (entries to skip, for apps from before `after`) and `limit` (1 to 2,000), and
 * say it is a read ahead of a click (`prefetch`).
 */
export function workspaceFileArgs(method, args) {
  if (!WORKSPACE_FILE_METHODS.includes(method)) return null;
  const chat = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024 && !value.includes("\0");
  if (method === "files.places") {
    if (!chat(args[0])) throw new Error("Choose a chat.");
    return [args[0]];
  }
  const input = args[0] !== null && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : null;
  if (!input || !chat(input.chatId)) throw new Error("Choose a chat.");
  const path = input.path === undefined || input.path === null || input.path === "" ? undefined : input.path;
  if (method === "files.list") {
    if (path !== undefined && !cleanAbsolute(path)) throw new Error("That folder can't be shown.");
    const count = (value, min, max) => value === undefined || (Number.isInteger(value) && value >= min && value <= max);
    if (!count(input.offset, 0, 10_000_000) || !count(input.limit, 1, MAX_LIST_ENTRIES) || (input.prefetch !== undefined && typeof input.prefetch !== "boolean")) throw new Error("That folder can't be shown.");
    const after = input.after;
    if (after !== undefined && !(after && typeof after === "object" && (after.kind === "file" || after.kind === "folder") && typeof after.name === "string" && after.name.length > 0 && after.name.length <= 1024 && !/[\0/\\]/.test(after.name)))
      throw new Error("That folder can't be shown.");
    return [
      {
        chatId: input.chatId,
        ...(path !== undefined && { path }),
        ...(after !== undefined && { after: { kind: after.kind, name: after.name } }),
        ...(input.offset !== undefined && { offset: input.offset }),
        ...(input.limit !== undefined && { limit: input.limit }),
        ...(input.prefetch === true && { prefetch: true }),
      },
    ];
  }
  if (typeof input.query !== "string" || !input.query.trim()) throw new Error("Type something to find.");
  if ((path !== undefined && !cleanAbsolute(path)) || input.query.length > MAX_FIND_QUERY || input.query.includes("\0") || (input.limit !== undefined && !(Number.isInteger(input.limit) && input.limit >= 1 && input.limit <= MAX_FIND_RESULTS)))
    throw new Error("That folder can't be searched.");
  return [{ chatId: input.chatId, ...(path !== undefined && { path }), query: input.query, ...(input.limit !== undefined && { limit: input.limit }) }];
}
