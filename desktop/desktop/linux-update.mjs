// The app starts a fixed system unit. Only the independently installed root helper can update files.
import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { promisify } from "node:util";
import { basename, dirname, join } from "node:path";
import { AppUpdates, isPreview, latestRelease } from "./updates.mjs";

const exec = promisify(execFile);
const unit = "botkins-update.service";
/** "preview" and "back" are instances of the template unit a newer updater installs (linux-service/README.md). */
const unitFor = (kind) => (kind ? "botkins-update@" + kind + ".service" : unit);

export function isLinuxTarballExecutable(executable, stat = lstatSync, realpath = realpathSync) {
  if (basename(executable) !== "botkins-desktop") return false;
  try {
    const directory = dirname(executable);
    const current = join(dirname(directory), "current");
    return stat(current).isSymbolicLink() &&
      (basename(directory) === "current" || realpath(current) === realpath(directory));
  } catch { return false; }
}

export async function linuxUnitAvailable(run = exec, kind) {
  try {
    const { stdout } = await run("systemctl", ["show", unitFor(kind), "--property=LoadState", "--value"], {timeout:10_000});
    return stdout.trim() === "loaded";
  } catch { return false; }
}

export function installLinuxTarball(run = exec, kind) {
  // systemd owns the job and health check even after it restarts this process.
  return run("systemctl", ["--no-ask-password", "start", unitFor(kind)], {timeout:480_000});
}

export function linuxUpdates({ app, notify, auto, idle, autoPollMs, log, latest = () => latestRelease({token:""}), run = exec, executable = app.getPath("exe"), preview, previews, backup, backupPath }) {
  const linux = app.isPackaged && !process.env.APPIMAGE &&
    ["arm64","x64"].includes(process.arch) && isLinuxTarballExecutable(executable);
  return new AppUpdates({
    current: app.getVersion(), mac: false, linux,
    arch: process.arch, latest, notify, log, linuxUnitAvailable: (kind) => linuxUnitAvailable(run, kind),
    ...(linux && { auto, idle, autoPollMs }),
    preview, previews, backup, backupPath,
    previewUnitMissing: "Previews need the newer updater on this computer. An administrator installs it with the steps in linux-service/README.md.",
    // Installed some other way (an AppImage): a preview is downloaded by hand.
    ...(!linux && { files: (version) => [["Botkins-" + version + (process.arch === "arm64" ? "-arm64" : "") + ".AppImage", "SHA256SUMS"]] }),
    stage: async () => {},
    restart: ({ version, back } = {}) => installLinuxTarball(run, back ? "back" : isPreview(version) ? "preview" : undefined),
  });
}
