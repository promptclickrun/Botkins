import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { cleanEvents, MAX_TEXT } from "../link/input.mjs";
import { Failure } from "../link/tools.mjs";
import { WorkingPage, PairedPage } from "./working-page.mjs";
import { isNativeSelector } from './router.mjs';

const paused = () => new Failure("Browser and computer tools are paused for the owner. Wait for Hand back.");
const checkoutPaused = () => new Failure('This checkout tab is paused for the owner. Use a different tab or wait for Hand back.');
const changed = () => new Failure("The working tab changed. Show browser again.");
const stopped = () => new Failure("This browser viewer has closed.");
const observations = new Set(["browser_snapshot", "computer_observe", "computer_desktop", "screen.capture"]);
// These names resolve to a single tab below the router. Arbitrary scripting,
// restart, computer capture and credential operations can reach beyond a tab.
const routedTools = new Set(['browser_open', 'browser_list', 'browser_tabs', 'browser_navigate', 'browser_close_tab',
  'browser_snapshot', 'browser_screenshot', 'browser_click', 'browser_type', 'browser_select', 'browser_press',
  'browser_scroll', 'browser_wait', 'browser_batch']);
const family = name => name.startsWith("computer_") || name.startsWith("screen.") ? "computer" : "browser";

/** Wrap actual reads and writes, not the wait for human approval. Capture epoch BEFORE that wait. */
export function withWorkingTab(ws, name, work, epoch = ws?.workingTab?.epoch) {
  return ws?.workingTab ? ws.workingTab.run(name, work, epoch) : work();
}

// Only for the browser router and its tool wrapper. The inner browserStep
// checks the resolved device and tab, including implicit per-chat pins.
export function withBrowserRoute(ws, name, work) {
  return ws?.workingTab ? ws.workingTab.run(name, work, undefined, true) : work();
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
    if (original) object[key] = (...args) => working.run(name, () => {
      if (object === router && isNativeSelector(args[0])) working.checkSnapshot(name, key === 'bindTab' ? args[1] : args[1]?.tabId);
      return original(...args);
    });
  };
  const route = router?.call?.bind(router);
  if (route) router.call = (name, ...args) => withBrowserRoute(ws, name, () => route(name, ...args));
  for (const name of ["bindTab", "secureFill", "paymentInspect", "paymentLptFill", "paymentCardFill", "paymentShopCheckout", "paymentProfileFill"]) guard(router, name, name);
  for (const name of ["apps", "observe", "desktop", "verifyWritableTarget", "preflightAct", "act", "secureSetValue"]) guard(ws.computerUse, name, "computer_" + name);
  const call = working.engine.call.bind(working.engine);
  working.engine.call = (name, args, context) => working.browserStep("native", name, args, resolved => call(name, resolved, context));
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
    this.checkoutFresh = new WeakSet();
    this.paused = false;
    this.inputTail = Promise.resolve();
    this.pending = 0;
    engine.workingTabPinned = () => !!((this.viewer || this.paused) && this.source?.page?.live());
    engine.checkoutParked = tabId => this.checkout?.tabId === tabId && this.paused;
    engine.checkWorkingStep = tabId => {
      if (this.paused && !this.checkout) throw paused();
      if (this.paused && (!Number.isSafeInteger(tabId) || engine.checkoutParked(tabId))) throw checkoutPaused();
    };
  }

  checkSnapshot(name, tabId) {
    if (name !== 'browser_snapshot' && this.checkoutFresh.has(this.engine.tabsById?.get(Number(tabId ?? this.engine.activeTabId)))) {
      throw new Failure('Take a fresh browser_snapshot of the checkout tab before continuing.');
    }
  }

  browserStep(device, name, args, work) {
    return this.run(name, async check => {
      const browser = device === "native" ? device : device.id;
      if (browser === 'native' && !['browser_open', 'browser_tabs', 'browser_list'].includes(name)) {
        // Freeze an implicit selection here so an active-tab change cannot
        // redirect the engine between the guard and its async tab lookup.
        if (args?.tabId == null && this.engine.tabsById?.size) {
          const { activeTabId, tabsById } = this.engine;
          args = { ...args, tabId: tabsById.has(activeTabId) ? activeTabId : tabsById.keys().next().value };
        }
        this.engine.checkWorkingStep(args?.tabId);
        this.checkSnapshot(name, args?.tabId);
      }
      const result = await work(args);
      check();
      if (name !== "browser_tabs" && name !== "browser_list") {
        const id = result?.tabId ?? result?.id ?? args?.tabId;
        if (this.fresh.has("browser") && !this.checkoutReturn && this.source && (this.source.browser !== browser || this.source.tabId !== id)) throw changed();
        if (browser === 'native' && name === 'browser_snapshot' && result && result.ok !== false && !result.error &&
            (args?.tabId == null || Number(args.tabId) === id)) {
          this.checkoutFresh.delete(this.engine.tabsById?.get(id));
        }
        this.target(browser, name === "browser_close_tab" ? null : id, device.name);
      }
      return result;
    }, undefined, true);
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

  async run(name, work, epoch, routed = false) {
    const parent = this.context.getStore();
    if (this.checkout?.releasing && !(parent && parent === this.active)) await this.checkout.releasing;
    epoch ??= this.epoch;
    // A closed target has nothing to snapshot. Allow discovery or a new tab, never
    // an action on stale refs. Only a successful observation clears the fence.
    const restart = !this.source && ["browser_list", "browser_tabs", "browser_open"].includes(name);
    const check = () => {
      if (this.paused && !(this.checkout && routed && routedTools.has(name))) throw paused();
      if (epoch !== this.epoch) throw changed();
      if (routed && this.checkoutReturn && routedTools.has(name)) return; // per-tab fence in browserStep
      if (this.fresh.has(family(name)) && !observations.has(name) && !restart) throw new Failure(`Take a fresh ${family(name) === "browser" ? "browser_snapshot" : "computer_observe"} before continuing.`);
    };
    check();
    // A guarded tool can call another guarded primitive. Never queue it behind itself.
    if (parent && parent === this.active) return work(check);
    if (this.queue.length >= 32) throw new Failure("Too many browser actions are waiting.");
    return new Promise((resolve, reject) => {
      this.queue.push({ reject, execute: async () => {
        check();
        const value = await work(check);
        check();
        if (observations.has(name) && value != null && value.ok !== false && !value.error) {
          if (name === 'browser_snapshot') this.checkoutReturn = false;
          this.fresh.delete(family(name));
        }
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
  async pause({ browser, tabId, checkout } = {}) {
    const source = this.source;
    if (!source || (browser != null && browser !== source.browser) || (tabId != null && tabId !== source.tabId)) throw changed();
    if (!this.paused) {
      this.checkout = checkout;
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

  // An offer is not a control lease. A new instruction, panel dismissal or
  // cancel can withdraw only an unclaimed offer. A disconnected owner may
  // still be entering private data and must explicitly hand back.
  async releaseCheckout(id) {
    const offer = this.checkout;
    if (!offer || !id || offer.id !== id || offer.controlled || this.viewer?.lease || this.viewer?.transition) return false;
    if (offer.releasing) return offer.releasing;
    const source = this.source;
    offer.releasing = (async () => {
      await Promise.all([this.drain, this.displayDrain, this.computerDrain, this.inputTail]);
      if (this.checkout !== offer || source !== this.source || !this.paused || source.tabId !== offer.tabId) return false;
      const { page, tabId } = source;
      const closed = !page.live() && !this.engine.tabsById.has(tabId) && !this.engine.tabIdByTarget?.has(page.tab?.targetId);
      if (!closed) await page.handBack();
      await this.resumeComputer?.();
      if (closed) this.source = null;
      else this.checkoutFresh.add(page.tab);
      this.fresh.add('computer');
      this.epoch++;
      this.paused = false;
      this.checkout = null;
      return true;
    })().catch(() => false);
    try { return await offer.releasing; } finally { delete offer.releasing; }
  }

  dismissCheckout(chat, panelId) {
    const offer = this.checkout;
    if (offer && chat.id === offer.chatId && chat.activeFork === offer.forkId && (!panelId || panelId === offer.panelId)) {
      return this.releaseCheckout(offer.id);
    }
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
    if (viewer.transition || this.checkout?.releasing) throw new Failure("Wait for the handoff to finish.");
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
        if (this.checkout) this.checkout.controlled = true;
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
        this.checkoutReturn = Boolean(this.checkout);
        if (this.checkout && !closed) this.checkoutFresh.add(page.tab);
        this.paused = false;
        this.checkout = null;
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
