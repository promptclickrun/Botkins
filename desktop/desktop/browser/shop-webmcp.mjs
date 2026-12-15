// Host-only Shopify Checkout WebMCP adapter for the built-in native Chromium engine.
//
// Implements the Shopify Checkout WebMCP specification (`dev.ucp.shopping.checkout` over
// `document.modelContext.getTools()` / `executeTool()`):
// - Fixed allowlist of 4 operations: `get_checkout`, `update_checkout`, `navigate_checkout`, `complete_checkout`.
// - Never exposes arbitrary page tools or raw page/CDP exceptions.
// - Verifies Shopify checkout origin (canonical *.myshopify.com, shop.app, checkout.shopify.com,
//   or custom domain resolving exclusively to Shopify's public storefront edge; loopback http(s)
//   allowed only when `engine.allowPrivate` is enabled for local tests) and exact live tab + path.
// - On `complete_checkout`, re-reads `get_checkout` in the same verified top-level document,
//   requires last step (for multi-page checkouts), completable status, and exact deep equality
//   with `expected` (raw prior `get_checkout` object), then dispatches once with zero retries.
import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { settlePage } from "./ax.mjs";
import { isPrivateOrReservedIp } from "./policy.mjs";

export const SHOP_CHECKOUT_OPERATIONS = Object.freeze([
  "get_checkout",
  "update_checkout",
  "navigate_checkout",
  "complete_checkout",
]);

export const SHOP_CHECKOUT_STEPS = Object.freeze([
  "information",
  "shipping",
  "payment",
  "review",
]);

const OPERATION_SET = new Set(SHOP_CHECKOUT_OPERATIONS);
const STEP_SET = new Set(SHOP_CHECKOUT_STEPS);
const CHECKOUT_STATUSES = new Set([
  "incomplete",
  "requires_escalation",
  "ready_for_complete",
  "complete_in_progress",
  "completed",
]);
const UPDATE_CHECKOUT_KEYS = new Set([
  "buyer",
  "fulfillment",
  "discounts",
  "declared_fields",
  "payment",
  "context",
]);
const PAYMENT_INSTRUMENT_KEYS = new Set([
  "id",
  "type",
  "selected",
  "display",
  "billing_address",
]);
const UCP_ERROR_CODES = new Set([
  "invalid_request",
  "rejected",
  "completion_failed",
  "internal_error",
  "update_failed",
  "buyer_action_required",
  "checkout_busy",
  "completion_in_progress",
  "navigation_failed",
]);

const MYSHOPIFY_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const PUBLIC_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const RESERVED_TLD_RE = /\.(?:local|localhost|internal|test|invalid|example|onion|arpa|lan)$/;
const SHOPIFY_EDGE_V4_RE = /^23\.227\.38\.(?:[0-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-5])$/;
const CHECKOUT_PATH_RE = /^\/(?:(?:[a-z]{2}(?:-[a-z]{2})?|\d{1,20})\/)?(?:pay\/)?checkouts?\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)*\/?$/i;
const ORDER_PATH_RE = /^\/(?:(?:[a-z]{2}(?:-[a-z]{2})?|\d{1,20})\/)?orders\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)*\/?$/i;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MAX_ARGS_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const READ_TIMEOUT_MS = 15_000;
const MUTATION_TIMEOUT_MS = 35_000;

const ERROR_MESSAGES = new Map(Object.entries({
  invalid_request: "Invalid Shopify checkout request.",
  unverified_origin: "The tab origin is not a verified Shopify checkout.",
  checkout_changed: "The Shopify checkout tab or page changed. Re-read checkout before continuing.",
  busy: "The built-in browser is busy or payment-locked.",
  stopped: "Shopify checkout operation was stopped.",
  webmcp_unavailable: "This checkout page does not expose WebMCP tools.",
  tool_unavailable: "The requested Shopify checkout WebMCP tool is not registered on this page.",
  ambiguous_tool: "Multiple conflicting Shopify checkout WebMCP tools were found on this page.",
  not_on_last_step: "Checkout is not on the final step. Advance to the last step before completing.",
  checkout_not_ready: "Checkout is not ready to complete. Resolve missing fields first.",
  already_completed: "This checkout has already been completed.",
  completion_in_progress: "Checkout completion is already in progress. Do not retry.",
  buyer_action_required: "Buyer action is required on the checkout page before completing.",
  checkout_mismatch: "Checkout state changed since it was last read. Re-read and review before completing.",
  completion_unknown: "Checkout completion was submitted but could not be confirmed. Check order status instead of retrying.",
  invalid_response: "Shopify checkout returned an unexpected WebMCP response.",
  rejected: "Shopify checkout rejected the requested update.",
  completion_failed: "Shopify checkout could not confirm completion. Refresh checkout state before acting.",
  internal_error: "Shopify checkout encountered an internal error.",
  update_failed: "Shopify checkout update failed or timed out. Re-read checkout state before retrying.",
  checkout_busy: "Shopify checkout is busy processing another change.",
  navigation_failed: "Shopify checkout could not move to the requested step.",
  checkout_error: "Shopify checkout returned an error.",
}));

function shopError(code, extra = null) {
  const err = new Error(ERROR_MESSAGES.get(code) || ERROR_MESSAGES.get("checkout_error"));
  err.code = code;
  if (extra?.webmcp) err.webmcp = extra.webmcp;
  if (extra?.uncertain) err.uncertain = true;
  return err;
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeJsonValue(value, depth = 0) {
  if (depth > 24) return false;
  if (value === null) return true;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return true;
  if (kind === "number") return Number.isFinite(value);
  if (kind !== "object") return false;
  if (Array.isArray(value)) {
    return value.every((item) => isSafeJsonValue(item, depth + 1));
  }
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) return false;
    if (!isSafeJsonValue(value[key], depth + 1)) return false;
  }
  return true;
}

function isShopifyEdgeIpv6(address) {
  const clean = String(address || "").trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (isIP(clean) !== 6) return false;
  const halves = clean.split("::");
  if (halves.length > 2) return false;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  if (left.length < 3 || !left.slice(0, 3).every((g) => /^[0-9a-f]{1,4}$/.test(g))) return false;
  const p0 = parseInt(left[0], 16);
  const p1 = parseInt(left[1], 16);
  const p2 = parseInt(left[2], 16);
  return p0 === 0x2620 && p1 === 0x0127 && p2 === 0xf00f;
}

function isShopifyEdgeIp(address) {
  const clean = String(address || "").trim().replace(/^\[|\]$/g, "");
  const version = isIP(clean.split("%")[0]);
  if (version === 4) return SHOPIFY_EDGE_V4_RE.test(clean);
  if (version === 6) return isShopifyEdgeIpv6(clean);
  return false;
}

/**
 * Verifies that `pathname` is a Shopify checkout path (or Thank You / order status path
 * when `allowReceipt` is true for `get_checkout`).
 */
export function isVerifiedShopifyCheckoutPath(pathname, { allowReceipt = false } = {}) {
  if (typeof pathname !== "string" || !pathname.startsWith("/") || pathname.length > 2048) return false;
  if (/[\x00-\x1f\x7f\\]|%(?:2e|2f|5c)/i.test(pathname)) return false;
  const segments = pathname.split("/");
  if (segments.some((seg) => seg === "." || seg === "..")) return false;
  if (CHECKOUT_PATH_RE.test(pathname)) return true;
  if (allowReceipt && ORDER_PATH_RE.test(pathname)) return true;
  return false;
}

/**
 * Verifies that `origin` is a canonical Shopify checkout origin:
 * - Production: `https://` with no port/credentials, public DNS with no private/reserved IPs,
 *   and host is `*.myshopify.com`, `shop.app`, `checkout.shopify.com`, or a custom public domain
 *   whose DNS records all resolve to Shopify's shared storefront edge (`23.227.38.0/24` or
 *   `2620:127:f00f::/48`).
 * - Test fixtures (`allowPrivate: true`): also accepts loopback `http(s)://127.0.0.1|localhost|[::1]`.
 */
export async function verifyShopifyCheckoutOrigin(origin, { lookup = dnsLookup, allowPrivate = false } = {}) {
  if (typeof origin !== "string" || !origin || origin.trim() !== origin || origin.length > 280) {
    throw shopError("unverified_origin");
  }
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw shopError("unverified_origin");
  }
  if (parsed.origin !== origin || parsed.username || parsed.password) {
    throw shopError("unverified_origin");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  if (allowPrivate && isLoopback && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    return { origin: parsed.origin, host, local: true };
  }
  if (parsed.protocol !== "https:" || parsed.port) {
    throw shopError("unverified_origin");
  }
  const bareHost = host.replace(/^\[|\]$/g, "");
  if (isIP(bareHost) || bareHost.length > 253 || !PUBLIC_DOMAIN_RE.test(bareHost) || RESERVED_TLD_RE.test(bareHost)) {
    throw shopError("unverified_origin");
  }
  const isShopifyHost = bareHost === "shop.app" || bareHost === "checkout.shopify.com" ||
    bareHost === "pay.shopify.com" || MYSHOPIFY_RE.test(bareHost);

  let records;
  try {
    records = await (lookup || dnsLookup)(bareHost, { all: true, verbatim: true });
  } catch {
    throw shopError("unverified_origin");
  }
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (!list.length) throw shopError("unverified_origin");
  for (const rec of list) {
    const addr = typeof rec === "string" ? rec : rec?.address;
    if (!addr || isPrivateOrReservedIp(addr)) throw shopError("unverified_origin");
    if (!isShopifyHost && !isShopifyEdgeIp(addr)) throw shopError("unverified_origin");
  }
  return { origin: parsed.origin, host: bareHost, local: false };
}

function validateWebmcpStep(webmcp) {
  if (webmcp === undefined) return null;
  if (!isPlainObject(webmcp) || !isPlainObject(webmcp.step)) return false;
  const { current, all } = webmcp.step;
  if (current !== null && (typeof current !== "string" || !STEP_SET.has(current))) return false;
  if (!Array.isArray(all) || !all.every((s) => typeof s === "string" && STEP_SET.has(s))) return false;
  if (new Set(all).size !== all.length) return false;
  if (current !== null && all.length > 0 && !all.includes(current)) return false;
  return { step: { current, all: [...all] } };
}

function validateCheckoutObject(value, { requireStatus = true } = {}) {
  if (!isPlainObject(value) || !isSafeJsonValue(value)) {
    throw shopError("invalid_response");
  }
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") > MAX_RESPONSE_BYTES) {
    throw shopError("invalid_response");
  }
  if (!isPlainObject(value.ucp) || typeof value.ucp.version !== "string" ||
      !value.ucp.version || value.ucp.version.length > 64) {
    throw shopError("invalid_response");
  }
  const webmcp = validateWebmcpStep(value.webmcp);
  if (webmcp === false) throw shopError("invalid_response");

  if (value.ucp.status === "error") {
    if (!isPlainObject(value.error) || typeof value.error.code !== "string") {
      throw shopError("invalid_response");
    }
    const code = UCP_ERROR_CODES.has(value.error.code) ? value.error.code : "checkout_error";
    throw shopError(code, webmcp ? { webmcp } : null);
  }
  if (value.ucp.status !== "success") {
    throw shopError("invalid_response");
  }
  if (value.status === "navigation_started") {
    throw shopError("invalid_response");
  }
  if (value.status !== undefined) {
    if (typeof value.status !== "string" || !CHECKOUT_STATUSES.has(value.status)) {
      throw shopError("invalid_response");
    }
  } else if (requireStatus || (value.id === undefined && !webmcp)) {
    throw shopError("invalid_response");
  }
  if (value.id !== undefined && (typeof value.id !== "string" || !value.id || value.id.length > 2048)) {
    throw shopError("invalid_response");
  }
  if (value.currency !== undefined && (typeof value.currency !== "string" || !/^[A-Z]{3}$/i.test(value.currency))) {
    throw shopError("invalid_response");
  }
  if (value.totals !== undefined) {
    if (!Array.isArray(value.totals) || !value.totals.every((t) =>
      isPlainObject(t) && typeof t.type === "string" && Number.isSafeInteger(t.amount))) {
      throw shopError("invalid_response");
    }
  }
  if (value.line_items !== undefined && (!Array.isArray(value.line_items) || !value.line_items.every(isPlainObject))) {
    throw shopError("invalid_response");
  }
  if (value.messages !== undefined && (!Array.isArray(value.messages) || !value.messages.every(isPlainObject))) {
    throw shopError("invalid_response");
  }
  if (value.order !== undefined && (!isPlainObject(value.order) || typeof value.order.id !== "string" || !value.order.id)) {
    throw shopError("invalid_response");
  }
  return value;
}

function validateArgs(operation, rawArgs) {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(args) || !isSafeJsonValue(args)) {
    throw shopError("invalid_request");
  }
  const serialized = JSON.stringify(args);
  if (Buffer.byteLength(serialized, "utf8") > MAX_ARGS_BYTES) {
    throw shopError("invalid_request");
  }
  const keys = Object.keys(args);
  if (operation === "get_checkout" || operation === "complete_checkout") {
    if (keys.length !== 0) throw shopError("invalid_request");
    return "{}";
  }
  if (operation === "navigate_checkout") {
    if (keys.length !== 1 || keys[0] !== "destination" || !STEP_SET.has(args.destination)) {
      throw shopError("invalid_request");
    }
    return JSON.stringify({ destination: args.destination });
  }
  if (operation === "update_checkout") {
    if (keys.length !== 1 || keys[0] !== "checkout" || !isPlainObject(args.checkout)) {
      throw shopError("invalid_request");
    }
    for (const key of Object.keys(args.checkout)) {
      if (!UPDATE_CHECKOUT_KEYS.has(key)) throw shopError("invalid_request");
    }
    if (args.checkout.payment !== undefined) {
      if (!isPlainObject(args.checkout.payment)) throw shopError("invalid_request");
      const { instruments } = args.checkout.payment;
      if (instruments !== undefined) {
        if (!Array.isArray(instruments) || instruments.length > 1) throw shopError("invalid_request");
        for (const inst of instruments) {
          if (!isPlainObject(inst)) throw shopError("invalid_request");
          for (const k of Object.keys(inst)) {
            if (!PAYMENT_INSTRUMENT_KEYS.has(k)) throw shopError("invalid_request");
          }
        }
      }
    }
    return serialized;
  }
  throw shopError("invalid_request");
}

function validateExpected(expected) {
  if (!isPlainObject(expected) || !isSafeJsonValue(expected)) {
    throw shopError("invalid_request");
  }
  const serialized = JSON.stringify(expected);
  if (Buffer.byteLength(serialized, "utf8") > MAX_RESPONSE_BYTES) {
    throw shopError("invalid_request");
  }
  if (expected.ucp?.status !== "success") {
    throw shopError("invalid_request");
  }
  try {
    return validateCheckoutObject(expected, { requireStatus: true });
  } catch {
    throw shopError("invalid_request");
  }
}

// Serialized into the verified top-level checkout document's main world via CDP
// `Runtime.callFunctionOn` with `this === document`. Only fixed code is serialized;
// all parameters arrive as CDP arguments. Never returns raw page exceptions.
async function runDocumentShopCheckout({ origin, href, operation, argsJson, expected }) {
  const doc = document;
  const mc = doc?.modelContext;
  if (this !== doc || window !== window.top) return { ok: false, code: "checkout_changed" };
  if (typeof mc?.getTools !== "function" || typeof mc?.executeTool !== "function") {
    return { ok: false, code: "webmcp_unavailable" };
  }
  const sameOriginDoc = () =>
    document === doc && doc.modelContext === mc && !doc.prerendering &&
    window === window.top && globalThis.origin === origin && location.origin === origin;
  const exactDoc = () => sameOriginDoc() && location.href === href;
  if (!exactDoc()) return { ok: false, code: "checkout_changed" };

  // Support both Chromium `source` and Chromium 156+ `window` descriptors; reject contradictions.
  const local = (tool, name) =>
    Boolean(tool) && typeof tool === "object" && tool.name === name && tool.origin === origin &&
    (tool.window === window || tool.source === window) &&
    (!("window" in tool) || tool.window === window) &&
    (!("source" in tool) || tool.source === window);

  const decode = (raw) => {
    if (raw === null) return { navigated: true, value: null };
    let parsed = raw;
    if (typeof parsed === "string") {
      try { parsed = JSON.parse(parsed); } catch { return { invalid: true }; }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { invalid: true };
    if (parsed.ucp && typeof parsed.ucp === "object") return { value: parsed };
    if (parsed.structuredContent && typeof parsed.structuredContent === "object" && parsed.structuredContent.ucp) {
      return { value: parsed.structuredContent };
    }
    if (Array.isArray(parsed.content) && parsed.content[0]?.type === "text" && typeof parsed.content[0].text === "string") {
      try {
        const inner = JSON.parse(parsed.content[0].text);
        if (inner && typeof inner === "object" && !Array.isArray(inner) && inner.ucp) return { value: inner };
      } catch {
        return { invalid: true };
      }
    }
    return { invalid: true };
  };

  const deepEqual = (a, b) => {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  };

  let toolsChanged = false;
  const onToolChange = () => { toolsChanged = true; };
  const canListen = typeof mc.addEventListener === "function" && typeof mc.removeEventListener === "function";
  if (canListen) mc.addEventListener("toolchange", onToolChange);

  let dispatchedComplete = false;
  try {
    const tools = await mc.getTools();
    if (!exactDoc() || !Array.isArray(tools)) return { ok: false, code: "checkout_changed" };

    const pickOne = (name) => {
      const matches = tools.filter((t) => local(t, name));
      if (matches.length === 0) return { error: "tool_unavailable" };
      if (matches.length > 1) return { error: "ambiguous_tool" };
      return { tool: matches[0] };
    };

    if (operation !== "complete_checkout") {
      const picked = pickOne(operation);
      if (picked.error) return { ok: false, code: picked.error };
      if (toolsChanged || !exactDoc() || !local(picked.tool, operation)) {
        return { ok: false, code: "checkout_changed" };
      }
      const raw = await mc.executeTool(picked.tool, argsJson);
      const decoded = decode(raw);
      if (decoded.navigated) return { ok: false, code: "navigated", navigated: true };
      if (decoded.invalid) return { ok: false, code: "invalid_response" };
      const stillValid = operation === "get_checkout" ? exactDoc() : sameOriginDoc();
      if (!stillValid) return { ok: false, code: "checkout_changed" };
      return { ok: true, value: decoded.value, href: location.href };
    }

    const getPicked = pickOne("get_checkout");
    if (getPicked.error) return { ok: false, code: getPicked.error };
    const completePicked = pickOne("complete_checkout");
    if (completePicked.error) return { ok: false, code: completePicked.error };
    const navMatches = tools.filter((t) => local(t, "navigate_checkout"));
    if (navMatches.length > 1) return { ok: false, code: "ambiguous_tool" };
    const hasNavigateTool = navMatches.length === 1;

    if (toolsChanged || !exactDoc() || !local(getPicked.tool, "get_checkout")) {
      return { ok: false, code: "checkout_changed" };
    }
    const rawCurrent = await mc.executeTool(getPicked.tool, "{}");
    if (!exactDoc() || toolsChanged) return { ok: false, code: "checkout_changed" };
    const currentDecoded = decode(rawCurrent);
    if (currentDecoded.navigated) return { ok: false, code: "checkout_changed" };
    if (currentDecoded.invalid) return { ok: false, code: "invalid_response" };
    const current = currentDecoded.value;
    if (current.ucp?.status === "error") return { ok: true, value: current, dispatched: false };
    if (current.ucp?.status !== "success") return { ok: false, code: "invalid_response" };

    if (hasNavigateTool || current.webmcp !== undefined) {
      const step = current.webmcp?.step;
      const validSteps = ["information", "shipping", "payment", "review"];
      if (!step || !Array.isArray(step.all) || !step.all.length ||
          !step.all.every((s) => validSteps.includes(s)) ||
          new Set(step.all).size !== step.all.length ||
          typeof step.current !== "string") {
        return { ok: false, code: "not_on_last_step" };
      }
      const last = step.all[step.all.length - 1];
      if (step.current !== last || (last !== "payment" && last !== "review")) {
        return { ok: false, code: "not_on_last_step" };
      }
    }

    if (current.status === "completed") return { ok: false, code: "already_completed" };
    if (current.status === "complete_in_progress") return { ok: false, code: "completion_in_progress" };
    if (current.status === "requires_escalation") {
      const msgs = Array.isArray(current.messages) ? current.messages : [];
      const hasBuyerReview = msgs.some((m) => m?.code === "buyer_review_required");
      const hasOtherError = msgs.some((m) => m?.type === "error" && m?.code !== "buyer_review_required");
      if (!hasBuyerReview || hasOtherError) return { ok: false, code: "buyer_action_required" };
    } else if (current.status !== "ready_for_complete") {
      return { ok: false, code: "checkout_not_ready" };
    }

    if (!deepEqual(current, expected)) return { ok: false, code: "checkout_mismatch" };

    if (toolsChanged || !exactDoc() || !local(completePicked.tool, "complete_checkout")) {
      return { ok: false, code: "checkout_changed" };
    }
    dispatchedComplete = true;
    const rawDone = await mc.executeTool(completePicked.tool, "{}");
    const doneDecoded = decode(rawDone);
    if (doneDecoded.navigated) return { ok: false, code: "navigated", navigated: true, dispatched: true };
    if (doneDecoded.invalid) return { ok: false, code: "completion_unknown", dispatched: true };
    return { ok: true, value: doneDecoded.value, dispatched: true, href: location.href };
  } catch {
    return { ok: false, code: dispatchedComplete ? "completion_unknown" : "checkout_changed", dispatched: dispatchedComplete };
  } finally {
    if (canListen) {
      try { mc.removeEventListener("toolchange", onToolChange); } catch {}
    }
  }
}

async function resolveTopDocument(cdp, tab, origin, allowReceipt, group, signal) {
  const { frameTree } = await cdp.send("Page.getFrameTree", {}, {
    sessionId: tab.sessionId, signal, timeoutMs: 5000,
  });
  const frame = frameTree?.frame;
  if (!frame || frame.parentId || frame.id !== tab.targetId || !frame.loaderId || frame.unreachableUrl) {
    throw shopError("checkout_changed");
  }
  const href = frame.url + (frame.urlFragment || "");
  let parsed;
  try {
    parsed = new URL(href);
  } catch {
    throw shopError("checkout_changed");
  }
  if (parsed.username || parsed.password || parsed.origin !== origin || frame.securityOrigin !== origin) {
    throw shopError("checkout_changed");
  }
  if (!isVerifiedShopifyCheckoutPath(parsed.pathname, { allowReceipt })) {
    throw shopError("checkout_changed");
  }
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frame.id,
    worldName: "Botkins protected checkout",
    grantUniveralAccess: false,
  }, { sessionId: tab.sessionId, signal, timeoutMs: 5000 });
  if (!executionContextId) throw shopError("checkout_changed");

  const docRes = await cdp.send("Runtime.callFunctionOn", {
    executionContextId,
    objectGroup: group,
    functionDeclaration: "function() { return document; }",
    returnByValue: false,
    silent: true,
  }, { sessionId: tab.sessionId, signal, timeoutMs: 5000 });
  const docId = docRes?.result?.objectId;
  if (docRes?.exceptionDetails || !docId) throw shopError("checkout_changed");

  const { node } = await cdp.send("DOM.describeNode", { objectId: docId }, {
    sessionId: tab.sessionId, signal, timeoutMs: 5000,
  });
  if (!node?.backendNodeId) throw shopError("checkout_changed");

  const { object } = await cdp.send("DOM.resolveNode", {
    backendNodeId: node.backendNodeId,
    objectGroup: group,
  }, { sessionId: tab.sessionId, signal, timeoutMs: 5000 });
  if (!object?.objectId) throw shopError("checkout_changed");

  return { objectId: object.objectId, href, loaderId: frame.loaderId };
}

async function invokeShopOp(cdp, tab, group, { origin, operation, argsJson, expected, allowReceipt, signal }) {
  const { objectId, href } = await resolveTopDocument(cdp, tab, origin, allowReceipt, group, signal);
  const timeoutMs = operation === "get_checkout" ? READ_TIMEOUT_MS : MUTATION_TIMEOUT_MS;
  let res;
  try {
    res = await cdp.send("Runtime.callFunctionOn", {
      objectId,
      objectGroup: group,
      functionDeclaration: runDocumentShopCheckout.toString(),
      arguments: [{ value: { origin, href, operation, argsJson, expected } }],
      returnByValue: true,
      awaitPromise: true,
      silent: true,
    }, { sessionId: tab.sessionId, signal, timeoutMs });
  } catch (err) {
    if (signal?.aborted) throw shopError("stopped");
    const wrapped = shopError(operation === "complete_checkout" ? "completion_unknown" : "checkout_changed");
    wrapped.midCall = true;
    throw wrapped;
  }
  if (res?.exceptionDetails || !isPlainObject(res?.result?.value)) {
    const wrapped = shopError(operation === "complete_checkout" ? "completion_unknown" : "checkout_changed");
    wrapped.midCall = true;
    throw wrapped;
  }
  return res.result.value;
}

/**
 * Executes a verified Shopify Checkout WebMCP operation on an isolated built-in Chromium tab.
 * Returns the raw UCP checkout object directly (no wrapper).
 */
export async function runShopCheckout(engine, payload, options = {}) {
  const { signal, member, unattended } = options ?? {};
  if (member) throw new Error("Browser tools are restricted to the host owner.");
  if (unattended) throw new Error("The built-in browser is only available in interactive owner chats.");
  if (signal?.aborted) throw shopError("stopped");

  if (!isPlainObject(payload)) throw shopError("invalid_request");
  const { tabId, origin, operation, args, expected } = payload;
  if (!Number.isSafeInteger(tabId) || tabId < 1 || typeof operation !== "string" || !OPERATION_SET.has(operation)) {
    throw shopError("invalid_request");
  }
  const argsJson = validateArgs(operation, args);
  const validatedExpected = operation === "complete_checkout" ? validateExpected(expected) : undefined;
  if (operation !== "complete_checkout" && expected !== undefined) {
    throw shopError("invalid_request");
  }

  await verifyShopifyCheckoutOrigin(origin, { lookup: engine.lookup, allowPrivate: engine.allowPrivate });
  if (signal?.aborted) throw shopError("stopped");

  const { payments, cdp } = engine;
  if (!cdp || cdp.closed) throw shopError("checkout_changed");
  if (payments.busy || payments.locked || engine.inFlight) throw shopError("busy");

  const tab = engine.tabsById.get(tabId);
  if (!tab || tab.id !== tabId || engine.tabIdByTarget.get(tab.targetId) !== tabId ||
      tab.pendingDialog || tab.paymentNavigating) {
    throw shopError("checkout_changed");
  }

  const clean = payments.cleaned.get(tab);
  if (payments.scriptEpoch.get(cdp) !== clean?.epoch || (clean && clean.version !== tab.navigationVersion)) {
    throw shopError("checkout_changed");
  }

  const startVersion = tab.navigationVersion;
  const group = randomUUID();
  let staleRead = false;
  const offNavigation = cdp.onEvent((method, _params, sessionId) => {
    if (sessionId !== tab.sessionId) return;
    if (method === "Page.frameStartedLoading" || method === "Page.frameDetached" ||
        method === "Page.frameNavigated" || method === "Page.navigatedWithinDocument") {
      staleRead = true;
    }
  });

  const stillAttached = () =>
    !signal?.aborted && engine.cdp === cdp && !cdp.closed &&
    engine.tabsById.get(tabId) === tab && engine.tabIdByTarget.get(tab.targetId) === tabId &&
    !tab.pendingDialog;

  payments.busy = true;
  engine.inFlight++;
  engine._touch();
  try {
    engine.checkWorkingStep?.();
    const allowReceipt = operation === "get_checkout";
    let outcome;
    try {
      outcome = await invokeShopOp(cdp, tab, group, {
        origin, operation, argsJson, expected: validatedExpected, allowReceipt, signal,
      });
    } catch (err) {
      if (signal?.aborted) throw shopError("stopped");
      if (!err?.midCall) throw err;
      if (operation === "navigate_checkout" && stillAttached()) {
        await settlePage(cdp, tab.sessionId, { signal }).catch(() => {});
        if (!stillAttached()) throw shopError("checkout_changed");
        const recovered = await invokeShopOp(cdp, tab, group, {
          origin, operation: "get_checkout", argsJson: "{}", expected: undefined, allowReceipt: false, signal,
        });
        if (!recovered.ok) throw shopError(recovered.code || "checkout_changed");
        return validateCheckoutObject(recovered.value, { requireStatus: false });
      }
      if (operation === "complete_checkout") {
        // Never retry complete_checkout. Only read receipt via get_checkout if redirected to Thank You.
        if (stillAttached()) {
          try {
            await settlePage(cdp, tab.sessionId, { signal });
            if (stillAttached()) {
              const recovered = await invokeShopOp(cdp, tab, group, {
                origin, operation: "get_checkout", argsJson: "{}", expected: undefined, allowReceipt: true, signal,
              });
              if (recovered.ok) {
                const receipt = validateCheckoutObject(recovered.value, { requireStatus: true });
                if (receipt.status === "completed" && (!validatedExpected.id || receipt.id === validatedExpected.id)) {
                  return receipt;
                }
              }
            }
          } catch {}
        }
        throw shopError("completion_unknown", { uncertain: true });
      }
      throw shopError("checkout_changed");
    }

    if (signal?.aborted) throw shopError("stopped");
    if (!stillAttached()) {
      throw shopError(outcome.dispatched ? "completion_unknown" : "checkout_changed",
        outcome.dispatched ? { uncertain: true } : null);
    }

    if (outcome.navigated) {
      if (operation === "navigate_checkout") {
        await settlePage(cdp, tab.sessionId, { signal }).catch(() => {});
        if (!stillAttached()) throw shopError("checkout_changed");
        const recovered = await invokeShopOp(cdp, tab, group, {
          origin, operation: "get_checkout", argsJson: "{}", expected: undefined, allowReceipt: false, signal,
        });
        if (!recovered.ok) throw shopError(recovered.code || "checkout_changed");
        return validateCheckoutObject(recovered.value, { requireStatus: false });
      }
      if (operation === "complete_checkout" && outcome.dispatched) {
        try {
          await settlePage(cdp, tab.sessionId, { signal });
          if (stillAttached()) {
            const recovered = await invokeShopOp(cdp, tab, group, {
              origin, operation: "get_checkout", argsJson: "{}", expected: undefined, allowReceipt: true, signal,
            });
            if (recovered.ok) {
              const receipt = validateCheckoutObject(recovered.value, { requireStatus: true });
              if (receipt.status === "completed" && (!validatedExpected.id || receipt.id === validatedExpected.id)) {
                return receipt;
              }
            }
          }
        } catch {}
        throw shopError("completion_unknown", { uncertain: true });
      }
      throw shopError("checkout_changed");
    }

    if (!outcome.ok) {
      throw shopError(outcome.code || "checkout_changed", outcome.dispatched ? { uncertain: true } : null);
    }

    if (operation === "get_checkout" && (staleRead || tab.navigationVersion !== startVersion)) {
      throw shopError("checkout_changed");
    }

    if (typeof outcome.href === "string") {
      let postUrl;
      try { postUrl = new URL(outcome.href); } catch { postUrl = null; }
      const allowPostReceipt = operation === "get_checkout" || operation === "complete_checkout";
      if (!postUrl || postUrl.origin !== origin || !isVerifiedShopifyCheckoutPath(postUrl.pathname, { allowReceipt: allowPostReceipt })) {
        throw shopError(outcome.dispatched ? "completion_unknown" : "checkout_changed",
          outcome.dispatched ? { uncertain: true } : null);
      }
    }

    return validateCheckoutObject(outcome.value, { requireStatus: operation !== "navigate_checkout" });
  } finally {
    offNavigation();
    await cdp.send("Runtime.releaseObjectGroup", { objectGroup: group }, {
      sessionId: tab.sessionId, timeoutMs: 1000,
    }).catch(() => {});
    engine.inFlight = Math.max(0, engine.inFlight - 1);
    payments.busy = false;
    engine._touch();
  }
}
