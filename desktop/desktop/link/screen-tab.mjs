// A separate source within Screen. A missing browser must never fall through to pick(),
// video, the last computer-use picture, or an OS input injector.
import { randomUUID } from "node:crypto";
import { Failure } from "./tools.mjs";

export class ScreenTab {
  constructor(screen, source) {
    this.screen = screen;
    this.source = source;
    this.local = { deviceId: "local-window" }; // identity, never selected by a Link argument
    if (source) source.onChatResume = (controller, active) => {
      if (!controller || this.privateViewer !== controller) return;
      this.privateTo = this.privateViewer = null;
      const viewer = this.viewer;
      if (!viewer || viewer.id !== active) return;
      this.viewer = null;
      clearTimeout(viewer.timer);
      if (viewer.watching) screen.stop(viewer.session.deviceId);
    };
    if (source) source.onPause = () => {
      screen.readers.clear();
      screen.video.closeAll();
      screen.cancelInput();
      screen.cuaFrame = screen.botActivity = null;
      return screen.queue;
    };
  }

  checkDisplay() {
    if (this.source?.paused) throw new Failure("Screen sharing is paused for private browser entry.");
  }

  drop(deviceId) {
    const viewer = this.viewer;
    if (!viewer || (deviceId && viewer.session.deviceId !== deviceId)) return;
    this.viewer = null;
    clearTimeout(viewer.timer);
    void this.source.request("stop", viewer.id).catch(() => {});
  }

  closeSession(session) {
    if (this.viewer?.session === session) this.drop();
  }

  async call(session, action, options = {}, gone) {
    if (!this.source) throw new Failure("Update Botkins on this computer to show the browser.");
    const local = session === this.local;
    const deviceId = session.deviceId;
    const recovery = action === "show" ? options?.recovery === true || (this.source.paused && this.screen.mode() !== "control") : this.viewer?.recovery;
    const control = ["take", "back", "input"].includes(action);
    const connection = this.screen.connection(gone);
    const allowed = () => {
      if (!local && (!deviceId || !this.screen.paired(deviceId))) throw new Failure("This device isn't paired.");
      if (!recovery) this.screen.need(control ? "control" : "view");
      else if (!["show", "stop", "back"].includes(action)) throw new Failure("This viewer can only resume paused tools.");
      if (connection?.closed) throw new Failure("Screen viewing stopped.");
    };
    allowed();
    if (action === "show") {
      if (this.viewer || this.taking) throw new Failure("Close the browser viewer on the other device first.");
      if (this.source.paused && this.privateTo && this.privateTo !== deviceId && !local) throw new Failure("Finish private entry on the device that took control.");
      if (recovery && !this.source.paused) throw new Failure("Browser tools are not paused.");
      this.viewer = { session, id: randomUUID(), recovery, watching: !local && !recovery };
    }
    const viewer = this.viewer;
    if (!viewer || viewer.session !== session || (action !== "show" && options?.id !== viewer.id)) throw new Failure("This browser viewer has closed.");
    if (action === "back" && recovery && (options.recovery !== true || options.confirmed !== true)) throw new Failure("Confirm that private entry is finished first.");
    if (action === 'take' && this.taking) throw new Failure('Wait for the handoff to finish.');
    if (action === "stop") {
      this.drop();
      if (viewer.watching) this.screen.stop(deviceId);
      return;
    }
    const watch = ms => {
      if (viewer.recovery) ms = 55_000;
      if (viewer.watching) this.screen.watch(deviceId, ms);
      else {
        clearTimeout(viewer.timer);
        viewer.timer = setTimeout(() => this.drop(deviceId), ms);
        viewer.timer.unref?.();
      }
    };
    watch(Math.max(this.screen.idleMs, 10_000));
    // Revoke the viewer while the private-field check is outstanding, not after
    // it has resumed the workspace. A completed HTTP request may also close.
    let pendingBack = action === "back";
    if (pendingBack) gone?.then(() => {
      if (pendingBack && this.viewer === viewer) this.drop();
    });
    try {
      // Bind private entry to the verified viewer, not a caller-supplied id.
      const input = action === 'take' ? { ...options, controllerDevice: deviceId } : options;
      // A disconnect can drop the viewer before the workspace confirms the
      // lease. Block a new viewer until we know whether control was granted.
      if (action === 'take') this.taking = viewer;
      const result = await this.source.request(action, viewer.id, recovery ? { recovery: true, confirmed: action === "back" } : input);
      if (action === 'take') {
        this.privateTo = deviceId;
        this.privateViewer = viewer.id;
      }
      if (action === 'back') this.privateTo = this.privateViewer = null;
      allowed();
      if (this.viewer !== viewer) throw new Failure("Screen viewing stopped.");
      if (recovery || result?.kind === "recovery") {
        if (result?.kind !== "recovery") throw new Failure("Update Botkins on this computer to resume paused tools.");
        viewer.recovery = true;
        if (action === "back") {
          this.drop();
          if (viewer.watching) this.screen.stop(deviceId);
        } else watch();
        return { id: viewer.id, kind: "recovery", phase: action === "back" ? "watch" : "paused", tabId: 0, canControl: false };
      }
      watch(this.screen.idleMs);
      return { ...result, id: viewer.id, canControl: this.screen.mode() === "control" };
    } catch (error) {
      if (this.viewer === viewer && (action === "show" || connection?.closed)) {
        this.drop();
        if (viewer.watching) this.screen.stop(deviceId);
      }
      // Never pass an input, protocol error or browser URL through the host logger.
      throw error instanceof Failure ? error : new Failure("Couldn't reach the working tab.");
    } finally {
      pendingBack = false;
      if (action === 'take' && this.taking === viewer) this.taking = null;
    }
  }
}
