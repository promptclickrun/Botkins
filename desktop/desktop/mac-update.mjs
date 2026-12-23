import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AppUpdates, isPreview, latestRelease } from "./updates.mjs";
import { linuxUpdates } from "./linux-update.mjs";

function macAppBundlePath(execPath) {
  if (!execPath) return null;
  const match = String(execPath).match(/^(.+?\.app)(?:\/|$)/);
  return match ? match[1] : null;
}

function defaultCanWrite(target) {
  try {
    accessSync(target, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Inspects how Botkins.app is running on macOS so update blockers explain the real cause instead
 * of telling a user whose app is already in /Applications to move it to Applications again.
 * Returns null when the bundle looks ready for Squirrel.Mac replacement.
 */
export function diagnoseMacInstall({ execPath = "", isInApplicationsFolder, exists = existsSync, canWrite = defaultCanWrite, home = homedir() } = {}) {
  const path = String(execPath || "");
  const hasApplicationsCopy = () => exists("/Applications/Botkins.app") || (!!home && exists(join(home, "Applications", "Botkins.app")));

  if (/\/AppTranslocation\//i.test(path)) {
    if (hasApplicationsCopy()) {
      return {
        code: "TRANSLOCATED_IN_APPLICATIONS",
        message: "macOS launched Botkins in read-only App Translocation even though Botkins.app is in Applications. Quit Botkins, drag Botkins.app out of Applications and back into Applications in Finder, then reopen it.",
      };
    }
    return {
      code: "TRANSLOCATED",
      message: "macOS launched Botkins in read-only App Translocation. Quit Botkins, drag Botkins.app to Applications in Finder, then reopen it from Applications.",
    };
  }

  if (path.startsWith("/Volumes/")) {
    return {
      code: "DISK_IMAGE",
      message: "Botkins is running from a disk image instead of Applications. Quit Botkins, drag Botkins.app to Applications in Finder, eject the disk image, and reopen Botkins from Applications.",
    };
  }

  if (isInApplicationsFolder === false) {
    return {
      code: "OUTSIDE_APPLICATIONS",
      message: "Move Botkins.app to Applications, open it there, then check for the update again.",
    };
  }

  const bundle = macAppBundlePath(path);
  if (bundle && (!canWrite(bundle) || !canWrite(dirname(bundle)))) {
    return {
      code: "NOT_WRITABLE",
      message: "Your macOS account cannot write to Botkins.app in Applications. Fix its permissions, move it to ~/Applications, or install the signed release manually.",
    };
  }

  return null;
}

// Native error details can contain paths and request headers. Show only the recognized cause.
export function macInstallFailure(error, diagnose) {
  const message = String(error?.message ?? "");
  if (error?.code === "EROFS" || /read.only|translocat/i.test(message)) {
    const found = diagnose?.();
    if (found?.message) return found.message;
    return "macOS blocked Botkins from updating in Applications. Allow Botkins under System Settings > Privacy & Security > App Management, or drag Botkins.app out of Applications and back in using Finder, then reopen it.";
  }
  if (error?.code === "EACCES" || /permission denied|permission to write/i.test(message)) {
    const found = diagnose?.();
    if (found?.message) return found.message;
    return "macOS blocked Botkins from replacing Botkins.app in Applications. Allow Botkins under System Settings > Privacy & Security > App Management, or install the signed release manually.";
  }
  if (/signature|checksum|sha512/i.test(message))
    return "The downloaded update failed verification. Check for the update again to retry.";
  if (error?.code === "RELEASE_CHANGED") return "The release changed. Check for updates again.";
}

// electron-updater checks the artifact hash and hands the ZIP to Squirrel.Mac for
// native signature validation, atomic replacement and relaunch.
export function desktopUpdates({ app, native, notify, auto, idle, autoPollMs, log = () => {}, mac = app.isPackaged && process.platform === "darwin",
  latest = () => latestRelease({ token: "", mac }), getDriver = async () => (await import("electron-updater")).default.autoUpdater, diagnose,
  preview, previews, backup, backupPath, platform = process.platform }) {
  if (app.isPackaged && platform === "linux") {
    return linuxUpdates({
      app,
      notify,
      auto,
      idle,
      autoPollMs,
      log,
      preview,
      previews,
      backup,
      backupPath,
      latest: async () => latestRelease({ token: "" }),
    });
  }
  const probeMac = diagnose ?? (() => {
    if (typeof app.getPath !== "function" && typeof app.isInApplicationsFolder !== "function") return null;
    return diagnoseMacInstall({
      execPath: typeof app.getPath === "function" ? app.getPath("exe") : "",
      isInApplicationsFolder: typeof app.isInApplicationsFolder === "function" ? app.isInApplicationsFolder() : undefined,
    });
  });
  let driver;
  const service = new AppUpdates({
    current: app.getVersion(), mac, arch: process.arch, notify, latest, log,
    // Only an installed copy takes a preview. Windows installs by hand, from the release's page.
    ...(app.isPackaged && { preview, previews, backup, backupPath }),
    ...(platform === "win32" && { files: (version) => [["Botkins-" + version + "-win.zip"]] }),
    ...(mac && {
      auto,
      idle,
      autoPollMs,
      installBlocker: () => probeMac()?.message ?? null,
      installFailure: (error) => {
        const reason = macInstallFailure(error, probeMac);
        if (reason) log("Mac update failed: " + reason);
        return reason;
      },
    }),
    stage: async (version, { back = false } = {}) => {
      if (!driver) {
        driver = await getDriver();
        driver.logger = null;
        driver.autoDownload = false;
        driver.autoInstallOnAppQuit = false;
        driver.on("error", error => service.failedInstall(error));
      }
      // A preview is a prerelease to the updater, and only going back may take a lower version.
      // Squirrel.Mac still checks the signature and Team ID of either.
      driver.allowPrerelease = isPreview(version);
      driver.allowDowngrade = back;
      // Use the manifest of the public release discovery actually selected.
      driver.setFeedURL({ provider: "generic", url: "https://github.com/promptclickrun/Botkins/releases/download/v" + version + "/" });
      const result = await driver.checkForUpdates();
      if (!result?.isUpdateAvailable || result.updateInfo.version !== version) throw Object.assign(new Error("The release changed."), { code: "RELEASE_CHANGED" });
      await driver.downloadUpdate();
    },
    restart: () => driver.quitAndInstall(),
  });
  native.on("error", error => { if (service.state.status === "restarting") service.failedInstall(error); });
  return service;
}
