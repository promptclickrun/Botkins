// Per-session turn-timing hooks for the Botkins harness. Every model request Botkins
// makes passes through the gateway under /botkins/b/<bridge>/..., so the gateway reports the moment
// a request goes upstream ("request") and the moment upstream response headers arrive ("response")
// back to the owning BotkinsSession, which forwards the first of each per turn as `turn.timing`.

/** Each live Botkins session's timing callback, by its bridge name: (phase, at) => void. */
export class BotkinsTimings {
  constructor() {
    this.byBridge = new Map();
    this.retentionByBridge = new Map();
  }
  set(bridge, hook) {
    this.byBridge.set(bridge, hook);
  }
  delete(bridge, hook) {
    if (!hook || this.byBridge.get(bridge) === hook) this.byBridge.delete(bridge);
  }
  get(bridge) {
    return this.byBridge.get(bridge);
  }
  setRetention(bridge, retention) {
    if (bridge) this.retentionByBridge.set(bridge, retention);
  }
  getRetention(bridge) {
    return this.retentionByBridge.get(bridge);
  }
  deleteRetention(bridge) {
    this.retentionByBridge.delete(bridge);
  }
  clear() {
    this.byBridge.clear();
    this.retentionByBridge.clear();
  }
}

/** The registry the app's Botkins harness and gateway share. */
export const botkinsTimings = new BotkinsTimings();
