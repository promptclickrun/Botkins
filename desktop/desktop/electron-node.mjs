// Resolves the Node-capable executable for ELECTRON_RUN_AS_NODE=1 child scripts.
//
// On macOS, spawning the main `.app/Contents/MacOS/<App>` executable with ELECTRON_RUN_AS_NODE=1
// causes LaunchServices to register the child as a foreground app with no icon flavor, producing
// generic "exec" tiles in the Dock (and leaving them in Recent Applications after exit).
// Electron's companion Helper bundle (`Contents/Frameworks/<App> Helper.app`) declares
// `LSUIElement = true` in Info.plist, carries the same signature and entitlements, supports
// ELECTRON_RUN_AS_NODE=1, and never creates a Dock icon.
import { existsSync } from "node:fs";
import { posix } from "node:path";

/**
 * Returns the executable path to spawn with `ELECTRON_RUN_AS_NODE=1`.
 * On macOS inside an Electron `.app` bundle, resolves the companion Helper binary when present
 * on disk; on all other platforms, standalone Node, or when no Helper exists, returns `execPath`.
 */
export function electronNodeExecutable({
  execPath = process.execPath,
  platform = process.platform,
  electron = Boolean(process.versions.electron),
  exists = existsSync,
} = {}) {
  if (platform !== "darwin" || !electron || typeof execPath !== "string" || !execPath) return execPath;
  const macOsDir = posix.dirname(execPath);
  if (posix.basename(macOsDir) !== "MacOS") return execPath;
  const contentsDir = posix.dirname(macOsDir);
  if (posix.basename(contentsDir) !== "Contents") return execPath;
  const appDir = posix.dirname(contentsDir);
  if (!appDir.endsWith(".app") || appDir.includes("/Contents/Frameworks/")) return execPath;
  const exeName = posix.basename(execPath);
  if (!exeName || exeName.includes(" Helper")) return execPath;

  const frameworksDir = posix.join(contentsDir, "Frameworks");
  const names = [`${exeName} Helper`, `${exeName} Helper (Plugin)`];
  if (exeName !== "Electron") names.push("Electron Helper");
  for (const name of names) {
    const candidate = posix.join(frameworksDir, `${name}.app`, "Contents", "MacOS", name);
    if (exists(candidate)) return candidate;
  }
  return execPath;
}
