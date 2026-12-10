// The SQLite module for the chat cache, and where its database lives: beside the boot cache's files
// (Paths.cache/botkins-boot), in the cache folder, which is not backed up and is the app's alone.
// Loaded the first time the cache is used, not at launch. A build made before expo-sqlite was added
// has no such module: the chat cache is then off, and chats come from the computer as before.
import type { NativeSql } from "./chatCacheDb";

export function nativeChatSql(): NativeSql | null {
  try {
    const sqlite = require("expo-sqlite") as typeof import("expo-sqlite");
    const files = require("expo-file-system") as typeof import("expo-file-system");
    if (typeof sqlite.openDatabaseAsync !== "function") return null;
    return { driver: sqlite, directory: new files.Directory(files.Paths.cache, "botkins-boot").uri };
  } catch {
    return null;
  }
}
