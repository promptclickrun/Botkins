// Eligible tab filtering, Botkins tab group management, DOM-first scripting automation,
// and ephemeral CDP/chrome.debugger fallback.
//
// Architecture (DOM-first, browser-use style):
// - Primary path uses `chrome.scripting.executeScript` with the injected isolated-world
//   DOM driver (`dist/dom-driver.js`), `world: "MAIN"` for `browser_eval`, and
//   `chrome.tabs.captureVisibleTab` for viewport screenshots.
// - Never attaches `chrome.debugger` during ordinary browsing, so tabs containing other
//   extensions' iframes (Proton Pass, 1Password, Bitwarden, Grammarly, etc.) work without
//   hitting Chrome's "Cannot access a chrome-extension:// URL of different extension" block.
// - Falls back to ephemeral `chrome.debugger` CDP sessions ONLY when required (fullPage
//   screenshots, CSP-blocked eval, raw `browser_cdp`, trusted input / file upload, or a
//   DOM path that reported failure) and ALWAYS detaches immediately in `finally`.
// - Respects `mode`:
//     "all":   every eligible ordinary tab (excluding chrome://, edge://, chrome-extension://,
//              devtools://, incognito, and user-paused tabs).
//     "group": only tabs in the orange "Botkins" tab group. Tabs opened by bots automatically land
//              in the group.

import { DRIVER_VERSION } from "./dom-driver.mjs";
import { viewTab, controlKey, clearEvents } from "./tab-view.mjs";
import { pause, runSequence, stopped, untilReady, validateCondition } from "../../desktop/desktop/browser/execution.mjs";
import { prepareDocumentLink } from "../../desktop/desktop/browser/link-webmcp.mjs";
import { orderProof } from "../../desktop/desktop/browser/order-proof.mjs";
import { destinationAllowed } from "./site.mjs";
import {
  PAYMENT_IFRAME_EXACT_HOSTS,
  evaluateCardFillFrameUrl,
  isAllowedCardFillFrameUrl,
  isAllowedPaymentIframeHost,
  isLoopbackHostname,
} from "./payment-allowlist.mjs";

export {
  PAYMENT_IFRAME_EXACT_HOSTS,
  evaluateCardFillFrameUrl,
  isAllowedCardFillFrameUrl,
  isAllowedPaymentIframeHost,
};

const BLOCKED_SCHEMES = ["chrome:", "edge:", "chrome-extension:", "devtools:", "view-source:", "chrome-untrusted:"];
const CDP_VERSION = "1.3";
const DOM_DRIVER_FILE = "dist/dom-driver.js";
const SECRET_TAB_ERROR = "This tab holds a securely filled value. Submit the form or navigate first.";
const PAYMENT_LOCKED_ERROR =
  "This tab holds an active payment credential and is payment-locked. For a new purchase, use payment_request on this same tab.";
const SECRET_TABS_SESSION_KEY = "botkinsSecretTabs";

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

function isStripeHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "stripe.com" || h.endsWith(".stripe.com");
}

function isAllowedStripeFrameUrl(url, allowLocalHttp) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && isStripeHost(parsed.hostname)) return true;
    if (allowLocalHttp && (parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopbackHost(parsed.hostname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isAllowedWebMcpFrameUrl(url, topOrigin, allowLocalHttp) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === "https:";
    const isAllowedLoopback = allowLocalHttp && (parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopbackHost(parsed.hostname);
    if (!isHttps && !isAllowedLoopback) return false;
    if (topOrigin && parsed.origin === topOrigin) return true;
    return isAllowedStripeFrameUrl(url, allowLocalHttp);
  } catch {
    return false;
  }
}

export function isEligibleUrl(url) {
  if (typeof url !== "string" || !url) return true; // newly created blank/loading tab
  const lower = url.toLowerCase();
  if (lower === "about:blank") return true;
  for (const scheme of BLOCKED_SCHEMES) {
    if (lower.startsWith(scheme)) return false;
  }
  return lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("file://");
}

export function isEligibleTab(tab, settings, groupId) {
  if (!tab || typeof tab.id !== "number") return false;
  if (tab.incognito) return false;
  const paused = Array.isArray(settings?.pausedTabIds) ? settings.pausedTabIds : [];
  if (paused.includes(tab.id)) return false;
  const url = tab.url || tab.pendingUrl || "";
  if (url && !isEligibleUrl(url)) return false;
  if (settings?.mode === "group") {
    return typeof groupId === "number" && tab.groupId === groupId;
  }
  return true;
}

export function isDifferentExtensionCdpError(err) {
  const msg = String(err?.message || err || "");
  return /cannot access a chrome-extension:\/\/.*different extension|cannot access a chrome-extension/i.test(msg);
}

export function formatCdpError(err, action = "this action") {
  if (err?.__botkinsCdpFormatted) return err;
  const msg = err instanceof Error ? err.message : String(err || "Chrome DevTools Protocol error");
  if (isDifferentExtensionCdpError(msg)) {
    const formatted = new Error(
      `Chrome blocked DevTools debugger access on this tab because another extension (such as Proton Pass, 1Password, Bitwarden, or Grammarly) injected a chrome-extension:// iframe. Standard DOM actions work without the debugger, but ${action} required CDP fallback. (${msg})`,
    );
    formatted.__botkinsCdpFormatted = true;
    return formatted;
  }
  return err instanceof Error ? err : new Error(msg);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function urlOrigin(url) {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : parsed.protocol;
  } catch {
    return "";
  }
}

function stripUrlHash(url) {
  const s = String(url || "");
  const idx = s.indexOf("#");
  return idx >= 0 ? s.slice(0, idx) : s;
}

function screenshotAbortedError(message) {
  const err = new Error(message);
  err.__botkinsScreenshotAborted = true;
  return err;
}

// Legacy page-provided implementations live in MAIN, not the extension world.
async function WEBMCP_INSPECT_LPT_FUNC() {
  try {
    const mc = globalThis.navigator?.modelContext;
    if (!mc) return { ok: true, webmcp: false };
    const tools = typeof mc.getTools === "function"
      ? await mc.getTools()
      : Array.isArray(mc.tools)
        ? mc.tools
        : typeof mc.listTools === "function"
          ? await mc.listTools()
          : [];
    const list = Array.isArray(tools) ? tools : Array.isArray(tools?.tools) ? tools.tools : [];
    const getTool = list.find((t) => t?.name === "get_link_pay_token_merchant");
    const setTool = list.find((t) => t?.name === "set_link_pay_token");
    if (!setTool) return { ok: true, webmcp: false };
    if (!getTool) return { ok: true, webmcp: true, supported: false, hasSetLpt: true };
    let res;
    if (typeof mc.callTool === "function") {
      res = await mc.callTool("get_link_pay_token_merchant", {});
    } else if (typeof getTool.execute === "function") {
      res = await getTool.execute({});
    } else if (typeof getTool.handler === "function") {
      res = await getTool.handler({});
    } else {
      return { ok: true, webmcp: false };
    }
    const text = typeof res === "string"
      ? res
      : typeof res?.merchant_account_id === "string"
        ? res.merchant_account_id
        : typeof res?.content?.[0]?.text === "string"
          ? res.content[0].text
          : String(res ?? "");
    const trimmed = text.trim();
    if (!trimmed || /no merchant available/i.test(trimmed)) {
      return { ok: true, webmcp: true, supported: false, reason: "No merchant available" };
    }
    const match = !res?.isError && trimmed.match(/^acct_[A-Za-z0-9_]{1,115}$/);
    return {
      ok: true,
      webmcp: true,
      supported: Boolean(match),
      ...(match && { merchantAccountId: match[0] }),
      merchantName: String(globalThis.document?.title || "").slice(0, 120),
    };
  } catch {
    return { ok: false, webmcp: false };
  }
}

// A prepared document tool is used once, only in the extension's isolated world.
// Legacy MAIN-world dispatch never receives or reads the prepared handle.
async function WEBMCP_SET_LPT_FUNC(token, guarded, pin) {
  try {
    if (pin) {
      const handle = globalThis.__botkinsLinkPay;
      if (handle?.pin !== pin) return { ok: false };
      delete globalThis.__botkinsLinkPay;
      const filled = await handle.apply(token);
      return { ok: filled, filled };
    }
    const mc = globalThis.navigator?.modelContext;
    if (!mc) return { ok: false, webmcp: false, code: "no_webmcp" };
    // Guarded fills cannot await a second page-provided tool discovery after
    // the final order check. Require a direct call and an explicit acknowledgement.
    if (guarded) {
      if (typeof mc.callTool !== "function") return { ok: false };
      const reply = await mc.callTool("set_link_pay_token", { link_pay_token: token });
      const filled = reply === true || reply?.ok === true || reply?.success === true || reply?.isError === false;
      return { ok: filled, filled };
    }
    const tools = typeof mc.getTools === "function"
      ? await mc.getTools()
      : Array.isArray(mc.tools)
        ? mc.tools
        : typeof mc.listTools === "function"
          ? await mc.listTools()
          : [];
    const list = Array.isArray(tools) ? tools : Array.isArray(tools?.tools) ? tools.tools : [];
    const setTool = list.find((t) => t?.name === "set_link_pay_token");
    if (!setTool) return { ok: false, webmcp: false, code: "no_webmcp" };
    let res;
    if (typeof mc.callTool === "function") {
      res = await mc.callTool("set_link_pay_token", { link_pay_token: token });
    } else if (typeof setTool.execute === "function") {
      res = await setTool.execute({ link_pay_token: token });
    } else if (typeof setTool.handler === "function") {
      res = await setTool.handler({ link_pay_token: token });
    } else {
      return { ok: false, webmcp: false, code: "no_webmcp" };
    }
    const text = typeof res === "string"
      ? res
      : typeof res?.content?.[0]?.text === "string"
        ? res.content[0].text
        : JSON.stringify(res ?? "");
    if (/required|error|invalid/i.test(text) && !/submitted/i.test(text)) {
      return { ok: false, webmcp: true, code: "webmcp_rejected" };
    }
    return { ok: true, webmcp: true, filled: true, method: "webmcp" };
  } catch {
    return { ok: false, webmcp: true };
  } finally {
    token = "";
  }
}

// Zero-closure function serialized by chrome.scripting.executeScript into target frame(s).
function DISPATCH_DRIVER_FUNC(action, payload, expectedVersion) {
  const driver = globalThis.__botkinsDomDriver;
  if (!driver || driver.version !== expectedVersion) {
    return { __needInstall: true };
  }
  return driver.dispatch(action, payload);
}

// Zero-closure function serialized by chrome.scripting.executeScript into world: "MAIN".
async function EVAL_MAIN_WORLD_FUNC(expression, awaitPromise) {
  try {
    let value;
    try {
      const fn = new Function(`"use strict"; return (\n${expression}\n);`);
      value = fn();
    } catch (syntaxErr) {
      if (syntaxErr instanceof SyntaxError) {
        value = (0, eval)(expression);
      } else {
        throw syntaxErr;
      }
    }
    if (
      awaitPromise &&
      value &&
      (typeof value === "object" || typeof value === "function") &&
      typeof value.then === "function"
    ) {
      value = await value;
    }
    if (value === undefined) return { ok: true, value: null };
    try {
      return { ok: true, value: JSON.parse(JSON.stringify(value)) };
    } catch {
      return { ok: true, value: String(value) };
    }
  } catch (err) {
    const name = err?.name || "";
    const message = err instanceof Error ? err.message : String(err);
    const cspBlocked =
      name === "EvalError" ||
      /unsafe-eval|Content Security Policy|EvalError/i.test(message);
    return { ok: false, cspBlocked, error: message };
  }
}

// Minimal CDP fallback expressions (only used if chrome.scripting cannot run on a page).
const CDP_SNAPSHOT_EXPR = (maxChars) => `(() => {
  const MAX = ${Math.min(Math.max(Number(maxChars) || 12000, 1000), 50000)};
  const visible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const selector = 'a[href], button, input:not([type="hidden"]), textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], [contenteditable="true"]';
  const nodes = [...document.querySelectorAll(selector)].filter(visible).slice(0, 180);
  const elements = [];
  let idx = 0;
  for (const el of nodes) {
    const ref = 'e' + (++idx);
    try { el.setAttribute('data-botkins-ref', ref); } catch {}
    const r = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const isPw = tag === 'input' && (el.type || '').toLowerCase() === 'password';
    const name = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || el.getAttribute('placeholder') || (isPw ? '' : el.value) || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    const box = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    const entry = {
      ref,
      tag,
      role: el.getAttribute('role') || tag,
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      box,
    };
    if (el.type && tag === 'input') entry.type = el.type;
    if (name) { entry.name = name; entry.text = name; }
    if (isPw) { entry.hasValue = Boolean(el.value); entry.valueState = el.value ? 'filled' : 'empty'; }
    else if (tag === 'input' || tag === 'textarea' || tag === 'select') entry.value = String(el.value || '').slice(0, 200);
    if (tag === 'a' && el.href) entry.href = String(el.href).slice(0, 200);
    if (el.disabled) entry.disabled = true;
    elements.push(entry);
  }
  const rawText = (document.body?.innerText || '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
  return {
    url: location.href,
    title: document.title,
    viewport: { width: window.innerWidth, height: window.innerHeight, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) },
    text: rawText.slice(0, MAX),
    truncated: rawText.length > MAX,
    elements,
  };
})()`;

const CDP_FIND_ELEMENT_EXPR = ({ selector, ref, text }) => `(() => {
  const sel = ${JSON.stringify(selector || "")};
  const ref = ${JSON.stringify(ref || "")};
  const txt = ${JSON.stringify(text || "")};
  let el = null;
  if (ref) el = document.querySelector('[data-botkins-ref=' + JSON.stringify(ref) + ']');
  if (!el && sel) el = document.querySelector(sel);
  if (!el && txt) {
    const needle = txt.trim().toLowerCase();
    const candidates = [...document.querySelectorAll('a, button, [role="button"], [role="link"], [role="tab"], input[type="submit"], input[type="button"], label')];
    el = candidates.find((c) => ((c.innerText || c.getAttribute('aria-label') || c.value || '').trim().toLowerCase()) === needle)
      || candidates.find((c) => ((c.innerText || c.getAttribute('aria-label') || c.value || '').trim().toLowerCase()).includes(needle));
  }
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  return {
    tag: el.tagName.toLowerCase(),
    x: r.left + r.width / 2,
    y: r.top + r.height / 2,
    width: r.width,
    height: r.height,
  };
})()`;

const KEY_CODES = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
};

export function parseKeyCombo(combo) {
  const parts = String(combo || "").split("+").map((p) => p.trim()).filter(Boolean);
  let modifiers = 0;
  const main = parts.pop() || "Enter";
  for (const mod of parts) {
    const m = mod.toLowerCase();
    if (m === "alt" || m === "option") modifiers |= 1;
    else if (m === "control" || m === "ctrl") modifiers |= 2;
    else if (m === "meta" || m === "cmd" || m === "command") modifiers |= 4;
    else if (m === "shift") modifiers |= 8;
  }
  const known = KEY_CODES[main];
  if (known) return { ...known, modifiers };
  const ch = main;
  const upper = ch.toUpperCase();
  const code = ch.length === 1 && /[a-z]/i.test(ch) ? "Key" + upper : ch.length === 1 && /[0-9]/.test(ch) ? "Digit" + ch : ch;
  return {
    key: ch,
    code,
    windowsVirtualKeyCode: ch.length === 1 ? upper.charCodeAt(0) : 0,
    ...(ch.length === 1 && modifiers === 0 && { text: ch }),
    modifiers,
  };
}

function stripDataUrlPrefix(dataUrl) {
  const str = String(dataUrl || "");
  const idx = str.indexOf("base64,");
  return idx >= 0 ? str.slice(idx + 7) : str;
}

function frameTargetOptions(frame) {
  if (frame && typeof frame.documentId === "string" && frame.documentId) {
    return { documentIds: [frame.documentId] };
  }
  return { frameIds: [typeof frame?.frameId === "number" ? frame.frameId : 0] };
}

// Never spread the fill ask into an inspection. Only the assigned recipient frame
// may see a credential. The top document alone can attest to the approved order.
function proofArgs(args, phase, merchantAccountId = args.merchantAccountId) {
  return { phase, tabId: args.tabId, origin: args.origin, currency: args.currency,
    expectedAmount: args.expectedAmount, expectedOrder: args.expectedOrder, merchantAccountId };
}

const orderRefusal = () => ({ filled: false, submitted: false, secretTabProtected: false, submitRefused: "order_mismatch" });
const isPurchaseKey = key => typeof key === 'string' && /^botkins_[a-f0-9]{64}$/.test(key);

// Keep request identities scoped to this protected document and paired host.
function paymentOwner(info) {
  if (!info?.paymentToken || typeof info.paymentHost !== 'string' || !info.paymentHost || !Array.isArray(info.spent)) return {};
  return { paymentHost: info.paymentHost, spent: info.spent.filter(isPurchaseKey) };
}

export function wipeAskSecrets(ask) {
  if (!ask || typeof ask !== "object" || !ask.args || typeof ask.args !== "object") return;
  if (ask.tool === "screen.tab") {
    clearEvents(ask.args.events);
    delete ask.args.events;
  }
  if (ask.tool === "secure.fill" && Array.isArray(ask.args.fields)) {
    for (const f of ask.args.fields) {
      if (f && typeof f === "object") f.value = "";
    }
    ask.args.fields.length = 0;
  }
  if (ask.tool === "payment.lptFill") {
    ask.args.token = "";
    delete ask.args.token;
  }
  if (ask.tool === "payment.cardFill") {
    const card = ask.args.card;
    if (card && typeof card === "object") {
      for (const field of ["number", "cvc", "cvv", "cardholderName", "postalCode", "last4", "brand"]) {
        if (field in card) {
          card[field] = "";
          delete card[field];
        }
      }
      for (const field of ["expMonth", "expYear", "exp_month", "exp_year"]) {
        if (field in card) card[field] = 0;
      }
      if (card.billing_address && typeof card.billing_address === "object") {
        for (const k of Object.keys(card.billing_address)) {
          if (typeof card.billing_address[k] === "string") card.billing_address[k] = "";
          delete card.billing_address[k];
        }
        delete card.billing_address;
      }
    }
    delete ask.args.card;
  }
}

export class TabLockRegistry {
  constructor() {
    this.secretTabs = new Map(); // tabId -> { origin, urlNoHash, docToken, documentId, paymentToken, navigating }
    this.tabQueues = new Map(); // tabId -> Promise
    this.views = new Map();
    this.refMaps = new Set();
    this.tabNavGen = new Map(); // tabId -> number
    this.hydrated = false;
    this.hydratePromise = null;
    this.persistChain = Promise.resolve();
    this._lockGen = 0;
    this._watchersAttached = false;
    this._removedAttached = false;

    const expectedOf = (entry) => ({
      lockGen: entry.lockGen,
      docToken: entry.docToken,
      documentId: entry.documentId,
    });

    this._onTabUpdated = (tabId, changeInfo) => {
      if (typeof tabId !== "number") return;
      if (changeInfo?.status === "loading") {
        this.tabNavGen.set(tabId, (this.tabNavGen.get(tabId) || 0) + 1);
      }
      const entry = this.secretTabs.get(tabId);
      if (!entry) return;
      if (entry.paymentToken) {
        // Never clear a payment lock on same-document SPA path/query changes or loading ticks;
        // only clear on a confirmed cross-origin URL change here (same-origin document replacement
        // is handled via webNavigation.onCommitted or docToken/documentId verification).
        if (typeof changeInfo?.url === "string") {
          const nextOrigin = urlOrigin(changeInfo.url);
          if (nextOrigin && entry.origin && nextOrigin !== entry.origin) {
            void this.clear(tabId, expectedOf(entry)).catch(() => {});
          }
        }
        return;
      }
      if (typeof changeInfo?.url === "string") {
        const nextOrigin = urlOrigin(changeInfo.url);
        const nextUrlNoHash = stripUrlHash(changeInfo.url);
        if ((nextOrigin && nextOrigin !== entry.origin) || (entry.urlNoHash && nextUrlNoHash && nextUrlNoHash !== entry.urlNoHash)) {
          void this.clear(tabId, expectedOf(entry)).catch(() => {});
          return;
        }
      }
      if (changeInfo?.status === "loading") {
        entry.navigating = true;
        void this.persist().catch(() => {});
        return;
      }
      if (changeInfo?.status === "complete" && entry.navigating) {
        void this.clear(tabId, expectedOf(entry)).catch(() => {});
      }
    };

    this._onWebNavCommitted = (details) => {
      if (details?.frameId !== 0 || typeof details.tabId !== "number") return;
      this.tabNavGen.set(details.tabId, (this.tabNavGen.get(details.tabId) || 0) + 1);
      const entry = this.secretTabs.get(details.tabId);
      if (!entry) return;
      if (
        entry.paymentToken &&
        entry.documentId &&
        typeof details.documentId === "string" &&
        details.documentId &&
        details.documentId === entry.documentId
      ) {
        return;
      }
      void this.clear(details.tabId, expectedOf(entry)).catch(() => {});
    };

    this._onTabRemoved = (tabId) => {
      this.views.delete(tabId);
      void chrome.storage?.session?.remove?.(controlKey(tabId)).catch(() => {});
      this.tabNavGen.delete(tabId);
      void this.clear(tabId).catch(() => {});
    };

    if (typeof chrome !== "undefined" && chrome.tabs?.onRemoved) {
      chrome.tabs.onRemoved.addListener(this._onTabRemoved);
      this._removedAttached = true;
    }
  }

  syncWatchers() {
    if (typeof chrome === "undefined") return;
    const need = this.secretTabs.size > 0;
    if (need && !this._watchersAttached) {
      chrome.tabs?.onUpdated?.addListener?.(this._onTabUpdated);
      chrome.webNavigation?.onCommitted?.addListener?.(this._onWebNavCommitted);
      this._watchersAttached = true;
    } else if (!need && this._watchersAttached) {
      chrome.tabs?.onUpdated?.removeListener?.(this._onTabUpdated);
      chrome.webNavigation?.onCommitted?.removeListener?.(this._onWebNavCommitted);
      this._watchersAttached = false;
    }
  }

  _isMv3BrowserRuntime() {
    return typeof chrome !== "undefined" && Boolean(chrome.runtime?.id || chrome.storage);
  }

  async hydrate() {
    if (this.hydrated) return;
    if (!this.hydratePromise) {
      this.hydratePromise = (async () => {
        if (typeof chrome === "undefined" || typeof chrome.storage?.session?.get !== "function") {
          if (this._isMv3BrowserRuntime()) {
            const err = new Error("Cannot verify tab lock state: chrome.storage.session is unavailable.");
            err.secureCode = "payment_lock_failed";
            throw err;
          }
          this.hydrated = true;
          return;
        }
        const data = await chrome.storage.session.get(SECRET_TABS_SESSION_KEY);
        const saved = data?.[SECRET_TABS_SESSION_KEY];
        if (saved && typeof saved === "object") {
          for (const [k, v] of Object.entries(saved)) {
            const tabId = Number(k);
            if (!Number.isInteger(tabId)) continue;
            if (!v || typeof v !== "object" || typeof v.origin !== "string") continue;
            const existing = this.secretTabs.get(tabId);
            if (existing) {
              // Never downgrade an existing in-memory payment lock during hydration.
              if (!existing.paymentToken && v.paymentToken === true) {
                this.secretTabs.set(tabId, {
                  origin: v.origin || existing.origin,
                  urlNoHash: typeof v.urlNoHash === "string" ? v.urlNoHash : existing.urlNoHash || "",
                  docToken: typeof v.docToken === "string" ? v.docToken : existing.docToken || "",
                  documentId: typeof v.documentId === "string" ? v.documentId : existing.documentId || "",
                  paymentToken: true,
                  ...paymentOwner(v),
                  lockGen: ++this._lockGen,
                });
              }
              continue;
            }
            this.secretTabs.set(tabId, {
              origin: v.origin,
              urlNoHash: typeof v.urlNoHash === "string" ? v.urlNoHash : "",
              docToken: typeof v.docToken === "string" ? v.docToken : "",
              ...(typeof v.documentId === "string" && v.documentId ? { documentId: v.documentId } : {}),
              ...(v.paymentToken === true && { paymentToken: true }),
              ...paymentOwner(v),
              ...(v.navigating === true && v.paymentToken !== true && { navigating: true }),
              lockGen: ++this._lockGen,
            });
          }
          this.syncWatchers();
        }
        // Only mark hydrated once the session read has actually succeeded; on read failure,
        // hydrated remains false so callers fail closed and retry on the next turn.
        this.hydrated = true;
      })().finally(() => {
        this.hydratePromise = null;
      });
    }
    await this.hydratePromise;
  }

  persist({ requireDurable = false } = {}) {
    if (typeof chrome === "undefined" || typeof chrome.storage?.session?.set !== "function") {
      if (requireDurable && this._isMv3BrowserRuntime()) {
        const err = new Error("Cannot persist payment lock: chrome.storage.session is unavailable.");
        err.secureCode = "payment_lock_failed";
        return Promise.reject(err);
      }
      return Promise.resolve();
    }
    const write = async () => {
      const obj = {};
      for (const [tabId, entry] of this.secretTabs.entries()) {
        const { lockGen: _lockGen, ...persisted } = entry;
        obj[String(tabId)] = persisted;
      }
      if (requireDurable) {
        try {
          await chrome.storage.session.set({ [SECRET_TABS_SESSION_KEY]: obj });
        } catch {
          const err = new Error("Failed to persist payment tab lock to chrome.storage.session.");
          err.secureCode = "payment_lock_failed";
          throw err;
        }
      } else {
        try {
          await chrome.storage.session.set({ [SECRET_TABS_SESSION_KEY]: obj });
        } catch {}
      }
    };
    const next = this.persistChain.then(write, write);
    this.persistChain = next.catch(() => {});
    return next;
  }

  async mark(tabId, info, { requireDurable = false } = {}) {
    await this.hydrate();
    const existing = this.secretTabs.get(tabId);
    const lockGen = ++this._lockGen;
    let nextEntry;
    if (existing?.paymentToken === true && info?.paymentToken !== true) {
      // Never downgrade an active payment lock to a weaker secret-tab lock.
      nextEntry = {
        ...existing,
        origin: existing.origin || info?.origin || "",
        urlNoHash: existing.urlNoHash || info?.urlNoHash || "",
        docToken: existing.docToken || info?.docToken || "",
        ...(existing.documentId || info?.documentId ? { documentId: existing.documentId || info.documentId } : {}),
        paymentToken: true,
        lockGen,
      };
    } else {
      nextEntry = {
        origin: typeof info?.origin === "string" ? info.origin : "",
        urlNoHash: typeof info?.urlNoHash === "string" ? info.urlNoHash : "",
        docToken: typeof info?.docToken === "string" ? info.docToken : "",
        ...(typeof info?.documentId === "string" && info.documentId ? { documentId: info.documentId } : {}),
        ...(info?.paymentToken === true && { paymentToken: true }),
        ...paymentOwner(info),
        lockGen,
      };
    }
    this.secretTabs.set(tabId, nextEntry);
    this.syncWatchers();
    try {
      await this.persist({ requireDurable });
    } catch (err) {
      if (existing) {
        this.secretTabs.set(tabId, existing);
      } else {
        this.secretTabs.delete(tabId);
      }
      this.syncWatchers();
      throw err;
    }
  }

  async clear(tabId, expected = null) {
    await this.hydrate();
    const current = this.secretTabs.get(tabId);
    if (!current) return false;
    if (expected && typeof expected === "object") {
      if (expected.lockGen !== undefined && current.lockGen !== expected.lockGen) return false;
      if (expected.docToken !== undefined && current.docToken !== expected.docToken) return false;
      if (expected.documentId !== undefined && current.documentId !== expected.documentId) return false;
    }
    if (this.secretTabs.delete(tabId)) {
      this.syncWatchers();
      await this.persist();
      return true;
    }
    return false;
  }

  async withTabLock(tabId, fn, viewerHost = null) {
    if (typeof tabId !== "number") return await fn();
    const prev = this.tabQueues.get(tabId);
    const key = controlKey(tabId);
    const readOwner = async () => (await globalThis.chrome?.storage?.session?.get?.(key))?.[key];
    // A model ask arriving during Hand back must not slip through after the lock clears.
    const queuedOwner = prev && !viewerHost ? readOwner().catch(() => true) : null;
    let release;
    const current = new Promise((r) => (release = r));
    const tail = prev ? prev.then(() => current, () => current) : current;
    this.tabQueues.set(tabId, tail);
    if (prev) await prev;
    try {
      // All paired hosts share this queue. Check after draining, including for asks
      // that arrived while the first input was still waiting for the debugger.
      const owner = await queuedOwner || await readOwner();
      if (owner && owner !== viewerHost) throw new Error("The owner controls this tab. Wait for Hand back.");
      return await fn(owner);
    } finally {
      release();
      if (this.tabQueues.get(tabId) === tail) {
        this.tabQueues.delete(tabId);
      }
    }
  }
}

export class BrowserController {
  nextRef = 0;
  constructor({ getSettings, uploadScreenshot, testPaymentIframeOrigins = [], lockRegistry = null, serverId }) {
    this.serverId = serverId;
    this.getSettings = getSettings;
    this.uploadScreenshot = uploadScreenshot;
    this.locks = lockRegistry || new TabLockRegistry();
    this.submittedOrders = new Map(); // Per paired host, never shared through the lock registry.
    this.freshReviews = new Map();
    // Test-only constructor override for loopback cross-origin payment iframes; never populated from wire args.
    this.testPaymentIframeOrigins = Array.isArray(testPaymentIframeOrigins)
      ? testPaymentIframeOrigins
          .map((raw) => {
            try {
              const p = new URL(String(raw || "").trim());
              return (p.protocol === "http:" || p.protocol === "https:") && isLoopbackHostname(p.hostname)
                ? p.origin
                : "";
            } catch {
              return "";
            }
          })
          .filter(Boolean)
      : [];
    this.attached = new Set(); // active ephemeral debugger sessions
    this.cdpQueues = new Map(); // tabId -> Promise chain
    this.tabRefs = new Map(); // tabId -> Map<globalRef, { frameId, localRef, tag, type, role }>
    this.locks.refMaps.add(this.tabRefs);

    if (typeof chrome !== "undefined" && chrome.debugger?.onDetach) {
      chrome.debugger.onDetach.addListener((source) => {
        if (typeof source?.tabId === "number") {
          this.attached.delete(source.tabId);
        }
      });
    }
    if (typeof chrome !== "undefined" && chrome.tabs?.onRemoved) {
      chrome.tabs.onRemoved.addListener((tabId) => {
        this.tabRefs.delete(tabId);
        this.submittedOrders.delete(tabId);
        this.freshReviews.delete(tabId);
        this.attached.delete(tabId);
        void this.clearSecretTab(tabId);
      });
    }
  }

  get secretTabs() {
    return this.locks.secretTabs;
  }

  // Internal owner channel only. Never add this to run() or the batch action list.
  viewTab(args, signal) {
    return viewTab(this, args, signal);
  }

  get tabNavGen() {
    return this.locks.tabNavGen;
  }

  syncSecretWatchers() {
    this.locks.syncWatchers();
  }

  async hydrateSecretTabs() {
    await this.locks.hydrate();
  }

  persistSecretTabs(opts) {
    return this.locks.persist(opts);
  }

  async markSecretTab(tabId, info, opts) {
    await this.locks.mark(tabId, info, opts);
  }

  async clearSecretTab(tabId, expected) {
    await this.locks.clear(tabId, expected);
  }

  async isTabSecretBearing(tab) {
    if (!tab || typeof tab.id !== "number") return false;
    await this.hydrateSecretTabs();
    const entry = this.secretTabs.get(tab.id);
    if (!entry) return false;
    const expected = {
      lockGen: entry.lockGen,
      docToken: entry.docToken,
      documentId: entry.documentId,
    };

    const liveTab =
      typeof chrome !== "undefined" && typeof chrome.tabs?.get === "function"
        ? await chrome.tabs.get(tab.id).catch(() => tab)
        : tab;
    const currentUrl = liveTab?.url || "";
    const currentOrigin = urlOrigin(currentUrl);
    if (currentOrigin && entry.origin && currentOrigin !== entry.origin) {
      await this.clearSecretTab(tab.id, expected);
      return false;
    }

    if (entry.paymentToken) {
      // Survives MV3 SW restart and same-document SPA URL rewrites: clear ONLY on confirmed
      // cross-origin navigation (above), top-frame documentId change, or docToken change —
      // and ONLY if the checked lock generation/token still matches.
      if (entry.documentId && typeof chrome !== "undefined" && typeof chrome.webNavigation?.getAllFrames === "function") {
        try {
          const listed = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
          const topFrame = Array.isArray(listed) ? listed.find((f) => f?.frameId === 0) : null;
          if (topFrame && typeof topFrame.documentId === "string" && topFrame.documentId && topFrame.documentId !== entry.documentId) {
            const cleared = await this.locks.clear(tab.id, expected);
            return cleared ? false : Boolean(this.secretTabs.get(tab.id));
          }
        } catch {
          return true;
        }
      }
      if (entry.docToken && this.hasScripting()) {
        try {
          const { frames } = await this.execDriver(
            tab.id,
            "secretStatus",
            { docToken: entry.docToken },
            { frameIds: [0] },
          );
          const status = frames[0]?.result;
          if (status?.ok === true && status.sameDoc === false) {
            const cleared = await this.locks.clear(tab.id, expected);
            return cleared ? false : Boolean(this.secretTabs.get(tab.id));
          }
        } catch {
          // Fail closed while the tab is payment-locked.
          return true;
        }
      }
      return true;
    }

    const currentUrlNoHash = stripUrlHash(currentUrl);
    if (entry.urlNoHash && currentUrlNoHash && currentUrlNoHash !== entry.urlNoHash) {
      const cleared = await this.locks.clear(tab.id, expected);
      return cleared ? false : Boolean(this.secretTabs.get(tab.id));
    }

    if (entry.navigating && tab.status === "complete") {
      const cleared = await this.locks.clear(tab.id, expected);
      return cleared ? false : Boolean(this.secretTabs.get(tab.id));
    }

    if (this.hasScripting()) {
      try {
        const { frames } = await this.execDriver(
          tab.id,
          "secretStatus",
          { docToken: entry.docToken },
          { frameIds: [0] },
        );
        const status = frames[0]?.result;
        if (status?.ok === true) {
          if (!status.sameDoc || status.active === false) {
            const cleared = await this.locks.clear(tab.id, expected);
            return cleared ? false : Boolean(this.secretTabs.get(tab.id));
          }
          return true;
        }
      } catch {
        // Fail closed while the tab is marked secret-bearing.
        return true;
      }
    }

    return true;
  }

  async isTabPaymentLocked(tab) {
    if (!tab || typeof tab.id !== "number") return false;
    await this.hydrateSecretTabs();
    const entry = this.secretTabs.get(tab.id);
    if (!entry?.paymentToken) return false;
    return await this.isTabSecretBearing(tab);
  }

  async assertNotPaymentLocked(tab) {
    if (await this.isTabPaymentLocked(tab)) {
      const err = new Error(PAYMENT_LOCKED_ERROR);
      err.code = "payment_tab_locked";
      throw err;
    }
  }

  async assertNotSecretBearing(tab) {
    await this.assertNotPaymentLocked(tab);
    if (await this.isTabSecretBearing(tab)) {
      const err = new Error(SECRET_TAB_ERROR);
      err.code = "secret_tab_restricted";
      throw err;
    }
  }

  async findBotkinsGroup(windowId) {
    if (!chrome.tabGroups?.query) return null;
    const settings = await this.getSettings();
    const title = settings.groupName || "Botkins";
    const groups = await chrome.tabGroups.query(typeof windowId === "number" ? { windowId, title } : { title });
    return groups[0]?.id ?? null;
  }

  async ensureTabInGroup(tabId, windowId) {
    if (!chrome.tabs?.group || !chrome.tabGroups?.update) return null;
    const settings = await this.getSettings();
    let groupId = await this.findBotkinsGroup(windowId);
    if (groupId != null) {
      await chrome.tabs.group({ groupId, tabIds: [tabId] });
      return groupId;
    }
    groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(groupId, {
      title: settings.groupName || "Botkins",
      color: settings.groupColor || "orange",
      collapsed: false,
    });
    return groupId;
  }

  async detachAllExcept(keepIds = new Set()) {
    for (const tabId of [...this.attached]) {
      if (keepIds.has(tabId)) continue;
      await this.detach(tabId);
    }
  }

  async detach(tabId) {
    this.attached.delete(tabId);
    try {
      await chrome.debugger?.detach?.({ tabId });
    } catch {}
  }

  // Runs a CDP session ephemerally and ALWAYS detaches in `finally` so no debugger
  // is ever left attached to the tab.
  async withDebugger(tabId, fn, actionDesc = "this action", retry = true) {
    const prev = this.cdpQueues.get(tabId) || Promise.resolve();
    let release;
    const current = new Promise((r) => (release = r));
    this.cdpQueues.set(tabId, prev.then(() => current));

    await prev;
    let shouldDetach = false;
    const attachOnce = async () => {
      try {
        await chrome.debugger.attach({ tabId }, CDP_VERSION);
        this.attached.add(tabId);
        shouldDetach = true;
      } catch (err) {
        const msg = String(err?.message || err || "");
        if (/already attached/i.test(msg) && !/another debugger/i.test(msg)) {
          this.attached.add(tabId);
          shouldDetach = true;
        } else {
          throw formatCdpError(err, actionDesc);
        }
      }
    };
    try {
      if (!chrome.debugger?.attach || !chrome.debugger?.sendCommand) {
        throw new Error("chrome.debugger API is unavailable.");
      }
      await attachOnce();
      return await fn(async (method, params = {}) => {
        try {
          return await chrome.debugger.sendCommand({ tabId }, method, params);
        } catch (err) {
          const msg = String(err?.message || err || "");
          // Background tabs (active: false) can briefly lose debugger attachment across
          // navigation / RenderFrameHost swaps right after attach; re-attach once and retry.
          if (retry && /debugger is not attached/i.test(msg)) {
            this.attached.delete(tabId);
            await attachOnce();
            try {
              return await chrome.debugger.sendCommand({ tabId }, method, params);
            } catch (retryErr) {
              throw formatCdpError(retryErr, actionDesc);
            }
          }
          throw formatCdpError(err, actionDesc);
        }
      });
    } catch (err) {
      throw formatCdpError(err, actionDesc);
    } finally {
      if (shouldDetach) {
        await this.detach(tabId);
      }
      release();
      if (this.cdpQueues.get(tabId) === current) {
        this.cdpQueues.delete(tabId);
      }
    }
  }

  async cdp(tabId, method, params = {}, actionDesc = `CDP ${method}`) {
    return await this.withDebugger(tabId, (send) => send(method, params), actionDesc);
  }

  async evaluateCdp(tabId, expression, awaitPromise = true, actionDesc = "JavaScript evaluation") {
    return await this.withDebugger(
      tabId,
      async (send) => {
        const res = await send("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise,
          userGesture: true,
        });
        if (res?.exceptionDetails) {
          const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Script evaluation failed";
          throw new Error(msg);
        }
        return res?.result?.value;
      },
      actionDesc,
    );
  }

  hasScripting() {
    return typeof chrome !== "undefined" && typeof chrome.scripting?.executeScript === "function";
  }

  async executeScripting(target, spec) {
    if (!this.hasScripting()) {
      throw new Error("chrome.scripting API is unavailable.");
    }
    return await chrome.scripting.executeScript({ target, ...spec });
  }

  // Runs a DOM driver action in the target frame(s), automatically injecting
  // `dist/dom-driver.js` whenever a frame does not yet have the current driver installed.
  async execDriver(tabId, action, payload = {}, { allFrames = false, frameIds = null, documentIds = null } = {}) {
    const pinnedDocumentIds = Array.isArray(documentIds) && documentIds.length > 0 ? documentIds : null;
    let target = pinnedDocumentIds
      ? { tabId, documentIds: pinnedDocumentIds }
      : frameIds
        ? { tabId, frameIds }
        : allFrames
          ? { tabId, allFrames: true }
          : { tabId, frameIds: [0] };
    let usedAllFrames = Boolean(allFrames && !frameIds && !pinnedDocumentIds);
    const canFallbackToTop = (tgt) =>
      !pinnedDocumentIds &&
      (Boolean(tgt?.allFrames) ||
        (usedAllFrames && Array.isArray(tgt?.frameIds) && !(tgt.frameIds.length === 1 && tgt.frameIds[0] === 0)));

    const invoke = async (tgt, act, data) => {
      try {
        return await this.executeScripting(tgt, {
          func: DISPATCH_DRIVER_FUNC,
          args: [act, data, DRIVER_VERSION],
        });
      } catch (err) {
        if (canFallbackToTop(tgt)) {
          usedAllFrames = false;
          target = { tabId, frameIds: [0] };
          return await this.executeScripting(target, {
            func: DISPATCH_DRIVER_FUNC,
            args: [act, data, DRIVER_VERSION],
          });
        }
        throw err;
      }
    };

    let results = (await invoke(target, action, payload)) || [];
    const needingInstall = results.filter((r) => r?.result?.__needInstall === true);

    if (needingInstall.length > 0) {
      const installDocumentIds = pinnedDocumentIds
        ? needingInstall.map((r) => r.documentId).filter((id) => typeof id === "string" && id)
        : [];
      const installFrameIds = !pinnedDocumentIds
        ? needingInstall.map((r) => r.frameId).filter((id) => typeof id === "number")
        : [];
      let installTarget =
        installDocumentIds.length > 0
          ? { tabId, documentIds: installDocumentIds }
          : pinnedDocumentIds
            ? target
            : installFrameIds.length > 0
              ? { tabId, frameIds: installFrameIds }
              : target;
      try {
        await this.executeScripting(installTarget, { files: [DOM_DRIVER_FILE] });
      } catch (err) {
        if (canFallbackToTop(installTarget)) {
          usedAllFrames = false;
          installTarget = { tabId, frameIds: [0] };
          await this.executeScripting(installTarget, { files: [DOM_DRIVER_FILE] });
        } else {
          throw err;
        }
      }
      const rerunPayload =
        action === "snapshot" && !usedAllFrames
          ? { ...payload, traverseSameOriginIframes: true }
          : payload;
      const rerunResults = (await invoke(installTarget, action, rerunPayload)) || [];
      const rerunByFrame = new Map(rerunResults.map((r) => [r?.documentId || (r?.frameId ?? 0), r]));
      results = results.map((r) => {
        const key = r?.documentId || (r?.frameId ?? 0);
        return r?.result?.__needInstall && rerunByFrame.has(key) ? rerunByFrame.get(key) : r;
      });
    }

    const normalized = results
      .filter((r) => r && r.result != null && r.result.__needInstall !== true)
      .map((r) => ({
        frameId: typeof r.frameId === "number" ? r.frameId : 0,
        ...(typeof r.documentId === "string" && r.documentId ? { documentId: r.documentId } : {}),
        result: r.result,
      }))
      .sort((a, b) => (a.frameId === 0 ? -1 : b.frameId === 0 ? 1 : a.frameId - b.frameId));

    return { frames: normalized, usedAllFrames };
  }

  async findTargetFrame(tabId, query) {
    if (query.ref) {
      const mapped = this.tabRefs.get(tabId)?.get(query.ref);
      if (mapped) return { frameId: mapped.frameId, localRef: mapped.localRef };
    }
    const { frames } = await this.execDriver(tabId, "probe", query, { allFrames: true });
    const hit = frames.find((f) => f.result?.found === true);
    if (hit) return { frameId: hit.frameId, localRef: query.ref };
    return null;
  }

  async resolveTab(tabId) {
    const settings = await this.getSettings();
    if (settings.enabled === false) throw new Error("Browser control is paused.");
    if (tabId != null && (!Number.isSafeInteger(tabId) || tabId < 0)) throw new Error("Invalid tab id.");
    const groupId = settings.mode === "group" ? await this.findBotkinsGroup() : null;
    if (typeof tabId === "number") {
      const tab = await chrome.tabs.get(tabId);
      if (!isEligibleTab(tab, settings, groupId)) {
        throw new Error(
          settings.mode === "group"
            ? `Tab ${tabId} is not in the "${settings.groupName || "Botkins"}" tab group or is paused/restricted.`
            : `Tab ${tabId} is paused, incognito, or an internal browser page.`,
        );
      }
      return tab;
    }
    const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const eligibleActive = activeTabs.find((tab) => isEligibleTab(tab, settings, groupId));
    if (eligibleActive) return eligibleActive;
    const allTabs = await chrome.tabs.query({});
    const eligible = allTabs.filter((tab) => isEligibleTab(tab, settings, groupId));
    if (eligible.length) return eligible[0];
    throw new Error(
      settings.mode === "group"
        ? `No open tab in the "${settings.groupName || "Botkins"}" tab group. Use browser_open to open one, or switch access mode to All tabs in the extension.`
        : "No eligible browser tab is open. Use browser_open to open one.",
    );
  }

  async waitForLoad(tabId, timeoutMs = 10_000, expectedUrl = "") {
    const expectNavigated = /^https?:\/\//i.test(String(expectedUrl || ""));
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const tab = await chrome.tabs.get(tabId);
        const currentUrl = String(tab.url || "");
        const stillInitialBlank =
          expectNavigated &&
          (!currentUrl || currentUrl === "about:blank") &&
          Boolean(tab.pendingUrl);
        if (tab.status === "complete" && !stillInitialBlank) return tab;
      } catch {
        return null;
      }
      await sleep(150);
    }
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      return null;
    }
  }

  async runSnapshot(tab, args) {
    const maxChars = Math.min(Math.max(Number(args.maxChars) || 12000, 1000), 50000);
    if (this.hasScripting()) {
      try {
        const { frames, usedAllFrames } = await this.execDriver(
          tab.id,
          "snapshot",
          {
            maxChars,
            maxElements: 200,
            traverseSameOriginIframes: false,
            includeBlankIframes: true,
          },
          { allFrames: true },
        );

        // If allFrames fell back to top frame only, re-run snapshot allowing same-origin iframe traversal.
        let frameSnapshots = frames;
        if (!usedAllFrames && frames.length === 1 && frames[0].frameId === 0) {
          const retry = await this.execDriver(
            tab.id,
            "snapshot",
            {
              maxChars,
              maxElements: 200,
              traverseSameOriginIframes: true,
              includeBlankIframes: true,
            },
            { frameIds: [0] },
          );
          if (retry.frames.length) frameSnapshots = retry.frames;
        }

        if (frameSnapshots.length > 0) {
          const top = frameSnapshots.find((f) => f.frameId === 0) || frameSnapshots[0];
          const refMap = new Map();
          const elements = [];
          const textParts = [];
          const previous = new Map([...(this.tabRefs.get(tab.id) || [])].map(([ref, f]) => [
            JSON.stringify([f.frameId, f.docToken, f.localRef]), ref,
          ]));

          for (const frame of frameSnapshots) {
            const snap = frame.result;
            if (!snap) continue;
            // Skip about:blank / about:srcdoc subframes because their parent frame already walked them.
            const frameUrlLower = String(snap.url || "").toLowerCase();
            if (frame.frameId !== 0 && (frameUrlLower === "about:blank" || frameUrlLower === "about:srcdoc")) {
              continue;
            }
            if (snap.text) {
              textParts.push(frame.frameId === 0 ? snap.text : `[frame ${frame.frameId}: ${snap.url || "subframe"}]\n${snap.text}`);
            }
            for (const el of snap.elements || []) {
              if (elements.length >= 250) break;
              const globalRef = previous.get(JSON.stringify([frame.frameId, snap.docToken, el.ref])) || "e" + ++this.nextRef;
              refMap.set(globalRef, {
                frameId: frame.frameId,
                documentId: frame.documentId,
                docToken: snap.docToken,
                localRef: el.ref,
                tag: el.tag,
                type: el.type || "",
                role: el.role || "",
              });
              const out = { ...el, ref: globalRef };
              if (frame.frameId !== 0) {
                out.frameId = frame.frameId;
                if (snap.url && snap.url !== top.result?.url) out.frameUrl = snap.url.slice(0, 200);
              }
              elements.push(out);
            }
          }

          this.tabRefs.set(tab.id, refMap);
          const combinedText = textParts.join("\n\n").trim();
          return {
            tabId: tab.id,
            url: top.result?.url || tab.url || "",
            title: top.result?.title || tab.title || "",
            viewport: top.result?.viewport || { width: 0, height: 0, scrollX: 0, scrollY: 0 },
            text: combinedText.slice(0, maxChars),
            truncated: combinedText.length > maxChars || Boolean(top.result?.truncated),
            elements,
            ...(frameSnapshots.length > 1 && { frames: frameSnapshots.length }),
          };
        }
      } catch {
        // Fall through to ephemeral CDP fallback only when scripting fails and tab is not secret-bearing.
      }
    }

    await this.assertNotSecretBearing(tab);
    const snap = await this.evaluateCdp(tab.id, CDP_SNAPSHOT_EXPR(maxChars), false, "page snapshot");
    this.tabRefs.delete(tab.id);
    return { tabId: tab.id, ...(snap || {}) };
  }

  async runScreenshot(tab, args) {
    const quality = Math.min(Math.max(Number(args.quality) || 70, 20), 90);
    const targetTabId = tab.id;
    const targetWindowId = tab.windowId;
    const expectedUrl = tab.url || tab.pendingUrl || "";
    const expectedOrigin = urlOrigin(expectedUrl);
    let b64 = null;
    let verifiedTab = tab;

    const assertTargetTabStable = async (phase) => {
      let activeAfter;
      let currentTab;
      try {
        [activeAfter] = await chrome.tabs.query({ active: true, windowId: targetWindowId });
        currentTab = await chrome.tabs.get(targetTabId);
      } catch {
        throw screenshotAbortedError(
          `Screenshot discarded: could not verify target tab ${targetTabId} in window ${targetWindowId} ${phase}.`,
        );
      }
      if (!activeAfter || activeAfter.id !== targetTabId) {
        throw screenshotAbortedError(
          `Screenshot discarded: active tab in window ${targetWindowId} changed away from target tab ${targetTabId} ${phase}.`,
        );
      }
      if (!currentTab || currentTab.windowId !== targetWindowId || currentTab.active === false) {
        throw screenshotAbortedError(
          `Screenshot discarded: target tab ${targetTabId} is no longer active in window ${targetWindowId} ${phase}.`,
        );
      }
      const currentUrl = currentTab.url || currentTab.pendingUrl || "";
      const pendingMismatch =
        typeof currentTab.pendingUrl === "string" &&
        currentTab.pendingUrl.length > 0 &&
        currentTab.pendingUrl !== expectedUrl;
      if (pendingMismatch || currentUrl !== expectedUrl || urlOrigin(currentUrl) !== expectedOrigin) {
        throw screenshotAbortedError(
          `Screenshot discarded: target tab ${targetTabId} URL or origin changed ${phase}.`,
        );
      }
      return currentTab;
    };

    if (args.fullPage === true) {
      const shot = await this.cdp(
        targetTabId,
        "Page.captureScreenshot",
        { format: "jpeg", quality, captureBeyondViewport: true },
        "full-page screenshot (try fullPage: false for a viewport screenshot without the debugger)",
      );
      b64 = shot?.data || null;
    } else if (typeof chrome.tabs?.captureVisibleTab === "function") {
      let prevActiveId = null;
      let sawInterference = false;
      try {
        let preTab;
        try {
          preTab = await chrome.tabs.get(targetTabId);
        } catch {
          throw screenshotAbortedError(
            `Screenshot discarded: target tab ${targetTabId} is no longer available before capture.`,
          );
        }
        const preUrl = preTab.url || preTab.pendingUrl || "";
        const prePendingMismatch =
          typeof preTab.pendingUrl === "string" &&
          preTab.pendingUrl.length > 0 &&
          preTab.pendingUrl !== expectedUrl;
        if (
          preTab.windowId !== targetWindowId ||
          prePendingMismatch ||
          preUrl !== expectedUrl ||
          urlOrigin(preUrl) !== expectedOrigin
        ) {
          throw screenshotAbortedError(
            `Screenshot discarded: target tab ${targetTabId} changed window or URL before capture.`,
          );
        }

        let latestPreTab = preTab;
        const [activeBefore] = await chrome.tabs.query({ active: true, windowId: targetWindowId });
        if (!activeBefore || activeBefore.id !== targetTabId) {
          if (activeBefore && activeBefore.id !== targetTabId) prevActiveId = activeBefore.id;
          await chrome.tabs.update(targetTabId, { active: true });
          await sleep(80);
          latestPreTab = await assertTargetTabStable("before capture");
        }

        const initialStatus = latestPreTab.status;
        const MAX_CAPTURE_ATTEMPTS = 2;
        const addListener = (event, fn) => {
          if (typeof event?.addListener === "function") event.addListener(fn);
        };
        const removeListener = (event, fn) => {
          if (typeof event?.removeListener === "function") event.removeListener(fn);
        };

        for (let attempt = 0; attempt < MAX_CAPTURE_ATTEMPTS; attempt++) {
          let generation = 0;
          const startGeneration = generation;
          let dirtyReason = null;
          let canRetry = true;
          let targetWindowFocused = null;

          const markDirty = (reason, retryable = true) => {
            generation += 1;
            if (!dirtyReason || (!retryable && canRetry)) {
              dirtyReason = reason;
            }
            if (!retryable) canRetry = false;
          };

          const onActivated = (activeInfo) => {
            if (!activeInfo || activeInfo.windowId === targetWindowId || activeInfo.tabId === targetTabId) {
              markDirty(`active tab in window ${targetWindowId} changed during capture`, true);
            }
          };

          const onFocusChanged = (windowId) => {
            const focusedNow = windowId === targetWindowId;
            if (targetWindowFocused === null || targetWindowFocused || focusedNow) {
              markDirty(`window ${targetWindowId} focus changed during capture`, true);
            }
            targetWindowFocused = focusedNow;
          };

          const onUpdated = (tabId, changeInfo, updatedTab) => {
            if (tabId !== targetTabId) return;
            if (updatedTab?.windowId !== undefined && updatedTab.windowId !== targetWindowId) {
              markDirty(`target tab ${targetTabId} moved out of window ${targetWindowId} during capture`, false);
              return;
            }
            if (typeof changeInfo?.url === "string") {
              markDirty(`target tab ${targetTabId} URL changed during capture`, false);
              return;
            }
            if (changeInfo?.status === "loading") {
              markDirty(`target tab ${targetTabId} started navigating during capture`, false);
              return;
            }
            if (changeInfo?.status === "complete") {
              markDirty(
                `target tab ${targetTabId} finished navigating during capture`,
                initialStatus !== "complete",
              );
            }
          };

          const onDetached = (tabId) => {
            if (tabId === targetTabId) {
              markDirty(`target tab ${targetTabId} was detached from window ${targetWindowId} during capture`, false);
            }
          };

          const onRemoved = (tabId) => {
            if (tabId === targetTabId) {
              markDirty(`target tab ${targetTabId} was closed during capture`, false);
            }
          };

          addListener(chrome.tabs?.onActivated, onActivated);
          addListener(chrome.windows?.onFocusChanged, onFocusChanged);
          addListener(chrome.tabs?.onUpdated, onUpdated);
          addListener(chrome.tabs?.onDetached, onDetached);
          addListener(chrome.tabs?.onRemoved, onRemoved);

          let dataUrl = null;
          try {
            if (typeof chrome.windows?.get === "function") {
              try {
                const win = await chrome.windows.get(targetWindowId);
                if (generation === startGeneration && typeof win?.focused === "boolean") {
                  targetWindowFocused = win.focused;
                }
              } catch {}
            }

            await assertTargetTabStable("before capture");
            if (generation !== startGeneration) {
              sawInterference = true;
              if (canRetry && attempt + 1 < MAX_CAPTURE_ATTEMPTS) continue;
              throw screenshotAbortedError(
                `Screenshot discarded: ${dirtyReason || `active tab in window ${targetWindowId} changed during capture`}.`,
              );
            }

            try {
              dataUrl = await chrome.tabs.captureVisibleTab(targetWindowId, { format: "jpeg", quality });
            } catch (capErr) {
              if (generation !== startGeneration) {
                sawInterference = true;
                if (canRetry && attempt + 1 < MAX_CAPTURE_ATTEMPTS) continue;
                throw screenshotAbortedError(
                  `Screenshot discarded: ${dirtyReason || `active tab in window ${targetWindowId} changed during capture`}.`,
                );
              }
              throw capErr;
            }

            if (generation !== startGeneration) {
              // Explicitly discard captured image data whenever a tab/window/navigation event arrived.
              dataUrl = null;
              sawInterference = true;
              if (canRetry && attempt + 1 < MAX_CAPTURE_ATTEMPTS) continue;
              throw screenshotAbortedError(
                `Screenshot discarded: ${dirtyReason || `active tab in window ${targetWindowId} changed during capture`}.`,
              );
            }

            try {
              verifiedTab = await assertTargetTabStable("during capture");
            } catch (verifyErr) {
              dataUrl = null;
              throw verifyErr;
            }

            if (generation !== startGeneration) {
              dataUrl = null;
              sawInterference = true;
              if (canRetry && attempt + 1 < MAX_CAPTURE_ATTEMPTS) continue;
              throw screenshotAbortedError(
                `Screenshot discarded: ${dirtyReason || `active tab in window ${targetWindowId} changed during capture`}.`,
              );
            }

            b64 = stripDataUrlPrefix(dataUrl);
            break;
          } finally {
            removeListener(chrome.tabs?.onActivated, onActivated);
            removeListener(chrome.windows?.onFocusChanged, onFocusChanged);
            removeListener(chrome.tabs?.onUpdated, onUpdated);
            removeListener(chrome.tabs?.onDetached, onDetached);
            removeListener(chrome.tabs?.onRemoved, onRemoved);
          }
        }
      } catch (err) {
        if (err?.__botkinsScreenshotAborted) throw err;
        await assertTargetTabStable("during capture");
        // Fall back to ephemeral CDP viewport capture only if captureVisibleTab fails while target tab is still active and unchanged.
        const shot = await this.cdp(targetTabId, "Page.captureScreenshot", { format: "jpeg", quality }, "viewport screenshot fallback");
        b64 = shot?.data || null;
      } finally {
        if (prevActiveId != null && !sawInterference) {
          const [activeNow] = await chrome.tabs.query({ active: true, windowId: targetWindowId }).catch(() => []);
          if (!activeNow || activeNow.id === targetTabId) {
            await chrome.tabs.update(prevActiveId, { active: true }).catch(() => {});
          }
        }
      }
    } else {
      const shot = await this.cdp(targetTabId, "Page.captureScreenshot", { format: "jpeg", quality }, "screenshot");
      b64 = shot?.data || null;
    }

    if (!b64) throw new Error("Screenshot capture returned no image data.");
    const path = await this.uploadScreenshot(b64, `browser-tab-${targetTabId}.jpg`, "image/jpeg");
    return {
      tabId: targetTabId,
      url: verifiedTab.url || tab.url || "",
      title: verifiedTab.title || tab.title || "",
      format: "jpeg",
      path,
    };
  }

  async clickViaCdp(tab, args, hintCoords = null) {
    return await this.withDebugger(
      tab.id,
      async (send) => {
        let x = Number.isFinite(hintCoords?.x) ? hintCoords.x : Number(args.x);
        let y = Number.isFinite(hintCoords?.y) ? hintCoords.y : Number(args.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          const evalRes = await send("Runtime.evaluate", {
            expression: CDP_FIND_ELEMENT_EXPR(args),
            returnByValue: true,
            awaitPromise: false,
            userGesture: true,
          });
          const found = evalRes?.result?.value;
          if (!found) throw new Error("Element not found for click.");
          x = found.x;
          y = found.y;
        }
        const clicks = args.doubleClick ? 2 : 1;
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        for (let i = 1; i <= clicks; i++) {
          await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: i });
          await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: i });
        }
        await sleep(150);
        const after = await chrome.tabs.get(tab.id).catch(() => tab);
        return { clicked: true, tabId: tab.id, x: Math.round(x), y: Math.round(y), url: after.url || "", title: after.title || "" };
      },
      "trusted click fallback",
    );
  }

  async runClick(tab, args, batch = false) {
    if (this.hasScripting()) {
      try {
        let domRes = null;
        if (args.ref) {
          const mapped = this.tabRefs.get(tab.id)?.get(args.ref);
          if (mapped) {
            const { frames } = await this.execDriver(
              tab.id,
              "click",
              { ref: mapped.localRef, doubleClick: Boolean(args.doubleClick), expectedDoc: mapped.docToken },
              frameTargetOptions(mapped),
            );
            domRes = frames[0]?.result || null;
          } else {
            throw new Error("Stale ref. Take a new snapshot.");
          }
        } else if (args.selector || args.text) {
          const payload = { selector: args.selector, text: args.text, doubleClick: Boolean(args.doubleClick), expectedDoc: batch?.docToken };
          const topRun = await this.execDriver(tab.id, "click", payload, { frameIds: [0] });
          domRes = topRun.frames[0]?.result || null;
          if (!batch && !domRes?.ok && !domRes?.found && !domRes?.needsCdp) {
            const hit = await this.findTargetFrame(tab.id, { selector: args.selector, text: args.text });
            if (hit && hit.frameId !== 0) {
              const subRun = await this.execDriver(tab.id, "click", payload, { frameIds: [hit.frameId] });
              domRes = subRun.frames[0]?.result || domRes;
            }
          }
        } else if (Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y))) {
          const topRun = await this.execDriver(
            tab.id,
            "click",
            { x: Number(args.x), y: Number(args.y), doubleClick: Boolean(args.doubleClick), expectedDoc: batch?.docToken },
            { frameIds: [0] },
          );
          domRes = topRun.frames[0]?.result || null;
        } else {
          throw new Error("Provide ref, selector, text, or x/y coordinates to click.");
        }

        if (domRes?.ok) {
          await sleep(45);
          const after = await chrome.tabs.get(tab.id).catch(() => tab);
          return {
            clicked: true,
            tabId: tab.id,
            x: domRes.x,
            y: domRes.y,
            url: after.url || "",
            title: after.title || "",
          };
        }
        return this.targetFailure(args, domRes);
      } catch (err) { throw err; }
    }
    if (batch || args.ref) throw new Error("DOM access required for this action.");
    return await this.clickViaCdp(tab, args);
  }

  async typeViaCdp(tab, args) {
    const text = String(args.text ?? "");
    return await this.withDebugger(
      tab.id,
      async (send) => {
        if (args.ref || args.selector) {
          const evalRes = await send("Runtime.evaluate", {
            expression: CDP_FIND_ELEMENT_EXPR(args),
            returnByValue: true,
            awaitPromise: false,
            userGesture: true,
          });
          const found = evalRes?.result?.value;
          if (!found) throw new Error("Input element not found.");
          await send("Input.dispatchMouseEvent", { type: "mousePressed", x: found.x, y: found.y, button: "left", clickCount: 1 });
          await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: found.x, y: found.y, button: "left", clickCount: 1 });
        }
        if (args.clear) {
          await send("Runtime.evaluate", {
            expression: `(() => {
              const el = document.activeElement;
              if (!el) return;
              if ('value' in el) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
              else if (el.isContentEditable) { el.textContent = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
            })()`,
            returnByValue: true,
            awaitPromise: false,
          });
        }
        if (text) {
          await send("Input.insertText", { text });
        }
        if (args.submit) {
          const enter = parseKeyCombo("Enter");
          await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...enter });
          await send("Input.dispatchKeyEvent", { type: "char", text: "\r" });
          await send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
        }
        return { typed: true, tabId: tab.id, length: text.length };
      },
      "trusted typing fallback",
    );
  }

  async runType(tab, args, batch = false) {
    const text = String(args.text ?? "");
    if (this.hasScripting()) {
      try {
        const basePayload = {
          text,
          clear: Boolean(args.clear),
          submit: Boolean(args.submit),
          expectedDoc: batch?.docToken,
        };
        let domRes = null;

        if (args.ref) {
          const mapped = this.tabRefs.get(tab.id)?.get(args.ref);
          if (mapped) {
            const { frames } = await this.execDriver(tab.id, "type", { ...basePayload, ref: mapped.localRef, expectedDoc: mapped.docToken }, frameTargetOptions(mapped));
            domRes = frames[0]?.result || null;
          } else {
            throw new Error("Stale ref. Take a new snapshot.");
          }
        } else if (args.selector) {
          const topRun = await this.execDriver(tab.id, "type", { ...basePayload, selector: args.selector }, { frameIds: [0] });
          domRes = topRun.frames[0]?.result || null;
          if (!batch && !domRes?.ok && !domRes?.found && !domRes?.needsCdp) {
            const hit = await this.findTargetFrame(tab.id, { selector: args.selector });
            if (hit && hit.frameId !== 0) {
              const subRun = await this.execDriver(tab.id, "type", { ...basePayload, selector: args.selector }, { frameIds: [hit.frameId] });
              domRes = subRun.frames[0]?.result || domRes;
            }
          }
        } else {
          const topRun = await this.execDriver(tab.id, "type", basePayload, { frameIds: [0] });
          domRes = topRun.frames[0]?.result || null;
          if (!batch && !domRes?.ok && !domRes?.found && !domRes?.needsCdp) {
            const hit = await this.findTargetFrame(tab.id, { focused: true });
            if (hit && hit.frameId !== 0) {
              const subRun = await this.execDriver(tab.id, "type", basePayload, { frameIds: [hit.frameId] });
              domRes = subRun.frames[0]?.result || domRes;
            }
          }
        }

        if (domRes?.ok) {
          return { typed: true, tabId: tab.id, length: text.length };
        }
        return this.targetFailure(args, domRes);
      } catch (err) { throw err; }
    }
    if (batch || args.ref) throw new Error("DOM access required for this action.");
    await this.assertNotSecretBearing(tab);
    return await this.typeViaCdp(tab, args);
  }

  async runSelect(tab, args, batch = false) {
    const payload = {
      expectedDoc: batch?.docToken,
      ...(args.value != null && { value: args.value }),
      ...(args.text != null && { text: args.text }),
      ...(args.label != null && { label: args.label }),
      ...(args.index != null && { index: args.index }),
    };

    let domRes = null;
    if (args.ref) {
      const mapped = this.tabRefs.get(tab.id)?.get(args.ref);
      if (mapped) {
        const { frames } = await this.execDriver(tab.id, "select", { ...payload, ref: mapped.localRef, expectedDoc: mapped.docToken }, frameTargetOptions(mapped));
        domRes = frames[0]?.result || null;
      } else {
        throw new Error("Stale ref. Take a new snapshot.");
      }
    } else if (args.selector) {
      const topRun = await this.execDriver(tab.id, "select", { ...payload, selector: args.selector }, { frameIds: [0] });
      domRes = topRun.frames[0]?.result || null;
      if (!batch && !domRes?.ok && !domRes?.found) {
        const hit = await this.findTargetFrame(tab.id, { selector: args.selector });
        if (hit && hit.frameId !== 0) {
          const subRun = await this.execDriver(tab.id, "select", { ...payload, selector: args.selector }, { frameIds: [hit.frameId] });
          domRes = subRun.frames[0]?.result || domRes;
        }
      }
    } else {
      throw new Error("Provide ref or selector for select.");
    }

    if (!domRes?.ok) {
      return this.targetFailure(args, domRes);
    }
    return { selected: true, tabId: tab.id, value: domRes.value, text: domRes.text };
  }

  targetFailure(args, result) {
    if (result?.stale || args.ref && !result?.found) throw new Error("Stale ref. Take a new snapshot.");
    if (result?.retry || result?.found === false && !result.needsCdp && (args.selector || args.text)) {
      return { retry: true, skippable: !!args.selector && result.found === false, error: result.error || "Target not found." };
    }
    throw new Error(result?.error || "Could not confirm this browser action.");
  }

  async runPress(tab, args, batch = false) {
    const spec = parseKeyCombo(args.key);
    if (this.hasScripting()) {
      try {
        const { frames } = await this.execDriver(
          tab.id,
          "press",
          { ...spec, rawKey: String(args.key), expectedDoc: batch?.docToken },
          { frameIds: [0] },
        );
        const domRes = frames[0]?.result;
        if (domRes?.ok) {
          return { pressed: String(args.key), tabId: tab.id };
        }
        if (!domRes?.needsCdp || batch) throw new Error(domRes?.error || "Could not confirm key press.");
      } catch (err) {
        throw err;
      }
    }
    await this.assertNotSecretBearing(tab);
    await this.withDebugger(
      tab.id,
      async (send) => {
        await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...spec });
        if (spec.text) {
          await send("Input.dispatchKeyEvent", { type: "char", text: spec.text, modifiers: spec.modifiers });
        }
        await send("Input.dispatchKeyEvent", { type: "keyUp", ...spec });
      },
      "keyboard press fallback",
    );
    return { pressed: String(args.key), tabId: tab.id };
  }

  async runScroll(tab, args, batch) {
    const dir = args.direction || "down";
    const amount = Math.min(Math.max(Number(args.amount) || 600, 50), 10000);
    if (this.hasScripting()) {
      try {
        const mapped = args.ref ? this.tabRefs.get(tab.id)?.get(args.ref) : null;
        const frameIds = mapped ? [mapped.frameId] : [0];
        const { frames } = await this.execDriver(
          tab.id,
          "scroll",
          {
            expectedDoc: batch?.docToken,
            direction: dir,
            amount,
            ...(args.selector && { selector: args.selector }),
            ...(mapped ? { ref: mapped.localRef } : args.ref ? { ref: args.ref } : {}),
          },
          { frameIds },
        );
        const pos = frames[0]?.result;
        if (pos?.ok) {
          return { tabId: tab.id, scrollX: pos.scrollX, scrollY: pos.scrollY, scrollHeight: pos.scrollHeight };
        }
        if (batch || pos?.found === false) {
          throw new Error(pos?.error || "Scroll target element not found.");
        }
      } catch (err) {
        if (batch || err instanceof Error && /not found/i.test(err.message)) throw err;
        // Fall through to CDP fallback only if scripting fails.
      }
    }

    const pos = await this.evaluateCdp(
      tab.id,
      `(() => {
        const target = ${JSON.stringify(args.selector || "")} ? document.querySelector(${JSON.stringify(args.selector || "")}) : null;
        const scroller = target || document.scrollingElement || document.documentElement;
        if (${JSON.stringify(dir)} === 'top') scroller.scrollTop = 0;
        else if (${JSON.stringify(dir)} === 'bottom') scroller.scrollTop = scroller.scrollHeight;
        else if (${JSON.stringify(dir)} === 'up') scroller.scrollBy(0, -${amount});
        else scroller.scrollBy(0, ${amount});
        return { scrollX: Math.round(scroller.scrollLeft || window.scrollX), scrollY: Math.round(scroller.scrollTop || window.scrollY), scrollHeight: scroller.scrollHeight };
      })()`,
      false,
      "scroll fallback",
    );
    return { tabId: tab.id, ...(pos || {}) };
  }

  async runWait(tab, args, signal, batch, once = false) {
    stopped(signal);
    if (batch) await this.assertNotPaymentLocked(tab);
    else await this.locks.withTabLock(tab.id, () => this.assertNotPaymentLocked(tab));
    if (!validateCondition(args)) {
      const ms = Math.min(Math.max(Number(args.ms ?? 1000), 0), 15_000);
      await pause(ms, signal);
      return { waitedMs: ms, tabId: tab.id };
    }
    const probe = async () => {
      const current = await this.resolveTab(tab.id);
      await this.assertNotPaymentLocked(current);
      if (args.urlContains && !current.url?.includes(args.urlContains)) return null;
      if (!args.selector && !args.ref && !args.text) return { matched: "url", tabId: tab.id, url: current.url };
      const mapped = args.ref && this.tabRefs.get(tab.id)?.get(args.ref);
      if (args.ref && !mapped) throw new Error("Stale ref. Take a new snapshot.");
      const target = mapped ? frameTargetOptions(mapped) : batch || args.state === "hidden" ? { frameIds: [0] } : { allFrames: true };
      const { frames } = await this.execDriver(tab.id, "checkWait", {
        ...args, ref: mapped?.localRef, expectedDoc: mapped?.docToken || batch?.docToken,
      }, target);
      if (!frames.length || frames.some(f => f.result.stale)) throw new Error("Document changed or stale ref. Take a new snapshot.");
      if (frames.some(f => f.result.protected)) throw new Error("Cannot compare a protected field.");
      if (frames.some(f => f.result.ok === false)) throw new Error("Invalid or unavailable wait target.");
      return frames.some(f => f.result.ok && f.result.matched === true)
        ? { matched: args.ref ? "ref" : args.selector ? "selector" : "text", tabId: tab.id } : null;
    };
    if (once) return probe();
    return untilReady(batch ? probe : () => this.locks.withTabLock(tab.id, probe), args, signal);
  }

  async runTarget(tab, action, args, signal, batch, guard) {
    const run = { click: this.runClick, type: this.runType, select: this.runSelect }[action];
    let retry = false;
    return untilReady(async () => {
      // runSequence already guarded the first attempt. Check again after a delay.
      if (batch) {
        if (retry) await guard();
      } else await this.assertNotPaymentLocked(await this.resolveTab(tab.id));
      retry = true;
      stopped(signal);
      return run.call(this, tab, args, batch);
    }, { timeoutMs: args.timeoutMs ?? 1800 }, signal);
  }

  // The caller owns the tab lock for the entire sequence, including the final reads.
  async runBatch(tab, args, signal) {
    let state;
    const guard = async (navigated = false) => {
      stopped(signal);
      const current = await this.resolveTab(tab.id);
      if (!state && current.url !== tab.url) throw new Error("Page navigated before the batch started.");
      tab = current;
      await this.assertNotPaymentLocked(tab);
      const { frames } = await this.execDriver(tab.id, "batchState");
      const next = frames[0]?.result;
      if (!next?.docToken || next.dialog || tab.pendingUrl || next.url !== tab.url) throw new Error("Dialog or unsettled page. Inspect the tab.");
      if (navigated && next.docToken === state.docToken && next.url === state.url) throw new Error("Could not confirm navigation.");
      if (state && !navigated && (next.docToken !== state.docToken || next.url !== state.url)) throw new Error("Page navigated. Take a new snapshot.");
      state = next;
      stopped(signal);
    };
    return runSequence(args, {
      tabId: tab.id, signal, guard, snapshot: () => this.runSnapshot(tab, args),
      perform: async (action, input, once) => {
        switch (action) {
          case "wait": return this.runWait(tab, input, signal, state, once);
          case "scroll": return this.runScroll(tab, input, state);
          case "press": return this.runPress(tab, input, state);
          case "navigate": {
            if (!isEligibleUrl(input.url)) throw new Error("Invalid navigation URL.");
            this.tabRefs.delete(tab.id);
            await chrome.tabs.update(tab.id, { url: input.url });
            const loaded = await untilReady(async () => {
              const current = await this.resolveTab(tab.id);
              if (current.status !== "complete" || current.pendingUrl) return null;
              if (current.url === state.url) {
                const { frames } = await this.execDriver(tab.id, "batchState");
                if (frames[0]?.result?.docToken === state.docToken) return null;
              }
              return current;
            }, { timeoutMs: 10000 }, signal);
            return { tabId: tab.id, url: loaded.url };
          }
          default: return this.runTarget(tab, action, input, signal, state, guard);
        }
      },
    });
  }

  async runEval(tab, args) {
    await this.assertNotSecretBearing(tab);
    const expression = String(args.expression || "");
    const awaitPromise = args.awaitPromise !== false;

    if (this.hasScripting()) {
      let cspBlocked = false;
      let scriptingFailed = false;
      try {
        const results = await this.executeScripting(
          { tabId: tab.id },
          {
            world: "MAIN",
            func: EVAL_MAIN_WORLD_FUNC,
            args: [expression, awaitPromise],
          },
        );
        const res = results?.[0]?.result;
        if (res?.ok === true) {
          return { tabId: tab.id, result: res.value ?? null };
        }
        if (res?.ok === false && res.cspBlocked) {
          cspBlocked = true;
        } else if (res?.ok === false) {
          throw new Error(res.error || "Script evaluation failed");
        } else {
          scriptingFailed = true;
        }
      } catch (err) {
        if (!cspBlocked && !scriptingFailed) {
          // If it's a normal error thrown from res.ok === false above, rethrow directly.
          if (err instanceof Error && !/scripting|executeScript|Cannot access|world/i.test(err.message)) {
            throw err;
          }
          scriptingFailed = true;
        }
      }

      if (cspBlocked || scriptingFailed) {
        const value = await this.evaluateCdp(
          tab.id,
          expression,
          awaitPromise,
          cspBlocked ? "JavaScript evaluation (page CSP blocked MAIN-world eval)" : "JavaScript evaluation fallback",
        );
        return { tabId: tab.id, result: value ?? null };
      }
    }

    const value = await this.evaluateCdp(tab.id, expression, awaitPromise, "JavaScript evaluation");
    return { tabId: tab.id, result: value ?? null };
  }

  async getVerifiedPaymentFrames(tab, { currentOrigin, allowLocalHttp }) {
    let rawFrames = null;
    if (typeof chrome !== "undefined" && typeof chrome.webNavigation?.getAllFrames === "function") {
      try {
        const listed = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
        if (Array.isArray(listed) && listed.length > 0) rawFrames = listed;
      } catch {}
    }
    if (!rawFrames) {
      // Fail closed to top frame only when frame enumeration is unavailable; never broadcast allFrames.
      rawFrames = [{ frameId: 0, url: tab.url || "" }];
    }
    const webMcpFrameIds = [];
    const stripeFrameIds = [];
    const frameMetaById = new Map();
    const seenWebMcp = new Set();
    const seenStripe = new Set();
    for (const f of rawFrames) {
      if (typeof f?.frameId !== "number" || f.frameId < 0) continue;
      const frameUrl = typeof f.url === "string" && f.url ? f.url : f.frameId === 0 ? tab.url || "" : "";
      const meta = {
        frameId: f.frameId,
        documentId: typeof f.documentId === "string" ? f.documentId : "",
        url: frameUrl,
        origin: urlOrigin(frameUrl),
        isTopFrame: f.frameId === 0,
      };
      if (!frameMetaById.has(f.frameId)) frameMetaById.set(f.frameId, meta);
      if (isAllowedWebMcpFrameUrl(frameUrl, currentOrigin, allowLocalHttp) && !seenWebMcp.has(f.frameId)) {
        seenWebMcp.add(f.frameId);
        webMcpFrameIds.push(f.frameId);
      }
      if (isAllowedStripeFrameUrl(frameUrl, allowLocalHttp) && !seenStripe.has(f.frameId)) {
        seenStripe.add(f.frameId);
        stripeFrameIds.push(f.frameId);
      }
    }
    return { webMcpFrameIds, stripeFrameIds, frameMetaById };
  }

  async findWebMcpLink(tabId, frameIds, frameMetaById, filling = false) {
    const frames = frameIds.map(id => frameMetaById.get(id)).filter(f => f?.documentId);
    if (!frames.length) return null;
    const pin = filling ? crypto.randomUUID() : "";
    try {
      // Browser-provided tools are visible in ISOLATED. Keep each lookup and
      // the eventual setter bound to the exact document, not a reusable frame ID.
      const results = await Promise.all(frames.map(async frame => {
        const [hit] = await this.executeScripting({ tabId, documentIds: [frame.documentId] }, {
          world: "ISOLATED", func: prepareDocumentLink, args: [{ origin: frame.origin, href: frame.url }, pin],
        });
        if (hit?.frameId !== frame.frameId || hit.documentId !== frame.documentId || hit.result?.refused) throw new Error();
        return hit.result?.account ? { frameId: frame.frameId, merchantAccountId: hit.result.account, pin } : null;
      }));
      const matches = results.filter(Boolean);
      if (matches.length > 1) return { refused: true };
      if (matches.length) return matches[0];

      const legacy = await this.executeScripting({ tabId, documentIds: frames.map(f => f.documentId) }, {
        world: "MAIN", func: WEBMCP_INSPECT_LPT_FUNC, args: [],
      });
      for (const { frameId, documentId, result } of legacy) {
        if (!frames.some(f => f.frameId === frameId && f.documentId === documentId)) return { refused: true };
        if (!result?.webmcp) continue;
        if (result.supported || (filling && result.hasSetLpt)) {
          return { frameId, merchantAccountId: result.merchantAccountId, merchantName: result.merchantName };
        }
        if (result.reason) return { refused: true };
      }
      return null;
    } catch {
      return { refused: true };
    }
  }

  async verifyPinnedFramesUnchanged(tabId, pinnedFrames, expectedTopOrigin = "") {
    const list = Array.isArray(pinnedFrames) ? pinnedFrames.filter(Boolean) : [];
    if (list.length === 0) return { ok: false, reason: "no_pinned_frames" };
    let currentTab = null;
    try {
      currentTab = await chrome.tabs.get(tabId);
    } catch {
      return { ok: false, reason: "tab_unavailable" };
    }
    const tabOrigin = urlOrigin(currentTab?.url || "");
    const pendingOrigin = currentTab?.pendingUrl ? urlOrigin(currentTab.pendingUrl) : "";
    if (expectedTopOrigin && ((tabOrigin && tabOrigin !== expectedTopOrigin) || (pendingOrigin && pendingOrigin !== expectedTopOrigin))) {
      return { ok: false, reason: "top_origin_changed" };
    }
    if (typeof chrome !== "undefined" && typeof chrome.webNavigation?.getAllFrames === "function") {
      let currentFrames = null;
      try {
        const listed = await chrome.webNavigation.getAllFrames({ tabId });
        if (Array.isArray(listed) && listed.length > 0) currentFrames = listed;
      } catch {
        return { ok: false, reason: "frames_unavailable" };
      }
      if (!currentFrames) return { ok: false, reason: "frames_unavailable" };
      const byId = new Map();
      for (const f of currentFrames) {
        if (typeof f?.frameId === "number") byId.set(f.frameId, f);
      }
      for (const pinned of list) {
        const cur = byId.get(pinned.frameId);
        if (!cur) return { ok: false, reason: "frame_missing" };
        const curUrl = typeof cur.url === "string" && cur.url ? cur.url : cur.frameId === 0 ? currentTab?.url || "" : "";
        const curOrigin = urlOrigin(curUrl);
        if (pinned.origin && curOrigin !== pinned.origin) {
          return { ok: false, reason: "frame_origin_changed" };
        }
        if (pinned.documentId && typeof cur.documentId === "string" && cur.documentId && cur.documentId !== pinned.documentId) {
          return { ok: false, reason: "frame_document_changed" };
        }
      }
    }
    return { ok: true };
  }

  async readOrder(tab, frame, options) {
    if (!frame?.documentId || frame.frameId !== 0 || tab.id !== options.tabId || tab.pendingUrl ||
        urlOrigin(tab.url) !== options.origin) return null;
    const results = await this.executeScripting({ tabId: tab.id, documentIds: [frame.documentId] },
      { world: "ISOLATED", func: orderProof, args: [options] });
    const [first] = results || [];
    return results?.length === 1 && first.frameId === 0 && first.documentId === frame.documentId ? first.result : null;
  }

  async submitPayment(tabId, args, primary, fallback, currentOrigin, allowLocalHttp) {
    const order = args.expectedOrder && structuredClone(args.expectedOrder);
    const attempt = async frame => {
      const payload = {
        expectedAmount: Number.isInteger(args.expectedAmount) ? args.expectedAmount : null,
        currency: typeof args.currency === "string" ? args.currency : "usd",
        ...(frame.origin && { expectedFrameOrigin: frame.origin }),
        ...(frame.isTopFrame && { expectedTopOrigin: currentOrigin, allowLocalHttp }),
        ...(order && { order: { ...proofArgs(args, "submit"), expectedOrder: order } }),
      };
      // The document can disappear during click(). Keep the binding outside
      // that document unless its isolated driver proves it refused to click.
      if (order) this.submittedOrders.set(tabId, order);
      try {
        const { frames } = await this.execDriver(tabId, "submitCheckoutVerified", payload, frameTargetOptions(frame));
        const result = frames.length === 1 && frames[0]?.result;
        if (result?.ok && result.submitted === true) return { submitted: true, pageTotal: result.pageTotal };
        if (result?.ok && result.submitted === false && ["origin_changed", "cross_site_action", "order_mismatch",
          "no_submit_button", "total_unreadable", "amount_mismatch"].includes(result.submitRefused)) {
          if (order) this.submittedOrders.delete(tabId);
          return { submitted: false, submitRefused: result.submitRefused, pageTotal: result.pageTotal };
        }
      } catch { /* Lost return, not evidence that the button was absent. */ }
      return { submitted: null, submitUnknown: true };
    };
    const result = await attempt(primary);
    if (!order && fallback && ["no_submit_button", "total_unreadable"].includes(result.submitRefused)) return attempt(fallback);
    return result;
  }

  // A new host purchase can use the protected document. Snapshots, scripts,
  // other hosts and old spends never gain access to the card fields.
  canReviewPayment(tabId, args, documentId) {
    const entry = this.secretTabs.get(tabId);
    return entry?.paymentToken && this.serverId && entry.paymentHost === this.serverId &&
      entry.origin === args.origin && documentId && entry.documentId === documentId &&
      isPurchaseKey(args.idempotencyKey) && !entry.spent.includes(args.idempotencyKey);
  }

  canFillPayment(tabId, args, documentId) {
    if (!this.secretTabs.has(tabId) && !this.submittedOrders.has(tabId)) return true;
    return args.submit === true && this.canReviewPayment(tabId, args, documentId) &&
      this.freshReviews.get(tabId) === args.idempotencyKey;
  }

  paymentRecord(tabId, args) {
    this.freshReviews.delete(tabId);
    this.submittedOrders.delete(tabId);
    if (!args.expectedOrder || !this.serverId || !isPurchaseKey(args.idempotencyKey)) return {};
    return { paymentHost: this.serverId, spent: [...(this.secretTabs.get(tabId)?.spent ?? []), args.idempotencyKey] };
  }

  // Internal Link Pay Token inspection (`payment.inspect`).
  // Prefers WebMCP (`get_link_pay_token_merchant` + `set_link_pay_token`) in verified same-origin or
  // *.stripe.com frames, falling back to Stripe-documented DOM attributes in verified *.stripe.com frames.
  async runPaymentInspect(args = {}) {
    return this.locks.withTabLock(Number(args.tabId), () => this.inspectPayment(args));
  }

  async inspectPayment(args) {
    const settings = await this.getSettings();
    if (settings.enabled === false) {
      throw new Error("Botkins Browser Control is paused in the extension popup.");
    }
    const tabId = Number(args?.tabId);
    if (!Number.isInteger(tabId) || tabId < 0) {
      throw new Error("Payment inspect requires a valid tabId.");
    }
    const tab = await this.resolveTab(tabId);
    const approvedOrigin = args?.origin ? urlOrigin(String(args.origin)) : "";
    const currentOrigin = urlOrigin(tab.url || "");
    if (approvedOrigin && currentOrigin && approvedOrigin !== currentOrigin) {
      throw new Error("Tab origin changed before payment inspection.");
    }
    if (!this.hasScripting()) {
      throw new Error("Payment inspection requires chrome.scripting.");
    }
    const allowLocalHttp = args?.allowLocalHttp === true || /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(currentOrigin);
    const { webMcpFrameIds, stripeFrameIds, frameMetaById } = await this.getVerifiedPaymentFrames(tab, {
      currentOrigin,
      allowLocalHttp,
    });

    if (args.phase === "receipt") {
      const order = this.submittedOrders.get(tabId);
      if (!order || order.origin !== approvedOrigin || order.checkoutId !== args.checkoutId ||
          args.credentialType !== (order.merchantAccountId ? "link_pay_token" : "card")) return { supported: false };
      const proof = await this.readOrder(tab, frameMetaById.get(0), proofArgs({ ...args, expectedOrder: order }, "receipt"));
      if (!proof?.receipt) return { supported: false };
      this.submittedOrders.delete(tabId);
      return proof;
    }
    await this.hydrateSecretTabs();
    const repeat = this.secretTabs.has(tabId);
    if (args.phase && !["review", "fill", "submit"].includes(args.phase)) return { supported: false };
    if (repeat && (!args.phase || !this.canReviewPayment(tabId,args,frameMetaById.get(0)?.documentId) ||
      (args.phase !== 'review' && this.freshReviews.get(tabId) !== args.idempotencyKey))) return { supported:false };
    const inspect = async (method) => {
      if (!args.phase) return method;
      const phase = args.phase === "review" ? "quote" : "recheck";
      const proof = await this.readOrder(tab, frameMetaById.get(0), { ...proofArgs(args, phase, method.merchantAccountId),
        ...(repeat && phase === 'quote' && { newPurchase:true }) });
      if (!proof?.checkout || (method.pageTotal != null && proof.checkout.amount !== method.pageTotal)) return { supported: false };
      if (repeat && phase === 'quote') this.freshReviews.set(tabId,args.idempotencyKey);
      return { ...method, ...proof, merchantName: proof.checkout.merchantName, pageTotal: proof.checkout.amount };
    };
    if (args.phase && args.credentialType === "card") {
      const { allowedFrames } = await this.getVerifiedCardFrames(tab, { allowLocalHttp });
      for (const frame of allowedFrames) {
        if (!frame.documentId) continue;
        const { frames } = await this.execDriver(tab.id, "inspectCardFields", {
          allowLocalHttp, expectedFrameOrigin: frame.origin,
          ...(frame.isTopFrame && { expectedTopOrigin: currentOrigin }),
          ...(frame.reason === "test_loopback_allowlist" && { allowedLoopbackOrigin: frame.origin }),
        }, frameTargetOptions(frame));
        if (frames[0]?.result?.ok && frames[0].result.fields?.includes("number")) {
          return inspect({ supported: true, method: "virtual_card" });
        }
      }
      return { supported: false };
    }

    // 1. Prefer WebMCP, scoped strictly to verified same-origin or *.stripe.com frames.
    const link = await this.findWebMcpLink(tab.id, webMcpFrameIds, frameMetaById);
    if (link?.refused) return { supported: false };
    if (link) {
      return inspect({ supported: true, method: "webmcp", merchantAccountId: link.merchantAccountId,
        merchantName: link.merchantName || tab.title || "", frameId: link.frameId });
    }

    // 2. Fallback: inspect DOM strictly inside verified *.stripe.com frames.
    if (stripeFrameIds.length > 0) {
      const { frames } = await this.execDriver(
        tab.id,
        "inspectLinkPayDom",
        { allowLocalHttp, currency: args?.currency || "usd" },
        { frameIds: stripeFrameIds },
      );
      for (const frame of frames) {
        const res = frame?.result;
        if (res?.ok && res.supported && res.merchantAccountId && (!args.phase || res.hasLptInput)) {
          return inspect({
            supported: true,
            method: "stripe_dom",
            merchantAccountId: res.merchantAccountId,
            merchantName: res.merchantName || tab.title || "",
            ...(res.pageTotal !== undefined && { pageTotal: res.pageTotal }),
            frameId: frame.frameId,
          });
        }
      }
    }

    return {
      supported: false,
      reason: "Checkout page does not expose Link Pay Token WebMCP tools or a Stripe merchant account.",
    };
  }

  // Dedicated internal Link Pay Token fill handler (`payment.lptFill`).
  // Never exposed via bot-callable `browser_*` tools.
  // Serializes per tab, enumerates and pins frame identity (frameId + documentId + origin),
  // verifies checkout total equality (±0) BEFORE locking/injecting when submit: true,
  // persists the payment lock BEFORE writing the token, drops stale preVerifiedTotal at submit,
  // and zeroes the token in finally.
  async runPaymentLptFill(args = {}) {
    const rawTabId = Number(args?.tabId);
    if (!Number.isInteger(rawTabId) || rawTabId < 0) {
      if (args && typeof args === "object") {
        args.token = "";
        delete args.token;
      }
      throw new Error("Payment fill requires a valid tabId.");
    }
    return await this.locks.withTabLock(rawTabId, async () => {
      let token = typeof args?.token === "string" ? args.token : "";
      let paymentLocked = false;
      try {
        const settings = await this.getSettings();
        if (settings.enabled === false) {
          throw new Error("Botkins Browser Control is paused in the extension popup.");
        }
        if (!token) {
          throw new Error("Payment fill requires a Link Pay Token.");
        }
        const tab = await this.resolveTab(rawTabId);
        const approvedOrigin = args?.origin ? urlOrigin(String(args.origin)) : "";
        const currentOrigin = urlOrigin(tab.url || "");
        const pendingOrigin = tab.pendingUrl ? urlOrigin(tab.pendingUrl) : "";
        if (approvedOrigin && ((currentOrigin && approvedOrigin !== currentOrigin) || (pendingOrigin && approvedOrigin !== pendingOrigin))) {
          const err = new Error("Refused payment fill: tab origin does not match the approved checkout origin.");
          err.secureCode = "origin_mismatch";
          throw err;
        }
        if (!this.hasScripting()) {
          throw new Error("Payment fill requires chrome.scripting and will not fall back to CDP.");
        }
        const allowLocalHttp = args?.allowLocalHttp === true || /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(currentOrigin);
        const expectedAmount = Number.isInteger(args?.expectedAmount) ? args.expectedAmount : null;
        const currency = typeof args?.currency === "string" ? args.currency : "usd";
        const submit = args?.submit === true;

        const { webMcpFrameIds, stripeFrameIds, frameMetaById } = await this.getVerifiedPaymentFrames(tab, {
          currentOrigin,
          allowLocalHttp,
        });
        const topFrameMeta = frameMetaById.get(0) || {
          frameId: 0,
          documentId: "",
          url: tab.url || "",
          origin: currentOrigin,
          isTopFrame: true,
        };

        // Phase 1: Locate the single verified target frame WITHOUT sending the plaintext token.
        const link = await this.findWebMcpLink(tab.id, webMcpFrameIds, frameMetaById, true);
        if (link?.refused || (link && (!topFrameMeta.documentId || topFrameMeta.origin !== approvedOrigin ||
            currentOrigin !== approvedOrigin || tab.pendingUrl || (args.merchantAccountId && args.merchantAccountId !== link.merchantAccountId)))) {
          return orderRefusal();
        }
        let targetMethod = link ? "webmcp" : null;
        let targetFrameId = link?.frameId ?? null;
        let account = link?.merchantAccountId;

        if (targetMethod === null && stripeFrameIds.length > 0) {
          const { frames } = await this.execDriver(
            tab.id,
            "inspectLinkPayDom",
            { allowLocalHttp, currency },
            { frameIds: stripeFrameIds },
          );
          const hit = frames.find((f) => f?.result?.ok && f.result.isStripeFrame && f.result.hasLptInput);
          if (hit) {
            targetMethod = "stripe_dom";
            account = hit.result.merchantAccountId;
            targetFrameId = typeof hit.frameId === "number" ? hit.frameId : stripeFrameIds[0];
          }
        }

        if (targetMethod === null || targetFrameId === null) {
          throw new Error("Could not find a verified WebMCP or Stripe checkout frame for Link Pay Token fill.");
        }

        const targetFrameMeta = frameMetaById.get(targetFrameId) || {
          frameId: targetFrameId,
          documentId: "",
          url: targetFrameId === 0 ? tab.url || "" : "",
          origin: targetFrameId === 0 ? currentOrigin : "",
          isTopFrame: targetFrameId === 0,
        };
        const pinnedFrames = targetFrameId === 0 ? [topFrameMeta] : [topFrameMeta, targetFrameMeta];
        const guard = args.expectedOrder !== undefined || (submit && args.idempotencyKey !== undefined);
        await this.hydrateSecretTabs();
        if (guard && !this.canFillPayment(rawTabId, args, topFrameMeta.documentId)) return { ...orderRefusal(), secretTabProtected: true };
        if (guard && (!args.expectedOrder || !account || account !== args.merchantAccountId || !targetFrameMeta.documentId ||
            !(await this.readOrder(tab, topFrameMeta, proofArgs(args, "check")))?.verified)) return orderRefusal();

        // Phase 2: When submit: true, verify ±0 checkout total equality BEFORE injecting the token.
        if (submit && !guard) {
          const checkTotalInFrame = async (frameMeta) => {
            try {
              const { frames } = await this.execDriver(
                tab.id,
                "verifyCheckoutTotal",
                { expectedAmount, currency },
                frameTargetOptions(frameMeta),
              );
              return frames[0]?.result || null;
            } catch {
              return null;
            }
          };
          let totalCheck = await checkTotalInFrame(targetFrameMeta);
          if (totalCheck?.pageTotal == null && targetFrameMeta.frameId !== 0) {
            const topCheck = await checkTotalInFrame(topFrameMeta);
            if (topCheck?.pageTotal != null) totalCheck = topCheck;
          }
          if (!totalCheck?.ok || totalCheck.pageTotal == null) {
            return {
              filled: false,
              method: targetMethod,
              submitted: false,
              submitRefused: "total_unreadable",
              pageTotal: null,
              secretTabProtected: false,
            };
          }
          if (expectedAmount !== null && totalCheck.pageTotal !== expectedAmount) {
            return {
              filled: false,
              method: targetMethod,
              submitted: false,
              submitRefused: "amount_mismatch",
              pageTotal: totalCheck.pageTotal,
              secretTabProtected: false,
            };
          }
        }

        // Re-verify pinned frame identity right before locking & writing the token.
        const preFillPin = await this.verifyPinnedFramesUnchanged(tab.id, pinnedFrames, currentOrigin || approvedOrigin);
        if (!preFillPin.ok) {
          const err = new Error("Refused payment fill: target frame identity changed before filling Link Pay Token.");
          err.secureCode = "origin_mismatch";
          throw err;
        }

        // Stamp docToken and persist the payment lock BEFORE the first secret write so partial/error
        // exits never leave a written credential on an unlocked tab.
        let docToken = "";
        try {
          const { frames } = await this.execDriver(
            tab.id,
            "markPaymentLocked",
            {},
            frameTargetOptions(topFrameMeta),
          );
          if (typeof frames[0]?.result?.docToken === "string") {
            docToken = frames[0].result.docToken;
          }
        } catch {}
        await this.markSecretTab(
          tab.id,
          {
            origin: currentOrigin || approvedOrigin,
            urlNoHash: stripUrlHash(tab.url || ""),
            docToken,
            documentId: topFrameMeta.documentId || "",
            paymentToken: true,
            ...this.paymentRecord(tab.id,args),
          },
          { requireDurable: true },
        );
        paymentLocked = true;

        try {
        // Phase 3: Inject the Link Pay Token ONLY into the single pinned target frame.
        if (guard && !(await this.readOrder(tab, topFrameMeta, proofArgs(args, "check")))?.verified) {
          return { ...orderRefusal(), secretTabProtected: true };
        }
        let filled = false;
        if (targetMethod === "webmcp") {
          const [hit] = await this.executeScripting({ tabId: tab.id, documentIds: [targetFrameMeta.documentId] }, {
            world: link.pin ? "ISOLATED" : "MAIN", func: WEBMCP_SET_LPT_FUNC, args: [token, guard, link.pin || ""],
          }).catch(() => []);
          if (hit?.frameId !== targetFrameId || hit.documentId !== targetFrameMeta.documentId ||
              hit.result?.ok !== true || hit.result.filled !== true) {
            throw new Error("WebMCP set_link_pay_token failed in the verified checkout frame.");
          }
          filled = true;
        } else {
          const { frames } = await this.execDriver(
            tab.id,
            "fillLinkPayDom",
            {
              token,
              allowLocalHttp,
              expectedAmount,
              currency,
              merchantAccountId: args?.merchantAccountId || "",
              ...(targetFrameMeta.origin ? { expectedFrameOrigin: targetFrameMeta.origin } : {}),
              submit: false,
              skipPreVerify: true,
              ...(guard && targetFrameMeta.isTopFrame && { order: proofArgs(args, "check") }),
            },
            frameTargetOptions(targetFrameMeta),
          );
          const hit = frames.find((f) => f?.result?.ok === true && f.result.filled === true);
          if (!hit) {
            const refusedRes = frames.find((f) => f?.result?.submitRefused)?.result;
            if (refusedRes?.submitRefused) {
              return {
                filled: false,
                method: targetMethod,
                submitted: false,
                submitRefused: refusedRes.submitRefused,
                secretTabProtected: paymentLocked,
              };
            }
            const errRes = frames.find((f) => f?.result?.error)?.result;
            throw new Error(errRes?.error || "Could not apply Link Pay Token in the verified Stripe checkout frame.");
          }
          filled = true;
        }

        // Phase 4: When submit: true, re-verify frame identity and require a fresh live total on the
        // submitting frame (no stale preVerifiedTotal fallback).
        let submission = { submitted: false };
        if (submit) {
          const pin = await this.verifyPinnedFramesUnchanged(tab.id, pinnedFrames, currentOrigin || approvedOrigin);
          submission = pin.ok ? await this.submitPayment(tab.id, args, guard ? topFrameMeta : targetFrameMeta,
            targetFrameMeta.frameId !== 0 && topFrameMeta, currentOrigin, allowLocalHttp) : { submitted: false, submitRefused: "origin_changed" };
        }
        return {
          filled,
          method: targetMethod,
          ...submission,
          secretTabProtected: paymentLocked,
        };
        } catch (err) {
          if (paymentLocked && err && typeof err === "object") {
            err.secretTabProtected = true;
          }
          throw err;
        }
      } finally {
        token = "";
        if (args && typeof args === "object") {
          args.token = "";
          delete args.token;
        }
      }
    });
  }

  async getVerifiedCardFrames(tab, { allowLocalHttp }) {
    let rawFrames = null;
    if (typeof chrome !== "undefined" && typeof chrome.webNavigation?.getAllFrames === "function") {
      try {
        const listed = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
        if (Array.isArray(listed) && listed.length > 0) rawFrames = listed;
      } catch {}
    }
    if (!rawFrames) {
      // Fail closed to top frame only when frame enumeration is unavailable; never broadcast allFrames.
      rawFrames = [{ frameId: 0, url: tab.url || "" }];
    }
    const allowedFrames = [];
    const rejectedFrames = [];
    const seen = new Set();
    for (const f of rawFrames) {
      if (typeof f?.frameId !== "number" || f.frameId < 0 || seen.has(f.frameId)) continue;
      seen.add(f.frameId);
      const isTopFrame = f.frameId === 0;
      const frameUrl = typeof f.url === "string" && f.url ? f.url : isTopFrame ? tab.url || "" : "";
      const verdict = evaluateCardFillFrameUrl(frameUrl, {
        isTopFrame,
        allowLocalHttp,
        extraTestOrigins: this.testPaymentIframeOrigins,
      });
      if (verdict.allowed) {
        allowedFrames.push({
          frameId: f.frameId,
          documentId: typeof f.documentId === "string" ? f.documentId : "",
          url: frameUrl,
          origin: verdict.origin,
          isTopFrame,
          reason: verdict.reason,
        });
      } else {
        rejectedFrames.push({
          frameId: f.frameId,
          documentId: typeof f.documentId === "string" ? f.documentId : "",
          url: frameUrl,
          reason: verdict.reason,
        });
      }
    }
    return { allowedFrames, rejectedFrames };
  }

  // Dedicated internal virtual-card fill handler (`payment.cardFill`).
  // Never exposed via bot-callable `browser_*` tools.
  // Phase 1: Enumerate and pin frames (frameId + documentId + origin) via webNavigation and inspect
  //          ONLY top frame + allow-listed payment iframes without transmitting any card digits.
  // Phase 2: When submit: true, verify ±0 checkout total equality BEFORE injecting card digits.
  // Phase 3: Re-verify pinned frame identity, stamp docToken & persist payment lock BEFORE writing
  //          the first secret field, and deliver ONLY the minimal field subset needed by each frame.
  // Phase 4: Re-verify pinned frame identity & live checkout total (no stale preVerifiedTotal),
  //          validate submit destination (form action + formaction), and zero every card value in finally.
  async runPaymentCardFill(args = {}) {
    const rawCard = args?.card && typeof args.card === "object" ? args.card : null;
    const zeroLocalCard = (obj) => {
      if (!obj || typeof obj !== "object") return;
      for (const k of ["number", "cvc", "cardholderName", "postalCode"]) {
        if (k in obj) {
          obj[k] = "";
          delete obj[k];
        }
      }
      if ("expMonth" in obj) obj.expMonth = 0;
      if ("expYear" in obj) obj.expYear = 0;
    };

    const rawTabId = Number(args?.tabId);
    if (!Number.isInteger(rawTabId) || rawTabId < 0) {
      zeroLocalCard(rawCard);
      if (args && typeof args === "object") delete args.card;
      throw new Error("Virtual card fill requires a valid tabId.");
    }

    return await this.locks.withTabLock(rawTabId, async () => {
      const card = rawCard
        ? {
            number: typeof rawCard.number === "string" ? rawCard.number.replace(/\D/g, "") : "",
            expMonth: Number(rawCard.expMonth),
            expYear: Number(rawCard.expYear),
            ...(typeof rawCard.cvc === "string" && rawCard.cvc.trim() ? { cvc: rawCard.cvc.trim() } : {}),
            ...(typeof rawCard.cardholderName === "string" && rawCard.cardholderName.trim()
              ? { cardholderName: rawCard.cardholderName.trim() }
              : {}),
            ...(typeof rawCard.postalCode === "string" && rawCard.postalCode.trim()
              ? { postalCode: rawCard.postalCode.trim() }
              : {}),
          }
        : null;
      let paymentLocked = false;

      try {
        const settings = await this.getSettings();
        if (settings.enabled === false) {
          throw new Error("Botkins Browser Control is paused in the extension popup.");
        }
        if (
          !card ||
          card.number.length < 12 ||
          card.number.length > 19 ||
          !Number.isInteger(card.expMonth) ||
          card.expMonth < 1 ||
          card.expMonth > 12 ||
          !Number.isInteger(card.expYear) ||
          card.expYear < 2000
        ) {
          throw new Error("Virtual card fill requires valid card credentials.");
        }

        const tab = await this.resolveTab(rawTabId);
        const approvedOrigin = args?.origin ? urlOrigin(String(args.origin)) : "";
        const currentOrigin = urlOrigin(tab.url || "");
        const pendingOrigin = tab.pendingUrl ? urlOrigin(tab.pendingUrl) : "";
        if (approvedOrigin && ((currentOrigin && approvedOrigin !== currentOrigin) || (pendingOrigin && approvedOrigin !== pendingOrigin))) {
          const err = new Error("Refused virtual card fill: tab origin does not match the approved checkout origin.");
          err.secureCode = "origin_mismatch";
          throw err;
        }
        if (!this.hasScripting()) {
          throw new Error("Virtual card fill requires chrome.scripting and will not fall back to CDP.");
        }

        const allowLocalHttp =
          args?.allowLocalHttp === true ||
          /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(currentOrigin);
        const expectedAmount = Number.isInteger(args?.expectedAmount) ? args.expectedAmount : null;
        const currency = typeof args?.currency === "string" ? args.currency : "usd";
        const submit = args?.submit === true;

        const { allowedFrames, rejectedFrames } = await this.getVerifiedCardFrames(tab, { allowLocalHttp });
        if (allowedFrames.length === 0) {
          const err = new Error("Refused virtual card fill: no allow-listed checkout frame was found on this tab.");
          err.secureCode = "disallowed_payment_iframe";
          throw err;
        }
        const topFrame = allowedFrames.find((f) => f.isTopFrame) || {
          frameId: 0,
          documentId: "",
          url: tab.url || "",
          origin: currentOrigin,
          isTopFrame: true,
          reason: "top_frame",
        };

        // Phase 1: Inspect allowed frames WITHOUT sending any card secrets.
        const inspected = [];
        for (const frame of allowedFrames) {
          try {
            const { frames } = await this.execDriver(
              tab.id,
              "inspectCardFields",
              {
                allowLocalHttp,
                currency,
                expectedFrameOrigin: frame.origin,
                ...(frame.isTopFrame ? { expectedTopOrigin: currentOrigin } : {}),
                ...(frame.reason === "test_loopback_allowlist" ? { allowedLoopbackOrigin: frame.origin } : {}),
              },
              frameTargetOptions(frame),
            );
            const res = frames[0]?.result;
            if (!frame.documentId && typeof frames[0]?.documentId === "string" && frames[0].documentId) {
              frame.documentId = frames[0].documentId;
            }
            if (res?.ok === true && Array.isArray(res.fields) && res.fields.length > 0) {
              inspected.push({ frame, fields: res.fields });
            }
          } catch {
            // Skip unreachable or mid-navigation frames; fail closed below if card number isn't found.
          }
        }

        // Prefer allow-listed payment iframes over top frame when both expose a field.
        const ordered = [
          ...inspected.filter((item) => !item.frame.isTopFrame),
          ...inspected.filter((item) => item.frame.isTopFrame),
        ];

        const fieldAssignment = new Map(); // fieldName -> frameMeta
        const wantedFields = ["number", "expiry", "expMonth", "expYear", "cvc", "cardholderName", "postalCode"];
        for (const fieldName of wantedFields) {
          if (fieldName === "cvc" && !card.cvc) continue;
          if (fieldName === "cardholderName" && !card.cardholderName) continue;
          if (fieldName === "postalCode" && !card.postalCode) continue;
          // Prefer combined expiry if found; skip split month/year if combined already matched.
          if ((fieldName === "expMonth" || fieldName === "expYear") && fieldAssignment.has("expiry")) continue;
          const hit = ordered.find((item) => item.fields.includes(fieldName));
          if (hit) fieldAssignment.set(fieldName, hit.frame);
        }

        if (!fieldAssignment.has("number")) {
          if (rejectedFrames.length > 0) {
            const err = new Error(
              "Refused virtual card fill: no card number field was found in the top frame or an allow-listed payment iframe (other cross-origin iframes on this tab are not on the payment allow-list).",
            );
            err.secureCode = "disallowed_payment_iframe";
            throw err;
          }
          throw new Error("Could not find a visible card number input in the top frame or any allow-listed payment iframe.");
        }

        const primaryCardFrame = fieldAssignment.get("number");
        const guard = args.expectedOrder !== undefined || (submit && args.idempotencyKey !== undefined);
        await this.hydrateSecretTabs();
        if (guard && !this.canFillPayment(rawTabId, args, topFrame.documentId)) return { ...orderRefusal(), secretTabProtected: true };
        if (guard && (!args.expectedOrder || [...fieldAssignment.values()].some(f => !f.documentId) ||
            !(await this.readOrder(tab, topFrame, proofArgs(args, "check")))?.verified)) return orderRefusal();

        // Phase 2: When submit: true, verify ±0 checkout total equality BEFORE injecting any card digits.
        if (submit && !guard) {
          const checkTotalInFrame = async (frame) => {
            try {
              const { frames } = await this.execDriver(
                tab.id,
                "verifyCheckoutTotal",
                { expectedAmount, currency },
                frameTargetOptions(frame),
              );
              return frames[0]?.result || null;
            } catch {
              return null;
            }
          };
          let totalCheck = await checkTotalInFrame(topFrame);
          if (totalCheck?.pageTotal == null && primaryCardFrame.frameId !== 0) {
            const iframeCheck = await checkTotalInFrame(primaryCardFrame);
            if (iframeCheck?.pageTotal != null) totalCheck = iframeCheck;
          }
          if (!totalCheck?.ok || totalCheck.pageTotal == null) {
            return {
              filled: false,
              filledFields: [],
              frameCount: 0,
              submitted: false,
              submitRefused: "total_unreadable",
              pageTotal: null,
              secretTabProtected: false,
            };
          }
          if (expectedAmount !== null && totalCheck.pageTotal !== expectedAmount) {
            return {
              filled: false,
              filledFields: [],
              frameCount: 0,
              submitted: false,
              submitRefused: "amount_mismatch",
              pageTotal: totalCheck.pageTotal,
              secretTabProtected: false,
            };
          }
        }

        // Phase 3: Group fields by target frame and pin every recipient frame + top frame.
        const byFrame = new Map(); // frameId -> { frame, fields: Set<string> }
        for (const [fieldName, frame] of fieldAssignment.entries()) {
          if (!byFrame.has(frame.frameId)) byFrame.set(frame.frameId, { frame, fields: new Set() });
          byFrame.get(frame.frameId).fields.add(fieldName);
        }
        const pinnedById = new Map();
        pinnedById.set(topFrame.frameId, topFrame);
        for (const { frame } of byFrame.values()) pinnedById.set(frame.frameId, frame);
        const pinnedFrames = [...pinnedById.values()];

        // Re-verify pinned frame identities (frameId + documentId + origin) right before locking & writing PAN.
        const preFillPin = await this.verifyPinnedFramesUnchanged(tab.id, pinnedFrames, currentOrigin || approvedOrigin);
        if (!preFillPin.ok) {
          const err = new Error("Refused virtual card fill: target frame identity changed before filling card.");
          err.secureCode = "origin_mismatch";
          throw err;
        }

        // Stamp top-frame docToken and persist the payment lock BEFORE the first secret execDriver call
        // so any frame-2 error or cross_site_action never leaves frame-1 PAN unlocked.
        let docToken = "";
        try {
          const { frames } = await this.execDriver(
            tab.id,
            "markPaymentLocked",
            {},
            frameTargetOptions(topFrame),
          );
          if (typeof frames[0]?.result?.docToken === "string") {
            docToken = frames[0].result.docToken;
          }
        } catch {}
        await this.markSecretTab(
          tab.id,
          {
            origin: currentOrigin || approvedOrigin,
            urlNoHash: stripUrlHash(tab.url || ""),
            docToken,
            documentId: topFrame.documentId || "",
            paymentToken: true,
            ...this.paymentRecord(tab.id,args),
          },
          { requireDurable: true },
        );
        paymentLocked = true;

        try {
        const filledFields = [];
        const filledFrameIds = new Set();

        for (const { frame, fields } of byFrame.values()) {
          if (guard && !(await this.readOrder(tab, topFrame, proofArgs(args, "check")))?.verified) {
            return { ...orderRefusal(), filled: filledFields.length > 0, secretTabProtected: true };
          }
          const frameCard = {};
          if (fields.has("number")) frameCard.number = card.number;
          if (fields.has("expiry") || fields.has("expMonth") || fields.has("expYear")) {
            frameCard.expMonth = card.expMonth;
            frameCard.expYear = card.expYear;
          }
          if (fields.has("cvc") && card.cvc) frameCard.cvc = card.cvc;
          if (fields.has("cardholderName") && card.cardholderName) frameCard.cardholderName = card.cardholderName;
          if (fields.has("postalCode") && card.postalCode) frameCard.postalCode = card.postalCode;

          try {
            const { frames } = await this.execDriver(
              tab.id,
              "fillCardFields",
              {
                card: frameCard,
                ...(guard && frame.isTopFrame && { order: proofArgs(args, "check") }),
                allowLocalHttp,
                expectedFrameOrigin: frame.origin,
                ...(frame.isTopFrame ? { expectedTopOrigin: currentOrigin } : {}),
                ...(frame.reason === "test_loopback_allowlist" ? { allowedLoopbackOrigin: frame.origin } : {}),
              },
              frameTargetOptions(frame),
            );
            const res = frames[0]?.result;
            if (!res) {
              throw new Error("Virtual card fill could not run in the verified payment frame.");
            }
            if (res.ok !== true) {
              const err = new Error(res.error || "Virtual card fill failed in the verified payment frame.");
              if (res.code) err.secureCode = res.code;
              throw err;
            }
            if (res.submitRefused === "order_mismatch") return { ...orderRefusal(), secretTabProtected: true };
            if (res.submitRefused === "cross_site_action") {
              // Retain the payment lock if frame 1 (or any earlier frame) was already written.
              return {
                filled: filledFields.length > 0,
                filledFields,
                frameCount: filledFrameIds.size,
                submitted: false,
                submitRefused: "cross_site_action",
                secretTabProtected: paymentLocked,
              };
            }
            if (Array.isArray(res.filledFields) && res.filledFields.length > 0) {
              filledFrameIds.add(frame.frameId);
              for (const f of res.filledFields) {
                if (!filledFields.includes(f)) filledFields.push(f);
              }
            }
          } finally {
            zeroLocalCard(frameCard);
          }
        }

        if (!filledFields.includes("number")) {
          throw new Error("Could not fill the virtual card number into the verified payment frame.");
        }

        // Phase 4: When submit: true, re-verify pinned frames and require a fresh live total on the
        // submitting checkout form/container (never fall back to preVerifiedTotal).
        let submission = { submitted: false };
        if (submit) {
          const pin = await this.verifyPinnedFramesUnchanged(tab.id, pinnedFrames, currentOrigin || approvedOrigin);
          submission = pin.ok ? await this.submitPayment(tab.id, args, topFrame,
            primaryCardFrame.frameId !== 0 && primaryCardFrame, currentOrigin, allowLocalHttp) : { submitted: false, submitRefused: "origin_changed" };
        }
        return {
          filled: true,
          filledFields,
          frameCount: filledFrameIds.size,
          ...submission,
          secretTabProtected: paymentLocked,
        };
        } catch (err) {
          if (paymentLocked && err && typeof err === "object") {
            err.secretTabProtected = true;
          }
          throw err;
        }
      } finally {
        zeroLocalCard(card);
        zeroLocalCard(rawCard);
        if (args && typeof args === "object") {
          delete args.card;
        }
      }
    });
  }

  // Dedicated secure-fill handler invoked ONLY for internal `secure.fill` asks from the
  // Botkins host (never exposed via `run()` / bot-callable `browser_*` tools).
  // Re-checks tab origin, targets top frame + same-origin frames only, never uses CDP/eval/type,
  // never echoes values, never logs or persists values, and zeroes all field values after use.
  async runSecureFill(args = {}) {
    const rawFields = Array.isArray(args?.fields) ? args.fields : [];
    const rawTabId = Number(args?.tabId);
    if (!Number.isInteger(rawTabId) || rawTabId < 0) {
      for (const item of rawFields) {
        if (item && typeof item === "object") item.value = "";
      }
      if (Array.isArray(args?.fields)) args.fields.length = 0;
      throw new Error("Secure fill requires a valid target tabId.");
    }
    return await this.locks.withTabLock(rawTabId, async () => {
      const fields = [];
      const allowedKeys = new Set();
      try {
        const settings = await this.getSettings();
        if (settings.enabled === false) {
          throw new Error("Botkins Browser Control is paused in the extension popup.");
        }
        const tabId = rawTabId;
      const approvedOrigin = urlOrigin(String(args?.origin || "").trim());
      if (!approvedOrigin || !/^https?:\/\//i.test(approvedOrigin)) {
        throw new Error("Secure fill requires a valid approved origin.");
      }
      if (rawFields.length === 0) {
        throw new Error("Secure fill requires at least one field.");
      }
      const ALLOWED_SECURE_KINDS = new Set([
        "text",
        "password",
        "code",
        "secret",
        "card-number",
        "card-expiry",
        "card-cvv",
        "card-holder",
        "id-number",
        "date",
      ]);
      const ALLOWED_SECURE_SOURCES = new Set(["username", "value", "totp"]);
      for (const item of rawFields) {
        const key = String(item?.key || "").trim();
        const kind = ALLOWED_SECURE_KINDS.has(item?.kind) ? item.kind : "text";
        const source = ALLOWED_SECURE_SOURCES.has(item?.source) ? item.source : undefined;
        const value = typeof item?.value === "string" ? item.value : "";
        if (!key || !value) {
          throw new Error("Each secure fill field requires a key and value.");
        }
        allowedKeys.add(key);
        fields.push({
          key,
          kind,
          ...(source && { source }),
          ...(item?.autoMap === true && { autoMap: true }),
          value,
        });
      }

      const tab = await this.resolveTab(tabId);
      const currentOrigin = urlOrigin(tab.url || "");
      const pendingOrigin = tab.pendingUrl ? urlOrigin(tab.pendingUrl) : "";
      if (currentOrigin !== approvedOrigin || (pendingOrigin && pendingOrigin !== approvedOrigin)) {
        const err = new Error("Refused secure fill: tab origin does not match the approved origin.");
        err.secureCode = "origin_mismatch";
        throw err;
      }
      // A scoped workflow credential: the tab's address (and where it is going) must be on the step's list.
      const destinations = Array.isArray(args?.destinations)
        ? args.destinations.filter((d) => typeof d === "string" && d).slice(0, 10)
        : null;
      const localHttp = { allowLocalHttp: args?.allowLocalHttp === true };
      if (destinations && (!destinationAllowed(tab.url || "", destinations, localHttp) || (tab.pendingUrl && !destinationAllowed(tab.pendingUrl, destinations, localHttp)))) {
        const err = new Error("Refused secure fill: this page is not one of the step's allowed destinations.");
        err.secureCode = "destination_not_allowed";
        throw err;
      }

      if (!this.hasScripting()) {
        throw new Error("Secure fill requires chrome.scripting and will not fall back to CDP.");
      }

      // Inject/execute ONLY in top frame (frameIds: [0]) so secret payloads never cross into
      // cross-origin iframes. The isolated-world driver traverses same-origin iframes directly.
      const { frames } = await this.execDriver(
        tab.id,
        "secureFill",
        {
          origin: approvedOrigin,
          fields,
          ...(args?.autoMap === true && { autoMap: true }),
          submit: Boolean(args?.submit),
          allowLocalHttp: args?.allowLocalHttp === true,
          ...(destinations && { destinations }),
        },
        { frameIds: [0] },
      );

      const res = frames[0]?.result;
      if (!res) {
        throw new Error("Secure fill could not run on the target tab.");
      }
      if (res.ok !== true) {
        const SAFE_KEY_RE = /^[A-Za-z_](?:[A-Za-z0-9_-]|\.(?=[A-Za-z0-9_-])){0,127}$/;
        const fieldKeys = Array.isArray(res.availableFieldKeys)
          ? res.availableFieldKeys.filter((k) => typeof k === "string" && SAFE_KEY_RE.test(k)).slice(0, 64)
          : [];
        const role =
          res.ambiguousRole === "username" || res.ambiguousRole === "password" || res.ambiguousRole === "totp"
            ? res.ambiguousRole
            : "login";
        const err = new Error(
          res.code === "origin_mismatch"
            ? "Refused secure fill: tab origin does not match the approved origin."
            : res.code === "destination_not_allowed"
              ? "Refused secure fill: this page or its form target is not one of the step's allowed destinations."
            : res.code === "password_type_mismatch"
              ? "Refused secure fill: a password value can only be filled into a password input."
              : res.code === "type_mismatch"
                ? "Refused secure fill: target element type does not match the requested field kind."
                : res.code === "ambiguous_field"
                  ? fieldKeys.length
                    ? `Refused auto-mapped credential fill: multiple ${role} inputs match. Specify explicit fields using one of: ${fieldKeys.join(", ")}.`
                    : `Refused auto-mapped credential fill: multiple ${role} inputs match. Specify explicit fields.`
                  : res.code === "no_matching_field"
                    ? fieldKeys.length
                      ? `Refused auto-mapped credential fill: no matching login input found. Available field keys: ${fieldKeys.join(", ")}.`
                      : "Refused auto-mapped credential fill: no matching login input found."
                    : "Secure fill failed on the target tab.",
        );
        if (res.code) err.secureCode = res.code;
        if (res.code === "ambiguous_field" || res.code === "no_matching_field") {
          err.fieldKeys = fieldKeys;
        }
        throw err;
      }

      const filled = Array.isArray(res.filled) ? res.filled.filter((k) => allowedKeys.has(k)) : [];
      const missing = Array.isArray(res.missing) ? res.missing.filter((k) => allowedKeys.has(k)) : [];
      if (filled.length > 0 && res.secretActive !== false) {
        await this.markSecretTab(tab.id, {
          origin: approvedOrigin,
          urlNoHash: stripUrlHash(tab.url || ""),
          docToken: typeof res.docToken === "string" ? res.docToken : "",
        });
      }
      const out = { filled, missing };
      if (res.stepHint === "No password input visible; submit/continue then fill password.") {
        out.stepHint = res.stepHint;
      }
      if (args?.submit) {
        out.submitted = res.submitted === true;
        if (res.submitRefused === "cross_site_action" || res.submitRefused === "origin_changed") {
          out.submitRefused = res.submitRefused;
        }
      }
      return out;
    } finally {
      for (const f of fields) f.value = "";
      fields.length = 0;
      for (const item of rawFields) {
        if (item && typeof item === "object") item.value = "";
      }
      if (Array.isArray(args?.fields)) args.fields.length = 0;
    }
    });
  }

  async run(toolName, args = {}, { signal } = {}) {
    const settings = await this.getSettings();
    stopped(signal);
    if (settings.enabled === false) {
      throw new Error("Botkins Browser Control is paused in the extension popup.");
    }

    switch (toolName) {
      case "browser_tabs": {
        await this.hydrateSecretTabs();
        const groupId = await this.findBotkinsGroup();
        const all = await chrome.tabs.query({});
        const eligible = all.filter((tab) => isEligibleTab(tab, settings, groupId));
        const tabs = [];
        for (const t of eligible) {
          const item = await this.locks.withTabLock(t.id, async () => {
            const fresh = await chrome.tabs.get(t.id).catch(() => null);
            if (!fresh || !isEligibleTab(fresh, settings, groupId)) return null;
            const locked = await this.isTabPaymentLocked(fresh);
            return {
              id: fresh.id,
              windowId: fresh.windowId,
              title: locked ? "[Redacted]" : fresh.title || "",
              url: locked ? "" : fresh.url || fresh.pendingUrl || "",
              active: fresh.active === true,
              pinned: fresh.pinned === true,
              inGroup: groupId != null && fresh.groupId === groupId,
              ...(locked ? { paymentLocked: true } : {}),
            };
          });
          if (item) tabs.push(item);
        }
        return { mode: settings.mode, tabs };
      }

      case "browser_open": {
        const url = String(args.url || "").trim();
        if (!url || !isEligibleUrl(url)) throw new Error("Provide an http:// or https:// URL to open.");
        const created = await chrome.tabs.create({ url, active: args.active !== false });
        if (settings.mode === "group") {
          await this.ensureTabInGroup(created.id, created.windowId);
        }
        const settled = await this.waitForLoad(created.id, 8000, url);
        return {
          tabId: created.id,
          windowId: created.windowId,
          title: settled?.title || created.title || "",
          url: settled?.url || created.url || url,
        };
      }

      case "browser_navigate": {
        const tab = await this.resolveTab(args.tabId);
        return await this.locks.withTabLock(tab.id, async () => {
          await this.hydrateSecretTabs();
          const wasPaymentLocked = Boolean(this.secretTabs.get(tab.id)?.paymentToken);
          const prevUrlNoHash = stripUrlHash(tab.url || "");
          this.tabRefs.delete(tab.id);
          const action = args.action || (args.url ? "goto" : "reload");
          let isHashOnlyGoto = false;
          if (action === "goto") {
            const url = String(args.url || "").trim();
            if (!url || !isEligibleUrl(url)) throw new Error("Provide a valid http:// or https:// URL.");
            isHashOnlyGoto = url.includes("#") && stripUrlHash(url) === prevUrlNoHash;
            await chrome.tabs.update(tab.id, { url });
          } else if (action === "back") {
            await chrome.tabs.goBack(tab.id);
          } else if (action === "forward") {
            await chrome.tabs.goForward(tab.id);
          } else if (action === "reload") {
            await chrome.tabs.reload(tab.id);
          }
          const settled = await this.waitForLoad(tab.id, 10_000);
          const nextUrlNoHash = stripUrlHash(settled?.url || "");
          if (wasPaymentLocked) {
            // Only clear a payment lock if the document itself was actually replaced or changed origin.
            await this.isTabSecretBearing(settled || tab);
          } else if (
            action === "reload" ||
            (action === "goto" && !isHashOnlyGoto) ||
            (nextUrlNoHash && nextUrlNoHash !== prevUrlNoHash)
          ) {
            this.tabNavGen.set(tab.id, (this.tabNavGen.get(tab.id) || 0) + 1);
            await this.clearSecretTab(tab.id);
          }
          const stillLocked = await this.isTabPaymentLocked(settled || tab);
          return {
            tabId: tab.id,
            title: stillLocked ? "[Redacted]" : settled?.title || "",
            url: stillLocked ? "" : settled?.url || "",
          };
        });
      }

      case "browser_close_tab": {
        const tab = await this.resolveTab(args.tabId);
        return await this.locks.withTabLock(tab.id, async () => {
          await this.detach(tab.id);
          // Wait for confirmed chrome.tabs.remove success BEFORE clearing the lock so a failed
          // close never leaves a payment-bearing tab unlocked.
          await chrome.tabs.remove(tab.id);
          this.tabRefs.delete(tab.id);
          this.tabNavGen.delete(tab.id);
          await this.clearSecretTab(tab.id);
          return { closed: true, tabId: tab.id };
        });
      }

      case "browser_snapshot": {
        const tab = await this.resolveTab(args.tabId);
        return await this.locks.withTabLock(tab.id, async () => {
          await this.assertNotPaymentLocked(tab);
          return await this.runSnapshot(tab, args);
        });
      }

      case "browser_screenshot": {
        const tab = await this.resolveTab(args.tabId);
        return await this.locks.withTabLock(tab.id, async () => {
          await this.assertNotPaymentLocked(tab);
          return await this.runScreenshot(tab, args);
        });
      }

      case "browser_batch": {
        const tab = await this.resolveTab(args.tabId);
        return this.locks.withTabLock(tab.id, () => this.runBatch(tab, args, signal));
      }

      case "browser_click":
      case "browser_type":
      case "browser_select": {
        const tab = await this.resolveTab(args.tabId);
        return this.locks.withTabLock(tab.id, () => this.runTarget(tab, toolName.slice(8), args, signal));
      }

      case "browser_press": {
        const tab = await this.resolveTab(args.tabId);
        return await this.locks.withTabLock(tab.id, async () => {
          await this.assertNotPaymentLocked(tab);
          return await this.runPress(tab, args);
        });
      }

      case "browser_scroll": {
        const tab = await this.resolveTab(args.tabId);
        return await this.locks.withTabLock(tab.id, async () => {
          await this.assertNotPaymentLocked(tab);
          return await this.runScroll(tab, args);
        });
      }

      case "browser_wait": {
        const tab = await this.resolveTab(args.tabId);
        return await this.runWait(tab, args, signal);
      }

      case "browser_eval": {
        const tab = await this.resolveTab(args.tabId);
        return await this.locks.withTabLock(tab.id, async () => {
          await this.assertNotPaymentLocked(tab);
          return await this.runEval(tab, args);
        });
      }

      case "browser_cdp": {
        const tab = await this.resolveTab(args.tabId);
        return await this.locks.withTabLock(tab.id, async () => {
          await this.assertNotSecretBearing(tab);
          const method = String(args.method || "").trim();
          if (!method) throw new Error("CDP `method` is required.");
          const result = await this.cdp(
            tab.id,
            method,
            args.params && typeof args.params === "object" ? args.params : {},
            `raw CDP command "${method}"`,
          );
          return { tabId: tab.id, result: result ?? null };
        });
      }

      default:
        throw new Error(`Unsupported browser tool: ${toolName}`);
    }
  }
}
