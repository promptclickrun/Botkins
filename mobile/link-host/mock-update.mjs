// The demo computer's stand-in for its own updates ("app-update-v1"; docs/link-contract.md), so
// every case can be tried without a real release. BOTKINS_DEV_UPDATE picks the case:
//   current    up to date (the default)
//   available  a newer version, and this copy installs it by itself (with "auto", off)
//   cannot     a newer version this copy can't install (it says to pull a new image)
//   error      checking fails
//   rollback   a newer version that doesn't stay up: the install ends with the old one back
//   off        no capability, as an older computer
//   preview    a preview build is installed with preview builds off, so going back is offered
//   moved      the host changed with the installed version: its data copy failed, and going back is offered
// Installing "restarts" the demo's link through `onRestart` (dev-host.mjs stops it for a few
// seconds), and afterwards `last` says how it went. Nothing is downloaded and nothing restarts.

export const DEMO_VERSION = "0.8.0-demo";
export const DEMO_LATEST = "0.8.1";
export const DEMO_PREVIEW = "0.8.2";
/** The version before the one with the new host. */
export const DEMO_BEFORE = "0.7.9";
const MODES = ["current", "available", "cannot", "error", "rollback", "off", "preview", "moved"];
const CANNOT = "This copy runs in Docker. Pull the new image to update: docker compose pull && docker compose up -d";

export class DemoUpdates {
  /** @param backend  the MockBackend, for its `sleep`. */
  constructor(backend, mode = "current") {
    this.backend = backend;
    this.mode = MODES.includes(mode) ? mode : "current";
    this.current = mode === "preview" ? DEMO_PREVIEW : DEMO_VERSION;
    // A copy that can't install has neither switch, as a Docker image has none.
    this.preview = mode === "cannot" ? undefined : false;
    /** dev-host.mjs: () => Promise, stops the link for a moment and starts it again. */
    this.onRestart = async () => {};
    /** dev-host.mjs: (version) => void, tells the paired phones (link.push.updateAvailable). */
    this.onAvailable = () => {};
    this.auto = this.mode === "available" || this.mode === "rollback" ? false : undefined;
    this.dataCopy = mode === "moved" ? { state: "failed", message: "No copy of your data from Botkins " + DEMO_BEFORE + " was saved, because there is not enough room (it needs 1.9 GB free, and there is 0.7 GB). Botkins tries again each time it starts." } : undefined;
    this.last = undefined;
    this.state = this.found() ?? { status: "idle" };
  }
  get capable() {
    return this.mode !== "off";
  }
  /** What a check finds, or null when there is nothing to find (an error). */
  found() {
    if (this.mode === "error") return null;
    if (this.mode === "preview" && this.current !== DEMO_LATEST) {
      if (this.preview) return { status: "current", latest: this.current, currentIsPreview: true };
      return { status: "current", latest: DEMO_LATEST, currentIsPreview: true, back: { version: DEMO_LATEST, canInstall: true, warning: "Botkins can't promise that " + DEMO_LATEST + " opens everything " + DEMO_PREVIEW + " saved. Your data stays as it is now: the copy made before the preview is not restored." } };
    }
    if (this.mode === "moved" && this.current !== DEMO_BEFORE) return { status: "current", latest: this.current, back: { version: DEMO_BEFORE, canInstall: true } };
    if (this.mode === "current" || this.current === DEMO_LATEST) return { status: "current", latest: this.current };
    if (this.mode === "cannot") return { status: "available", latest: DEMO_LATEST, message: CANNOT };
    return { status: "available", latest: DEMO_LATEST, canInstall: true };
  }
  status() {
    return {
      canInstall: false,
      ...this.state,
      current: this.current,
      ...(this.auto !== undefined && { auto: this.auto }),
      ...(this.preview !== undefined && { preview: this.preview }),
      ...(this.dataCopy && { dataCopy: this.dataCopy }),
      ...(this.last && { last: this.last }),
    };
  }
  dismissCopy() {
    this.dataCopy = undefined;
    return this.status();
  }
  async check() {
    if (["checking", "downloading", "restarting"].includes(this.state.status)) return this.status();
    this.state = { status: "checking" };
    await this.backend.sleep(1200);
    const found = this.found();
    this.state = found ?? { status: "error", message: "GitHub did not say which release is the latest: it could not be reached (ENOTFOUND). Try again later." };
    if (found?.status === "available") this.onAvailable(found.latest);
    return this.status();
  }
  install() {
    if (this.state.status !== "available") throw new Error("There is no update to install. Check for updates first.");
    if (!this.state.canInstall) throw new Error(this.state.message ?? "This copy can't install updates by itself.");
    const from = this.current;
    const to = this.state.latest;
    this.state = { status: "downloading", latest: to };
    void (async () => {
      await this.backend.sleep(1500);
      this.state = { status: "restarting", latest: to };
      this.backend.changed();
      await this.backend.sleep(400);
      await this.onRestart();
      const at = new Date().toISOString();
      if (this.mode === "rollback") {
        this.last = { at, from, to, ok: false, message: "Botkins " + to + " didn't stay up, so " + from + " is back." };
        this.state = { status: "idle" };
      } else {
        this.current = to;
        this.last = { at, from, to, ok: true };
        this.state = { status: "current", latest: to };
      }
      this.backend.changed();
    })();
    return this.status();
  }
  setPreview(on) {
    if (this.preview === undefined) throw new Error("This copy of Botkins doesn't take preview builds.");
    this.preview = on === true;
    this.state = this.found() ?? { status: "idle" };
    return this.status();
  }
  goBack() {
    const to = this.state.back?.version;
    if (!to) throw new Error("There is no earlier release to go back to from here.");
    const from = this.current;
    this.state = { status: "restarting", latest: to };
    void (async () => {
      await this.onRestart();
      this.current = to;
      this.last = { at: new Date().toISOString(), from, to, ok: true };
      this.state = { status: "current", latest: to };
      this.backend.changed();
    })();
    return this.status();
  }
  setAuto(on) {
    if (this.auto === undefined) throw new Error("This computer can't install updates by itself.");
    this.auto = on === true;
    return this.status();
  }
}
