// Ephemeral cache directory for picked memory-import ZIP copies on the phone.
// Isolated from other app caches so startup sweeps remove abandoned temp copies after a crash.
import { Directory, File, Paths } from "expo-file-system";

const IMPORT_CACHE_DIR = "botkins-memory-import";

const cacheDir = () => new Directory(Paths.cache, IMPORT_CACHE_DIR);

/** Move or copy a picker ZIP into `Paths.cache/botkins-memory-import/<uploadId>.zip` and remove the picker copy. */
export function stagePickedZipInImportCache(pickedUri: string, uploadId: string): File {
  const dir = cacheDir();
  dir.create({ idempotent: true, intermediates: true });
  const target = new File(dir, `${uploadId}.zip`);
  if (target.exists) {
    try {
      target.delete();
    } catch {}
  }
  const source = new File(pickedUri);
  try {
    source.moveSync(target);
    return target;
  } catch {
    source.copy(target);
    try {
      source.delete();
    } catch {}
    return target;
  }
}

/** Delete any abandoned ZIP copies left in `Paths.cache/botkins-memory-import/` on app startup. */
export function sweepAbandonedMemoryImportCache(): void {
  try {
    const dir = cacheDir();
    if (!dir.exists) return;
    for (const entry of dir.list()) {
      if (entry instanceof File) {
        try {
          entry.delete();
        } catch {}
      }
    }
  } catch {
    // Best-effort startup cleanup.
  }
}
