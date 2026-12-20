// Built-in native Chromium browser engine powered by CDP over `--remote-debugging-pipe`
// and @browser_use/pi-derived accessibility snapshots, action highlights, and event settling.
//
// Security invariants:
// - Pipe transport only (`--remote-debugging-pipe`, FDs 3/4). Never opens a localhost TCP port.
// - Never attaches to a user's live Chrome profile / DevToolsActivePort.
// - Uses an isolated `0700` persistent Botkins profile (`<dataDir>/browser-profile/default`) when
//   persistence is enabled, or a fresh private `0700` temp profile cleaned up on exit otherwise.
// - Blocks non-http(s) schemes and private/loopback/link-local/metadata IPs on direct navigations,
//   iframes, popups, and HTTP redirects via pre-flight DNS checks + CDP Fetch.enable.
// - Denies downloads by default and pauses on unexpected JavaScript dialogs instead of auto-accepting.
// - `browser_batch` uses a closed typed action schema (no eval / no raw CDP).
// - `browser_cdp` blocks browser-level escape hatches (Browser.*, Fetch.disable, Storage.*, etc.).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachPipeClient } from "./cdp-pipe.mjs";
import { inspectTarget, pause, runSequence, untilReady, validateCondition } from "./execution.mjs";
export { validateBatchSteps } from "./execution.mjs";
import { NativePayments } from "./native-payments.mjs";
import { fillCheckoutProfile } from './profile-fill.mjs';
import { runShopCheckout } from "./shop-webmcp.mjs";
import {
  buildChromiumArgs,
  parseExtraChromiumArgs,
  buildChromiumEnv,
  cleanupStaleSingletonLocks,
  createPrivateProfileDir,
  findChromiumExecutable,
  getPersistentProfileDir,
  removePrivateProfileDir,
  resolveDisplayMode,
  seedProfilePreferences,
} from "./chromium.mjs";
import { assertSafeNavigationUrl, extractSecretNeedles, installNavigationGuard } from "./policy.mjs";
import {
  SECURE_WORLD_NAME,
  isSecretElementIsolatedFn,
  secretStatusIsolatedFn,
  secureFillIsolatedFn,
} from "./secure-fill-dom.mjs";
import {
  buildCompactAxState,
  readFormControlMetadata,
  readPageSummary,
  settlePage,
  showActionHighlight,
} from "./ax.mjs";

const IDLE_REAP_MS = 30 * 60_000;
const MAX_WAIT_MS = 15_000;

// These exact metadata reads cannot run page code or install hooks. Never
// infer purity from a method prefix, expression text or a caller's intent.
const PASSIVE_CDP = new Set(['Page.getFrameTree', 'Page.getLayoutMetrics', 'DOM.getDocument',
  'DOM.describeNode', 'DOM.getAttributes', 'DOM.querySelector', 'DOM.querySelectorAll']);

const BLOCKED_CDP_PREFIXES = ["Browser.", "Storage.", "SystemInfo.", "IO.", "ServiceWorker.", "FileSystem."];
const BLOCKED_CDP_METHODS = new Set([
  "Fetch.disable",
  "Fetch.enable",
  "Fetch.continueRequest",
  "Fetch.fulfillRequest",
  "Network.getCookies",
  "Network.getAllCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Page.navigate",
  "Page.setDownloadBehavior",
  "Target.createTarget",
  "Target.attachToTarget",
  "Target.createBrowserContext",
  "Target.disposeBrowserContext",
  "Target.setAutoAttach",
  "Security.setIgnoreCertificateErrors",
  "Page.setDownloadBehavior",
]);

const SPECIAL_KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

function parseKeyCombo(spec) {
  const raw = String(spec || "").trim();
  if (!raw) throw new Error("Key must be a non-empty string.");
  const parts = raw.split("+").map((p) => p.trim()).filter(Boolean);
  let modifiers = 0;
  let mainKey = parts[parts.length - 1] || raw;
  for (let i = 0; i < parts.length - 1; i++) {
    const m = parts[i].toLowerCase();
    if (m === "alt" || m === "option") modifiers |= 1;
    else if (m === "control" || m === "ctrl") modifiers |= 2;
    else if (m === "meta" || m === "command" || m === "cmd") modifiers |= 4;
    else if (m === "shift") modifiers |= 8;
  }
  const known = SPECIAL_KEYS[mainKey] ?? SPECIAL_KEYS[mainKey[0]?.toUpperCase() + mainKey.slice(1)];
  if (known) return { ...known, modifiers };
  if (mainKey.length === 1) {
    const upper = mainKey.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^\d$/.test(mainKey) ? `Digit${mainKey}` : "";
    return {
      key: mainKey,
      code,
      keyCode: upper.charCodeAt(0),
      text: modifiers & 6 ? undefined : mainKey,
      modifiers,
    };
  }
  return { key: mainKey, code: mainKey, keyCode: 0, modifiers };
}

export function isBlockedCdpMethod(method) {
  const m = String(method || "").trim();
  if (!m || !m.includes(".")) return true;
  if (BLOCKED_CDP_METHODS.has(m)) return true;
  return BLOCKED_CDP_PREFIXES.some((prefix) => m.startsWith(prefix));
}

export class NativeBrowserEngine {
  nextRef = 0;
  /**
   * @param options.dataDir         Directory for persistent browser profile and saving screenshots.
   * @param options.saveScreenshot  (bytes, { chatId }) => string (absolute file path)
   * @param options.executable      Optional override path to Chromium binary.
   * @param options.displayMode     "auto" | "visible" | "headless" or getter function (default "auto").
   * @param options.persist         Boolean or getter function for persistent profile (default true).
   * @param options.headless        Legacy boolean override when displayMode is not given.
   * @param options.idleMs          Idle shutdown timeout (default 30 min).
   * @param options.extraArgs       Extra Chromium flags from code (trusted array, e.g. tests).
   * @param options.userArgs        The person's extra flags (nativeBrowserArgs): string or getter, filtered.
   * @param options.platform        Optional platform override for tests.
   * @param options.env             Optional env override for tests.
   * @param options.lookup          Optional DNS lookup override for tests.
   * @param options.allowPrivate    Allow loopback/private IPs (ONLY for local unit/integration tests).
   * @param options.spawnProcess    Optional spawn override for tests.
   * @param options.now             Clock override for tests.
   */
  constructor(options = {}) {
    this.dataDir = options.dataDir ?? null;
    this.saveScreenshot = options.saveScreenshot ?? null;
    this.executableOverride = options.executable ?? null;
    this.displayModeOption = options.displayMode;
    this.headlessOverride = typeof options.headless === "boolean" ? options.headless : undefined;
    this.persistOption = options.persist !== undefined ? options.persist : true;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.idleMs = Number.isFinite(options.idleMs) ? options.idleMs : IDLE_REAP_MS;
    this.lookup = options.lookup;
    this.allowPrivate = options.allowPrivate === true;
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.now = options.now ?? Date.now;
    this.extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];
    // The nativeBrowserArgs setting: a string or a getter. Filtered by parseExtraChromiumArgs at launch.
    this.userArgsOption = options.userArgs ?? "";

    this.child = null;
    this.childExitPromise = null;
    this.cdp = null;
    this.profileDir = null;
    this.profilePersistent = false;
    this.activeLaunch = null;
    this.starting = null;
    this.closing = null;
    this.tabsById = new Map(); // numericTabId -> TabState
    this.tabIdByTarget = new Map(); // targetId -> numericTabId
    this.attachingTargets = new Map(); // targetId -> Promise<TabState>
    this.nextTabId = 1;
    this.activeTabId = null;
    this.inFlight = 0;
    this.payments = new NativePayments(this);
    this.lastUsedAt = 0;
    this.idleTimer = null;
  }

  _configuredDisplayMode() {
    if (typeof this.displayModeOption === "function") return this.displayModeOption();
    return this.displayModeOption;
  }

  _resolveDisplay() {
    return resolveDisplayMode({
      displayMode: this._configuredDisplayMode(),
      headless: this.headlessOverride,
      platform: this.platform,
      env: this.env,
    });
  }

  _userArgs() {
    const value = typeof this.userArgsOption === "function" ? this.userArgsOption() : this.userArgsOption;
    return parseExtraChromiumArgs(value).args;
  }

  _isPersistent() {
    const enabled = typeof this.persistOption === "function" ? this.persistOption() !== false : this.persistOption !== false;
    return Boolean(enabled && this.dataDir);
  }

  executable() {
    return this.executableOverride ?? findChromiumExecutable({ platform: this.platform, env: this.env });
  }

  status({ enabled = false } = {}) {
    const executable = this.executable();
    const running = Boolean(this.cdp && !this.cdp.closed);
    const launch = running && this.activeLaunch ? this.activeLaunch : { ...this._resolveDisplay(), persistent: this._isPersistent() };
    return {
      id: "native",
      name: "Built-in Chromium",
      kind: "native",
      enabled: Boolean(enabled),
      available: Boolean(executable),
      executable: executable || null,
      running,
      tabs: this.tabsById.size,
      headless: launch.headless,
      visible: launch.visible,
      persistent: launch.persistent,
      displayMode: launch.mode,
      transport: "pipe",
    };
  }

  _touch() {
    this.lastUsedAt = this.now();
    this._scheduleIdleReap();
  }

  _scheduleIdleReap() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!this.cdp || this.cdp.closed || this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.inFlight > 0 || this.workingTabPinned?.()) {
        this._scheduleIdleReap();
        return;
      }
      if (this.now() - this.lastUsedAt >= this.idleMs) {
        void this.close();
      } else {
        this._scheduleIdleReap();
      }
    }, Math.min(this.idleMs, 60_000));
    this.idleTimer.unref?.();
  }

  async ensureStarted(signal) {
    while (this.closing) {
      await this.closing;
    }
    if (signal?.aborted) {
      throw new Error("Built-in browser launch was stopped.");
    }
    if (this.cdp && !this.cdp.closed) return;
    if (this.starting) {
      await this.starting;
      return;
    }
    this.starting = this._launch(signal);
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async _launch(signal) {
    const executable = this.executable();
    if (!executable) {
      throw new Error(
        "No Chromium, Google Chrome, Edge, or Brave executable was found on this computer. Install Chrome or Chromium, or set BOTKINS_CHROMIUM_PATH.",
      );
    }

    const persistent = this._isPersistent();
    const display = this._resolveDisplay();
    let profileDir;
    if (persistent) {
      profileDir = getPersistentProfileDir(this.dataDir);
      cleanupStaleSingletonLocks(profileDir);
      seedProfilePreferences(profileDir);
    } else {
      profileDir = createPrivateProfileDir();
    }

    const args = buildChromiumArgs({
      profileDir,
      displayMode: display.mode,
      headless: display.headless,
      platform: this.platform,
      env: this.env,
      extraArgs: this.extraArgs,
      userArgs: this._userArgs(),
    });
    const spawnEnv = buildChromiumEnv({ env: this.env, platform: this.platform });

    const child = this.spawnProcess(executable, args, {
      env: spawnEnv,
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      windowsHide: !display.visible,
    });
    this.child = child;
    this.childExitPromise = new Promise((resolve) => {
      if (typeof child?.once === "function") child.once("close", resolve);
      else resolve();
    });
    this.profileDir = profileDir;
    this.profilePersistent = persistent;
    this.activeLaunch = { ...display, persistent };

    let cdp;
    try {
      cdp = attachPipeClient(child);
    } catch (err) {
      try { child.kill("SIGKILL"); } catch {}
      this.child = null;
      this.childExitPromise = null;
      this.profileDir = null;
      this.profilePersistent = false;
      this.activeLaunch = null;
      if (!persistent) removePrivateProfileDir(profileDir);
      throw err;
    }
    this.cdp = cdp;
    this.tabsById.clear();
    this.tabIdByTarget.clear();
    this.attachingTargets.clear();
    this.activeTabId = null;

    cdp.onClose(() => {
      if (this.cdp === cdp) {
        this.cdp = null;
        this.child = null;
        this.childExitPromise = null;
        this.profileDir = null;
        this.profilePersistent = false;
        this.activeLaunch = null;
        this.tabsById.clear();
        this.tabIdByTarget.clear();
        this.attachingTargets.clear();
        this.activeTabId = null;
      }
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      if (!persistent) removePrivateProfileDir(profileDir);
    });

    try {
      // Deny all file downloads by default.
      await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" }, { signal }).catch(() => {});

      // Watch target creation / destruction so popups also receive the SSRF guard immediately.
      await cdp.send("Target.setDiscoverTargets", { discover: true }, { signal });
      cdp.onEvent((method, params) => {
        if (method === "Target.targetDestroyed" && params?.targetId) {
          const tabId = this.tabIdByTarget.get(params.targetId);
          if (tabId != null) this._dropTab(tabId);
        } else if (method === "Target.targetCreated" && params?.targetInfo?.type === "page") {
          const info = params.targetInfo;
          if (!this.tabIdByTarget.has(info.targetId) && this.tabsById.size > 0) {
            void this._attachPageTarget(info.targetId, { makeActive: false }).catch(() => {});
          }
        }
      });

      // Wait for the initial blank page target.
      let initialTarget = null;
      const deadline = Date.now() + 12_000;
      while (!initialTarget && Date.now() < deadline && !signal?.aborted) {
        const { targetInfos } = await cdp.send("Target.getTargets", {}, { signal });
        initialTarget = (targetInfos || []).find((t) => t.type === "page");
        if (!initialTarget) await new Promise((r) => setTimeout(r, 60));
      }
      if (!initialTarget) {
        throw new Error("Built-in Chromium started without an initial page target.");
      }
      await this._attachPageTarget(initialTarget.targetId, { makeActive: true, signal });
      this._touch();
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async _attachPageTarget(targetId, { makeActive = false, signal } = {}) {
    if (!this.cdp || this.cdp.closed) throw new Error("Built-in Chromium is not running.");
    const existingId = this.tabIdByTarget.get(targetId);
    if (existingId != null && this.tabsById.has(existingId)) {
      if (makeActive) this.activeTabId = existingId;
      return this.tabsById.get(existingId);
    }
    const inflight = this.attachingTargets.get(targetId);
    if (inflight) {
      const tab = await inflight;
      if (makeActive) this.activeTabId = tab.id;
      return tab;
    }

    const promise = (async () => {
      const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true }, { signal });
      const tabId = this.nextTabId++;
      const tab = {
        id: tabId,
        targetId,
        sessionId,
        url: "about:blank",
        title: "",
        refMap: new Map(),
        prevRefKeys: new Set(),
        navigationVersion: 0,
        pendingDialog: null,
        lastBlocked: null,
        navGuard: null,
        secretLock: null,
        docToken: null,
        cleanup: [],
      };
      this.tabsById.set(tabId, tab);
      this.tabIdByTarget.set(targetId, tabId);
      if (makeActive || this.activeTabId == null) this.activeTabId = tabId;

      await Promise.all([
        this.cdp.send("Page.enable", {}, { sessionId, signal }),
        this.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
          worldName: SECURE_WORLD_NAME,
          source: `globalThis.__botkinsEdited = false;
            for (const type of ['input','change']) addEventListener(type, () => { globalThis.__botkinsEdited = true; }, true);
            addEventListener('reset', () => { globalThis.__botkinsEdited = false; }, true);`,
        }, { sessionId, signal }).catch(() => {}),
        this.cdp.send("DOM.enable", {}, { sessionId, signal }),
        this.cdp.send("Runtime.enable", {}, { sessionId, signal }),
        this.cdp.send("Network.enable", {}, { sessionId, signal }),
        this.cdp.send("Accessibility.enable", {}, { sessionId, signal }).catch(() => {}),
      ]);

      const offEvents = this.cdp.onEvent(
        (method, params) => {
          if (method === "Page.frameStartedLoading" && params.frameId === tab.targetId) {
            tab.paymentNavigating = true;
          } else if (method === "Page.frameStoppedLoading" && params.frameId === tab.targetId) {
            tab.paymentNavigating = false;
          } else if (method === "Page.frameNavigated" && !params?.frame?.parentId) {
            tab.url = params.frame.url || tab.url;
            tab.refMap.clear();
            tab.navigationVersion++;
            tab.pendingDialog = null;
            tab.docToken = null;
            tab.secretLock = null;
            tab.navGuard?.notifyNavigationComplete?.();
          } else if (method === "Page.navigatedWithinDocument") {
            tab.refMap.clear();
            // A child can update its own history. Never replace the merchant
            // URL or invalidate the top document's binding with the child's.
            if (params.frameId && params.frameId !== tab.targetId) {
              this.payments.noteFrameHistory(tab, params.frameId);
              return;
            }
            if (params?.url) tab.url = params.url;
            tab.navigationVersion++;
          } else if (method === "Page.javascriptDialogOpening") {
            tab.pendingDialog = {
              type: params.type || "alert",
              message: String(params.message || "").slice(0, 500),
              defaultPrompt: params.defaultPrompt ? String(params.defaultPrompt).slice(0, 200) : undefined,
              url: params.url || tab.url,
            };
          } else if (method === "Page.javascriptDialogClosed") {
            tab.pendingDialog = null;
          }
        },
        { sessionId },
      );
      tab.cleanup.push(offEvents);

      const offGuard = await installNavigationGuard(this.cdp, sessionId, {
        lookup: this.lookup,
        allowPrivate: this.allowPrivate,
        onBlocked: (url, reason) => {
          tab.lastBlocked = { url, reason, at: this.now() };
        },
      });
      tab.navGuard = offGuard;
      tab.cleanup.push(offGuard);

      return tab;
    })();
    this.attachingTargets.set(targetId, promise);
    try {
      const tab = await promise;
      if (makeActive) this.activeTabId = tab.id;
      return tab;
    } finally {
      if (this.attachingTargets.get(targetId) === promise) {
        this.attachingTargets.delete(targetId);
      }
    }
  }

  _dropTab(tabId) {
    const tab = this.tabsById.get(tabId);
    if (!tab) return;
    tab.secretLock = null;
    tab.docToken = null;
    tab.navGuard?.disarmSubmitGuard?.();
    for (const fn of tab.cleanup) {
      try { fn(); } catch {}
    }
    this.tabsById.delete(tabId);
    this.tabIdByTarget.delete(tab.targetId);
    if (this.activeTabId === tabId) {
      const next = this.tabsById.keys().next();
      this.activeTabId = next.done ? null : next.value;
    }
  }

  async _resolveTab(tabId, signal) {
    await this.ensureStarted(signal);
    if (tabId != null) {
      const id = Number(tabId);
      const tab = this.tabsById.get(id);
      if (!tab) throw new Error(`Tab ${id} is not open in the built-in browser.`);
      return tab;
    }
    if (this.activeTabId != null && this.tabsById.has(this.activeTabId)) {
      return this.tabsById.get(this.activeTabId);
    }
    const first = this.tabsById.values().next();
    if (!first.done) {
      this.activeTabId = first.value.id;
      return first.value;
    }
    const { targetId } = await this.cdp.send("Target.createTarget", { url: "about:blank" }, { signal });
    return await this._attachPageTarget(targetId, { makeActive: true, signal });
  }

  async _refreshTabMeta(tab, signal) {
    try {
      const res = await this.cdp.send(
        "Runtime.evaluate",
        { expression: "({ url: location.href, title: document.title || '' })", returnByValue: true },
        { sessionId: tab.sessionId, signal, timeoutMs: 2500 },
      );
      if (res?.result?.value) {
        tab.url = res.result.value.url || tab.url;
        tab.title = res.result.value.title || "";
      }
    } catch {}
    return { id: tab.id, title: tab.title, url: tab.url, active: tab.id === this.activeTabId };
  }

  _assertNoBlockingDialog(tab) {
    if (tab.pendingDialog) {
      throw new Error(
        `A browser ${tab.pendingDialog.type} dialog is open ("${tab.pendingDialog.message}"). Inspect it or press Escape before continuing.`,
      );
    }
  }

  async _locateElement(tab, args, signal, action) {
    const { ref, selector, text } = args;
    const version = tab.navigationVersion;
    const { executionContextId } = await this._getIsolatedWorld(tab, signal);
    return untilReady(async () => {
      this._assertNoBlockingDialog(tab);
      if (version !== tab.navigationVersion) throw new Error("Page navigated while waiting for target.");
      const objectId = await this._targetObject(tab, { ref, selector, text: action === "click" ? text : null }, executionContextId, signal);
      if (!objectId) return { retry: true, skippable: !!selector, error: "Target not found." };
      const res = await this.cdp.send("Runtime.callFunctionOn", {
        objectId, functionDeclaration: `function(action) { return (${inspectTarget})(this, {}, action); }`,
        arguments: [{ value: action }], returnByValue: true,
      }, { sessionId: tab.sessionId, signal });
      const state = res?.result?.value;
      if (state?.matched) return { objectId, box: state.box, label: String(ref || selector || "").slice(0, 24) };
      await this.cdp.send("Runtime.releaseObject", { objectId }, { sessionId: tab.sessionId, signal });
      if (!state || ref && !state.error) throw new Error("Stale or unavailable target. Take a new snapshot.");
      return { retry: true, error: state.error };
    }, { timeoutMs: args.timeoutMs ?? 1800 }, signal);
  }

  async _targetObject(tab, { ref, selector, text }, contextId, signal) {
    if (ref) {
      const key = String(ref).trim();
      const entry = tab.refMap.get(key);
      if (!entry) {
        throw new Error(`Ref "${key}" is stale or unknown (page navigated or not yet snapshotted). Run browser_snapshot first.`);
      }
      const node = await this.cdp.send("DOM.resolveNode", { backendNodeId: entry.backendNodeId, executionContextId: contextId }, { sessionId: tab.sessionId, signal }).catch(() => null);
      if (!node?.object?.objectId) throw new Error("Stale ref. Take a new snapshot.");
      return node.object.objectId;
    }

    if (selector || !text) {
      const expr = selector ? `document.querySelector(${JSON.stringify(String(selector))})` : "document.activeElement";
      const res = await this.cdp.send("Runtime.evaluate", { expression: expr, contextId, returnByValue: false }, { sessionId: tab.sessionId, signal });
      if (res?.exceptionDetails) throw new Error("Invalid target selector.");
      return res?.result?.objectId;
    }

    if (text) {
      const needle = JSON.stringify(String(text).trim().toLowerCase());
      const expr = `(() => {
        const needle = ${needle};
        const candidates = document.querySelectorAll("a, button, [role=button], [role=link], [role=tab], [role=menuitem], input[type=submit], input[type=button], label");
        let partial = null;
        for (const el of candidates) {
          const s = getComputedStyle(el);
          if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity || "1") === 0) continue;
          const t = (el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim().toLowerCase();
          if (!t) continue;
          if (t === needle) return el;
          if (!partial && t.includes(needle)) partial = el;
        }
        return partial;
      })()`;
      const res = await this.cdp.send("Runtime.evaluate", { expression: expr, contextId, returnByValue: false }, { sessionId: tab.sessionId, signal });
      return res?.result?.objectId;
    }
  }

  async call(name, args = {}, { chatId, signal } = {}) {
    if (name === "browser_tabs" && this.payments.locked) return this.payments.redactedTabs();
    this.payments.assertAvailable();
    this.inFlight++;
    this._touch();
    try {
      switch (name) {
        case "browser_tabs":
          return await this._tabs(signal);
        case "browser_open":
          return await this._open(args, signal);
        case "browser_navigate":
          return await this._navigate(args, signal);
        case "browser_close_tab":
          return await this._closeTab(args, signal);
        case "browser_snapshot":
          return await this._snapshot(args, signal);
        case "browser_screenshot":
          return await this._screenshot(args, { chatId, signal });
        case "browser_click":
          return await this._click(args, { settle: true, signal });
        case "browser_type":
          return await this._type(args, { settle: true, signal });
        case "browser_select":
          return await this._select(args, { settle: true, signal });
        case "browser_press":
          return await this._press(args, { settle: true, signal });
        case "browser_scroll":
          return await this._scroll(args, signal);
        case "browser_wait":
          return await this._wait(args, signal);
        case "browser_batch":
          return await this._batch(args, signal);
        case "browser_eval":
          return await this._eval(args, signal);
        case "browser_cdp":
          return await this._cdp(args, signal);
        default:
          throw new Error(`Unsupported browser tool "${name}".`);
      }
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
      this._touch();
    }
  }

  async hasPendingEdits(tab, signal) {
    // Only a boolean leaves the isolated world. Treat inaccessible editors and
    // child frames conservatively; never read a password or card input.
    try {
      const { executionContextId } = await this._getIsolatedWorld(tab, signal);
      const { result } = await this.cdp.send('Runtime.callFunctionOn', {
        executionContextId, returnByValue: true,
        functionDeclaration: function () {
          if (document.querySelector('iframe')) return true;
          return globalThis.__botkinsEdited !== false && (globalThis.__botkinsEdited === true ||
            !!document.querySelector('input,textarea,select,[contenteditable],[role=textbox]'));
        }.toString(),
      }, { sessionId: tab.sessionId, signal, timeoutMs: 1500 });
      return result?.value !== false;
    } catch { return true; }
  }

  async _tabs(signal) {
    await this.ensureStarted(signal);
    const tabs = [];
    for (const tab of this.tabsById.values()) {
      if (this.checkoutParked?.(tab.id)) continue;
      const version = tab.navigationVersion;
      tabs.push(await this._refreshTabMeta(tab, signal));
      tab.paymentListedVersion = version;
    }
    return { browser: "native", kind: "native", tabs };
  }

  async _open(args, signal) {
    const safeUrl = await assertSafeNavigationUrl(args?.url, { lookup: this.lookup, allowPrivate: this.allowPrivate });
    await this.ensureStarted(signal);
    const active = args?.active !== false;
    const { targetId } = await this.cdp.send("Target.createTarget", { url: "about:blank" }, { signal });
    const tab = await this._attachPageTarget(targetId, { makeActive: active, signal });
    tab.lastBlocked = null;
    const nav = await this.cdp.send("Page.navigate", { url: safeUrl }, { sessionId: tab.sessionId, signal });
    if (nav?.errorText) {
      throw new Error(tab.lastBlocked ? tab.lastBlocked.reason : `Navigation failed: ${nav.errorText}`);
    }
    await settlePage(this.cdp, tab.sessionId, { signal });
    const meta = await this._refreshTabMeta(tab, signal);
    const out = {
      ...meta,
      tabId: tab.id,
      ...(tab.pendingDialog && { dialog: tab.pendingDialog }),
    };
    if (args?.snapshot === true) {
      out.snapshot = await this._snapshot({ tabId: tab.id, maxChars: args?.maxChars }, signal);
    }
    return out;
  }

  async _navigate(args, signal) {
    const tab = await this._resolveTab(args?.tabId, signal);
    this._assertNoBlockingDialog(tab);
    const action = args?.action || (args?.url ? "goto" : "reload");
    tab.lastBlocked = null;

    if (action === "goto") {
      const safeUrl = await assertSafeNavigationUrl(args?.url, { lookup: this.lookup, allowPrivate: this.allowPrivate });
      const nav = await this.cdp.send("Page.navigate", { url: safeUrl }, { sessionId: tab.sessionId, signal });
      if (nav?.errorText) {
        throw new Error(tab.lastBlocked ? tab.lastBlocked.reason : `Navigation failed: ${nav.errorText}`);
      }
    } else if (action === "reload") {
      await this.cdp.send("Page.reload", {}, { sessionId: tab.sessionId, signal });
    } else if (action === "back" || action === "forward") {
      const history = await this.cdp.send("Page.getNavigationHistory", {}, { sessionId: tab.sessionId, signal });
      const idx = history.currentIndex + (action === "back" ? -1 : 1);
      const target = history.entries?.[idx];
      if (!target) throw new Error(`Cannot go ${action}: no history entry.`);
      if (target.url && target.url !== "about:blank") {
        await assertSafeNavigationUrl(target.url, { lookup: this.lookup, allowPrivate: this.allowPrivate });
      }
      await this.cdp.send("Page.navigateToHistoryEntry", { entryId: target.id }, { sessionId: tab.sessionId, signal });
    } else {
      throw new Error(`Unknown navigate action "${action}".`);
    }

    tab.refMap.clear();
    await settlePage(this.cdp, tab.sessionId, { signal });
    const meta = await this._refreshTabMeta(tab, signal);
    const out = {
      ...meta,
      tabId: tab.id,
      ...(tab.pendingDialog && { dialog: tab.pendingDialog }),
    };
    if (args?.snapshot === true) {
      out.snapshot = await this._snapshot({ tabId: tab.id, maxChars: args?.maxChars }, signal);
    }
    return out;
  }

  async _closeTab(args, signal) {
    const tab = await this._resolveTab(args?.tabId, signal);
    const cdp = this.cdp;
    await cdp.send("Target.closeTarget", { targetId: tab.targetId }, { signal });
    // Acknowledgment can precede destruction. Discovery drops the exact tab on
    // targetDestroyed, sometimes before the command reply reaches us.
    if (this.tabsById.get(tab.id) === tab) {
      const timeout = AbortSignal.timeout(5000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      await new Promise((resolve, reject) => {
        const finish = (error) => {
          stop.removeEventListener("abort", aborted);
          offEvent();
          offClose();
          if (error) reject(error);
          else resolve();
        };
        const aborted = () => finish(timeout.aborted ? new Error("Chromium did not finish closing the tab.") : stop.reason);
        const offEvent = cdp.onEvent((method, params) => {
          if (method === "Target.targetDestroyed" && params?.targetId === tab.targetId) finish();
        });
        const offClose = cdp.onClose(finish);
        stop.addEventListener("abort", aborted, { once: true });
        if (stop.aborted) aborted();
      });
    }
    return { closed: true, tabId: tab.id };
  }

  async _getIsolatedWorld(tab, signal) {
    const { frameTree } = await this.cdp.send("Page.getFrameTree", {}, { sessionId: tab.sessionId, signal });
    const frameId = frameTree?.frame?.id;
    if (!frameId) throw new Error("Could not resolve main frame for isolated world.");
    const { executionContextId } = await this.cdp.send(
      "Page.createIsolatedWorld",
      { frameId, worldName: SECURE_WORLD_NAME, grantUniveralAccess: false },
      { sessionId: tab.sessionId, signal },
    );
    return { executionContextId, frameId };
  }

  async _refreshSecretLock(tab, signal) {
    if (!tab?.secretLock) return null;
    const lock = tab.secretLock;
    try {
      const liveOrigin = new URL(tab.url || "").origin;
      if (liveOrigin && liveOrigin !== "null" && liveOrigin !== tab.secretLock.origin) {
        tab.secretLock = null;
        return null;
      }
    } catch {}
    try {
      const { executionContextId } = await this._getIsolatedWorld(tab, signal);
      const res = await this.cdp.send(
        "Runtime.callFunctionOn",
        {
          executionContextId,
          functionDeclaration: secretStatusIsolatedFn.toString(),
          arguments: [{ value: { docToken: tab.secretLock.docToken } }],
          returnByValue: true,
        },
        { sessionId: tab.sessionId, signal, timeoutMs: 2500 },
      );
      const status = res?.result?.value;
      if (status?.ok === true && tab.secretLock === lock) {
        if (!status.sameDoc || status.active === false || (status.origin && status.origin !== tab.secretLock.origin)) {
          tab.secretLock = null;
          return null;
        }
        tab.secretLock = {
          ...tab.secretLock,
          hasVisibleSecret: Boolean(status.hasVisibleSecret),
        };
      }
    } catch {
      // Fail closed if status check cannot complete while tab is still locked.
    }
    return tab.secretLock;
  }

  async _isSecretTarget(tab, { ref, selector, checkActiveElement = false } = {}, signal) {
    if (!tab?.secretLock) return false;
    let resolvedObjectId = null;
    try {
      const { executionContextId } = await this._getIsolatedWorld(tab, signal);
      const callArgs = [{ value: { ...(selector && { selector }), checkActiveElement } }];
      if (ref) {
        const refEntry = tab.refMap.get(String(ref).trim());
        if (refEntry?.backendNodeId) {
          const resolved = await this.cdp.send(
            "DOM.resolveNode",
            { backendNodeId: refEntry.backendNodeId, executionContextId },
            { sessionId: tab.sessionId, signal, timeoutMs: 2000 },
          );
          resolvedObjectId = resolved?.object?.objectId ?? null;
          if (resolvedObjectId) callArgs.push({ objectId: resolvedObjectId });
        }
      }
      const res = await this.cdp.send(
        "Runtime.callFunctionOn",
        {
          executionContextId,
          functionDeclaration: isSecretElementIsolatedFn.toString(),
          arguments: callArgs,
          returnByValue: true,
        },
        { sessionId: tab.sessionId, signal, timeoutMs: 2000 },
      );
      return res?.result?.value === true;
    } catch {
      return true;
    } finally {
      if (resolvedObjectId) {
        await this.cdp.send("Runtime.releaseObject", { objectId: resolvedObjectId }, { sessionId: tab.sessionId, timeoutMs: 1000 }).catch(() => {});
      }
    }
  }

  getSecretLock(tabId) {
    const tab = tabId != null ? this.tabsById.get(Number(tabId)) : this.tabsById.get(this.activeTabId);
    return tab?.secretLock ? { ...tab.secretLock } : null;
  }

  paymentInspect(payload, options) { return this.payments.run("inspect", payload, options); }
  paymentProfileFill(payload, options) { return fillCheckoutProfile(this, payload, options); }
  paymentShopCheckout(payload, options) { return runShopCheckout(this, payload, options); }
  paymentLptFill(payload, options) { return this.payments.run("link_pay_token", payload, options); }
  paymentCardFill(payload, options) { return this.payments.run("card", payload, options); }

  async bindTab(tabId, expectedOrigin, options) {
    return this.payments.withCredentialAccess(() => this._bindTab(tabId, expectedOrigin, options));
  }

  async _bindTab(tabId, expectedOrigin, { allowLocalHttp = false, signal } = {}) {
    const tab = await this._resolveTab(tabId, signal);
    const { executionContextId } = await this._getIsolatedWorld(tab, signal);
    const res = await this.cdp.send(
      "Runtime.callFunctionOn",
      {
        executionContextId,
        functionDeclaration: secureFillIsolatedFn.toString(),
        arguments: [{ value: { action: "bind", expectedOrigin, allowLocalHttp: Boolean(allowLocalHttp) } }],
        returnByValue: true,
      },
      { sessionId: tab.sessionId, signal, timeoutMs: 5000 },
    );
    const val = res?.result?.value;
    if (!val || val.ok !== true) {
      const err = new Error(
        val?.secureCode === "origin_mismatch"
          ? `Tab ${tab.id} redirected to ${val.liveUrl || val.liveOrigin}. Re-call use_credential with destination: "${val.liveOrigin}".`
          : "Could not bind secure fill to this browser tab.",
      );
      err.secureCode = val?.secureCode || "origin_mismatch";
      err.liveOrigin = val?.liveOrigin;
      err.liveUrl = val?.liveUrl;
      err.tabId = tab.id;
      throw err;
    }
    tab.url = val.url || tab.url;
    tab.docToken = val.docToken;
    return {
      tabId: tab.id,
      url: val.url,
      origin: val.origin,
      title: tab.title,
      docToken: val.docToken,
    };
  }

  async secureFill(payload, options) {
    return this.payments.withCredentialAccess(() => this._secureFill(payload, options));
  }

  async _secureFill(payload, { signal } = {}) {
    const tab = await this._resolveTab(payload?.tabId, signal);
    this._touch();
    const expectedOrigin = String(payload?.origin || "").trim();
    if (!expectedOrigin) throw new Error("secureFill requires an approved origin.");
    const allowLocalHttp = payload?.allowLocalHttp === true;
    const rawFields = Array.isArray(payload?.fields) ? payload.fields : [];
    const wantsSubmit = Boolean(payload?.submit);

    const { executionContextId, frameId } = await this._getIsolatedWorld(tab, signal);
    const resolvedObjectIds = [];
    let submitGuard = null;
    let keepGuardArmed = false;

    try {
      const preparedFields = [];
      for (const f of rawFields) {
        const item = {
          ...(f.key && { key: f.key }),
          ...(f.name && { name: f.name }),
          ...(f.id && { id: f.id }),
          ...(f.selector && { selector: f.selector }),
          ...(f.ref && { ref: f.ref }),
          ...(f.kind && { kind: f.kind }),
          ...(f.source && { source: f.source }),
          ...(f.autoMap === true && { autoMap: true }),
          value: f.value,
        };
        if (f.ref) {
          const refEntry = tab.refMap.get(String(f.ref).trim());
          if (refEntry?.backendNodeId) {
            try {
              const resolved = await this.cdp.send(
                "DOM.resolveNode",
                { backendNodeId: refEntry.backendNodeId, executionContextId },
                { sessionId: tab.sessionId, signal, timeoutMs: 2500 },
              );
              const objectId = resolved?.object?.objectId ?? null;
              if (objectId) {
                item.nodeIndex = resolvedObjectIds.length;
                resolvedObjectIds.push(objectId);
              }
            } catch {}
          }
        }
        preparedFields.push(item);
      }

      let preparedSubmit = payload?.submit ?? null;
      if (preparedSubmit && typeof preparedSubmit === "object" && preparedSubmit.ref) {
        preparedSubmit = { ...preparedSubmit };
        const refEntry = tab.refMap.get(String(preparedSubmit.ref).trim());
        if (refEntry?.backendNodeId) {
          try {
            const resolved = await this.cdp.send(
              "DOM.resolveNode",
              { backendNodeId: refEntry.backendNodeId, executionContextId },
              { sessionId: tab.sessionId, signal, timeoutMs: 2500 },
            );
            const objectId = resolved?.object?.objectId ?? null;
            if (objectId) {
              preparedSubmit.nodeIndex = resolvedObjectIds.length;
              resolvedObjectIds.push(objectId);
            }
          } catch {}
        }
      }

      // Arm transient CDP Submit-Origin guard during secureFill (both fill-only and submit)
      // so malicious onchange/oninput handlers or onsubmit rewrites cannot exfiltrate filled
      // secrets cross-origin at the network boundary.
      let allowFormlessSubmit = false;
      if (typeof tab.navGuard?.armSubmitGuard === "function") {
        submitGuard = tab.navGuard.armSubmitGuard({
          expectedOrigin,
          allowLocalHttp,
          settleMs: Math.max(
            500,
            Math.min(5000, Number(payload?.guardSettleMs) || (wantsSubmit ? 2500 : 800)),
          ),
          mainFrameId: frameId,
          secrets: extractSecretNeedles(rawFields),
          cardFillOnly: !wantsSubmit && rawFields.some(field => field.kind === 'card-number'),
        });
        allowFormlessSubmit = Boolean(wantsSubmit && tab.navGuard.isSubmitGuardArmed?.());
      }

      const isolatedPayload = {
        action: "secure_fill",
        expectedOrigin,
        allowLocalHttp,
        ...(payload?.docToken && { docToken: payload.docToken }),
        ...(payload?.autoMap === true && { autoMap: true }),
        fields: preparedFields,
        ...(wantsSubmit && { submit: preparedSubmit }),
        allowFormlessSubmit,
      };

      const callArgs = [
        { value: isolatedPayload },
        ...resolvedObjectIds.map((objectId) => ({ objectId })),
      ];

      const res = await this.cdp.send(
        "Runtime.callFunctionOn",
        {
          executionContextId,
          functionDeclaration: secureFillIsolatedFn.toString(),
          arguments: callArgs,
          returnByValue: true,
        },
        { sessionId: tab.sessionId, signal, timeoutMs: 10_000 },
      );

      if (res?.exceptionDetails) {
        throw new Error("Secure fill failed in isolated browser context.");
      }
      const out = res?.result?.value;
      if (!out || out.ok !== true) {
        const code = out?.secureCode || out?.reason || "unavailable";
        const fieldKeys = Array.isArray(out?.availableFieldKeys)
          ? out.availableFieldKeys.filter((k) => typeof k === "string" && k.length > 0).slice(0, 64)
          : [];
        const msg = code === "origin_mismatch"
          ? `Tab ${tab.id} redirected to ${out?.liveUrl || out?.liveOrigin || "another origin"}. Re-call use_credential with destination: "${out?.liveOrigin || ""}".`
          : code === "cross_site_action" || code === "destination-denied"
            ? "Refused secure fill: the form submits to a different origin than the approved page. Nothing was filled."
            : code === "https_required"
              ? "Refused secure fill: the page is not served over HTTPS."
              : code === "password_type_mismatch"
                ? "Refused secure fill: the target field for a password is not a masked password input."
                : code === "ambiguous_field"
                  ? `Refused auto-mapping: multiple matching ${out?.ambiguousRole || "form"} inputs found. Re-call use_credential with explicit fields${fieldKeys.length ? ` using available fieldKeys: ${fieldKeys.join(", ")}` : ""}.`
                  : code === "no_matching_field"
                    ? `Refused auto-mapping: no matching input found on the page.${fieldKeys.length ? ` Available fieldKeys: ${fieldKeys.join(", ")}.` : ""}`
                    : "Secure fill could not complete on the target page.";
        const err = new Error(msg);
        err.secureCode = code === "destination-denied" ? "cross_site_action" : code;
        if (out?.liveOrigin) err.liveOrigin = out.liveOrigin;
        if (out?.liveUrl) err.liveUrl = out.liveUrl;
        if (out?.submitRefused) err.submitRefused = out.submitRefused;
        if (out?.ambiguousRole) err.ambiguousRole = out.ambiguousRole;
        if (fieldKeys.length || code === "ambiguous_field" || code === "no_matching_field") {
          err.fieldKeys = fieldKeys;
        }
        err.tabId = tab.id;
        throw err;
      }

      tab.docToken = out.docToken || tab.docToken;
      if (out.hasSecret) {
        tab.secretLock = {
          origin: expectedOrigin,
          docToken: out.docToken,
          hasVisibleSecret: Boolean(out.hasVisibleSecret),
          filledAt: this.now(),
        };
      }

      if (submitGuard && ((wantsSubmit && out.submitted) || out.hasSecret)) {
        const defaultWait = wantsSubmit && out.submitted ? 250 : 120;
        const settleWaitMs = Math.max(50, Math.min(2000, Number(payload?.submitSettleMs) || defaultWait));
        const blocked = await submitGuard.waitForBlock(settleWaitMs, signal);
        if (blocked) {
          const err = new Error("Blocked cross-origin credential submission at the browser boundary.");
          err.secureCode = "cross_site_submit";
          err.blocked = blocked;
          err.tabId = tab.id;
          throw err;
        }
        // Keep the transient guard armed until navigation completes or its bounded timer expires.
        keepGuardArmed = true;
      }

      if (out.submitted && tab.secretLock) {
        // Refresh lock in case SPA submit handler synchronously cleared or unmounted the form.
        await this._refreshSecretLock(tab, signal);
      }

      return {
        filled: Array.isArray(out.filled) ? out.filled : [],
        missing: Array.isArray(out.missing) ? out.missing : [],
        submitted: Boolean(out.submitted),
        ...(submitGuard?.backgroundRequestBlocked && { backgroundRequestBlocked: true }),
        ...(out.submitRefused && { submitRefused: out.submitRefused }),
        ...(out.stepHint && { stepHint: out.stepHint }),
        docToken: out.docToken,
        tabId: tab.id,
        origin: out.origin || expectedOrigin,
      };
    } catch (error) {
      if (tab.secretLock) await this._refreshSecretLock(tab, signal);
      throw error;
    } finally {
      if (submitGuard && !keepGuardArmed) {
        submitGuard.disarm();
      }
      for (const objectId of resolvedObjectIds) {
        await this.cdp.send("Runtime.releaseObject", { objectId }, { sessionId: tab.sessionId, timeoutMs: 1000 }).catch(() => {});
      }
    }
  }

  async _snapshot(args, signal) {
    const tab = await this._resolveTab(args?.tabId, signal);
    await this._refreshSecretLock(tab, signal);
    const summary = await readPageSummary(this.cdp, tab.sessionId, { maxChars: args?.maxChars, signal });
    tab.url = summary.url || tab.url;
    tab.title = summary.title || "";

    let axNodes = [];
    try {
      const axRes = await this.cdp.send("Accessibility.getFullAXTree", {}, { sessionId: tab.sessionId, signal });
      axNodes = axRes?.nodes || [];
    } catch {}

    const secretLocked = Boolean(tab.secretLock);
    let secretWorldContextId = null;
    if (secretLocked) {
      try {
        const world = await this._getIsolatedWorld(tab, signal);
        secretWorldContextId = world.executionContextId;
      } catch {}
    }

    let domMeta = null;
    try {
      domMeta = await readFormControlMetadata(this.cdp, tab.sessionId, axNodes, {
        signal,
        secretWorldContextId,
        secretLocked,
      });
    } catch {}

    const previous = new Map([...tab.refMap.values()].map(entry => [entry.backendNodeId, entry.ref]));
    const ax = buildCompactAxState(axNodes, { prevRefKeys: tab.prevRefKeys, domMeta, secretLocked,
      refForNode: id => previous.get(id) || `e${++this.nextRef}` });
    tab.refMap = ax.refMap;
    tab.prevRefKeys = ax.refKeys;

    return {
      tabId: tab.id,
      url: tab.url,
      title: tab.title,
      headings: summary.headings,
      elements: ax.elements,
      interactiveTree: ax.compactLines.join("\n"),
      text: summary.text,
      truncated: summary.truncated,
      scroll: summary.scroll,
      ...(tab.pendingDialog && { dialog: tab.pendingDialog }),
    };
  }

  async _screenshot(args, { chatId, signal } = {}) {
    const tab = await this._resolveTab(args?.tabId, signal);
    await this._refreshSecretLock(tab, signal);
    if (tab.secretLock?.hasVisibleSecret) {
      throw new Error("Refused browser_screenshot: this tab currently displays a securely filled visible secret value. Submit, clear, or navigate away first.");
    }
    const quality = Math.max(20, Math.min(90, Math.round(Number(args?.quality) || 70)));
    const fullPage = args?.fullPage === true;
    const shot = await this.cdp.send(
      "Page.captureScreenshot",
      { format: "jpeg", quality, captureBeyondViewport: fullPage, fromSurface: true },
      { sessionId: tab.sessionId, signal, timeoutMs: 25_000 },
    );
    const bytes = Buffer.from(shot.data || "", "base64");
    if (!bytes.length) throw new Error("Failed to capture browser screenshot.");

    let path;
    if (typeof this.saveScreenshot === "function") {
      path = await this.saveScreenshot(bytes, { chatId, tabId: tab.id });
    } else if (this.dataDir) {
      const folder = join(this.dataDir, "browser-shots");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      path = join(folder, `shot-${Date.now()}-${randomBytes(4).toString("hex")}.jpg`);
      writeFileSync(path, bytes, { mode: 0o600 });
    } else {
      throw new Error("No screenshot storage directory is configured.");
    }

    const meta = await this._refreshTabMeta(tab, signal);
    return {
      tabId: tab.id,
      path,
      url: meta.url,
      title: meta.title,
      bytes: bytes.length,
      format: "jpeg",
      fullPage,
    };
  }

  async _click(args, { settle = true, signal } = {}) {
    const tab = await this._resolveTab(args?.tabId, signal);
    this._assertNoBlockingDialog(tab);
    const clickCount = args?.doubleClick ? 2 : 1;
    let x = Number(args?.x);
    let y = Number(args?.y);
    let box = null;
    let label = "";

    if (args?.ref || args?.selector || args?.text) {
      const found = await this._locateElement(tab, args, signal, "click");
      box = found.box;
      label = found.label;
      if (box && Number.isFinite(box.cx) && Number.isFinite(box.cy)) {
        x = box.cx;
        y = box.cy;
      } else throw new Error("Target has no visible click point.");
      await this.cdp.send("Runtime.releaseObject", { objectId: found.objectId }, { sessionId: tab.sessionId, signal });
    }

    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("browser_click requires `ref`, `selector`, `text`, or numeric `x` and `y` coordinates.");
    }

    if (box) await showActionHighlight(this.cdp, tab.sessionId, box, label, { signal });
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, { sessionId: tab.sessionId, signal });
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount }, { sessionId: tab.sessionId, signal });
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount }, { sessionId: tab.sessionId, signal });

    if (settle) await settlePage(this.cdp, tab.sessionId, { signal, quietMs: 100 });
    else await pause(45, signal);
    const meta = await this._refreshTabMeta(tab, signal);
    return {
      clicked: true,
      tabId: tab.id,
      x: Math.round(x),
      y: Math.round(y),
      url: meta.url,
      ...(tab.pendingDialog && { dialog: tab.pendingDialog }),
    };
  }

  async _type(args, { settle = true, signal } = {}) {
    const tab = await this._resolveTab(args?.tabId, signal);
    this._assertNoBlockingDialog(tab);
    if (typeof args?.text !== "string") throw new Error("browser_type requires a `text` string.");
    await this._refreshSecretLock(tab, signal);
    if (tab.secretLock) {
      const blocked = await this._isSecretTarget(
        tab,
        { ref: args?.ref, selector: args?.selector, checkActiveElement: !args?.ref && !args?.selector },
        signal,
      );
      if (blocked) {
        throw new Error("Refused browser_type: target element holds a securely filled value. Use use_credential or request_secure_input instead.");
      }
    }

    const found = await this._locateElement(tab, args, signal, "type");
    try {
      if (found.box) await showActionHighlight(this.cdp, tab.sessionId, found.box, found.label, { signal });
      const focused = await this.cdp.send(
          "Runtime.callFunctionOn",
          {
            objectId: found.objectId,
            functionDeclaration: `function(clear) {
              if (!this.isConnected || this.readOnly || this.matches(':disabled') ||
                  (!this.isContentEditable && !this.matches('textarea,input:not([type=file]):not([type=hidden])'))) return false;
              this.focus();
              // In a background tab :focus is false even for the actual editing target.
              const ownsFocus = () => {
                let target = this;
                while (target) {
                  const root = target.getRootNode();
                  if (root.activeElement !== target) return false;
                  target = root.host;
                }
                return true;
              };
              if (!ownsFocus()) return false;
              if (clear) {
                if ("value" in this && typeof this.value === "string") {
                  this.select();
                } else if (this.isContentEditable) {
                  window.getSelection().selectAllChildren(this);
                }
              }
              return this.isConnected && ownsFocus();
            }`,
            arguments: [{ value: Boolean(args.clear) }],
            returnByValue: true,
          },
          { sessionId: tab.sessionId, signal },
        );
      if (focused.result?.value !== true) throw new Error("Input is not editable or lost focus.");
      if (args.text.length > 0 || args.clear) {
        await this.cdp.send("Input.insertText", { text: args.text }, { sessionId: tab.sessionId, signal });
      }
      const written = await this.cdp.send("Runtime.callFunctionOn", {
        objectId: found.objectId, returnByValue: true,
        functionDeclaration: `function(text,clear) {
          const actual = this.isContentEditable ? this.textContent : this.value;
          return this.isConnected && (clear ? actual === text : actual?.includes(text));
        }`, arguments: [{ value: args.text }, { value: !!args.clear }],
      }, { sessionId: tab.sessionId, signal });
      if (written.result?.value !== true) throw new Error("The input did not retain the requested text.");
    } finally {
      await this.cdp.send("Runtime.releaseObject", { objectId: found.objectId }, { sessionId: tab.sessionId, signal }).catch(() => {});
    }
    if (args?.submit) {
      await this._press({ tabId: tab.id, key: "Enter" }, { settle: false, signal });
    }
    if (settle && args.submit) await settlePage(this.cdp, tab.sessionId, { signal, quietMs: 100 });
    return {
      typed: true,
      tabId: tab.id,
      length: args.text.length,
      submitted: Boolean(args?.submit),
      ...(tab.pendingDialog && { dialog: tab.pendingDialog }),
    };
  }

  async _select(args, { settle = true, signal } = {}) {
    const tab = await this._resolveTab(args?.tabId, signal);
    this._assertNoBlockingDialog(tab);
    if (!args?.ref && !args?.selector) {
      throw new Error("browser_select requires `ref` or `selector`.");
    }
    await this._refreshSecretLock(tab, signal);
    if (tab.secretLock) {
      const blocked = await this._isSecretTarget(tab, { ref: args?.ref, selector: args?.selector }, signal);
      if (blocked) {
        throw new Error("Refused browser_select: target element holds a securely filled value. Use use_credential or request_secure_input instead.");
      }
    }
    const found = await this._locateElement(tab, args, signal, "select");
    if (!found.objectId) throw new Error("Select element not found.");
    if (found.box) await showActionHighlight(this.cdp, tab.sessionId, found.box, found.label, { signal });

    const res = await this.cdp.send(
      "Runtime.callFunctionOn",
      {
        objectId: found.objectId,
        functionDeclaration: `function(opts) {
          if (this.tagName !== "SELECT") return { error: "Element is not a <select>." };
          const options = Array.from(this.options || []);
          let idx = -1;
          if (typeof opts.index === "number" && Number.isInteger(opts.index) && opts.index >= 0 && opts.index < options.length) {
            idx = opts.index;
          } else if (typeof opts.value === "string") {
            idx = options.findIndex((o) => o.value === opts.value);
          } else if (typeof opts.label === "string") {
            const target = opts.label.trim().toLowerCase();
            idx = options.findIndex((o) => o.label.trim().toLowerCase() === target);
          }
          if (idx === -1) return { error: "No matching option found in <select>." };
          if (!this.isConnected || this.matches(':disabled') || options[idx].matches(':disabled')) return { error: "Select or option unavailable." };
          this.selectedIndex = idx;
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          if (!this.isConnected || this.selectedIndex !== idx || this.options[idx] !== options[idx]) return { error: "Selection did not persist." };
          return { selectedIndex: idx, value: options[idx].value, label: options[idx].label.trim() };
        }`,
        arguments: [{ value: { value: args?.value, label: args?.label, index: args?.index } }],
        returnByValue: true,
      },
      { sessionId: tab.sessionId, signal },
    );
    const out = res?.result?.value;
    await this.cdp.send("Runtime.releaseObject", { objectId: found.objectId }, { sessionId: tab.sessionId, signal });
    if (!out || out.error) throw new Error(out?.error || "Selection failed.");
    if (settle) await this._wait({ tabId: tab.id, selector: args.selector, ref: args.ref, value: out.value, stableMs: 100, timeoutMs: 1000 }, signal);
    return { selected: true, tabId: tab.id, ...out };
  }

  async _press(args, { settle = true, signal } = {}) {
    const tab = await this._resolveTab(args?.tabId, signal);
    const parsed = parseKeyCombo(args?.key);

    // Allow explicit Escape to dismiss an open dialog safely.
    if (tab.pendingDialog && parsed.key === "Escape") {
      await this.cdp.send("Page.handleJavaScriptDialog", { accept: false }, { sessionId: tab.sessionId, signal });
      tab.pendingDialog = null;
      return { pressed: parsed.key, dismissedDialog: true, tabId: tab.id };
    }
    this._assertNoBlockingDialog(tab);

    await this._refreshSecretLock(tab, signal);
    if (tab.secretLock) {
      const isSafeSecretKey =
        (parsed.key === "Enter" || parsed.key === "Escape") && parsed.modifiers === 0
        || (parsed.key === "Tab" && (parsed.modifiers === 0 || parsed.modifiers === 8));
      if (!isSafeSecretKey && (await this._isSecretTarget(tab, { checkActiveElement: true }, signal))) {
        throw new Error("Refused browser_press: cannot send keys to a securely filled field.");
      }
    }

    await this.cdp.send(
      "Input.dispatchKeyEvent",
      {
        type: parsed.text ? "keyDown" : "rawKeyDown",
        key: parsed.key,
        code: parsed.code,
        windowsVirtualKeyCode: parsed.keyCode,
        nativeVirtualKeyCode: parsed.keyCode,
        modifiers: parsed.modifiers,
        ...(parsed.text && { text: parsed.text, unmodifiedText: parsed.text }),
      },
      { sessionId: tab.sessionId, signal },
    );
    await this.cdp.send(
      "Input.dispatchKeyEvent",
      {
        type: "keyUp",
        key: parsed.key,
        code: parsed.code,
        windowsVirtualKeyCode: parsed.keyCode,
        nativeVirtualKeyCode: parsed.keyCode,
        modifiers: parsed.modifiers,
      },
      { sessionId: tab.sessionId, signal },
    );
    if (settle && parsed.key === "Enter") await settlePage(this.cdp, tab.sessionId, { signal, quietMs: 100 });
    return {
      pressed: args.key,
      tabId: tab.id,
      ...(tab.pendingDialog && { dialog: tab.pendingDialog }),
    };
  }

  async _scroll(args, signal) {
    const tab = await this._resolveTab(args?.tabId, signal);
    this._assertNoBlockingDialog(tab);
    const direction = args?.direction || "down";
    const amount = Math.max(50, Math.min(10_000, Number(args?.amount) || 600));
    const selector = args?.selector ? JSON.stringify(String(args.selector)) : "null";

    const expression = `(() => {
      const sel = ${selector};
      const el = sel ? document.querySelector(sel) : (document.scrollingElement || document.documentElement);
      if (!el) return { error: "Scroll target not found." };
      const dir = ${JSON.stringify(direction)};
      const amt = ${amount};
      if (dir === "top") el.scrollTo({ top: 0, behavior: "instant" });
      else if (dir === "bottom") el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
      else if (dir === "up") el.scrollBy({ top: -amt, behavior: "instant" });
      else el.scrollBy({ top: amt, behavior: "instant" });
      return { scrollX: Math.round(el.scrollLeft || window.scrollX || 0), scrollY: Math.round(el.scrollTop || window.scrollY || 0), scrollHeight: Math.round(el.scrollHeight || 0) };
    })()`;
    const res = await this.cdp.send("Runtime.evaluate", { expression, returnByValue: true }, { sessionId: tab.sessionId, signal });
    const out = res?.result?.value;
    if (!out || out.error) throw new Error(out?.error || "Scroll failed.");
    return { scrolled: true, tabId: tab.id, direction, ...out };
  }

  async _wait(args, signal, once = false) {
    const tab = await this._resolveTab(args?.tabId, signal);
    this._assertNoBlockingDialog(tab);
    if (!validateCondition(args)) {
      const ms = Math.max(0, Math.min(MAX_WAIT_MS, Number(args?.ms ?? 1000) || 0));
      await pause(ms, signal);
      return { waited: true, ms, tabId: tab.id };
    }
    const probe = async () => {
      this._assertNoBlockingDialog(tab);
      if (tab.secretLock && (args.value != null || args.checked != null || args.selectedLabel != null || args.textEquals != null)) {
        throw new Error("Cannot compare values on a protected tab.");
      }
      const { executionContextId } = await this._getIsolatedWorld(tab, signal);
      const objectId = args.ref && await this._targetObject(tab, args, executionContextId, signal);
      try {
        const res = await this.cdp.send("Runtime.callFunctionOn", {
          executionContextId, returnByValue: true,
          arguments: [{ value: args }, ...(objectId ? [{ objectId }] : [])],
          functionDeclaration: `function(c, ref) {
            if (c.urlContains && !location.href.includes(c.urlContains)) return { matched: false };
            if (c.text && !(document.body?.innerText || '').includes(c.text)) return { matched: false };
            if (!c.selector && !c.ref) return { matched: true };
            return (${inspectTarget})(ref || document.querySelector(c.selector), c);
          }`,
        }, { sessionId: tab.sessionId, signal });
        const state = res?.result?.value;
        if (!state || state.stale) throw new Error("Invalid selector or stale ref.");
        if (state.protected) throw new Error("Cannot compare a protected field.");
        return state.matched ? { matched: true, tabId: tab.id, url: tab.url } : null;
      } finally {
        if (objectId) await this.cdp.send("Runtime.releaseObject", { objectId }, { sessionId: tab.sessionId, signal }).catch(() => {});
      }
    };
    return once ? probe() : untilReady(probe, args, signal);
  }

  async _batch(args, signal) {
    const tab = await this._resolveTab(args?.tabId, signal);
    let version = tab.navigationVersion;
    let navigating = false;
    const halt = new AbortController();
    const inner = AbortSignal.any([halt.signal, ...(signal ? [signal] : [])]);
    const off = this.cdp.onEvent((name, params) => {
      if (name === "Page.javascriptDialogOpening" || !navigating && (
          name === "Page.frameNavigated" && !params.frame?.parentId || name === "Page.navigatedWithinDocument")) halt.abort();
    }, { sessionId: tab.sessionId });
    const guard = async (navigated) => {
      this.checkWorkingStep?.(tab.id);
      if (navigated) version = tab.navigationVersion;
      if (tab.pendingDialog) throw new Error("Browser dialog opened. Inspect the tab.");
      if (version !== tab.navigationVersion || halt.signal.aborted) throw new Error("Page navigated. Take a new snapshot.");
      const { executionContextId } = await this._getIsolatedWorld(tab, inner);
      const state = await this.cdp.send("Runtime.evaluate", {
        contextId: executionContextId,
        expression: `Array.from(document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog]')).some(el => el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))`,
        returnByValue: true,
      }, { sessionId: tab.sessionId, signal: inner });
      if (state.result?.value !== false) throw new Error("Page dialog or unavailable document. Inspect the tab.");
    };
    try {
      const result = await runSequence(args, {
        tabId: tab.id, signal, guard,
        snapshot: () => this._snapshot({ tabId: tab.id, maxChars: args.maxChars }, inner),
        perform: async (action, rest, once) => {
          this.checkWorkingStep?.(tab.id);
          const input = { ...rest, tabId: tab.id };
          const opts = { settle: false, signal: inner };
          navigating = action === "navigate";
          try {
            switch (action) {
              case "click": return await this._click(input, opts);
              case "type": return await this._type(input, opts);
              case "select": return await this._select(input, opts);
              case "press": return await this._press(input, opts);
              case "scroll": return await this._scroll(input, inner);
              case "wait": return await this._wait(input, inner, once);
              case "navigate": return await this._navigate(input, inner);
            }
          } catch (error) {
            if (tab.pendingDialog) throw new Error("Browser dialog opened. Inspect the tab.");
            if (halt.signal.aborted) throw new Error("Page navigated. Take a new snapshot.");
            throw error;
          } finally { navigating = false; }
        }
      });
      if (!result.ok && halt.signal.aborted && !signal?.aborted && !tab.pendingDialog) {
        // A search or submit may already have navigated. Never replay the action.
        result.navigated = true;
        result.error = "Page navigated. Inspect the new page before continuing. Do not repeat the action.";
        if (args.snapshot === true) {
          this.checkWorkingStep?.(tab.id);
          await settlePage(this.cdp, tab.sessionId, { signal, quietMs: 150 });
          result.snapshot = await this._snapshot({ tabId: tab.id, maxChars: args.maxChars }, signal);
        }
      }
      return result;
    } finally { off(); }
  }

  async _eval(args, signal) {
    const tab = await this._resolveTab(args?.tabId, signal);
    this._assertNoBlockingDialog(tab);
    await this._refreshSecretLock(tab, signal);
    if (tab.secretLock) {
      throw new Error("Refused browser_eval: this tab holds a securely filled value. Submit, clear, or navigate away first.");
    }
    const expression = String(args?.expression || "");
    if (!expression.trim()) throw new Error("browser_eval requires a JavaScript `expression`.");
    this.payments.markScripted(tab);
    const res = await this.cdp.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: args?.awaitPromise !== false,
      },
      { sessionId: tab.sessionId, signal },
    );
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "JavaScript evaluation error";
      throw new Error(String(desc).slice(0, 600));
    }
    return { tabId: tab.id, value: res?.result?.value ?? null };
  }

  async _cdp(args, signal) {
    const tab = await this._resolveTab(args?.tabId, signal);
    await this._refreshSecretLock(tab, signal);
    if (tab.secretLock) {
      throw new Error("Refused browser_cdp: this tab holds a securely filled value. Submit, clear, or navigate away first.");
    }
    const method = String(args?.method || "").trim();
    if (isBlockedCdpMethod(method)) {
      throw new Error(`CDP method "${method}" is blocked on the built-in browser for security.`);
    }
    const params = args?.params && typeof args.params === "object" && !Array.isArray(args.params) ? args.params : {};
    if (method === "Page.navigate" && params.url) {
      await assertSafeNavigationUrl(params.url, { lookup: this.lookup, allowPrivate: this.allowPrivate });
    }
    const hooks = PASSIVE_CDP.has(method) ? null : this.payments.markScripted(tab);
    let result;
    try {
      result = await this.cdp.send(method, params, { sessionId: tab.sessionId, signal });
    } catch (error) {
      // A lost response can leave a registration without a removal handle.
      if (hooks && error.code !== -32601) hooks.unknown = true;
      throw error;
    }
    switch (method) {
      case 'Page.addScriptToEvaluateOnNewDocument':
      case 'Page.addScriptToEvaluateOnLoad':
        if (result?.identifier) hooks.scripts.set(result.identifier, method.replace('Page.add', 'Page.remove'));
        else hooks.unknown = true;
        break;
      case 'Page.removeScriptToEvaluateOnNewDocument':
      case 'Page.removeScriptToEvaluateOnLoad': hooks.scripts.delete(params.identifier); break;
      case 'Runtime.addBinding': hooks.bindings.add(params.name); break;
      case 'Runtime.removeBinding': hooks.bindings.delete(params.name); break;
      case 'Network.setRequestInterception': hooks.interception = params.patterns?.length !== 0; break;
      // Fetch is reserved for installNavigationGuard. Never disable that guard.
      case 'Fetch.enable': hooks.unknown = true; break;
    }
    return { tabId: tab.id, method, result };
  }

  async clearProfile() {
    await this.close();
    if (!this.dataDir) return { cleared: false, reason: "no_data_dir" };
    const persistentDir = join(this.dataDir, "browser-profile", "default");
    removePrivateProfileDir(persistentDir);
    return { cleared: true };
  }

  async close() {
    if (this.closing) return this.closing;
    const run = this._closeImpl();
    this.closing = run;
    try {
      await run;
    } finally {
      if (this.closing === run) this.closing = null;
    }
  }

  async _closeImpl() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const cdp = this.cdp;
    const child = this.child;
    const childExitPromise = this.childExitPromise;
    const profileDir = this.profileDir;
    const persistent = this.profilePersistent;
    this.cdp = null;
    this.child = null;
    this.childExitPromise = null;
    this.profileDir = null;
    this.profilePersistent = false;
    this.activeLaunch = null;
    for (const tabId of [...this.tabsById.keys()]) this._dropTab(tabId);

    const waitExit = async (ms) => {
      if (!child || child.exitCode !== null || child.signalCode !== null || !childExitPromise) return true;
      let timer;
      const done = await Promise.race([
        childExitPromise.then(() => true),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), ms);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      return done;
    };

    if (cdp && !cdp.closed) {
      try { await cdp.send("Browser.close", {}, { timeoutMs: 2500 }); } catch {}
      cdp.close("Built-in browser closed.");
    }
    if (child && !child.killed) {
      const exitedGracefully = await waitExit(2500);
      if (!exitedGracefully) {
        try { child.kill("SIGTERM"); } catch {}
        const exitedAfterTerm = await waitExit(1500);
        if (!exitedAfterTerm) {
          try { child.kill("SIGKILL"); } catch {}
          await waitExit(500);
        }
      }
    }
    if (profileDir && !persistent) removePrivateProfileDir(profileDir);
  }
}
