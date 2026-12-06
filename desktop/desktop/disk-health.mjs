// What Botkins knows about files it couldn't write because a disk or a quota was full.
//
// A write that fails (ENOSPC, EDQUOT, EIO) must never take a process down: the stream or file
// that failed is given up, the failure is noted here once per folder, and the person hears of it
// once (runtime.mjs sends one owner notice; `botkins status` and `botkins doctor` show it).
//
// Linux reports a full quota as EDQUOT (errno 122). Node's libuv has no name for it, so it
// arrives as code "UNKNOWN" or "Unknown system error -122" with errno -122.
import { constants, readdirSync, rmSync, statSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";

const { ENOSPC = 28, EDQUOT = 122, EIO = 5 } = constants.os?.errno ?? {};
const FULL = new Set(["ENOSPC", "EDQUOT"]);
/** A problem is current until this long passes with no new failure in its folder. */
export const CURRENT_MS = 60 * 60_000;
/** At most this many folders are tracked; the oldest goes first. */
const MAX_FOLDERS = 32;

/** True when `error` says the disk or the person's quota is full. */
export function isDiskFull(error) {
  if (!error || typeof error !== "object") return false;
  if (FULL.has(error.code)) return true;
  const errno = Math.abs(Number(error.errno));
  if (errno === ENOSPC || errno === EDQUOT) return true;
  return /\b(?:ENOSPC|EDQUOT)\b|system error -(?:28|122)\b|no space left|quota exceeded/i.test(String(error.message ?? ""));
}

/** True for a failed write that is the disk's fault, not the caller's: full, over quota, or an I/O error. */
export function isWriteFailure(error) {
  return isDiskFull(error) || error?.code === "EIO" || Math.abs(Number(error?.errno)) === EIO;
}

/** The kind of failure, in a word the person can look up. */
export function failureCode(error) {
  if (FULL.has(error?.code) || error?.code === "EIO") return error.code;
  const errno = Math.abs(Number(error?.errno));
  if (errno === EDQUOT || /system error -122\b|quota/i.test(String(error?.message ?? ""))) return "EDQUOT";
  if (errno === ENOSPC || /no space left/i.test(String(error?.message ?? ""))) return "ENOSPC";
  if (errno === EIO) return "EIO";
  return typeof error?.code === "string" ? error.code : "UNKNOWN";
}

/** Free and total bytes of the file system `path` is on (its nearest folder that exists), or null. */
export function spaceAt(path) {
  for (let at = path; at; at = dirname(at)) {
    try {
      const s = statfsSync(at);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    } catch {
      if (dirname(at) === at) return null;
    }
  }
  return null;
}

const gb = (bytes) => (bytes / 1024 ** 3).toFixed(bytes < 10 * 1024 ** 3 ? 1 : 0) + " GB";

/** One plain sentence about a problem, for status, doctor and the owner's notice. */
export function describe(problem) {
  const why = problem.code === "EDQUOT" ? "this user's disk quota is full" : problem.code === "EIO" ? "the disk reported an I/O error" : "the disk is full";
  const space = problem.space ? " " + gb(problem.space.free) + " of " + gb(problem.space.total) + " free there." : "";
  return "Botkins couldn't write to " + problem.folder + ": " + why + " (" + problem.code + ")." + space;
}

/** The record of write failures in one process. */
export class DiskHealth {
  constructor({ now = () => Date.now(), space = spaceAt } = {}) {
    this.now = now;
    this.space = space;
    this.byFolder = new Map();
    this.listeners = new Set();
  }
  /**
   * Notes a failed write to `path` (a file or a folder). Answers the problem, or null when the error
   * is not a write failure. Listeners hear once per spell: when a folder fails and no other
   * problem is current, so a full disk is one notice however many folders it fails.
   */
  report(error, path, { from = "" } = {}) {
    if (!isWriteFailure(error) || typeof path !== "string" || !path) return null;
    const folder = /[\\/]$/.test(path) ? path.replace(/[\\/]+$/, "") || path : dirname(path);
    return this.note({ folder, code: failureCode(error), from });
  }
  /** Notes a problem another process found ({ folder, code, from }), as `report` does. */
  note({ folder, code, from = "" }) {
    if (typeof folder !== "string" || !folder || typeof code !== "string") return null;
    const at = this.now();
    const known = this.byFolder.get(folder);
    const fresh = !known || at - known.lastAt > CURRENT_MS;
    const quiet = ![...this.byFolder.values()].some((p) => at - p.lastAt <= CURRENT_MS);
    const problem = { folder, code, firstAt: fresh ? at : known.firstAt, lastAt: at, count: fresh ? 1 : known.count + 1, from: from || known?.from || "", space: this.space(folder) };
    this.byFolder.delete(folder);
    this.byFolder.set(folder, problem);
    if (this.byFolder.size > MAX_FOLDERS) this.byFolder.delete(this.byFolder.keys().next().value);
    if (quiet) for (const listener of this.listeners) {
      try {
        listener({ ...problem });
      } catch {
        // A listener's own trouble is not the write's.
      }
    }
    return problem;
  }
  /** The current problems, newest first, each with the free space measured now. */
  problems() {
    const at = this.now();
    return [...this.byFolder.values()]
      .filter((p) => at - p.lastAt <= CURRENT_MS)
      .sort((a, b) => b.lastAt - a.lastAt)
      .map((p) => ({ ...p, space: this.space(p.folder) ?? p.space, message: describe({ ...p, space: this.space(p.folder) ?? p.space }) }));
  }
  /** Calls `listener(problem)` when a folder starts failing. Answers a function that stops it. */
  onProblem(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** This process's record. */
export const disk = new DiskHealth();

/**
 * Keeps a write stream's disk failure (full, over quota, I/O error) from becoming an 'error' event
 * that ends the process or fails the work around it. The stream becomes a closed sink: the error
 * goes to `onFailure(error)` once and to no other listener, later writes are dropped, and `end()`
 * (or an end already asked for) finishes, so code waiting for 'finish' (Pi's spill files for long
 * tool output) goes on with what it kept in memory. Any other error is passed on as before.
 */
export function guardWriteStream(stream, onFailure = () => {}) {
  if (!stream || typeof stream.emit !== "function" || stream.botkinsGuarded) return stream;
  stream.botkinsGuarded = true;
  const emit = stream.emit;
  const later = (fn) => typeof fn === "function" && process.nextTick(fn);
  const finish = () => process.nextTick(() => emit.call(stream, "finish"));
  // An end() asked for between a failed write and its 'error' event finds the stream destroyed and
  // never finishes; it is remembered, so the failure finishes it.
  const end = stream.end;
  stream.end = function (...args) {
    stream.botkinsEndAsked = true;
    return end.apply(this, args);
  };
  stream.emit = function (event, error, ...rest) {
    if (event !== "error" || !isWriteFailure(error)) return emit.call(this, event, error, ...rest);
    if (stream.botkinsFailed) return true;
    stream.botkinsFailed = error;
    stream.write = (_chunk, encoding, callback) => (later(typeof encoding === "function" ? encoding : callback), true);
    stream.end = (...args) => (later(args.find((a) => typeof a === "function")), finish(), stream);
    if (stream.botkinsEndAsked || stream.writableEnded) finish();
    try {
      onFailure(error);
    } catch {
      // Reporting must not throw from inside an emit.
    }
    return true;
  };
  return stream;
}

/** How long a leftover in a Botkins temporary folder is kept before a sweep removes it. */
export const LEFTOVER_MS = 24 * 60 * 60_000;
/**
 * Removes what is in `dir` and was last changed more than `keepMs` ago: the leftovers of runs ended
 * by a crash or a kill. Entries can be limited to names starting with `prefix`. Never throws.
 */
export function sweepOld(dir, { keepMs = LEFTOVER_MS, prefix = "", now = Date.now() } = {}) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (prefix && !name.startsWith(prefix)) continue;
    try {
      const path = join(dir, name);
      if (now - statSync(path).mtimeMs > keepMs) rmSync(path, { recursive: true, force: true });
    } catch {
      // Gone already, or not ours to remove.
    }
  }
}
