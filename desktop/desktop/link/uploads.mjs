// Files a phone sends to the computer, to attach to a message. They are kept per phone:
//   <dir>/uploads/<deviceId>/<id>-<name>
// A small file is one call. A larger one goes in parts with the same id. Files are private to the
// phone that sent them: a message may attach only a file from its own phone's folder (ownFile).
//
// A phone may name a file with its own `uploadId` (an RFC 4122 UUID). Such a file is written to
// "<dest>.partial" and committed with link() then unlink(), so a phone that sends the same file
// again (its answer was lost) gets the same record back instead of a second copy: 409 when the
// bytes differ, 507 when the computer doesn't have enough free space.
import { createReadStream, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, statfsSync } from "node:fs";
import { appendFile, link, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve, sep } from "node:path";
import { b64u, random } from "./crypto.mjs";
import { Failure } from "./tools.mjs";

export const MAX_CALL = 4 * 1024 * 1024;
const MB = 1024 * 1024;
const NAME_MAX = 120;
const PARTIAL = ".partial";
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Kinds a browser or viewer would run or render as a page. They are kept as plain bytes instead.
const ACTIVE_TYPE = /^(text\/html|image\/svg\+xml|application\/xhtml\+xml|(text|application)\/(x-)?(javascript|ecmascript))\b/i;
const ACTIVE_EXTENSION = /\.(html?|xhtml|xht|svgz?|m?js|cjs)$/i;

/** A refusal the phone can tell apart by its status: 409 (a different file had this upload id), 507 (no room). */
export class UploadFailure extends Failure {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** A name that opens as plain bytes: a page, picture or script that could run is given ".bin". */
export function inertName(name, type) {
  const safe = safeName(name);
  if (!ACTIVE_EXTENSION.test(safe) && !(typeof type === "string" && ACTIVE_TYPE.test(type.trim()))) return safe;
  return safeName(safe.slice(0, NAME_MAX - 4) + ".bin");
}

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** A name as a file name on any system: no folders, no control characters, nothing hidden, not too long. */
export function safeName(value) {
  let name = String(value ?? "").normalize("NFC").replace(/\\/g, "/").split("/").pop();
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[<>:"|?*]/g, "_").trim().replace(/^\.+/, "").replace(/[. ]+$/, "");
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name)) name = "_" + name;
  if (name.length > NAME_MAX) {
    const dot = name.lastIndexOf(".");
    const extension = dot > 0 && name.length - dot <= 20 ? name.slice(dot) : "";
    name = Array.from(name.slice(0, NAME_MAX - extension.length)).join("") + extension;
  }
  return name || "file";
}

function decode(data) {
  if (typeof data !== "string") throw new Failure("That file can't be sent.");
  if (data.length > Math.ceil(MAX_CALL / 3) * 4 || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(data)) throw new Failure("Send up to 4 MB at a time.");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_CALL) throw new Failure("Send up to 4 MB at a time.");
  return bytes;
}

const cleanDevice = (id) => {
  if (typeof id !== "string" || !/^[\w-]{1,60}$/.test(id)) throw new Failure("This phone isn't paired.");
  return id;
};

function availableBytes(folder) {
  const { bavail, bsize } = statfsSync(folder);
  return bavail * bsize;
}

export class Uploads {
  /**
   * `file` caps relay and legacy transfers. Direct transfers declare the full size instead.
   * `referenced(paths)` resolves to the subset of `paths` that a chat still names (the desktop app reads
   * workspace.db for it). With it, a file older than `age` goes only when no chat names it, and nothing
   * goes when that check fails. Without it (a host with no chats of its own), old files go by age alone.
   */
  constructor({ dir, limits = {}, now = Date.now, log = () => {}, referenced = null, available = availableBytes }) {
    this.root = join(dir, "uploads");
    this.limits = { file: 25 * MB, reserve: 256 * MB, open: 8, age: 7 * 24 * 60 * 60_000, idle: 10 * 60_000, directIdle: 24 * 60 * 60_000, ...limits };
    this.available = available;
    this.now = now;
    this.log = log;
    this.referenced = typeof referenced === "function" ? referenced : null;
    this.open = new Map(); // "<device>/<id>" → { path, partial?, uploadId?, name, size, totalBytes?, used }
    this.receipts = new Map(); // Last acknowledged continuation per transfer, including the final part.
    this.commits = new Map(); // "<device>/<uploadId>" → the last commit of that file, so commits run one at a time
    this.gone = new Set(); // phones that were removed
    this.claimed = new Set(); // files attached to a message while a collection runs: they are kept
    this.collecting = null;
    this.chain = Promise.resolve();
    this.sweep();
    // Cleaning up goes on while the app runs, not only when it starts.
    this.timer = setInterval(() => {
      try {
        this.sweep();
      } catch (error) {
        log("uploads: " + (error?.message ?? error));
      }
    }, 10 * 60_000);
    this.timer.unref?.();
  }
  dispose() {
    clearInterval(this.timer);
  }
  folder(device) {
    return join(this.root, cleanDevice(device));
  }
  /** A paused direct transfer may outlive a network change. Keep its retry receipt just as long. */
  expire() {
    const idle = entry => entry.totalBytes ? this.limits.directIdle : this.limits.idle;
    for (const [key, receipt] of this.receipts) if (this.now() - receipt.used > idle(receipt)) this.receipts.delete(key);
    for (const [key, entry] of this.open) {
      if (this.now() - entry.used <= idle(entry)) continue;
      this.open.delete(key);
      rmSync(entry.partial ?? entry.path, { force: true });
    }
  }
  /**
   * Removes abandoned uploads and staged ".partial" files left past their 10 minutes, and finished files
   * older than a week that no chat names (see `referenced`). Done when the host starts and every 10 minutes.
   */
  sweep() {
    this.expire();
    let devices = [];
    try {
      devices = readdirSync(this.root);
    } catch {
      return;
    }
    const staged = new Set([...this.open.values()].flatMap((entry) => (entry.partial ? [entry.partial] : [])));
    const old = [];
    for (const device of devices) {
      const folder = join(this.root, device);
      try {
        for (const file of readdirSync(folder)) {
          const path = join(folder, file);
          const age = this.now() - statSync(path).mtimeMs;
          if (file.endsWith(PARTIAL)) {
            if (age > this.limits.idle && !staged.has(path)) rmSync(path, { force: true });
          } else if (age > this.limits.age) {
            // A message names a file by its real path (ownFile), but an older one may hold the path as
            // joined here (a folder behind a symlink, like /var on macOS); either one keeps the file.
            if (this.referenced) old.push([realpathSync(path), path]);
            else rmSync(path, { recursive: true, force: true });
          }
        }
        if (!readdirSync(folder).length) rmdirSync(folder);
      } catch {}
    }
    if (old.length && !this.collecting) {
      this.collecting = this.collect(old)
        .catch((error) => this.log("uploads: kept old files, their chats couldn't be checked (" + (error?.message ?? error) + ")"))
        .finally(() => (this.collecting = null));
    }
  }
  /** Removes the old files in `paths` that no chat names. When the check fails, nothing is removed. */
  async collect(entries) {
    this.claimed.clear();
    const pairs = entries.map((entry) => (Array.isArray(entry) ? entry : [entry, entry]));
    const named = await this.referenced([...new Set(pairs.flat())]);
    if (!(named instanceof Set)) throw new Error("no answer");
    const busy = new Set([...this.open.values()].flatMap((entry) => [entry.path, entry.partial]));
    const paths = pairs.map(([real]) => real);
    let removed = 0;
    for (const [path, joined] of pairs) {
      if (named.has(path) || named.has(joined) || this.claimed.has(path) || busy.has(path) || busy.has(joined)) continue;
      try {
        // Still old: a file sent again since the check began is kept.
        if (this.now() - statSync(path).mtimeMs <= this.limits.age) continue;
        rmSync(path, { recursive: true, force: true });
        removed++;
      } catch {}
    }
    for (const folder of new Set(paths.map((path) => resolve(path, "..")))) {
      try {
        if (!readdirSync(folder).length) rmdirSync(folder);
      } catch {}
    }
    return removed;
  }
  /** Files in a phone's folder: { path, size, mtimeMs }. */
  files(device) {
    const folder = this.folder(device);
    try {
      return readdirSync(folder).flatMap((file) => {
        try {
          const info = statSync(join(folder, file));
          return info.isFile() ? [{ path: join(folder, file), size: info.size, mtimeMs: info.mtimeMs }] : [];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  }
  /** Receives one call: a whole small file, or one part of a larger one. Calls are handled one at a time. */
  put(device, input, via) {
    const run = this.chain.then(() => this.write(device, input, via));
    this.chain = run.catch(() => {});
    return run;
  }
  async write(deviceId, input, via) {
    const device = cleanDevice(deviceId);
    if (!input || typeof input !== "object") throw new Failure("That file can't be sent.");
    this.expire();
    if (input.cancelUploadId !== undefined) {
      if (typeof input.cancelUploadId !== "string" || !UPLOAD_ID.test(input.cancelUploadId) || input.data !== undefined) throw new Failure("Invalid upload cancellation.");
      for (const [key, entry] of this.open) {
        if (key.startsWith(device + "/") && entry.totalBytes && entry.uploadId === input.cancelUploadId.toLowerCase()) {
          this.drop(device, key.slice(device.length + 1), entry);
          break;
        }
      }
      return null;
    }
    const { totalBytes } = input;
    const key = device + "/" + input.id;
    const entryForId = this.open.get(key);
    const prior = this.receipts.get(key);
    const expected = entryForId?.totalBytes ?? prior?.totalBytes;
    if (totalBytes !== undefined || expected !== undefined) {
      if (via !== "http" && via !== "peer") throw new Failure("Files over 25 MB need a direct connection.");
      if (!Number.isSafeInteger(totalBytes) || totalBytes <= this.limits.file ||
        (input.id == null ? !input.uploadId : totalBytes !== expected || input.offset === undefined)) {
        throw new UploadFailure("That part doesn't match the upload. Send the file again.", 409);
      }
    }
    const bytes = decode(input.data);
    if (input.offset !== undefined) {
      const entry = entryForId;
      if (typeof input.id !== "string" || !Number.isSafeInteger(input.offset) || input.offset <= 0 || (!bytes.length && !input.last)) {
        throw new Failure("Invalid file offset.");
      }
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (prior?.offset === input.offset && prior.digest === digest && prior.last === input.last && (input.last || entry?.size === prior.result.size)) {
        return prior.result;
      }
      if (!entry?.uploadId || input.offset !== entry.size) throw new UploadFailure("That part doesn't match the upload. Send the file again.", 409);
      const result = await this.writeStaged(device, input, bytes);
      this.receipts.delete(key);
      this.receipts.set(key, { result, digest, offset: input.offset, last: input.last, totalBytes, used: this.now() });
      if (this.receipts.size > 256) this.receipts.delete(this.receipts.keys().next().value);
      return result;
    }
    if (input.id == null && input.uploadId != null) return this.writeStaged(device, input, bytes);
    if (input.id != null && entryForId?.uploadId) return this.writeStaged(device, input, bytes);
    let entry;
    let id;
    if (input.id == null) {
      // An empty part may end a file, but nothing starts with one.
      if (!bytes.length) throw new Failure("That file is empty.");
      // A phone sends a few files at a time; unfinished ones are counted, so they can't pile up.
      let unfinished = 0;
      for (const key of this.open.keys()) if (key.startsWith(device + "/")) unfinished++;
      if (input.last === false && unfinished >= this.limits.open) throw new Failure("Too many files are being sent at once.");
      id = b64u(random(9));
      const name = inertName(input.name, input.type);
      entry = { path: join(this.folder(device), id + "-" + name), name, size: 0, fresh: true, used: this.now() };
    } else {
      id = typeof input.id === "string" ? input.id : "";
      entry = this.open.get(device + "/" + id);
      if (!entry) throw new Failure("That upload isn't open any more. Send the file again.");
    }
    if (entry.size + bytes.length > this.limits.file) {
      this.drop(device, id, entry);
      throw new Failure("Files up to " + Math.round(this.limits.file / MB) + " MB can be sent.");
    }
    try {
      mkdirSync(this.folder(device), { recursive: true, mode: 0o700 });
      this.checkSpace(device, bytes.length);
      await appendFile(entry.path, bytes, { mode: 0o600, flag: entry.fresh ? "wx" : "a" });
    } catch (error) {
      // A write that failed leaves no half file behind.
      this.drop(device, id, entry);
      throw this.writeFailure(error);
    }
    if (this.gone.has(device)) {
      // The phone was removed while this part was being written: nothing of it stays.
      this.forget(device);
      throw new Failure("This phone isn't paired.");
    }
    entry.size += bytes.length;
    entry.fresh = false;
    entry.used = this.now();
    // A call with no id and no "last: false" is the whole file. A part that has an id ends it with "last: true".
    const finished = input.last === true || (input.id == null && input.last !== false);
    if (finished) this.open.delete(device + "/" + id);
    else this.open.set(device + "/" + id, entry);
    return { id, name: entry.name, path: entry.path, size: entry.size };
  }
  /**
   * A file the phone named with its own uploadId. It is written to "<dest>.partial" and, with its last
   * part, committed by link() and unlink(). The same uploadId sent again returns the file already
   * kept when the bytes match (counted once), and is refused with 409 when they don't.
   */
  async writeStaged(device, input, bytes) {
    let entry;
    let id;
    if (input.id == null) {
      const uploadId = typeof input.uploadId === "string" ? input.uploadId.toLowerCase() : "";
      if (!UPLOAD_ID.test(uploadId)) throw new Failure("That file can't be sent.");
      if (!bytes.length) throw new Failure("That file is empty.");
      // A first part sent again (its answer was lost) starts that file over.
      for (const [key, open] of this.open) if (key.startsWith(device + "/") && open.uploadId === uploadId) {
        if (open.totalBytes !== input.totalBytes) throw new UploadFailure("That file size changed. Send the file again.", 409);
        this.drop(device, key.slice(device.length + 1), open);
      }
      let unfinished = 0;
      for (const key of this.open.keys()) if (key.startsWith(device + "/")) unfinished++;
      if (input.last === false && unfinished >= this.limits.open) throw new Failure("Too many files are being sent at once.");
      id = b64u(random(9));
      const name = inertName(input.name, input.type);
      const path = join(this.folder(device), uploadId + "-" + name);
      entry = { path, partial: path + PARTIAL, uploadId, name, size: 0, totalBytes: input.totalBytes, fresh: true, used: this.now() };
    } else {
      id = String(input.id);
      entry = this.open.get(device + "/" + id);
    }
    const finished = input.last === true || (input.id == null && input.last !== false);
    const size = entry.size + bytes.length;
    if (entry.totalBytes !== undefined) {
      if (size > entry.totalBytes || finished !== (size === entry.totalBytes)) {
        throw new UploadFailure("That part doesn't match the file size. Send the file again.", 409);
      }
    } else if (size > this.limits.file) {
      this.drop(device, id, entry);
      throw new Failure("Files up to " + Math.round(this.limits.file / MB) + " MB can be sent.");
    }
    try {
      mkdirSync(this.folder(device), { recursive: true, mode: 0o700 });
      this.contained(device, entry.partial, true);
      this.checkSpace(device, (entry.totalBytes ?? size) - entry.size);
      await appendFile(entry.partial, bytes, { mode: 0o600, flag: entry.fresh ? "wx" : "a" });
    } catch (error) {
      this.drop(device, id, entry);
      throw this.writeFailure(error);
    }
    if (this.gone.has(device)) {
      this.forget(device);
      throw new Failure("This phone isn't paired.");
    }
    entry.size += bytes.length;
    entry.fresh = false;
    entry.used = this.now();
    if (!finished) {
      this.open.set(device + "/" + id, entry);
      return { id, uploadId: entry.uploadId, name: entry.name, path: entry.path, size: entry.size, acceptsOffset: true };
    }
    this.open.delete(device + "/" + id);
    return this.commit(device, id, entry);
  }
  /** Commits a staged file, one at a time for each uploadId. */
  commit(device, id, entry) {
    const key = device + "/" + entry.uploadId;
    const run = (this.commits.get(key) ?? Promise.resolve()).then(() => this.link(device, id, entry));
    const tail = run.catch(() => {});
    this.commits.set(key, tail);
    tail.then(() => this.commits.get(key) === tail && this.commits.delete(key));
    return run;
  }
  async link(device, id, entry) {
    const record = (size) => ({ id, uploadId: entry.uploadId, name: entry.name, path: entry.path, size });
    try {
      this.contained(device, entry.path, true);
      await link(entry.partial, entry.path);
    } catch (error) {
      if (error?.code !== "EEXIST") {
        rmSync(entry.partial, { force: true });
        throw this.writeFailure(error);
      }
      // Sent before: the same bytes are the same file, different bytes are a different file.
      try {
        const existing = this.contained(device, entry.path, false);
        const [mine, theirs] = await Promise.all([sha256(entry.partial), sha256(entry.path)]);
        if (mine !== theirs) throw new UploadFailure("A different file was already sent with this upload id.", 409);
        return record(existing.size);
      } finally {
        rmSync(entry.partial, { force: true });
      }
    }
    await unlink(entry.partial).catch(() => {});
    const done = this.contained(device, entry.path, false);
    return record(done.size);
  }
  /**
   * Checks that `path` stays inside this phone's folder and isn't a link. `absent` allows a path that
   * doesn't exist yet. Returns the lstat of what is there, or null.
   */
  contained(device, path, absent) {
    const folder = this.folder(device);
    let real;
    try {
      const own = lstatSync(folder);
      if (!own.isDirectory() || own.isSymbolicLink()) throw new Error("not a folder");
      real = realpathSync(folder);
      if (!real.startsWith(realpathSync(this.root) + sep)) throw new Error("outside");
    } catch {
      throw new Failure("That file couldn't be saved on your computer.");
    }
    const full = resolve(path);
    if (!full.startsWith(folder + sep) || full.slice(folder.length + 1).includes(sep)) throw new Failure("That file couldn't be saved on your computer.");
    let info = null;
    try {
      info = lstatSync(path);
    } catch (error) {
      if (error?.code === "ENOENT" && absent) return null;
      throw new Failure("That file couldn't be saved on your computer.");
    }
    if (!info.isFile() || info.isSymbolicLink()) throw new Failure("That file couldn't be saved on your computer.");
    return info;
  }
  /** Check the receiving volume before every append. Never evict a finished file for space. */
  checkSpace(device, remaining) {
    let free;
    try {
      free = this.available(this.folder(device));
    } catch (error) {
      this.log("uploads: couldn't check free space: " + (error?.message ?? error));
      throw new UploadFailure("Couldn't check free space on your computer.", 507);
    }
    if (!Number.isFinite(free) || remaining > free - this.limits.reserve) {
      throw new UploadFailure("Not enough free space on your computer. Free up space and try again.", 507);
    }
  }
  writeFailure(error) {
    if (error instanceof Failure) return error;
    if (error?.code === "ENOSPC" || error?.code === "EDQUOT" || error?.errno === -122) {
      return new UploadFailure("Not enough free space on your computer. Free up space and try again.", 507);
    }
    return new Failure("That file couldn't be saved on your computer.");
  }
  /** Stops a file that went over its limit and removes what was received. */
  drop(device, id, entry) {
    this.open.delete(device + "/" + id);
    this.receipts.delete(device + "/" + id);
    try {
      rmSync(entry.partial ?? entry.path, { force: true });
    } catch {}
  }
  /** A phone was removed: its files go with it. */
  forget(device) {
    // Remembered, so a part still being written when the phone was removed is thrown away too.
    this.gone.add(device);
    for (const key of this.receipts.keys()) if (key.startsWith(device + "/")) this.receipts.delete(key);
    if (this.gone.size > 256) this.gone.delete(this.gone.values().next().value);
    for (const key of [...this.open.keys()]) if (key.startsWith(device + "/")) this.open.delete(key);
    try {
      rmSync(this.folder(device), { recursive: true, force: true });
    } catch {}
  }
  /**
   * The real path of `path` when it is a file inside this phone's own folder, else null. A link or a
   * ".." that leads out of the folder doesn't count.
   */
  ownFile(device, path) {
    try {
      if (typeof path !== "string" || !isAbsolute(path)) return null;
      const root = realpathSync(this.folder(device));
      const real = realpathSync(resolve(path));
      if (!real.startsWith(root + sep) || real.endsWith(PARTIAL) || !statSync(real).isFile()) return null;
      // Attached now, so a collection already under way keeps it.
      this.claimed.add(real);
      return real;
    } catch {
      return null;
    }
  }
}
