// Unified browser router sitting behind BrowserExtensionTools (`family: "browser"`).
//
// Aggregates:
// 1. Paired Botkins Chromium extensions (`kind: "extension"`), preferred by default when active.
// 2. Built-in isolated Chromium engine (`kind: "native"`, id: "native") when `settings.nativeBrowser`
//    is switched on by the host owner.
//
// Security boundaries:
// - `devices()` and `secureFill()` strictly return/target ONLY paired extensions, so vault
//   credentials (`secure-input.mjs`) never route to the built-in native engine.
// - Unattended runs (routines, tasks, workflows, helpers, subagents, panel refreshes) cannot use
//   the native engine, nor can they call `browser_eval` or `browser_cdp`.
// - Member/shared turns are denied at both tool listing and call execution.
import { BROWSER_TOOLS } from "../link/browser.mjs";
import { validateBatchSteps } from "./native-engine.mjs";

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
      return (ext.devices() || []).some((d) => d && d.enabled !== false);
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
      ? (ext.devices() || []).filter((d) => d && d.kind !== "native")
      : [];
    if (!unattended && !member && this._isNativeOn()) {
      const st = this.nativeEngine.status({ enabled: true });
      list.push({
        id: "native",
        name: st.name || "Built-in Chromium",
        kind: "native",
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

  /** Dedicated checkout inspection path — paired browser extensions only. */
  paymentInspect(deviceId, payload, options) {
    const ext = this._extensionBridge();
    if (!ext || typeof ext.paymentInspect !== "function") {
      return Promise.reject(new Error("No connected Botkins Chromium extension is available for payment checkout inspection."));
    }
    if (isNativeSelector(deviceId)) {
      return Promise.reject(new Error("Agent payments are only supported on paired browser extensions, not the built-in browser."));
    }
    return ext.paymentInspect(deviceId, payload, options);
  }

  /** Dedicated Link Pay Token fill path — paired browser extensions only. */
  paymentLptFill(deviceId, payload, options) {
    const ext = this._extensionBridge();
    if (!ext || typeof ext.paymentLptFill !== "function") {
      return Promise.reject(new Error("No connected Botkins Chromium extension is available for Link Pay Token checkout."));
    }
    if (isNativeSelector(deviceId)) {
      return Promise.reject(new Error("Agent payments are only supported on paired browser extensions, not the built-in browser."));
    }
    return ext.paymentLptFill(deviceId, payload, options);
  }

  /** Dedicated virtual card iframe fill path — paired browser extensions only. */
  paymentCardFill(deviceId, payload, options) {
    const ext = this._extensionBridge();
    if (!ext || typeof ext.paymentCardFill !== "function") {
      return Promise.reject(new Error("No connected Botkins Chromium extension is available for virtual card checkout."));
    }
    if (isNativeSelector(deviceId)) {
      return Promise.reject(new Error("Agent payments are only supported on paired browser extensions, not the built-in browser."));
    }
    return ext.paymentCardFill(deviceId, payload, options);
  }

  /** Tools available for this turn context. */
  tools({ unattended = false, member = false } = {}) {
    if (member) return [];
    const hasExt = this._hasEnabledExtension();
    const hasNative = !unattended && this._isNativeOn();
    if (!hasExt && !hasNative) return [];

    return BROWSER_TOOLS
      .filter((tool) => !(unattended && UNATTENDED_BLOCKED_TOOLS.has(tool.name)))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        readOnly: tool.readOnly === true,
        source: "browser",
      }));
  }

  async _listBrowsers({ unattended = false } = {}) {
    const browsers = [];
    const ext = this._extensionBridge();
    const hasExt = this._hasEnabledExtension();
    let defaultAssigned = false;

    const pushExtension = (item) => {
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

  /** Decides whether a tool call routes to `"extension"` or `"native"`. */
  _pickBackend(browserSelector, { unattended = false } = {}) {
    const hasExt = this._hasEnabledExtension();
    const hasNative = this._isNativeOn();

    if (browserSelector) {
      // Exact or partial match against a paired extension first (e.g. a Chrome profile named "Local").
      if (hasExt) {
        const q = String(browserSelector).trim().toLowerCase();
        const extMatch = this.devices({ unattended }).some(
          (d) =>
            d.kind !== "native" &&
            d.enabled !== false &&
            (d.id?.toLowerCase() === q ||
              d.name?.toLowerCase() === q ||
              d.browser?.profile?.toLowerCase() === q),
        );
        if (extMatch) return "extension";
      }
      if (isNativeSelector(browserSelector)) {
        if (!hasNative) {
          throw new Error("The built-in browser is turned off. Enable \"Built-in browser on this computer\" in Settings first.");
        }
        if (unattended) {
          throw new Error("The built-in browser is only available in interactive owner chats.");
        }
        return "native";
      }
      if (hasExt) return "extension";
      throw new Error(`Could not match browser "${browserSelector}".`);
    }

    // Default routing: prefer active paired extension first (zero regression), fall back to native.
    if (hasExt) return "extension";
    if (hasNative) {
      if (unattended) {
        throw new Error("The built-in browser is only available in interactive owner chats.");
      }
      return "native";
    }
    throw new Error(
      "No browser is available. Connect the Botkins Chromium extension or enable the built-in browser in Settings.",
    );
  }

  /**
   * Executes `browser_batch` against a paired extension by dispatching each closed typed step
   * sequentially through `ext.call` with stop-on-error and abort checking.
   */
  async _batchOverExtension(ext, args, context) {
    const steps = validateBatchSteps(args?.steps);
    const stopOnError = args?.stopOnError !== false;
    const browser = args?.browser;
    const tabId = args?.tabId;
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
        results.push({ step: i + 1, action, ok: true, result: out });
      } catch (err) {
        const message = err?.message || String(err);
        results.push({ step: i + 1, action, ok: false, error: message });
        if (stopOnError) {
          return {
            ok: false,
            completedSteps: i,
            failedStep: i + 1,
            error: message,
            results,
          };
        }
      }
    }

    const response = {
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

    const backend = this._pickBackend(args?.browser, { unattended });
    if (backend === "native") {
      return await this.nativeEngine.call(name, args, context);
    }

    const ext = this._extensionBridge();
    if (!ext || typeof ext.call !== "function") {
      throw new Error("The browser extension link isn't running.");
    }
    if (name === "browser_batch") {
      return await this._batchOverExtension(ext, args, context);
    }
    if ((name === "browser_open" || name === "browser_navigate") && args?.snapshot === true) {
      const { snapshot: _snapshot, maxChars, ...forwardArgs } = args;
      const res = await ext.call(name, forwardArgs, context);
      const tabId = res?.id ?? res?.tabId ?? forwardArgs.tabId;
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
