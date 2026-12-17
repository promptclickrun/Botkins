import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { Directory, File, Paths } from "expo-file-system";
import { fileNameOf } from "./bootCacheLogic";

const folder = (serverId: string) => new Directory(Paths.cache, "botkins-plan-drafts", fileNameOf(serverId));

// Unsent text lives in this phone's cache, never in Link state or a shared surface.
export function planDraft(serverId: string, scope: string, surfaceId: string, revision: number | string, kind: "feedback" | "edit") {
  let stored: File | undefined;
  const resolve = () => stored ??= new File(folder(serverId), bytesToHex(sha256(utf8ToBytes(JSON.stringify([scope, surfaceId, revision, kind])))) + ".txt");
  return {
    read() {
      const file = resolve();
      return file.exists ? file.textSync() : undefined;
    },
    write(text: string | undefined) {
      const file = resolve();
      if (text === undefined) {
        if (file.exists) file.delete();
        return;
      }
      const dir = file.parentDirectory;
      dir.create({ intermediates: true, idempotent: true });
      const next = new File(dir, file.name + ".tmp");
      next.writeSync(text);
      next.moveSync(file, { overwrite: true });
    },
  };
}

export function forgetPlanDrafts(serverId: string) {
  try {
    const dir = folder(serverId);
    if (dir.exists) dir.delete();
  } catch (error) {
    console.warn("Could not clear local plan drafts", error);
  }
}
