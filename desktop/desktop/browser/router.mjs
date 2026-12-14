// Unified browser router sitting behind BrowserExtensionTools (`family: "browser"`).
//
// Aggregates:
// 1. Paired Botkins Chromium extensions (`kind: "extension"`), preferred by default when active.
// 2. Built-in isolated Chromium engine (`kind: "native"`, id: "native") when `settings.nativeBrowser`
//    is switched on by the host owner.
//
// Security boundaries:
// - Protected fills have host-only entry points. Never expose them through `call()`.
// - Unattended runs (routines, tasks, workflows, helpers, subagents, panel refreshes) cannot use
//   the native engine, nor can they call `browser_eval` or `browser_cdp`.
// - Member/shared turns are denied at both tool listing and call execution.
import { BROWSER_TOOLS } from "../link/browser.mjs";
import { createHash } from "node:crypto";
import { prepareBatch, stopped, validateCondition } from "./execution.mjs";

const online = d => d && d.connected !== false && d.enabled !== false && d.kind !== "native";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
const tabOf = result => result?.tabId ?? result?.id;

// Keep only fingerprints in memory, never a second copy of page content or field values.
function snapshotDelta(snap, pin, enabled) {
  if (!Array.isArray(snap?.elements) || typeof snap.text !== "string") return snap;
  const lines = snap.text.split("\n");
  const prev = pin.last;
  const hashes = new Map(snap.elements.map(({ ref, isNew, ...el }) => [ref, digest(el)]));
  pin.last = { hashes, text: digest(snap.text), lines: lines.slice(0, 500).map(digest), url: digest(snap.url || "") };
  if (!enabled || !prev || prev.url !== pin.last.url) return snap;
  const elements = snap.elements.filter(e => hashes.get(e.ref) !== prev.hashes.get(e.ref));
  const removedRefs = [...prev.hashes.keys()].filter(r => !hashes.has(r));
  const textChanged = pin.last.text !== prev.text;
  const changed = textChanged ? lines.filter((v, i) => digest(v) !== prev.lines[i]).join("\n") : "";
  const { interactiveTree, ...rest } = snap;
  return { ...rest, delta: true, textChanged, removedRefs, elements, text: changed.slice(0, 2500), truncated: snap.truncated || changed.length > 2500 };
}

const NATIVE_ALIASES = new Set(["native", "built-in", "builtin", "built-in chromium", "chromium", "local"]);
const UNATTENDED_BLOCKED_TOOLS = new Set(["browser_eval", "browser_cdp"]);

export function isNativeSelector(selector) {
  if (!selector || typeof selector !== "string") return false;
  return NATIVE_ALIASES.has(selector.trim().toLowerCase());
}

export class BrowserRouter {
  /**
   * @param options.extension       () => { tools(), call(), devices(), secureFill() } | null
   * @param options.nativeEngine    NativeBrowserEngine | null
   * @param options.nativeEnabled   () => boolean
   */
  constructor({ extension = () => null, nativeEngine = null, nativeEnabled = () => false } = {}) {
    this.extension = typeof extension === "function" ? extension : () => extension;
    this.nativeEngine = nativeEngine;
    this.pins = new Map();
    this.nativeEnabled = typeof nativeEnabled === "function" ? nativeEnabled : () => Boolean(nativeEnabled);
  }

  _extensionBridge() {
    try {
      return this.extension() ?? null;
    } catch {
      return null;
    }
  }

  _hasEnabledExtension() {
    const ext = this._extensionBridge();
    if (!ext) return false;
    if (typeof ext.devices === "function") {
      return (ext.devices() || []).some(online);
    }
    return typeof ext.tools === "function" && (ext.tools() || []).length > 0;
  }

  _isNativeOn() {
    return Boolean(this.nativeEngine && this.nativeEnabled());
  }

  /**
   * Lists connected browsers available for `page_fill` / `secureFill`: paired extensions first,
   * followed by built-in Chromium (`native`) in interactive owner turns when enabled.
   */
  devices({ unattended = false, member = false } = {}) {
    const ext = this._extensionBridge();
    const list = ext && typeof ext.devices === "function"
      ? (ext.devices() || []).filter(online)
      : [];
    if (!unattended && !member && this._isNativeOn()) {
      const st = this.nativeEngine.status({ enabled: true });
      list.push({
        id: "native",
        name: st.name || "Built-in Chromium",
        kind: "native",
        batchV1: true,
        connected: Boolean(st.available),
        enabled: true,
        running: Boolean(st.running),
        tabs: st.tabs ?? 0,
        visible: Boolean(st.visible),
        persistent: Boolean(st.persistent),
        displayMode: st.displayMode,
        supportsCredentialFill: true,
      });
    }
    return list;
  }

  /** Binds `(tabId, liveOrigin, docToken)` on the built-in browser before credential fill. */
  bindTab(deviceId, tabId, expectedOrigin, options = {}) {
    if (!isNativeSelector(deviceId)) return Promise.resolve(null);
    if (options?.member) {
      return Promise.reject(new Error("Browser tools are restricted to the host owner."));
    }
    if (options?.unattended) {
      return Promise.reject(new Error("The built-in browser is only available in interactive owner chats."));
    }
    if (!this._isNativeOn() || typeof this.nativeEngine?.bindTab !== "function") {
      return Promise.reject(new Error('The built-in browser is turned off. Enable "Built-in browser on this computer" in Settings first.'));
    }
    return this.nativeEngine.bindTab(tabId, expectedOrigin, options);
  }

  /** Dedicated vault fill path — supports paired extensions and built-in Chromium (`native`). */
  secureFill(deviceId, payload, options = {}) {
    if (isNativeSelector(deviceId)) {
      if (options?.member) {
        return Promise.reject(new Error("Browser tools are restricted to the host owner."));
      }
      if (options?.unattended) {
        return Promise.reject(new Error("The built-in browser is only available in interactive owner chats."));
      }
      if (!this._isNativeOn() || typeof this.nativeEngine?.secureFill !== "function") {
        return Promise.reject(new Error('The built-in browser is turned off. Enable "Built-in browser on this computer" in Settings first.'));
      }
      return this.nativeEngine.secureFill(payload, options);
    }
    const ext = this._extensionBridge();
    if (!ext || typeof ext.secureFill !== "function") {
      return Promise.reject(new Error("No connected Botkins Chromium extension is available for credential fill."));
    }
    return ext.secureFill(deviceId, payload, options);
  }

  async _nativePayment(method, payload, options) {
    if (options?.member) throw new Error("Browser tools are restricted to the host owner.");
    if (options?.unattended) throw new Error("The built-in browser is only available in interactive owner chats.");
    if (!this._isNativeOn()) throw new Error("The built-in browser is turned off.");
    if (typeof this.nativeEngine[method] !== "function") {
      throw new Error("Update the built-in browser or use a paired Chromium extension for checkout.");
    }
    return this.nativeEngine[method](payload, options);
  }

  paymentInspect(deviceId, payload, options) {
    if (deviceId === "native") return this._nativePayment("paymentInspect", payload, options);
    const ext = this._extensionBridge();
    if (!ext || typeof ext.paymentInspect !== "function") {
      return Promise.reject(new Error("No connected Botkins Chromium extension is available for payment checkout inspection."));
    }
    if (isNativeSelector(deviceId)) {
      return Promise.reject(new Error('Use the exact browser ID "native" for built-in checkout.'));
    }
    return ext.paymentInspect(deviceId, payload, options);
  }

  paymentLptFill(deviceId, payload, options) {
    if (deviceId === "native") return this._nativePayment("paymentLptFill", payload, options);
    const ext = this._extensionBridge();
    if (!ext || typeof ext.paymentLptFill !== "function") {
      return Promise.reject(new Error("No connected Botkins Chromium extension is available for Link Pay Token checkout."));
    }
    if (isNativeSelector(deviceId)) {
      return Promise.reject(new Error('Use the exact browser ID "native" for built-in checkout.'));
    }
    return ext.paymentLptFill(deviceId, payload, options);
  }

  paymentCardFill(deviceId, payload, options) {
    if (deviceId === "native") return this._nativePayment("paymentCardFill", payload, options);
    const ext = this._extensionBridge();
    if (!ext || typeof ext.paymentCardFill !== "function") {
      return Promise.reject(new Error("No connected Botkins Chromium extension is available for virtual card checkout."));
    }
    if (isNativeSelector(deviceId)) {
      return Promise.reject(new Error('Use the exact browser ID "native" for built-in checkout.'));
    }
    return ext.paymentCardFill(deviceId, payload, options);
  }

  /** Tools available for this turn context. */
  tools({ unattended = false, member = false } = {}) {
    if (member) return [];
    const hasExt = this._hasEnabledExtension();
    const hasNative = !unattended && this._isNativeOn();
    if (!hasExt && !hasNative) return [];

    const restart = { name: 'browser_restart', description: 'Restart built-in Chromium after owner confirmation. Closes all built-in tabs and loses unsaved work. Reopen checkout afterward.', parameters: { type: 'object', properties: {}, additionalProperties: false } };
    return (hasNative ? [...BROWSER_TOOLS, restart] : BROWSER_TOOLS)
      .filter((tool) => !(unattended && UNATTENDED_BLOCKED_TOOLS.has(tool.name)))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        readOnly: tool.readOnly === true,
        source: "browser",
      }));
  }

  async recoverCheckout(tabId, origin, signal, check, confirm) {
    const engine = this.nativeEngine;
    const tab = engine?.tabsById.get(tabId);
    const changed = () => Object.assign(new Error('Reopen the merchant’s checkout to continue.'), { code: 'checkout_changed' });
    check();
    if (!tab || !engine.payments.scripted.has(engine.cdp) || tab.paymentNavigating || !engine.profilePersistent ||
        !engine._isPersistent() || !this._isNativeOn()) throw changed();
    const version = tab.navigationVersion;
    const url = new URL(tab.url);
    if (url.origin !== origin || url.username || url.password || url.protocol !== 'https:') throw changed();
    await this.restartNative({ signal }, async () => {
      let dirty = 0;
      for (const other of engine.tabsById.values()) {
        if (other === tab) continue;
        if (other.pendingDialog || other.paymentNavigating || await engine.hasPendingEdits(other, signal)) dirty++;
      }
      if (dirty && !await confirm?.(dirty)) return false;
      check();
      engine.checkWorkingStep?.();
      return engine.tabsById.get(tabId) === tab && tab.navigationVersion === version && tab.url === url.href && !tab.paymentNavigating;
    });
    check();
    const opened = await engine.call('browser_open', { url: url.href }, { signal }).catch(() => { throw changed(); });
    if (opened.url !== url.href || !opened.tabId) throw changed();
    return opened.tabId;
  }

  async restartNative({ member, unattended, signal }, confirm) {
    const engine = this.nativeEngine;
    const idle = () => !member && !unattended && !signal?.aborted && this._isNativeOn() && this.nativeEngine === engine &&
      !engine.inFlight && !engine.starting && !engine.closing && !engine.payments.locked && !engine.payments.busy;
    const ready = () => idle() && ![...engine.tabsById.values()].some(tab => tab.secretLock);
    if (idle()) {
      for (const tab of engine.tabsById.values()) {
        if (tab.secretLock) await engine._refreshSecretLock(tab, signal);
      }
    }
    if (!ready()) throw new Error('Finish the active browser task before restarting Chromium.');
    const previous = engine.cdp;
    const fingerprint = () => JSON.stringify([...engine.tabsById.values()].map(t => [t.id, t.navigationVersion]));
    const before = fingerprint();
    if (await confirm(engine.tabsById.size) !== true || !ready() || engine.cdp !== previous || before !== fingerprint()) throw new Error('Browser restart cancelled.');
    await engine.close();
    for (const [key, pin] of this.pins) if (pin.browser === 'native') this.pins.delete(key);
    await engine.ensureStarted(signal);
    if (!engine.cdp || engine.cdp === previous || engine.cdp.closed) throw new Error('Browser restart failed.');
    return { browser: 'native', restarted: true };
  }

  async _listBrowsers({ unattended = false } = {}) {
    const browsers = [];
    const ext = this._extensionBridge();
    const hasExt = this._hasEnabledExtension();
    let defaultAssigned = false;

    const pushExtension = (item) => {
      if (!online(item)) return;
      const eligible = item.enabled !== false && item.connected !== false;
      const isDefault = !defaultAssigned && eligible;
      if (isDefault) defaultAssigned = true;
      browsers.push({
        ...item,
        kind: "extension",
        visible: true,
        persistent: true,
        default: isDefault,
        supportsCredentialFill: true,
      });
    };

    if (ext && typeof ext.call === "function" && hasExt) {
      let listed = false;
      try {
        const res = await ext.call("browser_list", {});
        if (Array.isArray(res?.browsers)) {
          for (const item of res.browsers) pushExtension(item);
          listed = true;
        }
      } catch {}
      if (!listed && typeof ext.devices === "function") {
        for (const d of ext.devices() || []) pushExtension(d);
      }
    } else if (ext && typeof ext.devices === "function") {
      for (const d of ext.devices() || []) pushExtension(d);
    }

    if (!unattended && this._isNativeOn()) {
      const st = this.nativeEngine.status({ enabled: true });
      browsers.push({
        id: "native",
        name: st.name,
        kind: "native",
        batchV1: true,
        connected: st.available,
        enabled: true,
        running: st.running,
        tabs: st.tabs,
        headless: st.headless,
        visible: st.visible,
        persistent: st.persistent,
        displayMode: st.displayMode,
        default: !hasExt && !defaultAssigned,
        supportsCredentialFill: true,
        transport: st.transport,
      });
    }
    return { browsers };
  }

  _pickDevice(selector, pin, { unattended }) {
    const devices = (this._extensionBridge()?.devices?.() || []).filter(online);
    if (selector == null && pin) {
      if (pin.browser !== "native") {
        const exact = devices.find(d => d.id === pin.browser);
        if (!exact) throw new Error("Pinned browser is offline or paused. Choose a browser explicitly.");
        return exact;
      }
      selector = "native";
    }
    if (selector == null && devices.length) return devices[0];
    if (selector == null || isNativeSelector(selector)) {
      if (unattended) throw new Error("The built-in browser is only available in interactive owner chats.");
      if (!this._isNativeOn()) throw new Error("No available browser. The built-in browser is turned off.");
      return { id: "native", kind: "native" };
    }
    const id = devices.find(d => d.id === selector);
    if (id) return id;
    const q = String(selector).trim().toLowerCase();
    const matches = devices.filter(d => [d.name, d.profile, d.browser?.profile].some(v => v?.toLowerCase() === q));
    if (q && matches.length === 1) return matches[0];
    throw new Error("Browser offline, paused or ambiguous. Use an exact id from browser_list.");
  }

  /**
   * Executes `browser_batch` against a paired extension by dispatching each closed typed step
   * sequentially through `ext.call` with stop-on-error and abort checking.
   */
  async _batchOverExtension(ext, args, context) {
    const { steps, verify } = prepareBatch(args);
    if (verify.length || steps.some(s => s.action === "verify" || s.action === "fill" || (s.action === "wait" && needsNewWait(s)))) {
      throw new Error("Update the extension for verified waits and multi-field fill.");
    }
    const browser = args?.browser;
    const tabs = async () => {
      const list = (await ext.call("browser_tabs", { browser }, context))?.tabs;
      if (!Array.isArray(list)) throw new Error("Could not confirm the extension tab list.");
      return list;
    };
    const list = await tabs();
    const tab = args.tabId != null ? list.find(t => t.id === args.tabId) : list.find(t => t.active) || list[0];
    if (!tab || tab.paymentLocked) throw new Error("No eligible tab for this batch.");
    const tabId = tab.id;
    let url = tab.url;
    const results = [];

    for (let i = 0; i < steps.length; i++) {
      if (context?.signal?.aborted) throw new Error("Stopped.");
      const step = steps[i];
      const { action, ...rest } = step;
      const toolName = `browser_${action}`;
      const stepArgs = {
        ...rest,
        ...(tabId != null && rest.tabId == null && { tabId }),
        ...(browser && { browser }),
      };
      try {
        const out = await ext.call(toolName, stepArgs, context);
        stopped(context.signal);
        if (!out || out.ok === false || out.matched === false || out.clicked === false || out.selected === false || out.typed === false ||
            out.dialog || out.navigated && action !== "navigate" ||
            (tabOf(out) != null && tabOf(out) !== tabId) || (action === "wait" && validateCondition(rest) && !out.matched)) {
          throw new Error("Browser step failed or the page changed.");
        }
        const current = (await tabs()).find(t => t.id === tabId);
        if (!current || current.paymentLocked || (action !== "navigate" && current.url !== url)) throw new Error("Tab navigated or became unavailable.");
        url = current.url;
        results.push({ step: i + 1, action, ok: true, result: out });
      } catch (err) {
        const message = err?.message || String(err);
        results.push({ step: i + 1, action, ok: false, error: message });
        stopped(context.signal);
        return { ok: false, tabId, completedSteps: i, failedStep: i + 1, error: message, results };
      }
    }

    const response = {
      tabId,
      ok: results.every((r) => r.ok),
      completedSteps: results.filter((r) => r.ok).length,
      results,
    };
    if (args?.snapshot === true) {
      response.snapshot = await ext.call(
        "browser_snapshot",
        {
          ...(tabId != null && { tabId }),
          ...(args?.maxChars != null && { maxChars: args.maxChars }),
          ...(browser && { browser }),
        },
        context,
      );
    }
    return response;
  }

  async call(name, args = {}, context = {}) {
    const { unattended = false, member = false } = context;
    if (member) {
      throw new Error("Browser tools are restricted to the host owner.");
    }
    if (unattended && UNATTENDED_BLOCKED_TOOLS.has(name)) {
      throw new Error(`${name} is only available in interactive owner chats.`);
    }
    if (name === "browser_list") {
      return await this._listBrowsers({ unattended });
    }

    stopped(context.signal);
    if (args.tabId != null && (!Number.isSafeInteger(args.tabId) || args.tabId < 0)) throw new Error("Invalid tab id.");
    const key = context.chatId && JSON.stringify([context.botId, context.chatId, unattended]);
    const prev = key && this.pins.get(key);
    const device = this._pickDevice(args.browser, prev, context);
    const browser = device.id;
    const tabId = name === "browser_open" || name === "browser_tabs" ? undefined : args.tabId ?? (prev?.browser === browser ? prev.tabId : undefined);
    const input = { ...args, browser, ...(tabId != null && { tabId }) };
    const conditionalWait = name === "browser_wait" && validateCondition(input);
    const result = device.kind === "native" ? await this.nativeEngine.call(name, input, context) : await this._extensionCall(device, name, input, context);
    stopped(context.signal);
    if (name === "browser_wait" && (result?.ok === false || result?.matched === false || conditionalWait && !result?.matched)) {
      throw new Error("Browser wait condition did not match.");
    }
    if (name === "browser_batch" && result?.ok !== false && (result?.ok !== true ||
        result.completedSteps !== input.steps.length || input.verify?.length && result.verified !== true)) {
      throw new Error("Unconfirmed browser batch outcome. Inspect the tab before continuing.");
    }
    const actual = tabOf(result) ?? tabId;
    if (tabId != null && actual !== tabId) throw new Error("Browser answered for a different tab. Inspect the tab before continuing.");
    if (result?.snapshot && tabOf(result.snapshot) !== actual) throw new Error("Snapshot does not match the requested tab.");
    if (name === "browser_close_tab" && prev?.browser === browser && actual === prev.tabId) this.pins.delete(key);
    if (actual != null && name !== "browser_close_tab") {
      const pin = prev?.browser === browser && prev?.tabId === actual ? prev : { browser, tabId: actual };
      if (key) {
        this.pins.delete(key);
        this.pins.set(key, pin);
        if (this.pins.size > 256) this.pins.delete(this.pins.keys().next().value);
      }
      const out = { ...result, browser, tabId: actual, ...(["browser_open", "browser_navigate"].includes(name) && { id: actual }) };
      if (out.snapshot) out.snapshot = snapshotDelta(out.snapshot, pin, args.delta === true);
      return name === "browser_snapshot" ? snapshotDelta(out, pin, args.delta === true) : out;
    }
    return result;
  }

  async _extensionCall(device, name, args, context) {
    const ext = this._extensionBridge();
    if (!ext || typeof ext.call !== "function") {
      throw new Error("The browser extension link isn't running.");
    }
    if (name === "browser_batch") {
      if (device.batchV1 === true) return ext.call(name, prepareBatch(args), context);
      return await this._batchOverExtension(ext, args, context);
    }
    if (name === "browser_wait" && !device.batchV1 && needsNewWait(args)) throw new Error("Update the extension for verified waits.");
    if ((name === "browser_open" || name === "browser_navigate") && args?.snapshot === true) {
      const { snapshot: _snapshot, maxChars, ...forwardArgs } = args;
      const res = await ext.call(name, forwardArgs, context);
      const tabId = res?.id ?? res?.tabId ?? forwardArgs.tabId;
      if (tabId == null || res.dialog) throw new Error("Cannot snapshot an unconfirmed tab.");
      const snap = await ext.call(
        "browser_snapshot",
        {
          ...(tabId != null && { tabId }),
          ...(maxChars != null && { maxChars }),
          ...(forwardArgs.browser && { browser: forwardArgs.browser }),
        },
        context,
      );
      return { ...res, snapshot: snap };
    }
    return await ext.call(name, args, context);
  }
}

function needsNewWait(args) {
  return ["ref", "value", "checked", "selectedLabel", "textEquals", "state", "stableMs"].some(k => args[k] != null) ||
    Boolean(args.urlContains && (args.selector || args.text));
}
