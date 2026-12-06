// The boot cache on disk (Paths.cache/botkins-boot, one file per topology). bootCacheLogic.ts is
// the plain logic. Every function here swallows its own failures: a cache that can't be read or
// written means a slower start, never a failed one.
import { Directory, File, Paths } from "expo-file-system";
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

/** Writes a cache, through a temporary file so a cut write never leaves half a file. */
export async function writeBootCache(cache: BootCache): Promise<void> {
  try {
    const text = serializeBootCache(cache);
    if (!text) return;
    const dir = folder();
    dir.create({ idempotent: true, intermediates: true });
    const name = fileNameOf(cache.topology);
    const temp = new File(dir, name + ".tmp");
    await temp.write(text);
    const target = new File(dir, name);
    if (target.exists) target.delete();
    temp.moveSync(target);
  } catch {
    // The next save tries again.
  }
}

/** Deletes every cache that names this computer (it was unpaired). */
export function forgetBootCache(serverId: string): void {
  try {
    const dir = folder();
    if (!dir.exists) return;
    const names = dir.list().filter((entry): entry is File => entry instanceof File).map((file) => file.name);
    for (const name of filesNaming(serverId, names)) new File(dir, name).delete();
  } catch {
    // Already gone.
  }
}
