// The text patch engine computes a diff even for deletion. A binary backup must never
// be read as UTF-8 for that purpose. Bound both each target and the entire patch.
import { open, stat } from "node:fs/promises";
import { resolve } from "node:path";

const BINARY = "This is a binary file. Patch is for text only. For authorized archive cleanup use a file operation that does not read the contents.";
const LARGE = "This change is too large for a text patch. Split the work or use a bounded file operation.";

export async function patchProblem(input, directory, inspect = true) {
  const text = input?.patchText;
  if (typeof text !== "string") return "Cannot verify this patch's targets.";
  let remaining = 4 * 1024 * 1024 - Buffer.byteLength(text);
  if (remaining < 0) return LARGE;
  let targets = 0;
  for (const [, name] of text.matchAll(/^\*\*\* (?:Update|Delete) File: ([^\r\n]+)/gm)) {
    if (++targets > 256) return LARGE;
    const path = resolve(directory || ".", name.trim());
    if (/\.(?:zip|enc|7z|gz|bz2|xz|zst|tar|rar|dmg|sqlite|sqlite3|db)$/i.test(path)) return BINARY;
    // Do not read a path on behalf of a tool still awaiting user permission.
    if (!inspect) continue;
    try {
      const file = await stat(path);
      if (!file.isFile()) return BINARY;
      remaining -= file.size;
      if (file.size > 2 * 1024 * 1024 || remaining < 0) return LARGE;
      const handle = await open(path, "r");
      try {
        const sample = Buffer.alloc(4096);
        const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
        if (sample.subarray(0, bytesRead).includes(0)) return BINARY;
      } finally { await handle.close(); }
    } catch (error) {
      // Let the engine report missing paths and apply its own path validation.
      if (error.code !== "ENOENT") return "Cannot verify this patch's targets.";
    }
  }
  return null;
}
