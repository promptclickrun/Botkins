// A newer signed release takes this app's place. The host finds the release and says when it is
// installed (rust/crates/bk-care); only the app itself can be replaced, so this gets the download
// ready and hands it to the system's updater, as desktop/desktop/mac-update.mjs does for the
// JavaScript host. electron-updater checks the file's hash, and Squirrel.Mac its signature.
import { RpcError } from "./ipc.mjs";

const RELEASES = "https://github.com/promptclickrun/Botkins/releases/download/v";
/** A stable release, or a preview build (rust/crates/bk-care/src/preview.rs says when one is taken). */
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(-preview\.\d{1,5})?$/;

/**
 * @param options.getDriver  () → Promise of electron-updater's autoUpdater, loaded when it is first needed.
 * @param options.native     Electron's own autoUpdater, which says when the install itself fails.
 * @param options.failed     (error) → hears of a failure after `restart` was answered.
 */
export function createUpdates({ getDriver = async () => (await import("electron-updater")).default.autoUpdater, native, failed = () => {} }) {
  let driver = null;
  let restarting = false;
  const said = (error) => new RpcError(String(error?.message ?? error).slice(0, 2000), typeof error?.code === "string" ? error.code : "UPDATE_FAILED");
  const fail = (error) => {
    if (!restarting) return;
    restarting = false;
    failed(error);
  };
  native?.on("error", fail);

  async function stage(version, back) {
    if (typeof version !== "string" || !VERSION.test(version)) throw new RpcError("That isn't a version.", "INVALID");
    try {
      if (!driver) {
        const loaded = await getDriver();
        loaded.logger = null;
        loaded.autoDownload = false;
        loaded.autoInstallOnAppQuit = false;
        loaded.on("error", fail);
        driver = loaded;
      }
      // A preview is a prerelease to the updater, and only going back from one may take a lower
      // version. Squirrel.Mac checks the signature and the Team ID of either.
      driver.allowPrerelease = version.includes("-preview.");
      driver.allowDowngrade = back;
      // The manifest of the release that the host selected, and no other.
      driver.setFeedURL({ provider: "generic", url: RELEASES + version + "/" });
      const result = await driver.checkForUpdates();
      if (!result?.isUpdateAvailable || result.updateInfo.version !== version) throw Object.assign(new Error("The release changed."), { code: "RELEASE_CHANGED" });
      await driver.downloadUpdate();
    } catch (error) {
      throw said(error);
    }
    return {};
  }

  function restart() {
    if (!driver) throw new RpcError("No update is ready to install.", "NOT_READY");
    restarting = true;
    // Answered first: the app begins to end with this, and the host with it.
    setImmediate(() => {
      try {
        driver.quitAndInstall();
      } catch (error) {
        fail(error);
      }
    });
    return {};
  }

  return {
    update({ op, version, back = false } = {}) {
      if (op === "stage") return stage(version, back === true);
      if (op === "restart") return restart();
      throw new RpcError(`Unknown update operation: ${op}`, "UNKNOWN_METHOD");
    },
  };
}
