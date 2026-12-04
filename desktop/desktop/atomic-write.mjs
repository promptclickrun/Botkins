// Durable atomic file writes shared by the parts that keep state and settings on disk.
// The data goes to a unique temp file next to the target, is flushed to the disk, and then
// replaces the target in one rename. On Windows a rename can fail for a moment while an
// antivirus scanner or the search indexer holds the target open, so it is retried briefly.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";

const RETRY_DELAYS_MS = [5, 10, 20, 40, 80];
const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleeper, 0, 0, ms);

/**
 * Writes `data` (a string or bytes) to `file` atomically. `options.rename` replaces
 * fs.renameSync and `options.sleep` replaces the synchronous wait, for tests.
 */
export function writeAtomic(file, data, { rename = fs.renameSync, sleep = sleepSync } = {}) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        rename(temp, file);
        return;
      } catch (error) {
        if (attempt >= RETRY_DELAYS_MS.length || !RETRY_CODES.has(error?.code)) throw error;
        sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* the first error is the one to report */ }
    throw error;
  }
}

// O_NOFOLLOW and O_NONBLOCK are undefined on Windows; there a plain read-only open is used.
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

function readExisting(file) {
  let fd;
  try {
    fd = fs.openSync(file, READ_FLAGS);
    if (!fs.fstatSync(fd).isFile()) return null;
    return fs.readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Writes `data` to `file` atomically unless the file already holds exactly these bytes.
 * Returns true when it wrote, false when the content was unchanged. A symbolic link at `file`
 * is never read through; it counts as changed and is replaced.
 */
export function writeFileAtomicIfChanged(file, data, options) {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const existing = readExisting(file);
  if (existing && existing.equals(bytes)) return false;
  writeAtomic(file, bytes, options);
  return true;
}
