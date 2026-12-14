// A separate source within Screen. A missing browser must never fall through to pick(),
// video, the last computer-use picture, or an OS input injector.
import { randomUUID } from "node:crypto";
import { Failure } from "./tools.mjs";

export class ScreenTab {
  constructor(screen, source) {
    this.screen = screen;
    this.source = source;
    this.local = { deviceId: "local-window" }; // identity, never selected by a Link argument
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
    const control = ["take", "back", "input"].includes(action);
    const connection = this.screen.connection(gone);
    const allowed = () => {
      if (!local && (!deviceId || !this.screen.paired(deviceId))) throw new Failure("This device isn't paired.");
      this.screen.need(control ? "control" : "view");
      if (connection?.closed) throw new Failure("Screen viewing stopped.");
    };
    allowed();
    if (action === "show") {
      if (this.viewer) throw new Failure("Close the browser viewer on the other device first.");
      if (this.source.paused && this.privateTo && this.privateTo !== deviceId && !local) throw new Failure("Finish private entry on the device that took control.");
      this.viewer = { session, id: randomUUID() };
    }
    const viewer = this.viewer;
    if (!viewer || viewer.session !== session || (action !== "show" && options?.id !== viewer.id)) throw new Failure("This browser viewer has closed.");
    if (action === "stop") {
      this.drop();
      if (!local) this.screen.stop(deviceId);
      return;
    }
    const watch = ms => {
      if (!local) this.screen.watch(deviceId, ms);
      else {
        clearTimeout(viewer.timer);
        viewer.timer = setTimeout(() => this.drop(deviceId), ms);
        viewer.timer.unref?.();
      }
    };
    watch(Math.max(this.screen.idleMs, 10_000));
    try {
      if (action === "take") this.privateTo = deviceId;
      const result = await this.source.request(action, viewer.id, options);
      allowed();
      if (this.viewer !== viewer) throw new Failure("Screen viewing stopped.");
      if (action === "back") this.privateTo = null;
      watch(this.screen.idleMs);
      return { ...result, id: viewer.id, canControl: this.screen.mode() === "control" };
    } catch (error) {
      if (this.viewer === viewer && (action === "show" || connection?.closed)) {
        this.drop();
        if (!local) this.screen.stop(deviceId);
      }
      // Never pass an input, protocol error or browser URL through the host logger.
      throw error instanceof Failure ? error : new Failure("Couldn't reach the working tab.");
    }
  }
}
