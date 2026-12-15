// Attachment bytes for the external Inbox, kept by content hash in a private folder. The store
// keeps only each attachment's metadata (name, media type, size, sha256); the service checks that
// the bytes are here and match before it accepts a message, and serves them only through the
// event that carries them, so a hash alone never grants access.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "../atomic-write.mjs";
import { InboxError } from "./contract.mjs";

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;

export class InboxBlobs {
  /** @param {string} dir */
  constructor(dir) {
    this.dir = dir;
  }

  /** @param {string} sha256 */
  path(sha256) {
    if (!SHA256.test(sha256)) throw new InboxError("INVALID_INPUT", "Invalid attachment hash.");
    return join(this.dir, sha256);
  }

  /** @param {Uint8Array} bytes @returns {{ sha256: string, sizeBytes: number }} */
  put(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new InboxError("INVALID_INPUT", "Attachment bytes are required.");
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new InboxError("INVALID_INPUT", "An attachment can be up to 25 MiB.");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (!this.has({ sha256, sizeBytes: bytes.byteLength })) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeAtomic(this.path(sha256), bytes);
    }
    return { sha256, sizeBytes: bytes.byteLength };
  }

  /** @param {{ sha256: string, sizeBytes: number }} meta */
  has({ sha256, sizeBytes }) {
    const info = statSync(this.path(sha256), { throwIfNoEntry: false });
    return !!info?.isFile() && info.size === sizeBytes;
  }

  /** The bytes, checked against their hash. @param {string} sha256 */
  read(sha256) {
    let bytes;
    try {
      bytes = readFileSync(this.path(sha256));
    } catch {
      throw new InboxError("NOT_FOUND", "Inbox item not found.");
    }
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new InboxError("NOT_FOUND", "Inbox item not found.");
    return bytes;
  }
}
