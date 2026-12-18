// The browser supplies these facts, not the tool call. It must enforce expectedOrder
// again in the document immediately before filling AND immediately before submitting.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VALID_TOTAL_TYPES, redactPaymentSecrets } from "./link-wallet.mjs";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const unknown = () => { throw new Error("Cannot verify the complete checkout. Show the browser and review the order yourself."); };
const changed = () => { throw new Error("Checkout changed or does not match. Review the new order and request fresh approval."); };

function label(value, max = 160) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ||
      /(?:\d[ -]?){12,}/.test(value) || redactPaymentSecrets(value) !== value) unknown();
  return value.trim();
}

function integer(value, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) unknown();
  return value;
}

// Protected express is a Link transport, never permission to click a saved-card,
// one-click or third-party wallet button. Unsupported flows stay with the owner.
export function assertProtectedExpressCheckout(inspection) {
  const express = inspection?.expressCheckout ?? inspection?.checkout?.expressCheckout;
  if (express == null || express === false) return false;
  if (express.provider !== "link" || express.protected !== true || inspection.supportsOrderGuard !== true) {
    throw new Error("This express checkout needs you. Show the browser and finish it yourself.");
  }
  return true;
}

// Legacy clients have no order guard. These facts identify a fill destination
// only and must never serve as a checkout ID or a verified purchase order.
export function manualFillTarget(state, inspection) {
  const { tabOrigin: origin, amount, currency } = state;
  if (state.credentialType === "card") return { origin, amount, currency, merchantName: label(state.merchantName, 140) };
  if (assertProtectedExpressCheckout(inspection) || inspection?.supported !== true ||
      (inspection.origin != null && inspection.origin !== origin)) unknown();
  const merchantAccountId = label(inspection.merchantAccountId, 120);
  return { origin, amount, currency, merchantAccountId, merchantName: label(inspection.merchantName || merchantAccountId, 140) };
}

export function checkoutOrder(inspection, origin, type) {
  const expressCheckout = assertProtectedExpressCheckout(inspection);
  const raw = inspection?.checkout;
  if (inspection?.supportsOrderGuard !== true || !raw || raw.verified === false ||
      (raw.origin != null && raw.origin !== origin) || (raw.amount != null && raw.pageTotal != null && raw.amount !== raw.pageTotal)) unknown();
  const amount = integer(raw.amount ?? raw.pageTotal, 1);
  const currency = label(raw.currency, 3).toLowerCase();
  if (!/^[a-z]{3}$/.test(currency) || !Array.isArray(raw.lineItems) || !raw.lineItems.length || raw.lineItems.length > 50) unknown();
  const lineItems = raw.lineItems.map((item) => ({
    name: label(item?.name),
    // An explicit null means the product has no variants. Missing facts aren't a match.
    variant: item.variant === null ? null : label(item.variant),
    ...(item.sku != null && { sku: label(item.sku, 100) }),
    quantity: integer(item.quantity, 1), unitAmount: integer(item.unitAmount ?? item.unit_amount),
  }));
  const subtotal = lineItems.reduce((sum, item) => integer(sum + item.quantity * item.unitAmount), 0);
  let total = subtotal;
  if (raw.totals !== undefined && (!Array.isArray(raw.totals) || raw.totals.length > 20)) unknown();
  const totals = (raw.totals ?? []).map((row) => {
    if (!VALID_TOTAL_TYPES.has(row?.type)) unknown();
    const value = integer(row.amount, -Number.MAX_SAFE_INTEGER);
    if (row.type === "total") {
      if (value !== amount) changed();
    } else if (row.type === "subtotal" || row.type === "items_base_amount") {
      if (value !== subtotal) changed();
    } else {
      total = integer(total + value, -Number.MAX_SAFE_INTEGER);
    }
    return { type: row.type, displayText: label(row.displayText ?? row.display_text, 120), amount: value };
  });
  if (total !== amount) changed();
  const merchantAccountId = raw.merchantAccountId ?? inspection.merchantAccountId;
  if (type === "link_pay_token" && (inspection.supported !== true || !merchantAccountId)) unknown();
  if (inspection.merchantAccountId && inspection.merchantAccountId !== merchantAccountId) changed();
  if (inspection.merchantName && raw.merchantName && inspection.merchantName !== raw.merchantName) changed();
  return {
    checkoutId: label(raw.checkoutId, 200), origin, merchantName: label(raw.merchantName ?? inspection.merchantName, 140),
    ...(merchantAccountId && { merchantAccountId: label(merchantAccountId, 120) }),
    amount, currency, lineItems, totals, delivery: label(raw.delivery, 240), expressCheckout,
  };
}

export function compareOrder(order, current) {
  if (digest(current) !== digest(order)) changed();
}

export function linkOrderTerms(order) {
  return {
    lineItems: order.lineItems.map(({ name, variant, quantity, unitAmount, sku }) => ({
      name, quantity, unit_amount: unitAmount, ...(variant && { description: variant }), ...(sku && { sku }),
    })),
    totals: order.totals.map(({ type, displayText, amount }) => ({ type, display_text: displayText, amount })),
  };
}

// Link may omit itemization on retrieve. Reject conflicting echoes, including
// different variants at the same price. Always re-read the actual cart too.
export function checkOrderTerms(order, input) {
  if (input.amount !== order.amount || input.currency?.toLowerCase() !== order.currency ||
      (input.merchantName != null && input.merchantName !== order.merchantName) ||
      (input.merchant_name != null && input.merchant_name !== order.merchantName) ||
      (input.delivery != null && input.delivery !== order.delivery)) changed();
  const items = input.lineItems ?? input.line_items;
  if (items != null && (!Array.isArray(items) || items.length !== order.lineItems.length || items.some((row, i) => {
    const item = order.lineItems[i];
    return row?.name !== item.name || row.quantity !== item.quantity || (row.unitAmount ?? row.unit_amount) !== item.unitAmount ||
      (row.variant ?? row.description ?? null) !== item.variant || (row.sku != null && row.sku !== item.sku);
  }))) changed();
  if (input.totals != null && (!Array.isArray(input.totals) || input.totals.some((row) => row?.type === "total"
    ? row.amount !== order.amount
    : !order.totals.some((t) => t.type === row?.type && t.amount === row.amount && t.displayText === (row.displayText ?? row.display_text))))) changed();
}

export function confirmedOrderId(order, receipt) {
  if (receipt?.verified !== true || !["confirmed", "ordered"].includes(receipt.status) ||
      receipt.checkoutId !== order.checkoutId || receipt.origin !== order.origin || receipt.merchantName !== order.merchantName ||
      receipt.merchantAccountId !== order.merchantAccountId || receipt.amount !== order.amount ||
      receipt.currency?.toLowerCase() !== order.currency || typeof receipt.orderId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(receipt.orderId) || redactPaymentSecrets(receipt.orderId) !== receipt.orderId ||
      /\d{12,}/.test(receipt.orderId)) return null;
  try { checkOrderTerms(order, receipt); } catch { return null; }
  return receipt.orderId;
}

// A lost response is not permission to try again. Exclusive markers survive a
// restart and a second host process. No URLs, cart data or credentials on disk.
export function checkoutJournal(dir, order, input) {
  if (!dir) throw new Error("Cannot protect this checkout against duplicate orders.");
  const folder = join(dir, "link-checkouts");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // A DOM proof binds the exact text for approval, including cosmetic changes.
  // Without a merchant ID, an edit or a reload must not buy the same cart twice.
  // Keep the full order in the approval terms. Only the durable dispatch marker
  // groups equivalent carts, independent of presentation and line ordering.
  const proofKey = digest([order.origin, order.checkoutId]);
  const key = /^dom_[a-p]{64}$/.test(order.checkoutId) && order.lineItems?.length
    ? digest([order.origin, 'dom-cart', order.currency, order.amount, order.lineItems.map(item =>
      digest([item.name, item.variant, item.sku, item.quantity, item.unitAmount])).sort()])
    : proofKey;
  const previousDispatch = () => key !== proofKey && existsSync(join(folder, proofKey));
  const file = join(folder, key);
  const revision = join(folder, `review-${key}`);
  const previous = existsSync(revision) ? readFileSync(revision, "utf8") : null;
  let claimed = null;
  const claim = (path, value = "1") => {
    try {
      writeFileSync(path, value, { mode: 0o600, flag: "wx", flush: true });
    } catch {
      throw new Error("Cannot safely retry this checkout. Check the merchant for an existing order first.");
    }
  };
  const terms = [order, input.credentialType, input.test === true, input.intent, ...(previous ? [previous] : [])];
  return {
    idempotencyKey: `botkins_${digest(terms)}`,
    termsKey: `botkins_${digest(terms)}`,
    checkoutKey: key,
    // A changed order replaces a canceled Link request. Bind the new key to
    // that request too, so returning to an earlier cart never reuses its key.
    supersede(id) {
      this.idempotencyKey = `botkins_${digest([...terms, { supersedes: digest(id) }])}`;
      return this.idempotencyKey;
    },
    dispatched: () => existsSync(file) || previousDispatch(),
    claim(id) {
      if (previousDispatch()) throw new Error('Cannot safely retry this checkout. Check the merchant for an existing order first.');
      claim(join(folder, `request-${digest(id)}`));
      const marker = digest(id);
      claim(file, marker);
      claimed = marker;
    },
    releaseUnwritten() {
      if (!claimed) return false;
      try {
        if (readFileSync(file, "utf8") !== claimed) return false;
        // Retain the spend marker forever. Only a new review with a new Link
        // request can use this checkout, even if the original cart returns.
        writeFileSync(revision, claimed, { mode: 0o600, flush: true });
        unlinkSync(file);
        claimed = null;
        return true;
      } catch { return false; }
    },
  };
}
