// Browser extension tools ("browser-v1").
//
// Lets a paired Chromium (Chrome or Edge) extension expose the signed-in browser profile to bots
// on this host over the existing sealed Botkins Link (LAN or relay).
//
// Unlike phone tools (device.mjs), browser tools follow the OpenClaw / Claude extension model:
// - The extension registers as a paired device of kind `"browser"` (owner-only).
// - When the extension enables browser control (and optionally switches between `all` tabs and
//   `group` tabs in its popup), it reports `link.browser.state`.
// - Bots see the `browser_*` tools only while at least one connected/enabled browser extension
//   is available. When multiple browser extensions are paired (e.g., laptop + Mac Studio), bots
//   can list them with `browser_list` or target one with `browser` (device id or name).
// - Every tool call waits in a lean per-browser ask stream (`meta` + `asks` only: the extension
//   never receives chats, runs, spaces, or text streams, keeping relay traffic minimal).
import { randomBytes } from "node:crypto";
import { AVATAR_MODEL_CAP, COMPUTER_USE_MODEL_CAP } from "./settings-sync.mjs";
import { Failure } from "./tools.mjs";

export const BROWSER_CAPABILITY = "browser-v1";
const CALL_MS = 60_000;
const MAX_ASKS = 24;
const MAX_RESULT = 2 * 1024 * 1024; // 2 MiB (covers snapshots + base64 screenshots)
export const BROWSER_MODES = ["all", "group"];

const string = { type: "string" };
const number = { type: "number" };
const boolean = { type: "boolean" };
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

const targetBrowser = {
  ...string,
  description: "Optional browser id or name from browser_list (such as a paired Chrome/Edge extension id or \"native\" for the built-in Chromium browser). Defaults to the preferred active browser.",
};
const targetTab = {
  ...number,
  description: "Tab id. Defaults to this chat's pinned tab, then the active eligible tab. Specify browser and tabId to switch.",
};
const delta = { ...boolean, description: "Return only changed elements and text since this chat's last snapshot of the tab. Falls back to a full snapshot." };
const condition = {
  selector: string, ref: string, text: string, urlContains: string,
  state: { ...string, enum: ["visible", "actionable", "hidden"], description: "Default visible. Actionable also requires an enabled, unobscured target in the viewport." },
  value: { ...string, description: "Exact live input or selected option value. Never check secrets." },
  selectedLabel: string, checked: boolean, textEquals: { ...string, description: "Exact trimmed visible text of this target, e.g. a cart quantity." },
  stableMs: number, timeoutMs: number,
};

/**
 * Browser tools offered to bots for paired Chrome/Edge extensions and the unified built-in Chromium browser.
 * Read-only tools only inspect browser/page state; write tools interact with tabs/pages.
 */
export const BROWSER_TOOLS = [
  {
    name: "browser_list",
    readOnly: true,
    hostOnly: true,
    description: "Lists available browsers on this host: connected Botkins Chrome/Edge extensions (kind: extension) and the unified built-in Chromium browser (kind: native, id: native) when enabled. Use this to pick a `browser` when more than one is available.",
    parameters: object({}),
  },
  {
    name: "browser_tabs",
    readOnly: true,
    description: "Lists eligible open tabs in a paired Chrome/Edge extension or the built-in Chromium browser (id, windowId, title, url, active, pinned, inGroup).",
    parameters: object({ browser: targetBrowser }),
  },
  {
    name: "browser_open",
    readOnly: false,
    description: "Opens a new tab at `url` in a paired Chrome/Edge extension (adding it to the Botkins tab group when in Selected tabs mode) or the built-in Chromium browser. Returns the tab id, title, and url, plus an optional snapshot when `snapshot: true`.",
    parameters: object(
      {
        url: string,
        active: { ...boolean, description: "Focus the new tab (default true)." },
        snapshot: { ...boolean, description: "Include a browser_snapshot of the opened page in the same response (default false)." },
        maxChars: { ...number, description: "Maximum visible text characters when `snapshot: true`." },
        browser: targetBrowser,
      },
      ["url"],
    ),
  },
  {
    name: "browser_navigate",
    readOnly: false,
    description: "Navigates a tab to `url`, or goes `back`, `forward`, or `reload`, in a paired Chrome/Edge extension or the built-in Chromium browser. Waits briefly for the page load to settle, and optionally returns a snapshot when `snapshot: true`.",
    parameters: object({
      tabId: targetTab,
      url: { ...string, description: "Full http(s) URL to navigate to." },
      action: { type: "string", enum: ["goto", "back", "forward", "reload"], description: "Navigation action (default goto when url is given)." },
      snapshot: { ...boolean, description: "Include a browser_snapshot after navigation settles (default false)." },
      maxChars: { ...number, description: "Maximum visible text characters when `snapshot: true`." },
      browser: targetBrowser,
    }),
  },
  {
    name: "browser_close_tab",
    readOnly: false,
    description: "Closes a tab by `tabId` in the target paired Chrome/Edge extension or built-in Chromium browser.",
    parameters: object({ tabId: number, browser: targetBrowser }, ["tabId"]),
  },
  {
    name: "browser_snapshot",
    readOnly: true,
    description: "Reads the current page's title, URL, visible text, and interactive elements (buttons, links, inputs, selects) with stable CSS selectors and ref ids for clicking or typing. Works across paired Chrome/Edge extensions and the built-in Chromium browser.",
    parameters: object({
      tabId: targetTab,
      delta,
      maxChars: { ...number, description: "Maximum visible text characters to return (default 12000, max 50000)." },
      browser: targetBrowser,
    }),
  },
  {
    name: "browser_screenshot",
    readOnly: true,
    description: "Captures a JPEG screenshot of a tab in a paired Chrome/Edge extension or the built-in Chromium browser. Saved to an upload file on this host so you can inspect it with the read tool or share it; returns its local path, url, title, and dimensions.",
    parameters: object({
      tabId: targetTab,
      fullPage: { ...boolean, description: "Capture the full scrollable page instead of the viewport (default false)." },
      quality: { ...number, description: "JPEG quality 20-90 (default 70)." },
      browser: targetBrowser,
    }),
    file: true,
  },
  {
    name: "browser_click",
    readOnly: false,
    description: "Clicks an element in a paired Chrome/Edge extension or built-in Chromium tab by `selector`, `ref` (from browser_snapshot), `text` match, or viewport coordinates (`x`, `y`).",
    parameters: object({
      tabId: targetTab,
      selector: { ...string, description: "CSS selector of the element to click." },
      ref: { ...string, description: "Element ref from browser_snapshot (e.g. e12)." },
      text: { ...string, description: "Visible text of a button or link to click." },
      x: number,
      y: number,
      doubleClick: boolean,
      browser: targetBrowser,
    }),
  },
  {
    name: "browser_type",
    readOnly: false,
    description: "Types text into an input, textarea, or contenteditable element in a paired extension or built-in Chromium tab identified by `selector` or `ref` (or the currently focused element), optionally clearing first or pressing Enter. Never use this for passwords or secrets: use `use_credential` or `request_secure_input` with `operation: \"page_fill\"` instead.",
    parameters: object({
      tabId: targetTab,
      selector: string,
      ref: string,
      text: string,
      clear: { ...boolean, description: "Clear existing field value before typing (default false)." },
      submit: { ...boolean, description: "Press Enter after typing (default false)." },
      browser: targetBrowser,
    }, ["text"]),
  },
  {
    name: "browser_select",
    readOnly: false,
    description: "Selects an option in a `<select>` dropdown in a paired extension or built-in Chromium tab identified by `ref` or `selector`, matching by option `value`, visible `label`, or zero-based `index`.",
    parameters: object({
      tabId: targetTab,
      selector: string,
      ref: string,
      value: { ...string, description: "Option value attribute to select." },
      label: { ...string, description: "Visible option label to select." },
      index: { ...number, description: "Zero-based option index to select." },
      browser: targetBrowser,
    }),
  },
  {
    name: "browser_press",
    readOnly: false,
    description: "Dispatches a keyboard key press (e.g. Enter, Escape, Tab, ArrowDown, Backspace, or shortcut like Control+a / Meta+a) to a paired extension or built-in Chromium tab.",
    parameters: object({
      tabId: targetTab,
      key: string,
      browser: targetBrowser,
    }, ["key"]),
  },
  {
    name: "browser_scroll",
    readOnly: false,
    description: "Scrolls a paired extension or built-in Chromium tab (or a matching element) by pixels or direction (`up`, `down`, `top`, `bottom`).",
    parameters: object({
      tabId: targetTab,
      direction: { type: "string", enum: ["up", "down", "top", "bottom"] },
      amount: { ...number, description: "Pixels to scroll for up/down (default 600)." },
      selector: string,
      browser: targetBrowser,
    }),
  },
  {
    name: "browser_wait",
    readOnly: true,
    description: "Wait for all supplied conditions in a paired extension or built-in Chromium tab. Use selector/ref with value, checked, selectedLabel or textEquals for a specific outcome. text alone matches the page.",
    parameters: object({
      tabId: targetTab,
      ...condition,
      ms: { ...number, description: "Fixed wait in ms (default 1000 when no condition given; max 15000)." },
      timeoutMs: { ...number, description: "Maximum time to wait for a condition (default 10000, max 25000)." },
      browser: targetBrowser,
    }),
  },
  {
    name: "browser_batch",
    readOnly: false,
    description: "Run up to 15 actions on one paired extension or built-in Chromium tab. Use fill with fields of {selector or ref, text} to replace non-secret inputs or {selector or ref, value} for selects. Each field counts as an action. Use verify for stable final checks, snapshot for the resulting page. Stops on unexpected navigation, dialogs, stale refs or failed checks. Never send secrets.",
    parameters: object({
      tabId: targetTab,
      steps: {
        type: "array",
        maxItems: 15,
        items: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["click", "type", "select", "fill", "press", "scroll", "wait", "verify", "navigate"] },
            ...condition,
            fields: { type: "array", minItems: 1, maxItems: 15, items: object({ selector: string, ref: string, text: string, value: string, label: string, index: number }) },
            clear: boolean,
            submit: boolean,
            label: string,
            index: number,
            key: string,
            direction: { type: "string", enum: ["up", "down", "top", "bottom"] },
            amount: number,
            x: number,
            y: number,
            doubleClick: boolean,
            url: string,
            ms: number,
          },
          required: ["action"],
          additionalProperties: false,
        },
      },
      verify: { type: "array", maxItems: 15, items: object(condition), description: "All checks must hold together after the last action, e.g. [{selector:'#qty',value:'2'}]." },
      delta,
      stopOnError: { ...boolean, description: "Stop immediately if a step fails (default true). False can skip a missing optional selector only." },
      snapshot: { ...boolean, description: "Include a final browser_snapshot after the batch settles (default false)." },
      maxChars: { ...number, description: "Maximum visible text characters when `snapshot: true`." },
      browser: targetBrowser,
    }, ["steps"]),
  },
  {
    name: "browser_eval",
    readOnly: false,
    description: "Evaluates a JavaScript expression in a paired extension or built-in Chromium tab and returns the JSON-serializable result. Use when structured click, type, or snapshot actions are not enough.",
    parameters: object({
      tabId: targetTab,
      expression: string,
      awaitPromise: { ...boolean, description: "Await returned Promise (default true)." },
      browser: targetBrowser,
    }, ["expression"]),
  },
  {
    name: "browser_cdp",
    readOnly: false,
    description: "Sends a raw Chrome DevTools Protocol command (e.g. `Page.navigate`, `DOM.getDocument`, `Input.dispatchMouseEvent`, `Emulation.setDeviceMetricsOverride`) to a tab in a paired Chrome/Edge extension or the built-in Chromium browser.",
    parameters: object({
      tabId: targetTab,
      method: string,
      params: { type: "object", additionalProperties: true },
      browser: targetBrowser,
    }, ["method"]),
  },
];

const BY_NAME = new Map(BROWSER_TOOLS.map((tool) => [tool.name, tool]));
const SAFE_SECURE_CODES = new Set([
  "origin_mismatch",
  "https_required",
  "cross_site_action",
  "cross_site_submit",
  "password_type_mismatch",
  "type_mismatch",
  "ambiguous_field",
  "no_matching_field",
  "disallowed_payment_iframe",
  "frame_changed",
  "payment_lock_failed",
]);
const SAFE_SECURE_ERROR_MESSAGES = new Map([
  ["origin_mismatch", "Refused secure fill: tab origin does not match the approved page."],
  ["https_required", "Refused secure fill: the page is not served over HTTPS."],
  ["cross_site_action", "Refused secure fill: the form submits to a different origin than the approved page."],
  ["cross_site_submit", "Blocked cross-origin credential submission at the browser boundary."],
  ["password_type_mismatch", "Refused secure fill: a password value can only be filled into a password input."],
  ["type_mismatch", "Refused secure fill: the target input type does not match the requested field kind."],
  ["ambiguous_field", "Refused secure fill: multiple matching input fields were found on the page."],
  ["no_matching_field", "Refused secure fill: no matching input field was found on the page."],
  ["disallowed_payment_iframe", "Refused secure fill: target iframe host is not allowed."],
  ["frame_changed", "Refused secure fill: target frame changed before filling."],
  ["payment_lock_failed", "Refused secure fill: browser could not persist the tab lock."],
]);
const ALLOWED_STEP_HINTS = new Set([
  "No password input visible; submit/continue then fill password.",
]);
const SAFE_FIELD_KEY_RE = /^[A-Za-z_](?:[A-Za-z0-9_-]|\.(?=[A-Za-z0-9_-])){0,127}$/;
const ALLOWED_SECURE_SOURCES = new Set(["username", "value", "totp"]);
const SAFE_PAYMENT_ERROR_MESSAGES = new Map([
  ["origin_mismatch", "Refused payment action: tab origin does not match the approved merchant origin."],
  ["disallowed_payment_iframe", "Refused virtual card fill: checkout contains a payment iframe from a host outside the allow-list."],
  ["password_type_mismatch", "Refused payment action: target input type mismatch."],
  ["type_mismatch", "Refused payment action: target field type mismatch."],
  ["frame_changed", "Refused payment action: payment frame identity changed before filling."],
  ["payment_lock_failed", "Refused payment action: browser could not persist the payment tab lock."],
  ["cross_site_action", "Refused payment action: checkout form targets an unapproved site."],
  ["origin_changed", "Refused payment action: page origin changed during checkout."],
  ["amount_mismatch", "Refused payment action: checkout total did not match the approved amount."],
  ["total_unreadable", "Refused payment action: could not verify the live checkout total."],
  ["no_submit_button", "Refused payment action: no checkout submit button was found."],
  ["tab_locked", "Refused payment action: tab is locked."],
  ["not_supported", "This checkout page does not support the requested payment method."],
]);
const SECRET_ASK_TOOLS = new Set(["payment.cardFill", "payment.lptFill", "secure.fill", "screen.tab"]);
const MAX_TAB_JPEG = Math.floor(1.3 * 1024 * 1024);

function tabFrame(result) {
  const { jpeg, width, height } = result ?? {};
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 65535)) return null;
  if (typeof jpeg !== "string" || jpeg.length > 4 * Math.ceil(MAX_TAB_JPEG / 3) || !jpeg.startsWith("/9j/")) return null;
  const bytes = Buffer.from(jpeg, "base64");
  if (bytes.length > MAX_TAB_JPEG || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9 || bytes.toString("base64") !== jpeg) return null;
  return { jpeg, width, height };
}
const SAFE_SUBMIT_REFUSALS = new Set(["order_mismatch", "cross_site_action", "origin_changed", "amount_mismatch", "total_unreadable", "no_submit_button"]);

// The private checkout protocol is deliberately narrower than arbitrary browser
// answers. Never forward page text, field values, URLs or unrecognized terms.
function paymentProof(result, args) {
  const receipt = args.phase === "receipt";
  const value = receipt ? result?.receipt : result?.checkout;
  const text = (s, max) => typeof s === "string" && s.length <= max && s.trim() &&
    !/[\p{Cc}\p{Cf}]|(?:\d[ -]?){12,}|\b(?:lpt|tok|pm|sk|lsrq)_/iu.test(s);
  const only = (obj, keys) => obj && typeof obj === "object" && Object.keys(obj).every(k => keys.includes(k));
  const base = ["origin", "checkoutId", "merchantName", "merchantAccountId", "amount", "currency"];
  if (result?.supportsOrderGuard !== true || !value || !args.origin || value.origin !== args.origin ||
      !text(value.checkoutId, 200) || !text(value.merchantName, 140) || !Number.isSafeInteger(value.amount) || value.amount < 1 ||
      typeof value.currency !== "string" || !/^[a-z]{3}$/.test(value.currency) ||
      (args.credentialType === "card" ? value.merchantAccountId !== undefined :
        !text(value.merchantAccountId, 120) || !/^acct_[A-Za-z0-9_]+$/.test(value.merchantAccountId))) return null;
  if (receipt) {
    if (!only(value, [...base, "verified", "status", "orderId"]) || value.checkoutId !== args.checkoutId ||
        value.verified !== true || value.status !== "confirmed" || !text(value.orderId, 80) ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value.orderId)) return null;
    return { supportsOrderGuard: true, receipt: value };
  }
  if (!only(value, [...base, "lineItems", "totals", "delivery", "expressCheckout"]) || value.expressCheckout !== false ||
      !text(value.delivery, 240) || !Array.isArray(value.lineItems) || !value.lineItems.length || value.lineItems.length > 50 ||
      !value.lineItems.every(i => only(i, ["name", "variant", "sku", "quantity", "unitAmount"]) && text(i.name, 160) &&
        (i.variant === null || text(i.variant, 160)) && (i.sku === undefined || text(i.sku, 100)) &&
        Number.isSafeInteger(i.quantity) && i.quantity > 0 && Number.isSafeInteger(i.unitAmount) && i.unitAmount >= 0) ||
      !Array.isArray(value.totals) || value.totals.length > 20 || !value.totals.every(t =>
        only(t, ["type", "displayText", "amount"]) && text(t.type, 40) && text(t.displayText, 120) && Number.isSafeInteger(t.amount))) return null;
  return { supportsOrderGuard: true, checkout: value };
}
const SAFE_CARD_FILL_FIELDS = new Set([
  "number",
  "expiry",
  "expMonth",
  "expYear",
  "cvc",
  "cardholderName",
  "postalCode",
]);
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

function zeroCardPayload(card) {
  if (!card || typeof card !== "object") return;
  for (const field of ["number", "cvc", "cvv", "cardholderName", "postalCode", "last4", "brand"]) {
    if (field in card) {
      card[field] = "";
      delete card[field];
    }
  }
  for (const field of ["expMonth", "expYear", "exp_month", "exp_year"]) {
    if (field in card) {
      card[field] = 0;
      delete card[field];
    }
  }
  if (card.billing_address && typeof card.billing_address === "object") {
    for (const k of Object.keys(card.billing_address)) {
      if (typeof card.billing_address[k] === "string") card.billing_address[k] = "";
      delete card.billing_address[k];
    }
    delete card.billing_address;
  }
}

function zeroSecureFields(fields) {
  if (!Array.isArray(fields)) return;
  for (const field of fields) {
    if (field && typeof field === "object") field.value = "";
  }
  fields.length = 0;
}

const cleanLine = (value, max = 80) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "");

export function cleanBrowserState(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { enabled: false, mode: "all" };
  const mode = BROWSER_MODES.includes(input.mode) ? input.mode : "all";
  const browser = cleanLine(input.browser, 40);
  const profile = cleanLine(input.profile, 60);
  const version = cleanLine(input.version, 32);
  return {
    enabled: input.enabled !== false,
    mode,
    ...(browser && { browser }),
    ...(profile && { profile }),
    ...(version && { version }),
    // The extension enforces a workflow credential's `destinations` in the page (extension/src/dom-driver.mjs).
    ...(input.pinnedFill === true && { pinnedFill: true }),
    ...(input.batchV1 === true && { batchV1: true }),
    ...(input.tabViewV1 === true && { tabViewV1: true }),
  };
}

export class BrowserTools {
  /**
   * @param store     LinkStore
   * @param uploads   Uploads (screenshots arrive via link.upload and resolve to real local paths)
   * @param isLive    (deviceId) => boolean (whether this browser currently has an active session/socket)
   * @param changed   () => void (marks asks changed so waiting browser follow/sync wakes immediately)
   * @param onTools   () => void (notifies Workspace that the browser tool list changed)
   * @param now       () => number
   */
  constructor({ store, uploads, isLive = () => false, changed = () => {}, onTools = () => {}, now = Date.now }) {
    Object.assign(this, { store, uploads, isLive, changed, onTools, now });
    this.pending = new Map(); // askId -> { ask, tool, resolve, reject, timers }
    this.views = new Map(); // deviceId -> Map(partName -> { json, v })
    this.secretAskVersions = new Map(); // deviceId -> { sig, v } (non-secret version tracking)
  }

  /** Paired owner devices of kind "browser". */
  devices() {
    return this.store.data.devices
      .filter((device) => device.kind === "browser" && !device.memberId)
      .sort((a, b) => Number(this.isLive(b.id)) - Number(this.isLive(a.id)) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
  }

  /** Paired browser extensions that are enabled (control on). */
  enabledDevices() {
    return this.devices().filter((device) => {
      const state = device.browser;
      return state?.enabled !== false && this.isLive(device.id);
    });
  }

  /** Tools currently available to bots on this host. */
  tools() {
    if (!this.enabledDevices().length) return [];
    return BROWSER_TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      readOnly: tool.readOnly === true,
      source: "browser",
    }));
  }

  /** Updates what a paired browser extension reports about itself. */
  setState(deviceId, input) {
    const device = this.store.device(deviceId);
    if (device?.kind !== "browser") throw new Failure("Only a browser extension can update browser state.");
    const next = cleanBrowserState(input);
    this.store.setBrowser(deviceId, next);
    if (!next.enabled || !next.tabViewV1) {
      for (const entry of this.pending.values()) {
        if (entry.ask.deviceId === deviceId && entry.ask.tool === "screen.tab") {
          entry.reject(new Error("Browser tab control is unavailable."));
        }
      }
    }
    this.changed();
    this.onTools();
    return next;
  }

  /** Asks currently waiting for a specific browser device. */
  asksFor(deviceId) {
    return [...this.pending.values()].filter((entry) => entry.ask.deviceId === deviceId).map((entry) => entry.ask);
  }

  /**
   * Lean sync view for a browser extension device: only `meta` and its own `asks`.
   * This prevents chat/run/space streaming from ever crossing the relay to an idle browser extension.
   * Secret-bearing asks (virtual card, Link Pay Token, secure fill) are NEVER cached in `this.views`.
   */
  view(device, parts, nextVersion) {
    const view = this.views.get(device.id) ?? new Map();
    const rawMeta = parts.get("meta")?.json;
    const meta = rawMeta ? JSON.parse(rawMeta) : {};
    const put = (name, value) => {
      const json = JSON.stringify(value);
      if (view.get(name)?.json !== json) view.set(name, { json, v: nextVersion() });
    };
    put("meta", {
      app: meta.app,
      version: meta.version,
      name: meta.name,
      serverId: meta.serverId,
      protocol: meta.protocol,
      capabilities: (meta.capabilities ?? []).filter((name) => name !== COMPUTER_USE_MODEL_CAP && name !== AVATAR_MODEL_CAP && name !== "generated-avatars-v1"),
      you: { kind: "browser", deviceId: device.id },
    });
    view.names = ["meta", "asks"];
    view.texts = new Set();
    this.views.set(device.id, view);

    const asks = this.asksFor(device.id);
    if (asks.some((ask) => SECRET_ASK_TOOLS.has(ask.tool))) {
      // Never retain serialized secret payloads (PAN, CVC, tokens, passwords) in `this.views`.
      view.delete("asks");
      const sig = asks.map((a) => `${a.id}:${a.tool}:${a.at || 0}`).join(",");
      let tracked = this.secretAskVersions.get(device.id);
      if (!tracked || tracked.sig !== sig) {
        tracked = { sig, v: nextVersion() };
        this.secretAskVersions.set(device.id, tracked);
      }
      const transient = new Map();
      transient.set("meta", view.get("meta"));
      transient.set("asks", { json: JSON.stringify(asks), v: tracked.v });
      transient.names = ["meta", "asks"];
      transient.texts = new Set();
      return transient;
    }

    this.secretAskVersions.delete(device.id);
    put("asks", asks);
    return view;
  }

  /** Lists paired browser extensions with live connection and control state. */
  listDevices() {
    return this.enabledDevices().map((device) => ({
      id: device.id,
      name: device.name,
      platform: device.platform,
      connected: this.isLive(device.id),
      enabled: device.browser ? device.browser.enabled !== false : true,
      mode: device.browser?.mode ?? "all",
      ...(device.browser?.batchV1 === true && { batchV1: true }),
      ...(device.browser?.tabViewV1 === true && { tabViewV1: true }),
      ...(device.browser?.browser && { browser: device.browser.browser }),
      ...(device.browser?.profile && { profile: device.browser.profile }),
      lastSeenAt: device.lastSeenAt,
    }));
  }

  /** Resolves a target browser by id or name (or picks the most recently active enabled browser). */
  pickDevice(selector) {
    const enabled = this.enabledDevices();
    if (!enabled.length) {
      throw new Error("No Botkins Chromium extension is enabled on this host. Open the Botkins extension in Chrome or Edge and connect it to this host.");
    }
    if (!selector) return enabled[0];
    const query = String(selector).trim();
    if (!query) throw new Error("Specify a browser id or name.");
    if (this.devices().some(d => d.id === query && !enabled.includes(d))) throw new Error("That browser is offline or paused.");
    const byId = enabled.find((d) => d.id === query);
    if (byId) return byId;
    const lower = query.toLowerCase();
    const exact = enabled.filter((d) => d.name.toLowerCase() === lower || d.browser?.profile?.toLowerCase() === lower);
    if (exact.length === 1) return exact[0];
    const partial = enabled.filter((d) => d.name.toLowerCase().includes(lower) || d.browser?.profile?.toLowerCase().includes(lower));
    if (partial.length === 1) return partial[0];
    const available = enabled.map((d) => `${d.name} (${d.id})`).join(", ");
    throw new Error(`Could not match browser "${query}". Connected browsers: ${available}.`);
  }

  /**
   * Sends a dedicated internal `secure.fill` ask to a connected enabled browser extension.
   * Never exposed as a bot-callable browser tool; zeroes field values and clears cached asks on completion.
   */
  secureFill(deviceId, payload = {}, { signal } = {}) {
    const device = this.enabledDevices().find((d) => d.id === String(deviceId || ""));
    if (!device || !this.isLive(device.id)) {
      return Promise.reject(new Error("The approved browser extension is no longer connected or enabled."));
    }
    if (this.pending.size >= MAX_ASKS) {
      return Promise.reject(new Error("Too many browser tool calls are waiting. Try again in a moment."));
    }
    if (signal?.aborted) return Promise.reject(new Error("Stopped."));

    const tabId = Number(payload?.tabId);
    const origin = String(payload?.origin || "").trim();
    const rawFields = Array.isArray(payload?.fields) ? payload.fields : [];
    if (!Number.isInteger(tabId) || tabId < 0 || !origin || rawFields.length === 0) {
      return Promise.reject(new Error("Invalid secure fill payload."));
    }
    // A scoped workflow credential goes only to an extension that enforces its destinations in the page.
    const destinations = Array.isArray(payload?.destinations)
      ? payload.destinations.filter((d) => typeof d === "string" && d).slice(0, 10)
      : null;
    if (Array.isArray(payload?.destinations) && device.browser?.pinnedFill !== true) {
      return Promise.reject(new Error("This browser extension is too old to keep a workflow credential on its allowed addresses. Update the Botkins extension and try again."));
    }
    const allowedKeys = new Set();
    const fields = [];
    for (const item of rawFields) {
      const key = String(item?.key || "").trim();
      const kind = ALLOWED_SECURE_KINDS.has(item?.kind) ? item.kind : "text";
      const source = ALLOWED_SECURE_SOURCES.has(item?.source) ? item.source : undefined;
      const value = typeof item?.value === "string" ? item.value : "";
      if (!key || !value) {
        zeroSecureFields(fields);
        return Promise.reject(new Error("Invalid secure fill field."));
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

    const id = randomBytes(9).toString("base64url");
    const ask = {
      id,
      deviceId: device.id,
      tool: "secure.fill",
      args: {
        tabId,
        origin,
        fields,
        ...(payload?.autoMap === true && { autoMap: true }),
        submit: Boolean(payload?.submit),
        ...(payload?.allowLocalHttp === true && { allowLocalHttp: true }),
        ...(destinations && { destinations }),
      },
      at: this.now(),
    };

    return new Promise((resolve, reject) => {
      const done = (settle, value) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        for (const timer of entry.timers) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        zeroSecureFields(ask.args.fields);
        // Drop cached asks JSON immediately so sealed secret payloads are never retained in memory.
        this.views.get(device.id)?.delete("asks");
        this.changed();
        settle(value);
      };
      const onAbort = () => done(reject, new Error("Stopped."));
      const timers = [
        setTimeout(
          () => done(reject, new Error(`Browser "${device.name}" didn't answer in time.`)),
          CALL_MS,
        ),
      ];
      for (const timer of timers) timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        ask,
        tool: { name: "secure.fill", secure: true, allowedKeys },
        timers,
        resolve: (value) => done(resolve, value),
        reject: (error) => done(reject, error),
      });
      this.changed();
    });
  }

  /**
   * Sends an internal `payment.inspect` ask to a connected enabled browser extension to check
   * whether the tab exposes Link Pay Token support (WebMCP or Stripe DOM merchant account).
   */
  paymentInspect(deviceId, payload = {}, { signal } = {}) {
    const device = this.enabledDevices().find((d) => d.id === String(deviceId || ""));
    if (!device || !this.isLive(device.id)) {
      return Promise.reject(new Error("The approved browser extension is no longer connected or enabled."));
    }
    if (this.pending.size >= MAX_ASKS) {
      return Promise.reject(new Error("Too many browser tool calls are waiting. Try again in a moment."));
    }
    if (signal?.aborted) return Promise.reject(new Error("Stopped."));

    const tabId = Number(payload?.tabId);
    const origin = String(payload?.origin || "").trim();
    if (!Number.isInteger(tabId) || tabId < 0 || (payload.phase !== undefined &&
        (!["review", "fill", "submit", "receipt"].includes(payload.phase) || !["card", "link_pay_token"].includes(payload.credentialType)))) {
      return Promise.reject(new Error("Invalid payment inspect payload."));
    }

    const id = randomBytes(9).toString("base64url");
    const ask = {
      id,
      deviceId: device.id,
      tool: "payment.inspect",
      args: {
        tabId,
        ...(payload.phase && { phase: payload.phase, credentialType: payload.credentialType }),
        ...(payload.phase === "receipt" && { checkoutId: payload.checkoutId }),
        ...(payload.phase && /^botkins_[a-f0-9]{64}$/.test(payload.idempotencyKey) && { idempotencyKey: payload.idempotencyKey }),
        ...(origin && { origin }),
        ...(payload?.currency && { currency: String(payload.currency) }),
        ...(payload?.allowLocalHttp === true && { allowLocalHttp: true }),
      },
      at: this.now(),
    };

    return new Promise((resolve, reject) => {
      const done = (settle, value) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        for (const timer of entry.timers) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.changed();
        settle(value);
      };
      const onAbort = () => done(reject, new Error("Stopped."));
      const timers = [
        setTimeout(() => done(reject, new Error(`Browser "${device.name}" didn't answer in time.`)), CALL_MS),
      ];
      for (const timer of timers) timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        ask,
        tool: { name: "payment.inspect", paymentInspect: true },
        timers,
        resolve: (value) => done(resolve, value),
        reject: (error) => done(reject, error),
      });
      this.changed();
    });
  }

  /**
   * Sends a dedicated internal `payment.lptFill` ask with the Link Pay Token straight to a
   * connected enabled browser extension. Zeroes the token and drops cached asks immediately.
   */
  paymentLptFill(deviceId, payload = {}, { signal } = {}) {
    const device = this.enabledDevices().find((d) => d.id === String(deviceId || ""));
    if (!device || !this.isLive(device.id)) {
      return Promise.reject(new Error("The approved browser extension is no longer connected or enabled."));
    }
    if (this.pending.size >= MAX_ASKS) {
      return Promise.reject(new Error("Too many browser tool calls are waiting. Try again in a moment."));
    }
    if (signal?.aborted) return Promise.reject(new Error("Stopped."));

    const tabId = Number(payload?.tabId);
    const origin = String(payload?.origin || "").trim();
    const token = typeof payload?.token === "string" ? payload.token : "";
    if (!Number.isInteger(tabId) || tabId < 0 || !token) {
      return Promise.reject(new Error("Invalid payment fill payload."));
    }

    const id = randomBytes(9).toString("base64url");
    const ask = {
      id,
      deviceId: device.id,
      tool: "payment.lptFill",
      args: {
        tabId,
        ...(origin && { origin }),
        token,
        ...(payload.expectedOrder !== undefined && { expectedOrder: structuredClone(payload.expectedOrder) }),
        ...(payload.idempotencyKey && { idempotencyKey: payload.idempotencyKey }),
        ...(Number.isInteger(payload?.expectedAmount) && { expectedAmount: payload.expectedAmount }),
        ...(payload?.currency && { currency: String(payload.currency) }),
        ...(payload?.merchantAccountId && { merchantAccountId: String(payload.merchantAccountId) }),
        submit: payload?.submit === true,
        ...(payload?.allowLocalHttp === true && { allowLocalHttp: true }),
      },
      at: this.now(),
    };

    return new Promise((resolve, reject) => {
      const done = (settle, value) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        for (const timer of entry.timers) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        ask.args.token = "";
        delete ask.args.token;
        // Drop cached asks JSON immediately so payment tokens are never retained in memory.
        this.views.get(device.id)?.delete("asks");
        this.changed();
        settle(value);
      };
      const onAbort = () => done(reject, new Error("Stopped."));
      const timers = [
        setTimeout(() => done(reject, new Error(`Browser "${device.name}" didn't answer in time.`)), CALL_MS),
      ];
      for (const timer of timers) timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        ask,
        tool: { name: "payment.lptFill", paymentLptFill: true },
        timers,
        resolve: (value) => done(resolve, value),
        reject: (error) => done(reject, error),
      });
      this.changed();
    });
  }

  /**
   * Sends a virtual card fill ask directly to a paired browser extension (`payment.cardFill`).
   * The virtual card is held in memory only, transmitted encrypted over Link directly to the
   * extension (never logged, never cached in asks views, never exposed to bots or the phone),
   * and zeroed immediately on completion, abort, or timeout.
   */
  paymentCardFill(deviceId, payload, { signal } = {}) {
    const device = this.enabledDevices().find((d) => d.id === deviceId);
    if (!device || !this.isLive(device.id)) {
      return Promise.reject(new Error("The approved browser extension is no longer connected or enabled."));
    }
    if (this.pending.size >= MAX_ASKS) {
      return Promise.reject(new Error("Too many browser tool calls are waiting. Try again in a moment."));
    }
    if (signal?.aborted) return Promise.reject(new Error("Stopped."));

    const tabId = Number(payload?.tabId);
    const origin = String(payload?.origin || "").trim();
    const rawCard = payload?.card && typeof payload.card === "object" ? payload.card : null;
    const number = typeof rawCard?.number === "string" ? rawCard.number.replace(/\D/g, "") : "";
    const expMonth = Number(rawCard?.expMonth ?? rawCard?.exp_month);
    const expYear = Number(rawCard?.expYear ?? rawCard?.exp_year);
    if (
      !Number.isInteger(tabId) ||
      tabId < 0 ||
      number.length < 12 ||
      !Number.isInteger(expMonth) ||
      expMonth < 1 ||
      expMonth > 12 ||
      !Number.isInteger(expYear) ||
      expYear < 0
    ) {
      return Promise.reject(new Error("Invalid virtual card fill payload."));
    }

    const card = {
      number,
      expMonth,
      expYear,
      ...(typeof rawCard?.cvc === "string" && rawCard.cvc.trim() && { cvc: rawCard.cvc.trim() }),
      ...(typeof rawCard?.cardholderName === "string" && rawCard.cardholderName.trim() && {
        cardholderName: cleanLine(rawCard.cardholderName, 120),
      }),
      ...(typeof rawCard?.postalCode === "string" && rawCard.postalCode.trim() && {
        postalCode: cleanLine(rawCard.postalCode, 32),
      }),
    };

    const id = randomBytes(9).toString("base64url");
    const ask = {
      id,
      deviceId: device.id,
      tool: "payment.cardFill",
      args: {
        tabId,
        ...(origin && { origin }),
        card,
        ...(payload.expectedOrder !== undefined && { expectedOrder: structuredClone(payload.expectedOrder) }),
        ...(payload.idempotencyKey && { idempotencyKey: payload.idempotencyKey }),
        ...(Number.isInteger(payload?.expectedAmount) && { expectedAmount: payload.expectedAmount }),
        ...(payload?.currency && { currency: String(payload.currency) }),
        submit: payload?.submit === true,
        ...(payload?.allowLocalHttp === true && { allowLocalHttp: true }),
      },
      at: this.now(),
    };

    return new Promise((resolve, reject) => {
      const done = (settle, value) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        for (const timer of entry.timers) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        zeroCardPayload(ask.args.card);
        delete ask.args.card;
        // Drop cached asks JSON immediately so card PAN/CVC are never retained in memory.
        this.views.get(device.id)?.delete("asks");
        this.changed();
        settle(value);
      };
      const onAbort = () => done(reject, new Error("Stopped."));
      const timers = [
        setTimeout(() => done(reject, new Error(`Browser "${device.name}" didn't answer in time.`)), CALL_MS),
      ];
      for (const timer of timers) timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        ask,
        tool: { name: "payment.cardFill", paymentCardFill: true },
        timers,
        resolve: (value) => done(resolve, value),
        reject: (error) => done(reject, error),
      });
      this.changed();
    });
  }

  /** Host viewer only. The working-tab adapter sanitizes events before dispatch. */
  async workingTab(deviceId, args, { signal } = {}) {
    if (signal?.aborted) throw new Error("Stopped.");
    if (!deviceId || !this.enabledDevices().some(d => d.id === deviceId && d.browser?.tabViewV1 === true)) {
      throw new Error("Connect and enable a browser extension that supports tab viewing.");
    }
    const { action, tabId, events } = args ?? {};
    if (!["frame", "input", "back", "release"].includes(action) || !Number.isSafeInteger(tabId) || tabId <= 0 ||
        // Empty input takes the extension-side lease before the viewer gets control.
        (action === "input" && (!Array.isArray(events) || events.length > 64))) {
      throw new Error("Invalid browser tab request.");
    }
    if (this.pending.size >= MAX_ASKS) throw new Error("Too many browser requests are waiting.");
    // Keep one id across sync snapshots. The extension deduplicates by id; never retry input.
    const id = randomBytes(9).toString("base64url");
    const ask = { id, deviceId, tool: "screen.tab", at: this.now(), args: { action, tabId } };
    if (action === "input") {
      try {
        ask.args.events = structuredClone(events);
      } catch {
        throw new Error("Invalid browser tab input.");
      }
    }
    return new Promise((resolve, reject) => {
      const done = (settle, value) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        delete ask.args.events;
        this.secretAskVersions.delete(deviceId);
        this.changed();
        settle(value);
      };
      const onAbort = () => done(reject, new Error("Stopped."));
      const timer = setTimeout(() => done(reject, new Error("Browser tab request timed out.")), 8000);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        ask, tool: { name: ask.tool }, timers: [timer],
        resolve: value => done(resolve, value), reject: error => done(reject, error),
      });
      this.changed();
    });
  }

  /** Runs a browser tool call and waits for the extension to answer via `link.browser.answer`. */
  call(name, args = {}, { botId, chatId, signal } = {}) {
    const tool = BY_NAME.get(String(name));
    if (!tool) return Promise.reject(new Error("There is no browser tool named " + String(name).slice(0, 60) + "."));
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      return Promise.reject(new Error("The arguments must be an object."));
    }
    if (tool.hostOnly) {
      return Promise.resolve({ browsers: this.listDevices() });
    }
    let device;
    try {
      device = this.pickDevice(args.browser);
    } catch (error) {
      return Promise.reject(error);
    }
    if (name === "browser_batch" && !device.browser?.batchV1) return Promise.reject(new Error("Update the extension for local batches."));
    if (this.pending.size >= MAX_ASKS) return Promise.reject(new Error("Too many browser tool calls are waiting. Try again in a moment."));
    if (signal?.aborted) return Promise.reject(new Error("Stopped."));

    const { browser: _browser, ...toolArgs } = args;
    const id = randomBytes(9).toString("base64url");
    const ask = {
      id,
      deviceId: device.id,
      tool: tool.name,
      args: toolArgs,
      at: this.now(),
      ...(botId && { botId }),
      ...(chatId && { chatId }),
    };

    return new Promise((resolve, reject) => {
      const done = (settle, value) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        for (const timer of entry.timers) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.changed();
        settle(value);
      };
      const onAbort = () => done(reject, new Error("Stopped."));
      const timers = [
        setTimeout(
          () => done(reject, new Error(`Browser "${device.name}" didn't answer in time. Check that Chrome/Edge is open and the Botkins extension is connected.`)),
          CALL_MS,
        ),
      ];
      for (const timer of timers) timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { ask, tool, timers, resolve: (value) => done(resolve, value), reject: (error) => done(reject, error) });
      this.changed();
    });
  }

  /** Extension answer to one of its asks. */
  answer(deviceId, id, answer) {
    const entry = this.pending.get(String(id));
    if (!entry || entry.ask.deviceId !== deviceId) throw new Failure("That browser request is no longer open.");
    if (entry.ask.tool === "screen.tab") {
      const result = answer?.ok === true && answer.result;
      const out = entry.ask.args.action === "frame" ? tabFrame(result) : result?.ok === true && {
        ok: true, ...(entry.ask.args.action === "back" && result.closed === true && { closed: true }),
      };
      if (!out) return entry.reject(new Error("The browser extension couldn't complete the tab request."));
      return entry.resolve(out);
    }
    if (answer?.ok !== true) {
      const isPaymentAsk = Boolean(entry.tool.paymentCardFill || entry.tool.paymentLptFill || entry.tool.paymentInspect);
      if (isPaymentAsk) {
        // Return only fixed allow-listed error codes/messages on payment asks so arbitrary extension
        // text can never leak credentials before scrubbing.
        const rawCode = typeof answer?.code === "string" ? answer.code : "";
        const safeMessage =
          SAFE_PAYMENT_ERROR_MESSAGES.get(rawCode) || "The browser extension couldn't complete that payment action.";
        const error = new Error(safeMessage);
        if (SAFE_SECURE_CODES.has(rawCode) || SAFE_PAYMENT_ERROR_MESSAGES.has(rawCode)) {
          error.secureCode = rawCode;
        }
        if (answer?.secretTabProtected === true) {
          error.secretTabProtected = true;
        }
        return entry.reject(error);
      }
      if (entry.tool.secure) {
        // Return only fixed allow-listed error codes/messages on secure fills so arbitrary adapter
        // text can never echo short (4-5 digit) OTPs or secret values back into model output.
        const rawCode = typeof answer?.code === "string" ? answer.code : "";
        const safeMessage =
          SAFE_SECURE_ERROR_MESSAGES.get(rawCode) || "The browser extension couldn't complete that secure fill action.";
        const error = new Error(safeMessage);
        if (SAFE_SECURE_CODES.has(rawCode)) {
          error.secureCode = rawCode;
          if ((rawCode === "ambiguous_field" || rawCode === "no_matching_field") && Array.isArray(answer?.fieldKeys)) {
            error.fieldKeys = answer.fieldKeys
              .filter((k) => typeof k === "string" && SAFE_FIELD_KEY_RE.test(k))
              .slice(0, 64);
          }
        }
        return entry.reject(error);
      }
      const error = new Error(typeof answer?.error === "string" && answer.error ? answer.error.slice(0, 600) : "The browser extension couldn't complete that action.");
      return entry.reject(error);
    }
    let result = answer.result ?? null;
    if (entry.tool.paymentCardFill) {
      const out = {
        filled: result?.filled === true,
        filledFields: Array.isArray(result?.filledFields)
          ? result.filledFields.filter((f) => typeof f === "string" && SAFE_CARD_FILL_FIELDS.has(f))
          : [],
        frameCount: Number.isInteger(result?.frameCount) ? result.frameCount : 0,
        submitted: result?.submitUnknown === true ? null : result?.submitted === true,
        ...(result?.submitUnknown === true && { submitUnknown: true }),
        secretTabProtected: result?.secretTabProtected === true,
      };
      if (Number.isInteger(result?.pageTotal)) out.pageTotal = result.pageTotal;
      if (!out.submitUnknown && SAFE_SUBMIT_REFUSALS.has(result?.submitRefused)) out.submitRefused = result.submitRefused;
      return entry.resolve(out);
    }
    if (entry.tool.paymentLptFill) {
      const out = {
        filled: result?.filled === true,
        ...(["stripe_dom", "webmcp"].includes(result?.method) && { method: result.method }),
        submitted: result?.submitUnknown === true ? null : result?.submitted === true,
        ...(result?.submitUnknown === true && { submitUnknown: true }),
        secretTabProtected: result?.secretTabProtected === true,
      };
      if (Number.isInteger(result?.pageTotal)) out.pageTotal = result.pageTotal;
      if (!out.submitUnknown && SAFE_SUBMIT_REFUSALS.has(result?.submitRefused)) out.submitRefused = result.submitRefused;
      return entry.resolve(out);
    }
    if (entry.tool.paymentInspect) {
      if (entry.ask.args.phase) {
        const proof = paymentProof(result, entry.ask.args);
        if (!proof) return entry.resolve({ supported: false });
        if (proof.receipt) return entry.resolve(proof);
        const { merchantName, merchantAccountId, amount } = proof.checkout;
        if (result.supported !== true || (result.pageTotal != null && result.pageTotal !== amount) ||
            result.merchantAccountId !== merchantAccountId || (result.merchantName && result.merchantName !== merchantName)) {
          return entry.resolve({ supported: false });
        }
        return entry.resolve({ ...proof, supported: true, merchantName, pageTotal: amount,
          ...(merchantAccountId && { merchantAccountId }),
          ...(["stripe_dom", "webmcp", "virtual_card"].includes(result.method) && { method: result.method }) });
      }
      const out = {
        supported: result?.supported === true,
        ...(result?.method && { method: String(result.method).slice(0, 32) }),
        ...(typeof result?.merchantAccountId === "string" && /^acct_[A-Za-z0-9_]+$/.test(result.merchantAccountId) && {
          merchantAccountId: result.merchantAccountId,
        }),
        ...(typeof result?.merchantName === "string" && { merchantName: cleanLine(result.merchantName, 120) }),
        ...(Number.isInteger(result?.pageTotal) && { pageTotal: result.pageTotal }),
        ...(typeof result?.reason === "string" && { reason: cleanLine(result.reason, 200) }),
      };
      return entry.resolve(out);
    }
    if (entry.tool.secure) {
      const allowed = entry.tool.allowedKeys;
      const filled = Array.isArray(result?.filled) ? result.filled.filter((k) => typeof k === "string" && allowed.has(k)) : [];
      const missing = Array.isArray(result?.missing) ? result.missing.filter((k) => typeof k === "string" && allowed.has(k)) : [];
      const out = { filled, missing };
      if (typeof result?.stepHint === "string" && ALLOWED_STEP_HINTS.has(result.stepHint)) {
        out.stepHint = result.stepHint;
      }
      if (entry.ask.args?.submit) {
        out.submitted = result?.submitted === true;
        if (SAFE_SUBMIT_REFUSALS.has(result?.submitRefused)) out.submitRefused = result.submitRefused;
      }
      return entry.resolve(out);
    }
    if (entry.tool.file && (result?.path || result?.uploadId)) {
      const path = this.uploads?.ownFile(deviceId, result.path ?? result.uploadId);
      if (!path) return entry.reject(new Error("The browser screenshot didn't arrive."));
      const { uploadId: _uploadId, ...rest } = result;
      result = { ...rest, path };
    }
    let text;
    try {
      text = JSON.stringify(result);
    } catch {
      return entry.reject(new Error("The browser extension's answer couldn't be read."));
    }
    if (text.length > MAX_RESULT) return entry.reject(new Error("The browser extension's answer was too large."));
    entry.resolve(result);
  }

  forget(deviceId) {
    this.views.delete(deviceId);
    this.secretAskVersions.delete(deviceId);
    for (const entry of [...this.pending.values()]) {
      if (entry.ask.deviceId === deviceId) entry.reject(new Error("That browser extension was removed."));
    }
    this.onTools();
  }

  dispose() {
    this.secretAskVersions.clear();
    for (const entry of [...this.pending.values()]) entry.reject(new Error("Botkins is closing."));
  }
}
