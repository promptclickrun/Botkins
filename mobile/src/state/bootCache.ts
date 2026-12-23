// The boot cache on disk (Paths.cache/botkins-boot, one file per topology). bootCacheLogic.ts is
// the plain logic. Every function here swallows its own failures: a cache that can't be read or
// written means a slower start, never a failed one.
import { Directory, File, Paths } from "expo-file-system";
import { forgetKeptChats } from "./keptChats";
import { forgetPlanDrafts } from "./planDrafts";
import { type BootCache, fileNameOf, filesNaming, parseBootCache, serializeBootCache } from "./bootCacheLogic";

const folder = () => new Directory(Paths.cache, "botkins-boot");

/** The cache for `topology`, or null when there is none worth showing. */
export function readBootCache(topology: string): BootCache | null {
  try {
    const file = new File(folder(), fileNameOf(topology));
    return file.exists ? parseBootCache(file.textSync(), topology) : null;
  } catch {
    return null;
  }
}

/**
 * Writes a cache, through a temporary file so a cut write never leaves half a file. False when the
 * file could not be written, so the caller tries the same cache again; true also for a cache that
 * can't be made to fit, which the same try would not change.
 */
export async function writeBootCache(cache: BootCache): Promise<boolean> {
  try {
    const text = serializeBootCache(cache);
    const dir = folder();
    const name = fileNameOf(cache.topology);
    if (!text) {
      // Never leave an older cache/checkpoint behind when the fresh state no longer fits.
      if (dir.exists) {
        const stale = new File(dir, name);
        if (stale.exists) stale.delete();
      }
      return true;
    }
    dir.create({ idempotent: true, intermediates: true });
    const temp = new File(dir, name + ".tmp");
    await temp.write(text);
    const target = new File(dir, name);
    if (target.exists) target.delete();
    temp.moveSync(target);
    return true;
  } catch {
    // The next save tries again.
    return false;
  }
}

/** Deletes every cache that names this computer (it was unpaired). */
export function forgetBootCache(serverId: string): void {
  forgetPlanDrafts(serverId);
  forgetKeptChats(serverId);
  try {
    const dir = folder();
    if (!dir.exists) return;
    const names = dir.list().filter((entry): entry is File => entry instanceof File).map((file) => file.name);
    for (const name of filesNaming(serverId, names)) new File(dir, name).delete();
  } catch {
    // Already gone.
  }
}
