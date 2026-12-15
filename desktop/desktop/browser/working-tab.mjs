import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { cleanEvents, MAX_TEXT } from "../link/input.mjs";
import { Failure } from "../link/tools.mjs";
import { WorkingPage, PairedPage } from "./working-page.mjs";

const paused = () => new Failure("Browser and computer tools are paused for the owner. Wait for Hand back.");
const changed = () => new Failure("The working tab changed. Show browser again.");
const stopped = () => new Failure("This browser viewer has closed.");
const observations = new Set(["browser_snapshot", "computer_observe", "computer_desktop", "screen.capture"]);
const family = name => name.startsWith("computer_") || name.startsWith("screen.") ? "computer" : "browser";

/** Wrap actual reads and writes, not the wait for human approval. Capture epoch BEFORE that wait. */
export function withWorkingTab(ws, name, work, epoch = ws?.workingTab?.epoch) {
  return ws?.workingTab ? ws.workingTab.run(name, work, epoch) : work();
}

// Install on this runtime's instances, never on a prototype. This also covers use outside the
// ordinary tool handlers (secure fill, payments, Node Host and a batch's individual steps).
export function guardWorkingTools(ws, working, router) {
  ws.workingTab = working;
  working.pauseComputer = () => {
    ws.automationMetrics?.recordTakeover("other");
    return ws.computerUse?.pauseAndDrain?.();
  };
  working.resumeComputer = () => ws.computerUse?.resume?.();
  const guard = (object, key, name) => {
    const original = object?.[key]?.bind(object);
    if (original) object[key] = (...args) => working.run(name ?? args[0], () => original(...args));
  };
  guard(router, "call");
  for (const name of ["bindTab", "secureFill", "paymentInspect", "paymentLptFill", "paymentCardFill", "paymentShopCheckout"]) guard(router, name, name);
  for (const name of ["apps", "observe", "desktop", "verifyWritableTarget", "preflightAct", "act", "secureSetValue"]) guard(ws.computerUse, name, "computer_" + name);
  const call = working.engine.call.bind(working.engine);
  working.engine.call = (name, args, context) => working.browserStep("native", name, args, () => call(name, args, context));
}

// One lane per workspace, not per chat: a desktop observation can also see a visible browser.
// An in-flight operation is drained, not raced against an AbortSignal that only stops waiting.
export class WorkingTab {
  constructor(engine) {
    this.engine = engine;
    this.epoch = 0;
    this.queue = [];
    this.context = new AsyncLocalStorage();
    this.fresh = new Set();
    this.paused = false;
    this.inputTail = Promise.resolve();
    this.pending = 0;
    engine.workingTabPinned = () => !!((this.viewer || this.paused) && this.source?.page?.live());
    engine.checkWorkingStep = () => { if (this.paused) throw paused(); };
  }

  browserStep(device, name, args, work) {
    return this.run(name, async check => {
      const browser = device === "native" ? device : device.id;
      const result = await work();
      check();
      if (name !== "browser_tabs" && name !== "browser_list") {
        const id = result?.tabId ?? result?.id ?? args?.tabId;
        if (this.fresh.has("browser") && this.source && (this.source.browser !== browser || this.source.tabId !== id)) throw changed();
        this.target(browser, name === "browser_close_tab" ? null : id, device.name);
      }
      return result;
    });
  }

  target(browser, tabId, label) {
    if (this.paused) return;
    if (!browser || !Number.isSafeInteger(tabId) || tabId < 0) { this.source = null; return; }
    const native = browser === "native";
    if (this.source?.browser === browser && this.source.tabId === tabId && (!native || this.source.page.live())) return;
    const transport = !native && this.pairedTransport?.(browser, tabId);
    const page = native ? new WorkingPage(this.engine, tabId) : transport ? new PairedPage(transport) : null;
    this.source = { browser, tabId, ...(page ? { page } : { label: String(label || "Paired browser").slice(0, 80) }) };
  }

  async run(name, work, epoch = this.epoch) {
    // A closed target has nothing to snapshot. Allow discovery or a new tab, never
    // an action on stale refs. Only a successful observation clears the fence.
    const restart = !this.source && ["browser_list", "browser_tabs", "browser_open"].includes(name);
    const check = () => {
      if (this.paused) throw paused();
      if (epoch !== this.epoch) throw changed();
      if (this.fresh.has(family(name)) && !observations.has(name) && !restart) throw new Failure(`Take a fresh ${family(name) === "browser" ? "browser_snapshot" : "computer_observe"} before continuing.`);
    };
    check();
    // A guarded tool can call another guarded primitive. Never queue it behind itself.
    const parent = this.context.getStore();
    if (parent && parent === this.active) return work(check);
    if (this.queue.length >= 32) throw new Failure("Too many browser actions are waiting.");
    return new Promise((resolve, reject) => {
      this.queue.push({ reject, execute: async () => {
        check();
        const value = await work(check);
        check();
        if (observations.has(name) && value != null && value.ok !== false && !value.error) this.fresh.delete(family(name));
        resolve(value);
      } });
      this.next();
    });
  }

  next() {
    if (this.active || !this.queue.length) return;
    const job = this.active = this.queue.shift();
    this.drain = this.context.run(job, job.execute).catch(job.reject).finally(() => {
      this.active = null;
      this.next();
    });
  }

  // A trusted host can park the current target before displaying an owner-only card. The card
  // receives no transport credentials and can't take control or resume the bot.
  async pause({ browser, tabId } = {}) {
    const source = this.source;
    if (!source || (browser != null && browser !== source.browser) || (tabId != null && tabId !== source.tabId)) throw changed();
    if (!this.paused) {
      this.paused = true;
      this.epoch++;
      this.displayDrain = this.onPause?.();
      this.computerDrain = this.pauseComputer?.();
      for (const job of this.queue.splice(0)) job.reject(paused());
    }
    await Promise.all([this.drain, this.displayDrain, this.computerDrain]);
    if (this.source !== source) throw changed();
    return { kind: source.page ? "native" : "extension", tabId: source.tabId };
  }

  async request(action, token, options = {}) {
    if (!token) throw stopped();
    if (action === "stop") {
      if (this.viewer?.token !== token) return;
      const page = !this.viewer.recovery && this.viewer.source.page;
      this.viewer = null;
      if (page) this.inputTail = this.inputTail.then(() => page.release()).catch(() => {});
      await this.inputTail;
      return;
    }
    if (action === "show") {
      if (this.viewer) throw new Failure("The browser is already open on another viewer.");
      if (!this.source) throw new Failure("No working tab yet. Ask a bot to open a page first.");
      if (options.recovery && !this.paused) throw new Failure("Browser tools are not paused.");
      this.viewer = { token, source: this.source, recovery: options.recovery === true };
    }
    const viewer = this.viewer;
    const check = () => {
      if (!viewer || this.viewer !== viewer || viewer.token !== token) throw stopped();
      if (this.source !== viewer.source) throw changed();
    };
    check();
    const { page, label, tabId } = viewer.source;
    const recoveryStatus = () => ({ kind: "recovery", tabId: 0, phase: this.paused ? "paused" : "watch" });
    if (viewer.recovery) {
      if (action === "show") return recoveryStatus();
      if (action !== "back" || options.recovery !== true || !this.paused) throw stopped();
    }
    const control = () => {
      check();
      if (!viewer.lease || viewer.lease !== options.lease || viewer.transition) throw new Failure("Take control of this tab first.");
    };
    const status = () => ({ kind: page ? "native" : "extension", tabId, ...(!page && { browser: label }),
      phase: viewer.lease ? "control" : this.paused ? "paused" : "watch", ...(viewer.lease && { lease: viewer.lease }) });
    if (action === "show" || action === "frame") {
      try {
        const frame = page && await page.frame(options.after, check);
        check();
        return { ...status(), ...(frame && { frame }) };
      } catch (error) {
        if (action === "show" && this.paused) {
          check();
          viewer.recovery = true;
          return recoveryStatus();
        }
        if (action === "show") await this.request("stop", token);
        throw error;
      }
    }
    if (action === "input") {
      control();
      if (!page) throw new Failure("Use this tab in the paired browser.");
      if (this.pending >= 8) throw new Failure("Too many actions are waiting.");
      const { events } = cleanEvents(options.events);
      if (events.length > 64 || events.reduce((n, e) => n + (e.text?.length ?? 0), 0) > MAX_TEXT) throw new Failure("Send less input at once.");
      this.pending++;
      const run = this.inputTail.then(() => { control(); return page.input(events, control); }).finally(() => this.pending--);
      this.inputTail = run.catch(() => {});
      await run;
      return status();
    }
    if (viewer.transition) throw new Failure("Wait for the handoff to finish.");
    if (action === "take" && !viewer.lease) {
      viewer.transition = true;
      try {
        await this.pause();
        await this.inputTail;
        check();
        page?.check();
        await page?.acquire?.();
        check();
        viewer.lease = randomUUID();
      } finally { viewer.transition = false; }
    } else if (action === "back") {
      if (!viewer.recovery) control();
      if (options.confirmed !== true) throw new Failure("Confirm that private entry is finished first.");
      viewer.transition = true;
      try {
        await Promise.all([this.inputTail, this.drain, this.displayDrain, this.computerDrain]);
        check();
        if (!viewer.recovery) await page?.release();
        check();
        // Losing a connection is not evidence that private fields are gone. An
        // extension must confirm closure; a live target must pass normal handback.
        let closed = viewer.recovery && page instanceof WorkingPage && !page.live();
        if (closed && page.tab && (this.engine.tabsById.get(tabId) === page.tab || this.engine.tabIdByTarget?.has(page.tab.targetId))) throw changed();
        if (!closed) closed = (await page?.handBack())?.closed === true;
        check();
        await this.resumeComputer?.();
        if (this.viewer !== viewer) { this.computerDrain = this.pauseComputer?.(); throw stopped(); }
        if (closed) {
          page.tab?.refMap.clear();
          page.tab?.prevRefKeys.clear();
          this.source = null;
        }
        this.epoch++;
        this.fresh = new Set(["browser", "computer"]);
        this.paused = false;
        viewer.lease = null;
        if (viewer.recovery || closed) {
          this.viewer = null;
          return recoveryStatus();
        }
      } finally { viewer.transition = false; }
    } else throw new Failure("Unknown browser viewer action.");
    return status();
  }
}
