// A viewer never launches, switches or resolves a tab. Pin the exact pipe + target already
// attached by NativeBrowserEngine. Neither a display injector nor a bot screenshot is involved.
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { jpegSize } from "../link/screen.mjs";
import { Failure } from "../link/tools.mjs";

const keys = {
  enter: ["Enter", 13], tab: ["Tab", 9], escape: ["Escape", 27], backspace: ["Backspace", 8],
  delete: ["Delete", 46], space: [" ", 32], left: ["ArrowLeft", 37], up: ["ArrowUp", 38],
  right: ["ArrowRight", 39], down: ["ArrowDown", 40], home: ["Home", 36], end: ["End", 35],
  pageup: ["PageUp", 33], pagedown: ["PageDown", 34],
};
const masks = { alt: 1, ctrl: 2, cmd: 4, super: 4, shift: 8 };

// These live frames belong to the owner, never to the model or file store.
export class PairedPage {
  constructor(send) { this.send = send; this.seq = 0; this.nextFrame = 0; }
  live() { return this.send.available(); }
  check() { if (!this.live()) throw new Failure("The paired browser disconnected. Reconnect it and show the browser again."); }
  async frame(after, check) {
    if (this.capturing) throw new Failure("A browser picture is already on the way.");
    this.capturing = true;
    try {
      if (this.nextFrame > Date.now()) await delay(this.nextFrame - Date.now());
      check();
      this.check();
      const { jpeg, width, height } = await this.send({ action: "frame" });
      check();
      const hash = createHash("sha256").update(jpeg).digest("hex");
      if (hash !== this.hash) { this.hash = hash; this.seq++; }
      this.nextFrame = Date.now() + (after === this.seq ? 550 : 120);
      return { display: "working-tab", seq: this.seq, width, height, ...(this.seq !== after && { jpeg }) };
    } finally { this.capturing = false; }
  }
  async input(events, check) {
    this.check();
    check();
    if (!this.seq) throw new Failure("Wait for the first picture.");
    await this.send({ action: "input", events });
    this.nextFrame = 0;
  }
  async acquire() { await this.send({ action: "input", events: [] }); }
  async release() { if (this.live()) await this.send({ action: "release" }); }
  async handBack() { this.check(); return this.send({ action: "back" }); }
}

export class WorkingPage {
  constructor(engine, tabId) {
    this.engine = engine;
    this.pipe = engine.cdp;
    this.tab = engine.tabsById.get(tabId);
    this.sessionId = this.tab?.sessionId;
    this.seq = 0;
  }

  live() {
    return !!this.sessionId && this.engine.cdp === this.pipe && !this.pipe?.closed &&
      this.engine.tabsById.get(this.tab.id) === this.tab && this.sessionId === this.tab.sessionId;
  }

  check() {
    if (!this.live()) throw new Failure("The working tab closed. Open the browser again.");
    if (this.engine.payments?.busy || this.engine.payments?.locked) throw new Failure("The checkout picture is hidden while payment details are protected.");
    if (this.tab.secretLock?.hasVisibleSecret) throw new Failure("The tab contains a visible private value. Finish entry in the browser first.");
  }

  async send(method, params) {
    this.check();
    try {
      const result = await this.pipe.send(method, params, { sessionId: this.sessionId, timeoutMs: 5000 });
      this.check();
      return result;
    } catch {
      // Protocol errors can include the arguments, including text. Never send them to Link or logs.
      throw new Failure("The working tab didn't respond. Try again.");
    }
  }

  async frame(after, check) {
    if (this.capturing) throw new Failure("A browser picture is already on the way.");
    this.capturing = true;
    try {
      const wait = this.nextFrame - Date.now();
      if (wait > 0) await delay(wait);
      check();
      this.nextFrame = Date.now() + 250;
      const version = this.tab.navigationVersion;
      const metrics = await this.send("Page.getLayoutMetrics", {});
      const { clientWidth: width, clientHeight: height, pageX: x, pageY: y } = metrics.cssVisualViewport;
      if (![width, height, x, y].every(Number.isFinite) || width < 1 || height < 1) throw new Failure("The browser has no picture yet.");
      const scale = Math.min(1, 1280 / width, 1280 / height);
      check();
      const { data } = await this.send("Page.captureScreenshot", {
        format: "jpeg", quality: 65, captureBeyondViewport: false, fromSurface: true,
        clip: { x, y, width, height, scale },
      });
      check();
      if (!data || data.length > 1024 * 1024 || !data.startsWith("/9")) throw new Failure("Couldn't use the browser picture.");
      const bytes = Buffer.from(data, "base64");
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (hash !== this.hash) { this.hash = hash; this.seq++; }
      else if (after === this.seq) this.nextFrame = Date.now() + 600;
      this.viewport = { width, height, version };
      return { display: "working-tab", seq: this.seq, ...(jpegSize(bytes) ?? { width, height }), ...(this.seq !== after && { jpeg: data }) };
    } finally {
      this.capturing = false;
    }
  }

  async release() {
    if (!this.held || !this.live()) return;
    const held = this.held;
    this.held = null;
    await this.send("Input.dispatchMouseEvent", { ...held, type: "mouseReleased", buttons: 0 });
  }

  async input(events, check) {
    const box = this.viewport;
    for (const e of events) {
      check();
      if (!box || this.tab.navigationVersion !== box.version) throw new Failure("The page changed. Wait for the new picture.");
      if (e.type === "text") {
        await this.send("Input.insertText", { text: e.text });
      } else if (e.type === "key") {
        const [key, windowsVirtualKeyCode] = keys[e.key] ?? [e.key, e.key.toUpperCase().charCodeAt(0)];
        const modifiers = (e.modifiers ?? []).reduce((v, m) => v | masks[m], 0);
        const params = { key, windowsVirtualKeyCode, modifiers };
        const text = modifiers & 7 ? undefined : key === "Enter" ? "\r" : key.length === 1 ? key : undefined;
        await this.send("Input.dispatchKeyEvent", { ...params, type: "keyDown", text });
        await this.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
      } else {
        const point = { x: Math.min(box.width - 1, e.x * box.width), y: Math.min(box.height - 1, e.y * box.height) };
        const mouse = params => this.send("Input.dispatchMouseEvent", { ...point, ...params });
        if (e.type === "scroll") await mouse({ type: "mouseWheel", deltaX: e.dx, deltaY: e.dy });
        else if (e.type === "move") {
          if (this.held) Object.assign(this.held, point);
          await mouse({ type: "mouseMoved", button: this.held?.button ?? "none", buttons: this.held ? 1 : 0 });
        } else if (e.type === "up") {
          if (this.held) Object.assign(this.held, point);
          await this.release();
        } else {
          await this.release();
          const right = e.type === "rightClick";
          check();
          this.held = { ...point, button: right ? "right" : "left", clickCount: e.type === "doubleClick" ? 2 : 1 };
          await mouse({ ...this.held, type: "mousePressed", buttons: right ? 2 : 1 });
          if (e.type !== "down") await this.release();
        }
      }
    }
    this.nextFrame = Math.min(this.nextFrame, Date.now() + 250);
  }

  async handBack() {
    this.check();
    // Check in the engine's isolated world. Only a boolean leaves the page, never a field value.
    const { executionContextId } = await this.engine._getIsolatedWorld(this.tab);
    const result = await this.send("Runtime.evaluate", {
      contextId: executionContextId, returnByValue: true,
      expression: `!Array.from(document.querySelectorAll('input[type="password"],input[autocomplete*="cc-"],input[autocomplete*="one-time-code"],input[autocomplete*="password"]')).some(field => field.value)`,
    });
    if (result?.result?.value !== true) throw new Failure("Finish or clear private fields before handing back.");
    this.tab.refMap.clear();
    this.tab.prevRefKeys.clear();
  }
}
