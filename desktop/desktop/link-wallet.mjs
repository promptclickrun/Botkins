// Link Agent Wallet (Stripe Link Agent Payments) host module.
//
// Owns:
// - OAuth 2.0 device-flow sign-in against login.link.com (public client_id, no client_secret,
//   no relay broker).
// - Vault-sealed access + rotating refresh tokens in Vault (owner: "link-wallet", kind: "oauth").
//   Tokens NEVER cross to the renderer, the phone, the relay, tool outputs, or audit logs.
// - Link API calls (api.link.com): /userinfo, /spend_requests (create, request_approval,
//   retrieve, update, cancel, list), with automatic token refresh & rotation + concurrent refresh
//   coalescing.
// - Pre-flight validation: 100+ char context, 50,000 cent USD cap, spend limits, verification check.
// - Polling state machine covering all 10 Link statuses (created, pending_approval, requires_action
//   with auto_resume vs manual action, approved, denied, expired, canceled, submitted, succeeded,
//   failed) and POLLING_TIMEOUT semantics (never a failure, never creates duplicates).
// - Local JSONL audit log (<data>/payments-audit.jsonl, 0600) with strict credential redaction.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

export const DEFAULT_AUTH_BASE_URL = "https://login.link.com";
export const DEFAULT_API_BASE_URL = "https://api.link.com";
// Public OAuth device-flow client ID from @stripe/link-cli 1.7.0 (MIT). No client_secret is used.
export const DEFAULT_LINK_CLIENT_ID = "lwlpk_U7Qy7ThG69STZk";
export const DEFAULT_LINK_SCOPES = ["userinfo:read", "payment_methods.agentic"];
export const DEFAULT_LINK_SCOPE = DEFAULT_LINK_SCOPES.join(" ");

export const MAX_USD_SPEND_CENTS = 50_000;
export const MIN_CONTEXT_LENGTH = 100;
export const APPROVAL_WINDOW_MS = 30 * 60_000;
export const LPT_VALIDITY_MS = 30 * 60_000;
export const CARD_VALIDITY_MS = 60 * 60_000;
const EXPIRY_BUFFER_MS = 60_000;

export const LINK_APPROVAL_HOSTS = Object.freeze(new Set(["app.link.com", "link.com"]));
export const LINK_VERIFICATION_HOSTS = Object.freeze(new Set(["app.link.com", "login.link.com", "link.com"]));
export const LINK_EXTERNAL_HOSTS = Object.freeze(new Set(["app.link.com", "login.link.com", "link.com"]));

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

export function isLoopbackBaseUrl(baseUrl) {
  try {
    return isLoopbackHost(new URL(String(baseUrl || "")).hostname);
  } catch {
    return false;
  }
}

/**
 * Validates an external Link URL (approval_url, action_url, verification_uri) against an exact
 * https:// host allowlist before rendering an openUrl button or opening it in the system browser.
 */
export function validateLinkExternalUrl(
  rawUrl,
  allowedHosts = LINK_EXTERNAL_HOSTS,
  { allowLoopback = false, strict = true } = {},
) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    if (strict) {
      throw new LinkWalletError("Link did not return a valid external URL.", { code: "untrusted_link_url" });
    }
    return null;
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    if (strict) {
      throw new LinkWalletError("Refused malformed external Link URL.", { code: "untrusted_link_url" });
    }
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!parsed.username && !parsed.password && !parsed.port && parsed.protocol === "https:" && allowedHosts.has(host)) {
    return parsed.toString();
  }
  if (allowLoopback && !parsed.username && !parsed.password && (parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopbackHost(host)) {
    return parsed.toString();
  }
  if (strict) {
    throw new LinkWalletError(`Refused untrusted external Link URL host "${host || parsed.protocol}".`, {
      code: "untrusted_link_url",
    });
  }
  return null;
}

export const LINK_STATUSES = Object.freeze([
  "created",
  "pending_approval",
  "requires_action",
  "approved",
  "denied",
  "expired",
  "canceled",
  "submitted",
  "succeeded",
  "failed",
]);

export const TERMINAL_STATUSES = new Set([
  "denied",
  "expired",
  "canceled",
  "submitted",
  "succeeded",
  "failed",
]);

export const CANCELABLE_STATUSES = new Set(["created", "pending_approval", "approved"]);
export const VALID_CREDENTIAL_TYPES = new Set(["link_pay_token", "card", "shared_payment_token"]);
export const VALID_TOTAL_TYPES = new Set([
  "subtotal",
  "tax",
  "total",
  "items_base_amount",
  "items_discount",
  "discount",
  "fulfillment",
  "shipping",
  "fee",
  "gift_wrap",
  "tip",
  "store_credit",
]);

const VAULT_OWNER = "link-wallet";
const TOKEN_VAULT_ID = "link-wallet-tokens";
const STATE_FILE = "link-wallet.json";
const AUDIT_FILE = "payments-audit.jsonl";
const MAX_AUDIT_ENTRIES = 500;

export class LinkWalletError extends Error {
  constructor(message, { code = "link_error", status, details, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "LinkWalletError";
    this.code = code;
    if (status !== undefined) this.status = status;
    if (details !== undefined) this.details = details;
  }
}

function cleanLine(value, max = 200) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function normalizeBaseUrl(raw, fallback) {
  const s = typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
  return s.replace(/\/+$/, "");
}

export function formatMinorUnits(amount, currency = "usd") {
  const code = String(currency || "usd").toUpperCase();
  const num = Number(amount);
  if (!Number.isFinite(num)) return `${amount} ${code}`;
  // Zero-decimal currencies (JPY, KRW, etc.)
  const zeroDecimal = new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
  const major = zeroDecimal.has(code) ? num : num / 100;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: code }).format(major);
  } catch {
    return `${zeroDecimal.has(code) ? major : major.toFixed(2)} ${code}`;
  }
}

export const VALID_CARD_BRANDS = new Set([
  "visa",
  "mastercard",
  "amex",
  "discover",
  "diners",
  "jcb",
  "unionpay",
  "cartes_bancaires",
  "eftpos_au",
  "maestro",
  "unknown",
]);

const CARD_BRAND_ALIASES = {
  american_express: "amex",
  diners_club: "diners",
  master_card: "mastercard",
  china_unionpay: "unionpay",
};

/** Validates and normalizes a card brand string against the known allow-list; returns null if unrecognized. */
export function normalizeCardBrand(raw) {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!norm) return null;
  const mapped = CARD_BRAND_ALIASES[norm] || norm;
  return VALID_CARD_BRANDS.has(mapped) ? mapped : null;
}

// The SpendRequest's top-level card is the virtual credential, not the
// funding card. Do not infer a selection from the first entry of a list.
export function maskedFundingSource(info, request, requestedId) {
  const methods = info?.eligible_payment_methods ?? info?.agent_wallet_eligible_payment_methods ?? info?.eligible_payment_details;
  if (!Array.isArray(methods)) return null;
  const selected = request?.payment_details?.id ?? request?.payment_details ?? requestedId;
  const matches = methods.filter((m) => m && m.eligible !== false && m.is_eligible !== false &&
    (selected ? m.id === selected : m.is_default === true || methods.length === 1));
  if (matches.length !== 1) return null;
  const card = matches[0].card ?? matches[0];
  const brand = normalizeCardBrand(card.brand);
  return brand && brand !== "unknown" && typeof card.last4 === "string" && /^\d{4}$/.test(card.last4)
    ? { brand, last4: card.last4 } : null;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redacts Link OAuth tokens, Link Pay Tokens, and PAN/CVC-like fields from strings or objects
 * before logging or returning metadata.
 * `extraCvcs` accepts 3- and 4-digit CVCs for targeted payment error scrubbing without registering
 * short numbers globally.
 */
export function redactPaymentSecrets(value, extraSecrets = [], extraCvcs = []) {
  const secrets = (Array.isArray(extraSecrets) ? extraSecrets : [])
    .filter((s) => typeof s === "string" && s.length >= 6);
  const cvcs = (Array.isArray(extraCvcs) ? extraCvcs : [])
    .filter((s) => typeof s === "string" && /^\d{3,4}$/.test(s));
  const scrubString = (input) => {
    let out = String(input);
    for (const secret of secrets) {
      if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
    }
    for (const cvc of cvcs) {
      out = out.replace(new RegExp(`(?<!\\d)${escapeRegExp(cvc)}(?!\\d)`, "g"), "[REDACTED]");
    }
    // Redact known Link OAuth / token prefixes
    out = out.replace(/\b(?:liwltoken|liwlrefresh|lpt|spt)_[A-Za-z0-9._-]{6,}\b/g, "[REDACTED_TOKEN]");
    return out;
  };
  if (typeof value === "string") return scrubString(value);
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redactPaymentSecrets(v, secrets, cvcs));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const low = k.toLowerCase();
    if (
      low === "access_token" ||
      low === "refresh_token" ||
      low === "device_code" ||
      low === "link_pay_token" ||
      low === "shared_payment_token" ||
      low === "cvc" ||
      low === "cvv" ||
      low === "card_cvv" ||
      low === "security_code" ||
      low === "pan" ||
      low === "card_number" ||
      (low === "number" && typeof v === "string" && v.replace(/\D/g, "").length >= 12)
    ) {
      continue;
    }
    out[k] = redactPaymentSecrets(v, secrets, cvcs);
  }
  return out;
}

/**
 * Returns true if polling should continue for this spend request status per docs.link.com:
 * keep polling `created`, `pending_approval`, and `requires_action` ONLY when
 * `status_details.requires_action.next_action.resolution === "auto_resume"`.
 */
export function shouldContinuePolling(request) {
  if (!request || typeof request !== "object") return false;
  if (request.status === "created" || request.status === "pending_approval") return true;
  if (request.status === "requires_action") {
    return request.status_details?.requires_action?.next_action?.resolution === "auto_resume";
  }
  return false;
}

/**
 * Strips every credential value (PAN, CVC, Link Pay Token, SPT, OAuth tokens) from a spend request
 * so only safe metadata can ever reach model context, UI surfaces, audit logs, or the phone.
 */
export function sanitizeSpendRequestForModel(
  req,
  { handle, merchantName, merchantUrl, merchantAccountId, allowLoopback = false } = {},
) {
  if (!req || typeof req !== "object") return null;
  const card = req.card && typeof req.card === "object" ? req.card : null;
  const panDigits = typeof card?.number === "string" ? card.number.replace(/\D/g, "") : "";
  const last4 =
    (panDigits.length >= 4 ? panDigits.slice(-4) : undefined) ||
    (typeof card?.last4 === "string" && /^\d{4}$/.test(card.last4) ? card.last4 : undefined);
  const brand = normalizeCardBrand(card?.brand) || undefined;

  const out = {
    ...(handle && { handle }),
    id: String(req.id || ""),
    status: String(req.status || "created"),
    credentialType: req.credential_type || (req.merchant_account_id ? "link_pay_token" : "card"),
    amount: Number(req.amount),
    currency: String(req.currency || "usd").toLowerCase(),
    formattedAmount: formatMinorUnits(req.amount, req.currency || "usd"),
    ...(merchantName || req.merchant_name ? { merchantName: cleanLine(merchantName || req.merchant_name, 120) } : {}),
    ...(merchantUrl || req.merchant_url ? { merchantUrl: cleanLine(merchantUrl || req.merchant_url, 300) } : {}),
    ...(merchantAccountId || req.merchant_account_id
      ? { merchantAccountId: cleanLine(merchantAccountId || req.merchant_account_id, 120) }
      : {}),
    ...(brand || last4 ? { card: { ...(brand && { brand }), ...(last4 && { last4 }) } } : {}),
    ...(req.expires_at ? { expiresAt: req.expires_at } : {}),
    ...(req.created_at ? { createdAt: req.created_at } : {}),
    ...(req.updated_at ? { updatedAt: req.updated_at } : {}),
  };

  if (req.status === "requires_action" && req.status_details?.requires_action) {
    const ra = req.status_details.requires_action;
    const na = ra.next_action && typeof ra.next_action === "object" ? ra.next_action : null;
    const safeActionUrl = na?.action_url
      ? validateLinkExternalUrl(na.action_url, LINK_EXTERNAL_HOSTS, { allowLoopback, strict: false })
      : null;
    out.requiresAction = {
      ...(ra.code && { code: String(ra.code) }),
      ...(ra.message && { message: cleanLine(String(ra.message), 300) }),
      ...(na && {
        nextAction: {
          ...(na.type && { type: String(na.type) }),
          ...(na.resolution && { resolution: String(na.resolution) }),
          ...(safeActionUrl && { actionUrl: safeActionUrl }),
          ...(na.expires_at && { expiresAt: na.expires_at }),
        },
      }),
    };
  }

  if (req.status === "failed" && req.status_details?.failed) {
    const f = req.status_details.failed;
    out.failed = {
      ...(f.code && { code: String(f.code) }),
      ...(f.message && { message: cleanLine(String(f.message), 300) }),
      ...(f.next_action && { nextAction: redactPaymentSecrets(f.next_action) }),
    };
  }

  if (req.payment_status_details && typeof req.payment_status_details === "object") {
    out.paymentStatusDetails = {
      ...(req.payment_status_details.code && { code: String(req.payment_status_details.code) }),
      ...(req.payment_status_details.decline_code && { declineCode: String(req.payment_status_details.decline_code) }),
    };
  }

  return out;
}

/** Validates spend-request input before contacting Link. */
export function validateSpendRequestInput(input = {}, { localCard = false } = {}) {
  if (!isPlainObject(input)) {
    throw new LinkWalletError("Payment request arguments must be an object.", { code: "invalid_input" });
  }
  const credentialType = String(input.credentialType || input.credential_type || "").trim();
  if (!VALID_CREDENTIAL_TYPES.has(credentialType)) {
    throw new LinkWalletError('credentialType must be "link_pay_token", "shared_payment_token" or "card".', { code: "invalid_credential_type" });
  }

  const amount = Number(input.amount);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new LinkWalletError("amount must be a positive integer in minor units (e.g. cents).", { code: "invalid_amount" });
  }

  const currency = typeof input.currency === "string" && input.currency.trim()
    ? input.currency.trim().toLowerCase()
    : "usd";
  if (!/^[a-z]{3}$/.test(currency) || !Intl.supportedValuesOf("currency").includes(currency.toUpperCase())) {
    throw new LinkWalletError("currency must be a three-letter ISO currency code (e.g. usd).", { code: "invalid_currency" });
  }
  if (currency === "usd" && amount > MAX_USD_SPEND_CENTS) {
    throw new LinkWalletError(
      `Spend request amount (${formatMinorUnits(amount, currency)}) exceeds Link's maximum of ${formatMinorUnits(MAX_USD_SPEND_CENTS, "usd")} (${MAX_USD_SPEND_CENTS} cents USD).`,
      { code: "amount_exceeds_cap" },
    );
  }

  const context = typeof input.context === "string" ? input.context.trim() : "";
  // A saved card purchase stays on the host. Link's minimum explanation
  // length applies only to spend requests sent to the provider.
  if (localCard && !context) throw new LinkWalletError("Describe the purchase.", { code: "context_too_short" });
  if (!localCard && context.length < MIN_CONTEXT_LENGTH) {
    throw new LinkWalletError(
      `context must be at least ${MIN_CONTEXT_LENGTH} characters explaining what is being purchased and why (got ${context.length}).`,
      { code: "context_too_short" },
    );
  }
  if (context.length > 2000) {
    throw new LinkWalletError("context must be at most 2000 characters.", { code: "context_too_long" });
  }

  const testMode = input.test === true;
  if (testMode && credentialType === "link_pay_token") {
    throw new LinkWalletError("Link test mode (test: true) is supported for virtual cards and shared payment tokens, not Link Pay Tokens.", {
      code: "test_mode_unsupported",
    });
  }

  let merchantName;
  let merchantUrl;
  let merchantAccountId;
  let tabId;
  let browser;

  if (credentialType === "card") {
    merchantName = cleanLine(input.merchantName ?? input.merchant_name, 140);
    merchantUrl = cleanLine(input.merchantUrl ?? input.merchant_url, 500);
    if (!merchantName) {
      throw new LinkWalletError("merchantName is required for virtual card requests.", { code: "missing_merchant_name" });
    }
    if (!merchantUrl) {
      throw new LinkWalletError("merchantUrl is required for virtual card requests.", { code: "missing_merchant_url" });
    }
    let parsed;
    try {
      parsed = new URL(merchantUrl);
    } catch {
      throw new LinkWalletError("merchantUrl must be a valid https:// URL.", { code: "invalid_merchant_url" });
    }
    if (parsed.username || parsed.password) {
      throw new LinkWalletError("merchantUrl must not include embedded credentials.", { code: "invalid_merchant_url" });
    }
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
      throw new LinkWalletError("merchantUrl must use https:// (or http:// on localhost for local tests).", { code: "invalid_merchant_url" });
    }
    if (input.tabId !== undefined) {
      if (!Number.isInteger(input.tabId) || input.tabId < 1) {
        throw new LinkWalletError("tabId must be a positive integer.", { code: "invalid_tab_id" });
      }
      tabId = input.tabId;
    }
    if (input.browser !== undefined) {
      browser = cleanLine(input.browser, 120) || undefined;
    }
  } else if (credentialType === "shared_payment_token") {
    if (typeof input.networkId !== "string" || !/^profile_[A-Za-z0-9_-]{1,110}$/.test(input.networkId) || input.tabId != null || input.browser != null) {
      throw new LinkWalletError("A verified merchant network is required for an API payment.", { code: "invalid_network_id" });
    }
  } else {
    // link_pay_token: host reads merchant account ID from the browser tab (or accepts explicit override in tests/CLI).
    if (input.tabId !== undefined) {
      if (!Number.isInteger(input.tabId) || input.tabId < 1) {
        throw new LinkWalletError("tabId must be a positive integer for link_pay_token requests.", { code: "invalid_tab_id" });
      }
      tabId = input.tabId;
    }
    if (input.browser !== undefined) {
      browser = cleanLine(input.browser, 120) || undefined;
    }
    if (input.merchantAccountId ?? input.merchant_account_id) {
      merchantAccountId = cleanLine(input.merchantAccountId ?? input.merchant_account_id, 120);
    }
    if (!tabId && !merchantAccountId) {
      throw new LinkWalletError("tabId is required for link_pay_token requests so Botkins can read the Stripe merchant account from the checkout page.", {
        code: "missing_tab_id",
      });
    }
  }

  const lineItems = [];
  const rawItems = input.lineItems ?? input.line_items;
  if (rawItems !== undefined) {
    if (!Array.isArray(rawItems) || rawItems.length > 50) {
      throw new LinkWalletError("lineItems must be an array of up to 50 items.", { code: "invalid_line_items" });
    }
    for (const item of rawItems) {
      if (!isPlainObject(item) || typeof item.name !== "string" || !item.name.trim()) {
        throw new LinkWalletError("Each line item requires a non-empty name.", { code: "invalid_line_items" });
      }
      const cleanItem = { name: cleanLine(item.name, 200) };
      if (item.quantity !== undefined) {
        if (!Number.isInteger(item.quantity) || item.quantity < 1) {
          throw new LinkWalletError("line item quantity must be a positive integer.", { code: "invalid_line_items" });
        }
        cleanItem.quantity = item.quantity;
      }
      const unitAmt = item.unitAmount ?? item.unit_amount;
      if (unitAmt !== undefined) {
        if (!Number.isInteger(unitAmt) || unitAmt < 0) {
          throw new LinkWalletError("line item unit_amount must be a non-negative integer.", { code: "invalid_line_items" });
        }
        cleanItem.unit_amount = unitAmt;
      }
      if (typeof item.description === "string" && item.description.trim()) cleanItem.description = cleanLine(item.description, 300);
      if (typeof item.sku === "string" && item.sku.trim()) cleanItem.sku = cleanLine(item.sku, 100);
      if (typeof item.url === "string" && item.url.trim()) cleanItem.url = cleanLine(item.url, 500);
      if (typeof item.imageUrl === "string" && item.imageUrl.trim()) cleanItem.image_url = cleanLine(item.imageUrl, 500);
      if (typeof item.image_url === "string" && item.image_url.trim()) cleanItem.image_url = cleanLine(item.image_url, 500);
      if (typeof item.productUrl === "string" && item.productUrl.trim()) cleanItem.product_url = cleanLine(item.productUrl, 500);
      if (typeof item.product_url === "string" && item.product_url.trim()) cleanItem.product_url = cleanLine(item.product_url, 500);
      lineItems.push(cleanItem);
    }
  }

  const totals = [];
  const rawTotals = input.totals;
  if (rawTotals !== undefined) {
    if (!Array.isArray(rawTotals) || rawTotals.length > 20) {
      throw new LinkWalletError("totals must be an array of up to 20 entries.", { code: "invalid_totals" });
    }
    for (const entry of rawTotals) {
      if (!isPlainObject(entry)) {
        throw new LinkWalletError("Each total entry must be an object.", { code: "invalid_totals" });
      }
      const type = String(entry.type || "").trim();
      const displayText = cleanLine(entry.displayText ?? entry.display_text, 120);
      const amt = Number(entry.amount);
      if (!VALID_TOTAL_TYPES.has(type) || !displayText || !Number.isInteger(amt)) {
        throw new LinkWalletError("Each total requires valid type, display_text, and integer amount.", { code: "invalid_totals" });
      }
      totals.push({ type, display_text: displayText, amount: amt });
    }
  }

  let idempotencyKey;
  const rawIdem = input.idempotencyKey ?? input.idempotency_key;
  if (rawIdem !== undefined && rawIdem !== null && rawIdem !== "") {
    if (typeof rawIdem !== "string" || Buffer.byteLength(rawIdem, "utf8") < 1 || Buffer.byteLength(rawIdem, "utf8") > 255) {
      throw new LinkWalletError("idempotencyKey must be 1–255 UTF-8 bytes.", { code: "invalid_idempotency_key" });
    }
    idempotencyKey = rawIdem;
  }

  const paymentDetails = cleanLine(input.paymentDetails ?? input.payment_details, 120) || undefined;

  return {
    credentialType,
    amount,
    currency,
    context,
    ...(testMode && { test: true }),
    ...(merchantName && { merchantName }),
    ...(merchantUrl && { merchantUrl }),
    ...(merchantAccountId && { merchantAccountId }),
    ...(credentialType === "shared_payment_token" && { networkId: input.networkId }),
    ...(tabId !== undefined && { tabId }),
    ...(browser && { browser }),
    ...(lineItems.length > 0 && { lineItems }),
    ...(totals.length > 0 && { totals }),
    ...(idempotencyKey && { idempotencyKey }),
    ...(paymentDetails && { paymentDetails }),
  };
}

/** Checks user-info limits and verification requirements before creating a spend request. */
export function checkSpendEligibility(userInfo, amount, currency = "usd", { allowLoopback = false } = {}) {
  if (!userInfo || typeof userInfo !== "object") return { ok: true };
  const verification = userInfo.agent_wallet_verification_requirement ?? userInfo.agent_wallet_step_up;
  if (
    verification &&
    verification.status &&
    verification.status !== "not_required" &&
    verification.status !== "complete"
  ) {
    const safeActionUrl = verification.action_url
      ? validateLinkExternalUrl(verification.action_url, LINK_EXTERNAL_HOSTS, { allowLoopback, strict: false })
      : null;
    throw new LinkWalletError(
      `Link account verification is required (${verification.status}) before creating spend requests.${safeActionUrl ? ` Open ${safeActionUrl} to complete verification.` : ""}`,
      {
        code: "verification_required",
        details: { status: verification.status, actionUrl: safeActionUrl },
      },
    );
  }
  const limits = userInfo.agent_wallet_spend_limits;
  if (limits && typeof limits === "object") {
    // Never compare amounts in different units. Link enforces converted limits.
    const comparable = bucket => {
      const code = bucket?.currency ?? limits.currency ?? userInfo.default_spend_request_currency ?? "usd";
      return typeof code === "string" && code.toLowerCase() === currency.toLowerCase() ? bucket : null;
    };
    const perTx = comparable(limits.per_transaction)?.limit;
    if (typeof perTx === "number" && amount > perTx) {
      throw new LinkWalletError(
        `Amount (${formatMinorUnits(amount, currency)}) exceeds your Link per-transaction limit (${formatMinorUnits(perTx, currency)}).`,
        { code: "per_transaction_limit_exceeded", details: { limit: perTx, amount } },
      );
    }
    const dailyRem = comparable(limits.daily)?.remaining;
    if (typeof dailyRem === "number" && amount > dailyRem) {
      throw new LinkWalletError(
        `Amount (${formatMinorUnits(amount, currency)}) exceeds your remaining daily Link spend limit (${formatMinorUnits(dailyRem, currency)}).`,
        { code: "daily_limit_exceeded", details: { remaining: dailyRem, amount } },
      );
    }
    const thirtyRem = comparable(limits.thirty_day)?.remaining;
    if (typeof thirtyRem === "number" && amount > thirtyRem) {
      throw new LinkWalletError(
        `Amount (${formatMinorUnits(amount, currency)}) exceeds your remaining 30-day Link spend limit (${formatMinorUnits(thirtyRem, currency)}).`,
        { code: "thirty_day_limit_exceeded", details: { remaining: thirtyRem, amount } },
      );
    }
  }
  return { ok: true };
}

function extractApiError(data, rawBody) {
  if (isPlainObject(data)) {
    if (typeof data.error_description === "string" && data.error_description) return data.error_description;
    if (typeof data.error === "string" && data.error) return data.error;
    if (isPlainObject(data.error)) {
      if (typeof data.error.message === "string" && data.error.message) return data.error.message;
      if (typeof data.error.code === "string" && data.error.code) return data.error.code;
    }
    if (typeof data.message === "string" && data.message) return data.message;
  }
  return cleanLine(rawBody, 300) || "unknown error";
}

function extractOAuthErrorCode(data) {
  if (!isPlainObject(data)) return undefined;
  if (typeof data.error === "string") return data.error;
  if (isPlainObject(data.error) && typeof data.error.code === "string") return data.error.code;
  return undefined;
}

function normalizeUserInfo(raw, { allowLoopback = false } = {}) {
  if (!isPlainObject(raw)) return null;
  const verification = raw.agent_wallet_verification_requirement ?? raw.agent_wallet_step_up ?? null;
  const safeVerificationUrl = verification?.action_url
    ? validateLinkExternalUrl(verification.action_url, LINK_EXTERNAL_HOSTS, { allowLoopback, strict: false })
    : null;
  return {
    ...(raw.id ? { id: String(raw.id) } : {}),
    email: typeof raw.email === "string" ? raw.email : null,
    name: typeof raw.name === "string" ? raw.name : null,
    defaultSpendRequestCurrency: typeof raw.default_spend_request_currency === "string"
      ? raw.default_spend_request_currency.toLowerCase()
      : "usd",
    ...(raw.agent_wallet_spend_limits ? { spendLimits: raw.agent_wallet_spend_limits } : {}),
    ...(verification ? { verificationRequirement: { status: verification.status, actionUrl: safeVerificationUrl } } : {}),
  };
}

const SAFE_SPEND_REQUEST_DIAGNOSTIC_KEYS = [
  "id",
  "status",
  "amount",
  "currency",
  "credential_type",
  "merchant_name",
  "merchant_url",
  "merchant_account_id",
  "test",
  "livemode",
  "expires_at",
  "created_at",
  "updated_at",
];

function safeSpendRequestIdForLog(req) {
  if (!isPlainObject(req) || typeof req.id !== "string") return "unknown";
  const trimmed = req.id.trim();
  return /^(?:lsrq|sr|si)_[A-Za-z0-9_-]{1,80}$/.test(trimmed) ? trimmed : "redacted";
}

function formatTermsMismatchLog(check, req, expected, { duplicate = false } = {}) {
  const safeId = safeSpendRequestIdForLog(req);
  const presentFields = isPlainObject(req)
    ? SAFE_SPEND_REQUEST_DIAGNOSTIC_KEYS.filter((k) => req[k] !== undefined)
    : [];
  const expectedType = typeof expected?.credentialType === "string" && VALID_CREDENTIAL_TYPES.has(expected.credentialType)
    ? expected.credentialType
    : "unknown";
  return (
    `[link-wallet] spend_request_terms_mismatch: ` +
    `field=${check.field} reason=${check.reason} duplicate=${duplicate} ` +
    `spendRequestId=${safeId} expectedCredentialType=${expectedType} ` +
    `expectedTest=${expected?.test === true} presentFields=${presentFields.join(",") || "none"}`
  );
}

export function checkSpendRequestTerms(req, expected, { requireExplicitTestMode = false } = {}) {
  if (!isPlainObject(req)) return { ok: false, field: "response", reason: "not_an_object" };
  if (typeof req.id !== "string" || !req.id.trim()) return { ok: false, field: "id", reason: "missing" };
  if (
    req.amount === null ||
    req.amount === undefined ||
    req.amount === "" ||
    !Number.isInteger(Number(req.amount)) ||
    Number(req.amount) !== Number(expected.amount)
  ) {
    const missing = req.amount === null || req.amount === undefined || req.amount === "";
    return { ok: false, field: "amount", reason: missing ? "missing" : "mismatch" };
  }
  if (
    typeof req.currency !== "string" ||
    !req.currency.trim() ||
    req.currency.trim().toLowerCase() !== String(expected.currency || "").trim().toLowerCase()
  ) {
    const missing = typeof req.currency !== "string" || !req.currency.trim();
    return { ok: false, field: "currency", reason: missing ? "missing" : "mismatch" };
  }
  const expectedType = typeof expected.credentialType === "string" ? expected.credentialType.trim() : "";
  const reqType = typeof req.credential_type === "string" ? req.credential_type.trim() : "";
  if (!expectedType || reqType !== expectedType) {
    return { ok: false, field: "credential_type", reason: reqType ? "mismatch" : "missing" };
  }
  if (expectedType === "card") {
    if (typeof req.merchant_url !== "string" || !req.merchant_url.trim() || !expected.merchantUrl) {
      return { ok: false, field: "merchant_url", reason: "missing" };
    }
    try {
      const a = new URL(req.merchant_url);
      const b = new URL(expected.merchantUrl);
      if (a.username || a.password || a.origin !== b.origin) return { ok: false, field: "merchant_url", reason: "origin_mismatch" };
    } catch {
      return { ok: false, field: "merchant_url", reason: "invalid_url" };
    }
  } else if (expectedType === "shared_payment_token") {
    if (req.buffer_amount != null && req.buffer_amount !== 0) return { ok: false, field: "buffer_amount", reason: "mismatch" };
    if (!expected.networkId || req.network_id !== expected.networkId || req.recurring != null) {
      return { ok: false, field: "network_id", reason: "mismatch" };
    }
  } else if (expectedType === "link_pay_token") {
    if (
      typeof req.merchant_account_id !== "string" ||
      !req.merchant_account_id.trim() ||
      !expected.merchantAccountId ||
      req.merchant_account_id.trim() !== String(expected.merchantAccountId).trim()
    ) {
      const missing = typeof req.merchant_account_id !== "string" || !req.merchant_account_id.trim();
      return { ok: false, field: "merchant_account_id", reason: missing ? "missing" : "mismatch" };
    }
  } else {
    return { ok: false, field: "credential_type", reason: "unsupported" };
  }
  // Link's SpendRequest response schema omits both `test` and `livemode` (`test` is a create-only
  // request field). Enforce any returned flag strictly so a live-mode response never passes as test
  // (or vice versa), and require explicit confirmation when adopting a pre-existing duplicate.
  const expectedTest = expected.test === true;
  if (req.test !== undefined && req.test !== null && typeof req.test !== "boolean") {
    return { ok: false, field: "test_mode", reason: "invalid_test_flag_type" };
  }
  if (req.livemode !== undefined && req.livemode !== null && typeof req.livemode !== "boolean") {
    return { ok: false, field: "test_mode", reason: "invalid_livemode_flag_type" };
  }
  const hasTest = typeof req.test === "boolean";
  const hasLivemode = typeof req.livemode === "boolean";
  if (hasTest && req.test !== expectedTest) {
    return { ok: false, field: "test_mode", reason: "test_flag_mismatch" };
  }
  if (hasLivemode && req.livemode === expectedTest) {
    return { ok: false, field: "test_mode", reason: "livemode_flag_mismatch" };
  }
  const providerModeConfirmed = hasTest || hasLivemode;
  if (expectedTest && requireExplicitTestMode && !providerModeConfirmed) {
    return { ok: false, field: "test_mode", reason: "unconfirmed_duplicate_test_mode" };
  }
  return { ok: true, providerModeConfirmed };
}

const SAFE_CREDENTIAL_RETRIEVE_CODES = new Set([
  "invalid_token",
  "expired_token",
  "access_denied",
  "insufficient_scope",
  "rate_limit_exceeded",
  "not_found",
  "invalid_request",
]);

function safeCredentialRetrieveError(status, data) {
  const oauthCode = extractOAuthErrorCode(data);
  const code = oauthCode && SAFE_CREDENTIAL_RETRIEVE_CODES.has(oauthCode)
    ? oauthCode
    : status === 401
      ? "unauthorized"
      : status === 403
        ? "forbidden"
        : status === 429
          ? "rate_limited"
          : status >= 500
            ? "upstream_unavailable"
            : "retrieve_spend_request_failed";
  const message = status === 401
    ? "Link session expired. Reconnect Link in Settings › Credential Vault."
    : status === 403
      ? "Link denied access to retrieve this payment credential."
      : status === 429
        ? "Link rate limited the credential retrieval request. Try again shortly."
        : status >= 500
          ? "Link is temporarily unavailable while retrieving the payment credential."
          : "Link could not retrieve the approved payment credential.";
  return new LinkWalletError(message, { code, status });
}

export class LinkWallet {
  /**
   * @param opts.dir          Data directory for link-wallet.json (public metadata only) and payments-audit.jsonl
   * @param opts.vault        Vault instance (desktop/vault.mjs) where access + refresh tokens are sealed
   * @param opts.fetch        Optional fetch implementation (for tests)
   * @param opts.authBaseUrl  Defaults to process.env.LINK_AUTH_BASE_URL or https://login.link.com
   * @param opts.apiBaseUrl   Defaults to process.env.LINK_API_BASE_URL or https://api.link.com
   * @param opts.clientId     Public OAuth device-flow client ID (never a client_secret)
   * @param opts.clientName   Connection label client name ("Botkins")
   * @param opts.now          Clock function (defaults to Date.now)
   * @param opts.onChange     Callback when public connection state changes
   * @param opts.log          Optional diagnostic logger (defaults to console.warn; never receives secrets)
   * @param opts.onConnect    Callback when OAuth sign-in succeeds and tokens are stored
   * @param opts.onDisconnect Callback when tokens are wiped / Link disconnects
   * @param opts.getToolPolicy Optional callback returning the host's payments tool policy summary
   */
  constructor({
    dir,
    vault,
    fetch: fetchImpl = globalThis.fetch,
    authBaseUrl,
    apiBaseUrl,
    clientId,
    clientName = "Botkins",
    now = Date.now,
    onChange = () => {},
    log = (line) => console.warn(line),
    onConnect = () => {},
    onDisconnect = () => {},
    getToolPolicy = null,
  } = {}) {
    if (!dir) throw new Error("LinkWallet requires dir.");
    if (!vault) throw new Error("LinkWallet requires vault.");
    this.dir = dir;
    this.vault = vault;
    this.fetchImpl = fetchImpl;
    this.authBaseUrl = normalizeBaseUrl(authBaseUrl ?? process.env.LINK_AUTH_BASE_URL, DEFAULT_AUTH_BASE_URL);
    this.apiBaseUrl = normalizeBaseUrl(apiBaseUrl ?? process.env.LINK_API_BASE_URL, DEFAULT_API_BASE_URL);
    this.clientId = (typeof clientId === "string" && clientId.trim())
      || (typeof process.env.BOTKINS_LINK_CLIENT_ID === "string" && process.env.BOTKINS_LINK_CLIENT_ID.trim())
      || DEFAULT_LINK_CLIENT_ID;
    this.clientName = cleanLine(clientName, 60) || "Botkins";
    this.now = now;
    this.onChange = onChange;
    this.log = typeof log === "function" ? log : () => {};
    this.onConnect = onConnect;
    this.onDisconnect = onDisconnect;
    this.getToolPolicy = getToolPolicy;

    this.stateFile = join(dir, STATE_FILE);
    this.auditFile = join(dir, AUDIT_FILE);
    this.meta = this.#loadMeta();
    this.#refreshPromise = null;
    this.#pendingConnect = null;
  }

  #refreshPromise;
  #pendingConnect;
  #pollWaits = new Map();
  #cancelListeners = new Set();

  // Called by an optional host callback/deep link. Ignore callback contents:
  // the next authenticated GET is the only authority for approval.
  notifySpendRequestChanged(id) {
    const waits = this.#pollWaits.get(id);
    if (!waits?.size) return false;
    for (const wake of waits) wake();
    return true;
  }

  #waitForChange(id, ms, signal) {
    return new Promise((resolve) => {
      const waits = this.#pollWaits.get(id) ?? new Set();
      const wake = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", wake);
        waits.delete(wake);
        if (!waits.size) this.#pollWaits.delete(id);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.#pollWaits.set(id, waits.add(wake));
      signal?.addEventListener("abort", wake, { once: true });
      if (signal?.aborted) wake();
    });
  }

  // Local cancellation takes effect before the first network await, including
  // requests from Settings and the terminal, even when remote cancellation fails.
  onSpendCancellation(listener) {
    this.#cancelListeners.add(listener);
    return () => this.#cancelListeners.delete(listener);
  }

  allowsLoopbackExternalUrls() {
    return isLoopbackBaseUrl(this.authBaseUrl) || isLoopbackBaseUrl(this.apiBaseUrl);
  }

  #assertVaultUnlocked(message = "Unlock or reset the Botkins credential vault first.") {
    if (this.vault.locked) {
      throw new LinkWalletError(message, { code: "vault_locked" });
    }
  }

  #loadMeta() {
    try {
      if (!existsSync(this.stateFile)) return {};
      const parsed = JSON.parse(readFileSync(this.stateFile, "utf8"));
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  #saveMeta() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const safe = {
      connected: Boolean(this.meta.connected),
      ...(this.meta.tokenRef && { tokenRef: this.meta.tokenRef }),
      ...(this.meta.email && { email: this.meta.email }),
      ...(this.meta.name && { name: this.meta.name }),
      ...(this.meta.scope && { scope: this.meta.scope }),
      ...(this.meta.connectedAt && { connectedAt: this.meta.connectedAt }),
      ...(this.meta.defaultSpendRequestCurrency && { defaultSpendRequestCurrency: this.meta.defaultSpendRequestCurrency }),
      ...(this.meta.spendLimits && { spendLimits: this.meta.spendLimits }),
      ...(this.meta.verificationRequirement && { verificationRequirement: this.meta.verificationRequirement }),
      ...(this.meta.lastCheckedAt && { lastCheckedAt: this.meta.lastCheckedAt }),
    };
    writeFileSync(this.stateFile + ".tmp", JSON.stringify(safe, null, 2), { mode: 0o600 });
    renameSync(this.stateFile + ".tmp", this.stateFile);
    this.onChange();
  }

  #readTokens() {
    const ref = this.meta.tokenRef || this.vault.ref(TOKEN_VAULT_ID);
    const raw = this.vault.get(ref);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.access_token !== "string" || !parsed.access_token) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  #writeTokens(tokens) {
    const payload = JSON.stringify({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token ?? null,
      token_type: tokens.token_type || "Bearer",
      expires_at: tokens.expires_at ?? (tokens.expires_in ? this.now() + Number(tokens.expires_in) * 1000 : null),
      scope: tokens.scope || DEFAULT_LINK_SCOPE,
    });
    const ref = this.vault.put(
      payload,
      { label: "Link Wallet OAuth", kind: "oauth", owner: VAULT_OWNER },
      TOKEN_VAULT_ID,
    );
    this.meta.tokenRef = ref;
    this.meta.connected = true;
    this.meta.scope = tokens.scope || this.meta.scope || DEFAULT_LINK_SCOPE;
    if (!this.meta.connectedAt) this.meta.connectedAt = this.now();
    this.#saveMeta();
  }

  #clearTokens() {
    const ref = this.meta.tokenRef || this.vault.ref(TOKEN_VAULT_ID);
    try {
      this.vault.remove(ref);
    } catch {}
    this.vault.prune(VAULT_OWNER, new Set());
    this.meta = {};
    this.#saveMeta();
    try {
      this.onDisconnect?.();
    } catch {}
  }

  isConnected() {
    if (this.vault.locked) return false;
    return Boolean(this.meta.connected && this.#readTokens());
  }

  /**
   * Public status object safe for renderer, phone, relay, and CLI.
   * NEVER contains access_token, refresh_token, or device_code.
   */
  publicStatus() {
    const pending = this.#pendingConnect;
    const activePending = pending && pending.expiresAt > this.now()
      ? {
          id: pending.id,
          userCode: pending.userCode,
          verificationUrl: pending.verificationUrl,
          verificationUrlComplete: pending.verificationUrlComplete,
          expiresAt: pending.expiresAt,
          intervalSec: pending.intervalSec,
          status: pending.status,
          ...(pending.error && { error: pending.error }),
        }
      : null;
    let toolPolicy = null;
    if (typeof this.getToolPolicy === "function") {
      try {
        toolPolicy = this.getToolPolicy();
      } catch {}
    }

    if (this.vault.locked) {
      return {
        connected: false,
        vaultLocked: true,
        pending: activePending,
        ...(toolPolicy && { toolPolicy }),
      };
    }

    const hasTokens = Boolean(this.meta.connected && this.#readTokens());
    return {
      connected: hasTokens,
      ...(hasTokens && {
        email: this.meta.email ?? null,
        name: this.meta.name ?? null,
        scope: this.meta.scope ?? DEFAULT_LINK_SCOPE,
        connectedAt: this.meta.connectedAt ?? null,
        defaultCurrency: this.meta.defaultSpendRequestCurrency ?? "usd",
        spendLimits: this.meta.spendLimits ?? null,
        verificationRequirement: this.meta.verificationRequirement ?? null,
        lastCheckedAt: this.meta.lastCheckedAt ?? null,
      }),
      pending: activePending,
      ...(toolPolicy && { toolPolicy }),
    };
  }

  /**
   * Refreshes public user info (email, spend limits, verification status) from Link.
   */
  async status({ refresh = false } = {}) {
    if (refresh && this.isConnected()) {
      try {
        await this.getUserInfo();
      } catch (err) {
        return {
          ...this.publicStatus(),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return this.publicStatus();
  }

  async #postAuthForm(path, params) {
    const url = `${this.authBaseUrl}${path}`;
    const body = params instanceof URLSearchParams ? params.toString() : new URLSearchParams(params).toString();
    let response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
    } catch (cause) {
      throw new LinkWalletError(`Could not reach Link auth server at ${this.authBaseUrl}.`, {
        code: "network_error",
        cause,
      });
    }
    const rawBody = await response.text();
    let data = null;
    try {
      data = JSON.parse(rawBody);
    } catch {}
    return { status: response.status, data, rawBody };
  }

  /**
   * Starts OAuth 2.0 device-flow sign-in (POST {authBaseUrl}/device/code).
   * Returns only the public verification URL and user_code (never device_code).
   */
  async startConnect({ scope = DEFAULT_LINK_SCOPE } = {}) {
    if (this.vault.locked) {
      throw new LinkWalletError("Unlock or reset the Botkins credential vault before connecting Link.", {
        code: "vault_locked",
      });
    }
    const connectionLabel = `${this.clientName} on ${hostname()}`;
    const params = new URLSearchParams({
      client_id: this.clientId,
      scope: scope || DEFAULT_LINK_SCOPE,
      connection_label: connectionLabel,
      client_hint: this.clientName,
    });
    const { status, data, rawBody } = await this.#postAuthForm("/device/code", params);
    if (status < 200 || status >= 300 || !isPlainObject(data) || typeof data.device_code !== "string") {
      throw new LinkWalletError(
        `Could not start Link sign-in (${status}): ${extractApiError(data, rawBody)}`,
        { code: extractOAuthErrorCode(data) || "device_auth_start_failed", status },
      );
    }
    const expiresIn = Math.max(60, Number(data.expires_in) || 600);
    const intervalSec = Math.max(1, Number(data.interval) || 5);
    const allowLoopback = isLoopbackBaseUrl(this.authBaseUrl);
    const verificationUrl = validateLinkExternalUrl(
      data.verification_uri || data.verification_url || "",
      LINK_VERIFICATION_HOSTS,
      { allowLoopback, strict: true },
    );
    const rawComplete = data.verification_uri_complete || data.verification_url_complete || "";
    const verificationUrlComplete = rawComplete
      ? validateLinkExternalUrl(rawComplete, LINK_VERIFICATION_HOSTS, { allowLoopback, strict: true })
      : verificationUrl;
    const pending = {
      id: randomUUID(),
      deviceCode: data.device_code,
      userCode: String(data.user_code || ""),
      verificationUrl,
      verificationUrlComplete,
      expiresAt: this.now() + expiresIn * 1000,
      intervalSec,
      status: "pending",
      error: null,
    };
    this.#pendingConnect = pending;
    this.onChange();
    return {
      id: pending.id,
      userCode: pending.userCode,
      verificationUrl: pending.verificationUrl,
      verificationUrlComplete: pending.verificationUrlComplete,
      expiresAt: pending.expiresAt,
      intervalSec: pending.intervalSec,
      status: pending.status,
    };
  }

  /**
   * Polls the active device-flow sign-in once.
   * Returns { status: "pending" | "connected" | "expired" | "denied" | "error", wallet?, error? }.
   */
  async pollConnect(id) {
    this.#assertVaultUnlocked("Unlock or reset the Botkins credential vault before finishing Link sign-in.");
    const pending = this.#pendingConnect;
    if (!pending || (id && pending.id !== id)) {
      if (this.isConnected()) return { status: "connected", wallet: this.publicStatus() };
      return { status: "idle", wallet: this.publicStatus() };
    }
    if (this.now() >= pending.expiresAt) {
      pending.status = "expired";
      pending.error = "Device code expired. Start Link sign-in again.";
      this.#pendingConnect = null;
      this.onChange();
      return { status: "expired", error: pending.error, wallet: this.publicStatus() };
    }

    const { status, data, rawBody } = await this.#postAuthForm("/device/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: pending.deviceCode,
      client_id: this.clientId,
    });

    if (status >= 200 && status < 300 && isPlainObject(data) && typeof data.access_token === "string") {
      this.#pendingConnect = null;
      this.#writeTokens(data);
      try {
        this.onConnect?.();
      } catch {}
      try {
        await this.getUserInfo();
      } catch {}
      return { status: "connected", wallet: this.publicStatus() };
    }

    if (status === 400) {
      const errCode = extractOAuthErrorCode(data);
      if (errCode === "authorization_pending") {
        return { status: "pending", intervalSec: pending.intervalSec, wallet: this.publicStatus() };
      }
      if (errCode === "slow_down") {
        pending.intervalSec = Math.min(30, pending.intervalSec + 5);
        return { status: "pending", intervalSec: pending.intervalSec, wallet: this.publicStatus() };
      }
      if (errCode === "expired_token") {
        this.#pendingConnect = null;
        this.onChange();
        return { status: "expired", error: "Device code expired. Start Link sign-in again.", wallet: this.publicStatus() };
      }
      if (errCode === "access_denied" || errCode === "authorization_failed") {
        this.#pendingConnect = null;
        this.onChange();
        return { status: "denied", error: "Link authorization was declined.", wallet: this.publicStatus() };
      }
    }

    const message = `Link sign-in poll failed (${status}): ${extractApiError(data, rawBody)}`;
    pending.status = "error";
    pending.error = message;
    this.#pendingConnect = null;
    this.onChange();
    return { status: "error", error: message, wallet: this.publicStatus() };
  }

  cancelConnect() {
    if (!this.#pendingConnect) return { cancelled: false };
    this.#pendingConnect = null;
    this.onChange();
    return { cancelled: true };
  }

  /**
   * Revokes refresh/access tokens at Link and wipes sealed tokens + metadata from vault.
   */
  async disconnect() {
    for (const listener of this.#cancelListeners) listener(null);
    this.#assertVaultUnlocked("Unlock or reset the Botkins credential vault before disconnecting Link.");
    this.#pendingConnect = null;
    const tokens = this.#readTokens();
    const toRevoke = tokens?.refresh_token || tokens?.access_token;
    let revoked = false;
    if (toRevoke) {
      try {
        const { status } = await this.#postAuthForm("/device/revoke", {
          client_id: this.clientId,
          token: toRevoke,
        });
        revoked = status >= 200 && status < 300;
      } catch {
        // Best-effort remote revoke; always wipe local tokens.
      }
    }
    this.#clearTokens();
    let toolPolicy = null;
    if (typeof this.getToolPolicy === "function") {
      try {
        toolPolicy = this.getToolPolicy();
      } catch {}
    }
    return { disconnected: true, revoked, ...(toolPolicy && { toolPolicy }) };
  }

  /**
   * Returns a valid access token, refreshing & atomically rotating the refresh token before expiry.
   * Coalesces concurrent refreshes (including concurrent 401 retries) so rotating refresh tokens are
   * never spent twice.
   */
  async getAccessToken({ forceRefresh = false, forceRefreshIfToken } = {}) {
    this.#assertVaultUnlocked("Unlock or reset the Botkins credential vault before accessing Link.");
    if (this.#refreshPromise && (forceRefresh || forceRefreshIfToken)) {
      return this.#refreshPromise;
    }
    const tokens = this.#readTokens();
    if (!tokens) {
      throw new LinkWalletError("Link wallet is not connected. Connect Link in Settings › Credential Vault or run `botkins payments connect`.", {
        code: "not_connected",
      });
    }
    const expired = tokens.expires_at != null && this.now() >= tokens.expires_at - EXPIRY_BUFFER_MS;
    if (forceRefreshIfToken && tokens.access_token !== forceRefreshIfToken && !expired) {
      // Another concurrent caller already refreshed and rotated past the stale 401 token.
      return tokens.access_token;
    }
    if (!forceRefresh && !expired) {
      return tokens.access_token;
    }
    if (!tokens.refresh_token) {
      throw new LinkWalletError("Link session expired and has no refresh token. Reconnect Link in Settings › Credential Vault.", {
        code: "session_expired",
      });
    }
    if (!this.#refreshPromise) {
      this.#refreshPromise = this.#doRefresh(tokens.refresh_token).finally(() => {
        this.#refreshPromise = null;
      });
    }
    return this.#refreshPromise;
  }

  async #doRefresh(refreshToken) {
    this.#assertVaultUnlocked("Unlock or reset the Botkins credential vault before refreshing Link.");
    const { status, data, rawBody } = await this.#postAuthForm("/device/token", {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: this.clientId,
    });
    if (status < 200 || status >= 300 || !isPlainObject(data) || typeof data.access_token !== "string") {
      const errCode = extractOAuthErrorCode(data);
      if (errCode === "invalid_grant") {
        this.#clearTokens();
        throw new LinkWalletError("Link authorization was revoked or expired. Reconnect Link in Settings › Credential Vault.", {
          code: "invalid_grant",
          status,
        });
      }
      throw new LinkWalletError(`Could not refresh Link session (${status}): ${extractApiError(data, rawBody)}`, {
        code: errCode || "refresh_failed",
        status,
      });
    }
    // Atomically persist rotated refresh_token (keep old only if server omitted a replacement).
    this.#writeTokens({
      ...data,
      refresh_token: data.refresh_token || refreshToken,
    });
    return data.access_token;
  }

  async #apiFetch(method, path, { body, query, signal } = {}) {
    const url = new URL(`${this.apiBaseUrl}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }
    const exec = async (token) => {
      const headers = { Authorization: `Bearer ${token}` };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      let response;
      try {
        response = await this.fetchImpl(url.toString(), {
          method,
          headers,
          ...(body !== undefined && { body: JSON.stringify(body) }),
          ...(signal && { signal }),
        });
      } catch (cause) {
        throw new LinkWalletError(`Link API request failed (${method} ${path}).`, {
          code: "network_error",
          cause,
        });
      }
      const rawBody = await response.text();
      let data = null;
      try {
        data = JSON.parse(rawBody);
      } catch {}
      return { status: response.status, data, rawBody };
    };

    let token = await this.getAccessToken();
    let res = await exec(token);
    if (res.status === 401) {
      token = await this.getAccessToken({ forceRefresh: true, forceRefreshIfToken: token });
      res = await exec(token);
    }
    return res;
  }

  async getUserInfo({ signal } = {}) {
    const { status, data, rawBody } = await this.#apiFetch("GET", "/userinfo", { signal });
    if (status < 200 || status >= 300 || !isPlainObject(data)) {
      throw new LinkWalletError(`Failed to retrieve Link user info (${status}): ${extractApiError(data, rawBody)}`, {
        code: extractOAuthErrorCode(data) || "userinfo_failed",
        status,
      });
    }
    const normalized = normalizeUserInfo(data, { allowLoopback: this.allowsLoopbackExternalUrls() });
    this.meta.email = normalized.email;
    this.meta.name = normalized.name;
    this.meta.defaultSpendRequestCurrency = normalized.defaultSpendRequestCurrency;
    this.meta.spendLimits = normalized.spendLimits ?? null;
    this.meta.verificationRequirement = normalized.verificationRequirement ?? null;
    this.meta.lastCheckedAt = this.now();
    this.#saveMeta();
    return data;
  }

  // An acknowledgement may contain only an ID. Resolve it without requesting
  // credentials. The read must stand on its own and cannot repair a conflict.
  async #resolveSpendAcknowledgement(ack, input, signal, duplicate = false) {
    const merchant = input.credentialType === "card" ? "merchant_url" : input.credentialType === "shared_payment_token" ? "network_id" : "merchant_account_id";
    if (!["status", "amount", "currency", "credential_type", merchant].some((key) => ack[key] === undefined) ||
        typeof ack.id !== "string" || !ack.id.trim()) return ack;
    const full = await this.retrieveSpendRequest(ack.id, { signal }).catch(() => null);
    if (!full || full.id !== ack.id || !LINK_STATUSES.includes(full.status) ||
        !checkSpendRequestTerms(full, input, { requireExplicitTestMode: duplicate }).ok ||
        !checkSpendRequestTerms({ ...full, ...ack }, input).ok) return null;
    for (const key of ["merchant_name", "line_items", "totals", "delivery", "expires_at"]) {
      if (ack[key] != null && full[key] != null && JSON.stringify(ack[key]) !== JSON.stringify(full[key])) return null;
    }
    return { ...ack, ...full };
  }

  /**
   * Creates a spend request after pre-flight validation and user-info spend-limit/verification checks.
   */
  async createSpendRequest(rawInput, { signal } = {}) {
    const input = validateSpendRequestInput(rawInput);
    const userInfo = await this.getUserInfo({ signal });
    checkSpendEligibility(userInfo, input.amount, input.currency, { allowLoopback: this.allowsLoopbackExternalUrls() });

    const idempotencyKey = input.idempotencyKey || `botkins_${randomUUID()}`;
    const body = {
      credential_type: input.credentialType,
      amount: input.amount,
      currency: input.currency,
      context: input.context,
      idempotency_key: idempotencyKey,
      ...(input.test === true && { test: true }),
      ...(input.credentialType === "card"
        ? { merchant_name: input.merchantName, merchant_url: input.merchantUrl }
        : input.credentialType === "shared_payment_token" ? { network_id: input.networkId } : { merchant_account_id: input.merchantAccountId }),
      ...(input.lineItems && { line_items: input.lineItems }),
      ...(input.totals && { totals: input.totals }),
      ...(input.paymentDetails && { payment_details: input.paymentDetails }),
    };

    const { status, data, rawBody } = await this.#apiFetch("POST", "/spend_requests", { body, signal });
    if (status < 200 || status >= 300 || !isPlainObject(data)) {
      const dup = data?.error?.duplicate_spend_request;
      if (isPlainObject(dup) && typeof dup.id === "string" && dup.id.trim()) {
        const candidate = await this.#resolveSpendAcknowledgement(dup, input, signal, true);
        const dupCheck = checkSpendRequestTerms(candidate, input, { requireExplicitTestMode: true });
        if (!dupCheck.ok) {
          this.log(formatTermsMismatchLog(dupCheck, candidate, input, { duplicate: true }));
          throw new LinkWalletError(
            "An existing spend request with this ID has conflicting or unverified payment terms.",
            {
              code: "duplicate_spend_request_conflict",
              status: 409,
              details: { field: dupCheck.field, reason: dupCheck.reason },
            },
          );
        }
        return {
          request: candidate,
          fundingSource: maskedFundingSource(userInfo, candidate, input.paymentDetails),
          idempotencyKey,
          duplicate: true,
          providerModeConfirmed: dupCheck.providerModeConfirmed,
        };
      }
      throw new LinkWalletError(`Failed to create spend request (${status}): ${extractApiError(data, rawBody)}`, {
        code: extractOAuthErrorCode(data) || "create_spend_request_failed",
        status,
        details: redactPaymentSecrets(data),
      });
    }
    const request = await this.#resolveSpendAcknowledgement(data, input, signal);
    const termsCheck = checkSpendRequestTerms(request, input, { requireExplicitTestMode: false });
    if (!termsCheck.ok) {
      this.log(formatTermsMismatchLog(termsCheck, data, input, { duplicate: false }));
      throw new LinkWalletError(
        "Link returned a spend request whose terms do not match the requested payment.",
        {
          code: "spend_request_terms_mismatch",
          status: 409,
          details: { field: termsCheck.field, reason: termsCheck.reason },
        },
      );
    }
    return {
      request,
      fundingSource: maskedFundingSource(userInfo, request, input.paymentDetails),
      idempotencyKey,
      duplicate: false,
      providerModeConfirmed: termsCheck.providerModeConfirmed,
    };
  }

  async requestApproval(id, { signal } = {}) {
    const cleanId = cleanLine(id, 120);
    if (!cleanId) throw new LinkWalletError("Spend request ID is required.", { code: "invalid_id" });
    const { status, data, rawBody } = await this.#apiFetch(
      "POST",
      `/spend_requests/${encodeURIComponent(cleanId)}/request_approval`,
      { signal },
    );
    if (status < 200 || status >= 300 || !isPlainObject(data)) {
      throw new LinkWalletError(`Failed to request approval (${status}): ${extractApiError(data, rawBody)}`, {
        code: extractOAuthErrorCode(data) || "request_approval_failed",
        status,
      });
    }
    const rawApprovalUrl = data.approval_url || data.approval_link || "";
    const approvalUrl = validateLinkExternalUrl(rawApprovalUrl, LINK_APPROVAL_HOSTS, {
      allowLoopback: this.allowsLoopbackExternalUrls(),
      strict: true,
    });
    return {
      id: String(data.id || cleanId),
      approvalUrl,
    };
  }

  async retrieveSpendRequest(id, { include = [], signal } = {}) {
    const cleanId = cleanLine(id, 120);
    if (!cleanId) throw new LinkWalletError("Spend request ID is required.", { code: "invalid_id" });
    const includeList = Array.isArray(include) ? include : [];
    const requestsCredential = includeList.some(x => VALID_CREDENTIAL_TYPES.has(x));
    const query = includeList.length ? { include: includeList.join(",") } : undefined;
    let status;
    let data;
    let rawBody;
    try {
      ({ status, data, rawBody } = await this.#apiFetch(
        "GET",
        `/spend_requests/${encodeURIComponent(cleanId)}`,
        { query, signal },
      ));
    } catch (err) {
      if (requestsCredential) {
        if (err instanceof LinkWalletError && err.code === "not_connected") {
          throw new LinkWalletError("Link wallet is not connected.", { code: "not_connected" });
        }
        if (err instanceof LinkWalletError && err.code === "vault_locked") {
          throw new LinkWalletError("Vault is locked. Unlock Botkins to retrieve the approved payment credential.", {
            code: "vault_locked",
          });
        }
        if (
          err instanceof LinkWalletError &&
          (err.code === "token_refresh_failed" || err.code === "refresh_failed" || err.code === "invalid_grant")
        ) {
          throw new LinkWalletError("Link wallet session could not be refreshed. Reconnect Link in Settings.", {
            code: err.code === "invalid_grant" ? "invalid_grant" : "token_refresh_failed",
          });
        }
        throw new LinkWalletError("Link could not retrieve the approved payment credential.", {
          code: "retrieve_spend_request_failed",
        });
      }
      throw err;
    }
    if (status === 404) return null;
    if (status < 200 || status >= 300 || !isPlainObject(data)) {
      if (requestsCredential) {
        throw safeCredentialRetrieveError(status, data);
      }
      throw new LinkWalletError(`Failed to retrieve spend request (${status}): ${extractApiError(data, rawBody)}`, {
        code: extractOAuthErrorCode(data) || "retrieve_spend_request_failed",
        status,
      });
    }
    return data;
  }

  async updateSpendRequest(id, patch = {}, { signal } = {}) {
    const cleanId = cleanLine(id, 120);
    if (!cleanId) throw new LinkWalletError("Spend request ID is required.", { code: "invalid_id" });
    const body = {};
    const currency = (patch.currency || "usd").toLowerCase();
    if (patch.amount !== undefined) {
      const amount = Number(patch.amount);
      if (!Number.isInteger(amount) || amount <= 0) {
        throw new LinkWalletError("Updated amount must be a positive integer.", { code: "invalid_amount" });
      }
      if (currency === "usd" && amount > MAX_USD_SPEND_CENTS) {
        throw new LinkWalletError(`Amount exceeds maximum of ${MAX_USD_SPEND_CENTS} cents USD.`, { code: "amount_exceeds_cap" });
      }
      const userInfo = await this.getUserInfo({ signal });
      checkSpendEligibility(userInfo, amount, currency, { allowLoopback: this.allowsLoopbackExternalUrls() });
      body.amount = amount;
    }
    if (patch.currency !== undefined) body.currency = currency;
    if (patch.merchantUrl !== undefined || patch.merchant_url !== undefined) {
      body.merchant_url = cleanLine(patch.merchantUrl ?? patch.merchant_url, 500);
    }
    if (patch.lineItems !== undefined || patch.line_items !== undefined) {
      body.line_items = patch.lineItems ?? patch.line_items;
    }
    if (patch.totals !== undefined) body.totals = patch.totals;
    if (patch.paymentDetails !== undefined || patch.payment_details !== undefined) {
      body.payment_details = cleanLine(patch.paymentDetails ?? patch.payment_details, 120);
    }

    const { status, data, rawBody } = await this.#apiFetch(
      "POST",
      `/spend_requests/${encodeURIComponent(cleanId)}`,
      { body, signal },
    );
    if (status < 200 || status >= 300 || !isPlainObject(data)) {
      throw new LinkWalletError(`Failed to update spend request (${status}): ${extractApiError(data, rawBody)}`, {
        code: extractOAuthErrorCode(data) || "update_spend_request_failed",
        status,
      });
    }
    return data;
  }

  async cancelSpendRequest(id, { signal } = {}) {
    const cleanId = cleanLine(id, 120);
    if (!cleanId) throw new LinkWalletError("Spend request ID is required.", { code: "invalid_id" });
    for (const listener of this.#cancelListeners) listener(cleanId);
    const { status, data, rawBody } = await this.#apiFetch(
      "POST",
      `/spend_requests/${encodeURIComponent(cleanId)}/cancel`,
      { signal },
    );
    if (status < 200 || status >= 300 || !isPlainObject(data)) {
      throw new LinkWalletError(`Failed to cancel spend request (${status}): ${extractApiError(data, rawBody)}`, {
        code: extractOAuthErrorCode(data) || "cancel_spend_request_failed",
        status,
      });
    }
    return data;
  }

  async listSpendRequests({ includeHistory = true, signal } = {}) {
    const query = includeHistory ? { include_history: "true" } : undefined;
    const { status, data, rawBody } = await this.#apiFetch("GET", "/spend_requests", { query, signal });
    if (status < 200 || status >= 300 || !isPlainObject(data)) {
      throw new LinkWalletError(`Failed to list spend requests (${status}): ${extractApiError(data, rawBody)}`, {
        code: extractOAuthErrorCode(data) || "list_spend_requests_failed",
        status,
      });
    }
    const list = Array.isArray(data.data) ? data.data : [];
    const allowLoopback = this.allowsLoopbackExternalUrls();
    return list.map((item) => sanitizeSpendRequestForModel(item, { allowLoopback }));
  }

  /**
   * Polls a spend request according to Link's rules:
   * - Continues polling on `created`, `pending_approval`, and `requires_action` when `resolution === "auto_resume"`.
   * - Calls `onAutoResumeAction(nextAction)` ONLY once per distinct `(action_url, expires_at)` pair.
   * - Returns `{ timedOut: true, code: "POLLING_TIMEOUT", request }` if maxAttempts/timeoutMs is reached
   *   while still pending (NOT a failure; caller should poll the same request, never duplicate).
   * - Returns `{ timedOut: false, request }` on any non-waiting status (`approved`, `denied`, `expired`,
   *   `canceled`, `submitted`, `succeeded`, `failed`, or non-auto_resume `requires_action`).
   */
  async pollSpendRequest(
    id,
    {
      intervalMs = 2000,
      maxAttempts = 0,
      timeoutMs = 0,
      signal,
      onUpdate,
      onAutoResumeAction,
      sleep = (ms) => this.#waitForChange(id, ms, signal),
    } = {},
  ) {
    const start = this.now();
    let attempts = 0;
    let lastAutoResumeKey = null;
    let latest = null;

    while (true) {
      if (signal?.aborted) {
        return { timedOut: false, aborted: true, request: latest };
      }
      attempts += 1;
      latest = await this.retrieveSpendRequest(id, { signal });
      if (signal?.aborted) return { timedOut: false, aborted: true, request: null };
      if (!latest) {
        throw new LinkWalletError(`Spend request "${id}" was not found.`, { code: "not_found", status: 404 });
      }
      if (typeof onUpdate === "function") {
        await onUpdate(latest);
      }

      if (latest.status === "requires_action") {
        const nextAction = latest.status_details?.requires_action?.next_action;
        if (nextAction?.resolution === "auto_resume") {
          const safeActionUrl = nextAction.action_url
            ? validateLinkExternalUrl(nextAction.action_url, LINK_EXTERNAL_HOSTS, {
                allowLoopback: this.allowsLoopbackExternalUrls(),
                strict: false,
              })
            : null;
          const sanitizedNextAction = { ...nextAction, action_url: safeActionUrl };
          const key = `${safeActionUrl || ""}|${nextAction.expires_at || ""}`;
          if (key !== lastAutoResumeKey) {
            lastAutoResumeKey = key;
            if (typeof onAutoResumeAction === "function") {
              await onAutoResumeAction(sanitizedNextAction, latest);
            }
          }
        }
      }

      if (!shouldContinuePolling(latest)) {
        return { timedOut: false, request: latest };
      }

      if (maxAttempts > 0 && attempts >= maxAttempts) {
        return { timedOut: true, code: "POLLING_TIMEOUT", request: latest };
      }
      if (timeoutMs > 0 && this.now() - start >= timeoutMs) {
        return { timedOut: true, code: "POLLING_TIMEOUT", request: latest };
      }

      await sleep(intervalMs);
    }
  }

  /**
   * Appends a safe audit record to <data>/payments-audit.jsonl (0600).
   * Never records PAN, CVC, Link Pay Token, OAuth tokens, or raw context secrets.
   */
  recordAudit(entry = {}) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const record = {
      id: cleanLine(entry.id, 120) || randomUUID(),
      spendRequestId: cleanLine(entry.spendRequestId || entry.requestId || entry.id, 120),
      merchant: cleanLine(entry.merchant || entry.merchantName || entry.merchantAccountId || "Unknown merchant", 140),
      ...(entry.merchantUrl && { merchantUrl: cleanLine(entry.merchantUrl, 300) }),
      amount: Number.isInteger(entry.amount) ? entry.amount : 0,
      currency: cleanLine(entry.currency || "usd", 8).toLowerCase() || "usd",
      credentialType: VALID_CREDENTIAL_TYPES.has(entry.credentialType) ? entry.credentialType : "link_pay_token",
      status: cleanLine(entry.status || "created", 40),
      ...(entry.action && { action: cleanLine(entry.action, 40) }),
      ...(entry.chatId && { chatId: cleanLine(entry.chatId, 120) }),
      ...(entry.botId && { botId: cleanLine(entry.botId, 120) }),
      ...(entry.botName && { botName: cleanLine(entry.botName, 80) }),
      ...(entry.cardLast4 && /^\d{4}$/.test(String(entry.cardLast4)) && { cardLast4: String(entry.cardLast4) }),
      ...(normalizeCardBrand(entry.cardBrand) && { cardBrand: normalizeCardBrand(entry.cardBrand) }),
      test: entry.test === true,
      ...(typeof entry.providerModeConfirmed === "boolean" && { providerModeConfirmed: entry.providerModeConfirmed }),
      ...(typeof entry.mode === "string" && ["test", "live", "unconfirmed_live", "unconfirmed_test"].includes(entry.mode) && { mode: entry.mode }),
      ...(entry.note && { note: cleanLine(redactPaymentSecrets(entry.note), 240) }),
      at: Number.isFinite(entry.at) ? entry.at : this.now(),
    };
    appendFileSync(this.auditFile, JSON.stringify(record) + "\n", { mode: 0o600 });
    return record;
  }

  /**
   * Reads recent audit entries (newest first). Never exposes credential values.
   */
  listAudit({ limit = 100 } = {}) {
    if (!existsSync(this.auditFile)) return [];
    const max = Math.min(Math.max(Number(limit) || 100, 1), MAX_AUDIT_ENTRIES);
    const lines = readFileSync(this.auditFile, "utf8").split(/\r?\n/).filter(Boolean);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === "object") out.push(redactPaymentSecrets(parsed));
      } catch {}
    }
    return out;
  }
}
