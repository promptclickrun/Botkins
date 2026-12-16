// Copies an artifact to a file on this computer, read in parts through `read(offset, length)`
// (an "artifacts.read" on this computer or on a paired one), so a file on another host can be
// opened or saved here.
import { open } from "node:fs/promises";

const PART = 512 * 1024;

/** A file name from another computer, safe as the last part of a path here. */
export function safeFileName(name) {
  const cleaned = String(name ?? "")
    .split(/[\\/]/)
    .pop()
    .replace(/[\0-\x1f<>:"|?*]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 200);
  return cleaned || "artifact";
}

/** Writes the whole artifact to `destination`. Returns the artifact `read` described. */
export async function copyArtifact(read, destination) {
  const first = await read(0, PART);
  const artifact = first.artifact;
  if (artifact?.kind === "folder") throw new Error("A folder can't be copied here. Open a file inside it.");
  const file = await open(destination, "w");
  try {
    let reply = first;
    let offset = 0;
    for (;;) {
      if (reply.offset !== offset || reply.artifact?.size !== artifact.size || reply.artifact?.version !== artifact.version) throw new Error("The file changed. Try again.");
      const bytes = Buffer.from(reply.data ?? "", "base64");
      if (bytes.length) await file.write(bytes);
      offset += bytes.length;
      if (!bytes.length || reply.nextOffset == null) break;
      if (reply.nextOffset !== offset) throw new Error("The file changed. Try again.");
      reply = await read(offset, PART);
    }
    if (Number.isSafeInteger(artifact.size) && offset !== artifact.size) throw new Error("The file changed. Try again.");
  } finally {
    await file.close();
  }
  return artifact;
}
