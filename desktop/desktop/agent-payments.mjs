// Link grants provider approval. Saved cards require a separate one-order Wallet decision.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from 'node:timers/promises';
import { defineTool } from "./providers/provider.mjs";
import { applyPaymentReview } from "./a2ui-host.mjs";
import { shopQuote } from './shop-wallet.mjs';
import { turnLive } from "./child-work.mjs";
import { PaymentFollowup } from "./payment-followup.mjs";
import { PurchasePlans } from "./purchase-plans.mjs";
import { offerCheckoutHandoff } from "./browser/checkout-handoff.mjs";
import { walletProfile, walletProfileSummary } from "./wallet-profile.mjs";
import {
  APPROVAL_WINDOW_MS, CARD_VALIDITY_MS, LINK_APPROVAL_HOSTS, LINK_EXTERNAL_HOSTS, LINK_STATUSES,
  LPT_VALIDITY_MS, VALID_TOTAL_TYPES, checkSpendRequestTerms, formatMinorUnits, normalizeCardBrand,
  redactPaymentSecrets, shouldContinuePolling, validateLinkExternalUrl, validateSpendRequestInput,
} from "./link-wallet.mjs";
import { checkOrderTerms, checkoutJournal, checkoutOrder, compareOrder, confirmedOrderId, linkOrderTerms, manualFillTarget } from "./link-checkout.mjs";
import { buildPaymentApprovalA2uiMessages, missingWalletField, walletReview } from "./payment-review.mjs";

export { buildPaymentApprovalA2uiMessages };

const HANDLE_TTL_MS = 35 * 60_000;
const MAX_CARD_SCRUB_TTL_MS = 24 * 60 * 60_000;
const PENDING = new Set(["created", "pending_approval", "requires_action", "approved"]);
const ACTIVE = new Set([...PENDING, "filled", "pending_otp"]);
const INSPECTION_CODES = new Set(["saved_card_only", "duplicate_fields", "invalid_fields", "multiple_submit_buttons", "ambiguous_scope",
  "no_card_fields", "no_token_target", "no_submit_button", "checkout_changed", "order_mismatch", "amount_mismatch",
  "total_unreadable", "total_mismatch", "cross_site_action", "origin_changed", "frame_origin", "frame_unavailable", "checkout_unverified", "verification_required", "3ds_required"]);

import { checkoutHelp, checkoutRecovery } from './browser/checkout-help.mjs';
function paymentOutcome(state) {
  if (!state || state.shop) return {};
  const review = state.reviewed ? 'approved' : state.status === 'created' ? 'pending' : state.status;
  // releaseUnwritten clears the journal claim, not the fact that we called the browser.
  const outcome = {
    ...(state.localCard && { review, dispatched: state.fillStage === 'browser_fill', retry: false }),
    ...(state.approval && { approval: state.approval }),
    ...(state.secretTabProtected && { secretTabProtected: true }),
  };
  if (state.status === 'uncertain') {
    return { ...outcome, failureStage: state.submitted ? 'receipt' : 'dispatch', submissionUnknown: !state.submitted, retry: false };
  }
  if (state.status === 'invalid' && state.failureReason) {
    return { ...outcome, failureStage: state.fillStage, reason: state.failureReason, retry: false };
  }
  return outcome;
}

function approvedNativePurchase(state) {
  return state.localCard || (state.browserDeviceId === "native" && state.intent === "purchase" && state.approval === "approved");
}

// Only report known failure codes. Provider, vault and page errors can contain secrets.
function approvedFailure(state, code) {
  state.fillStage ??= 'review_resume';
  state.failureReason = INSPECTION_CODES.has(code) ? code : 'checkout_unverified';
  const approval = state.localCard ? 'You approved this order in Wallet.' : 'You approved this order in Link.';
  if (state.dispatched || state.fillStage === 'dispatch_claim') {
    return `${approval} Check the merchant for an existing order. Do not retry.`;
  }
  const help = state.secretTabProtected ? 'The payment tab remains protected. Do not retry.' :
    state.fillStage === 'wallet_card' ? 'Check the selected card in Wallet.' :
    state.fillStage === 'link_credential' ? 'Check the approved payment method in Link.' :
    checkoutHelp(state.failureReason);
  return `${approval} Nothing was submitted. ${help}`;
}

function manualStep(handoff, state) {
  return JSON.stringify({ status: 'manual_step', handle: handoff.id, submitted: false, ordered: false,
    ...paymentOutcome(state), message: checkoutHelp(handoff.reason), handoff });
}

function refuseInspection(state, reason) {
  const code = INSPECTION_CODES.has(reason) ? reason : "checkout_unverified";
  state.wallet.recordAudit({ action: `refused_${code}`, status: "refused", credentialType: state.credentialType, test: state.test,
    ...(state.localCard && state.reviewed && { note: `wallet:approved:${state.fillStage}` }) });
  throw Object.assign(new Error(checkoutHelp(code)), { code });
}

function checkoutOrigin(raw) {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return null;
    if (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return url.origin;
  } catch {}
  return null;
}

export function isCardCheckoutTabAllowed(tabUrl, merchantUrl, pinnedTabOrigin = null) {
  const actual = checkoutOrigin(tabUrl);
  return Boolean(actual && actual === checkoutOrigin(pinnedTabOrigin || merchantUrl));
}

function buildPanScrubVariants(digits) {
  const variants = new Set([digits]);
  const groups = digits.match(/.{1,4}/g);
  variants.add(groups.join(" "));
  variants.add(groups.join("-"));
  if (digits.length === 15) {
    const amex = [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10)];
    variants.add(amex.join(" "));
    variants.add(amex.join("-"));
  }
  return [...variants];
}

function computeCardSecretTtlMs(validUntil, now) {
  const parsed = typeof validUntil === "string" ? Date.parse(validUntil) : NaN;
  return Number.isFinite(parsed) && parsed > now
    ? Math.max(LPT_VALIDITY_MS, Math.min(MAX_CARD_SCRUB_TTL_MS, parsed - now + 60_000)) : CARD_VALIDITY_MS;
}

export function zeroCardObject(card) {
  if (!card || typeof card !== "object") return;
  for (const field of Object.keys(card)) {
    if (field === "billing_address") zeroCardObject(card[field]);
    card[field] = typeof card[field] === "number" ? 0 : "";
    delete card[field];
  }
}

function wireCard(raw) {
  const number = typeof raw?.number === "string" ? raw.number.replace(/\D/g, "") : "";
  const expMonth = Number(raw?.exp_month);
  const expYear = Number(raw?.exp_year);
  const cvc = typeof raw?.cvc === "string" ? raw.cvc.trim() : "";
  if (number.length < 12 || number.length > 19 || !Number.isInteger(expMonth) || expMonth < 1 || expMonth > 12 ||
      !Number.isInteger(expYear) || expYear < 2000 || (cvc && !/^\d{3,4}$/.test(cvc))) {
    throw new Error("Link did not return complete virtual card credentials for this approved spend request.");
  }
  const billing = raw.billing_address;
  return {
    number, expMonth, expYear, ...(cvc && { cvc }),
    ...(typeof billing?.name === "string" && { cardholderName: billing.name.trim() }),
    ...(typeof billing?.postal_code === "string" && { postalCode: billing.postal_code.trim() }),
  };
}

function sameOrder(a, b) {
  try { compareOrder(a, b); return true; } catch { return false; }
}

// A new tab or regenerated frame ID alone does not fix a failed order check.
// Compare the freshly inspected terms and form, never the bot's description.
function unchangedWalletFailure(prior, state) {
  return state.localCard && prior.localCard && prior.reviewed && prior.status === 'invalid' && !prior.dispatched &&
    ['verify_tab', 'verify_fill', 'verify_submit', 'browser_fill'].includes(prior.fillStage) &&
    prior.journal.checkoutKey === state.journal.checkoutKey && sameOrder(prior.order, state.order) &&
    prior.walletTarget?.processor === state.walletTarget?.processor &&
    JSON.stringify(prior.requiredCardFields) === JSON.stringify(state.requiredCardFields);
}

function verifyTerms(req, state, now) {
  const check = checkSpendRequestTerms(req, state);
  if (!check.ok || req.id !== state.spendRequestId) {
    const { field = "id", reason = "mismatch" } = check;
    state.wallet.log?.(`[agent-payments] approved_spend_request_terms_mismatch: field=${field} reason=${reason}`);
    const term = reason === "livemode_flag_mismatch" ? "livemode flag" : field;
    throw new Error(`Refused payment: retrieved ${term} does not match the approved request.`);
  }
  if (!LINK_STATUSES.includes(req.status)) throw new Error("Cannot fill checkout: spend request is not approved.");
  if (!state.manual) checkOrderTerms(state.order, req);
  else if (req.merchant_name != null && req.merchant_name !== state.order.merchantName) throw new Error("Merchant does not match the approved request.");
  if (req.expires_at != null) {
    const expiry = typeof req.expires_at === "number" ? req.expires_at * 1000 : Date.parse(req.expires_at);
    if (!Number.isFinite(expiry) || expiry <= now) throw new Error("Link approval has expired.");
    state.approvalDeadline = Math.min(state.approvalDeadline, expiry);
  }
  state.providerModeConfirmed = check.providerModeConfirmed;
}

function ownerTurn(ws, chat, run, task) {
  if (!task || !run || chat.externalAgentIds?.length || chat.helper || chat.subagent || chat.channel || chat.temporary || chat.routerDraft ||
      run.panelId || run.scheduleId != null || run.taskId || run.workflowRunId || run.reaction || run.proactive ||
      run.recovery?.proactiveCheck || task.unattended || task.childId || task.author?.memberId) return false;
  try {
    const access = ws.accessForTurn(chat, task);
    const people = ws.peopleOf(chat.id);
    return Boolean(access && !access.member && !access.agent && Array.isArray(people?.invited) && !people.invited.length);
  } catch {
    return false;
  }
}

function checkTurn(ws, { chat, run, task }) {
  if (task.stopped || task.ended || ws.closing || !turnLive(ws, chat, task)) throw new Error("This turn has ended.");
  if (!ownerTurn(ws, chat, run, task)) throw new Error("Agent payments require an interactive private owner chat.");
}

function pickBrowser(browsers, selector) {
  const query = selector.trim().toLowerCase();
  const byId = browsers.find((d) => d.id === selector);
  if (byId) return byId;
  const names = (d) => [d.name, d.profile].filter(Boolean).map((v) => v.toLowerCase());
  const exact = browsers.filter((d) => names(d).includes(query));
  if (exact.length === 1) return exact[0];
  const partial = browsers.filter((d) => names(d).some((v) => v.includes(query)));
  return partial.length === 1 ? partial[0] : null;
}

const text = { type: "string" };
const tabIdSchema = { type: "integer", minimum: 1 };
const waitFields = {
  waitForApproval: { type: "boolean", description: "Wait in this turn for approval. Defaults to true for payment_request and is required for Wallet." },
  pollTimeoutSec: { type: "integer", minimum: 5, maximum: 1800 },
};
const requestFields = {
  plan: { type: "object", additionalProperties: false, description: "Only when requested: one exact saved-card purchase later. Set executeAt (ISO with time zone, within 30 days) or one enrolled principalId to trigger once. maxAmount must equal the exact total. The owner reviews and approves now in Wallet.",
    properties: { executeAt: text, expiresAt: text, principalId: text, maxAmount: { type: "integer", minimum: 1 } }, required: ["maxAmount"] },
  intent: { type: "string", enum: ["purchase", "fill"], description: "Use purchase only if the person explicitly asked to buy. Fill never submits." },
  credentialType: { type: "string", enum: ["wallet", "link_pay_token", "card", "shared_payment_token", "shop_pay"], description: "Use shop_pay for a direct Shop quote or Shopify checkout in the native tab with a selected card. For a saved card use wallet, intent purchase and the built-in native browser. Never supply a card ID." },
  merchant: { type: "string", description: "ACP or direct Shop purchase. Exact merchant handle from the verified final quote instead of a tab." },
  amount: { type: "integer", minimum: 1, description: "Total in minor units, up to 50000 cents USD." },
  currency: text, merchantName: text, merchantUrl: text,
  tabId: tabIdSchema, browser: { type: "string", description: "Browser name or device ID, including native." },
  context: { type: "string", minLength: 1, maxLength: 2000, description: "Describe the purchase. Link requires at least 100 characters." },
  test: { type: "boolean", description: "Link test mode for virtual cards or sandbox ACP quotes." },
  delivery: text,
  lineItems: { type: "array", items: {
    type: "object", additionalProperties: false, required: ["name", "quantity", "unitAmount"], properties: {
      name: text, quantity: { type: "integer", minimum: 1 }, unitAmount: { type: "integer", minimum: 0 },
      variant: text, sku: text, description: text,
    },
  } },
  totals: { type: "array", items: {
    type: "object", additionalProperties: false, required: ["type", "displayText", "amount"],
    properties: { type: { type: "string", enum: [...VALID_TOTAL_TYPES] }, displayText: text, amount: { type: "integer" } },
  } },
  ...waitFields,
};

export class AgentPayments {
  #handles = new Map();
  #creating = new Map();
  #superseded = new Map();

  constructor(ws, { linkWallet, browserTools, pollIntervalMs = 2000, pollTimeoutMs = APPROVAL_WINDOW_MS, now = Date.now, showBrowser, openReview } = {}) {
    this.ws = ws;
    this.linkWallet = linkWallet;
    this.browserTools = browserTools;
    this.pollIntervalMs = pollIntervalMs;
    this.pollTimeoutMs = pollTimeoutMs;
    this.now = now;
    this.showBrowser = showBrowser;
    this.openReview = openReview ?? ((url) => ws.openExternal(url));
    this.plans = new PurchasePlans(ws, async (state, selected) => {
      state.wallet = this.getWallet();
      if (!state.wallet) throw new Error("Wallet unavailable.");
      const result = JSON.parse(await this.#fill(state, { tabId: state.tabId, submit: true }, selected));
      this.#handles.set(state.handle, state);
      return result;
    }, now);
    this.plans.onEnd = (plan, status) => {
      const state = this.#handles.get(plan.handle) ?? plan;
      if (status === "ordered" || status === "uncertain") return;
      state.status = status === "expired" ? "expired" : "invalid";
      state.note = status === "expired" ? "The plan expired." : "Review the checkout again before paying.";
      this.#post(state);
    };
    this.receipts = new PaymentFollowup(ws, async (row, signal, allowed) => {
      if (row.acp) return ws.merchant.receiptAfterTurn(row, signal, allowed);
      const result = await this.#browserBridge()?.paymentInspect(row.browserDeviceId, {
        tabId: row.tabId, origin: row.order.origin, phase: "receipt", credentialType: row.credentialType, checkoutId: row.order.checkoutId,
        ...(row.browserDeviceId === "native" && { currency: row.order.currency }),
      }, { signal });
      return result?.receipt;
    }, now);
    this.receipts.onResult = (row, id) => {
      const state = this.#handles.get(row.handle);
      if (!state || state.orderId) return;
      if (id) Object.assign(state, { orderId: id, status: "ordered", submitted: true, note: "The merchant confirmed your order." });
      else state.note = "Receipt checks ended. Check the merchant before buying again.";
      this.#audit(state, id ? "merchant_confirmed" : "receipt_checks_ended");
      this.#post(state);
    };
  }

  getWallet() {
    return typeof this.linkWallet === "function" ? this.linkWallet() : this.linkWallet ?? null;
  }

  // A screen-taking tool needs only the fact of a protected review, never
  // a payment handle, an order or the contents of the payment sheet.
  get protectingScreen() {
    if (this.#creating.size) return true;
    for (const state of this.#handles.values()) {
      if (PENDING.has(state.status) && state.approvalDeadline > this.now()) return true;
    }
    return false;
  }

  #browserBridge() {
    return typeof this.browserTools === "function" ? this.browserTools() : this.browserTools ?? null;
  }

  cancel(chatId) {
    for (const [controller, id] of this.#creating) if (!chatId || id === chatId) controller.abort();
    for (const state of this.#handles.values()) {
      if (!chatId || state.chatId === chatId) this.#stop(state);
    }
  }

  #check(state) {
    if (state.plannedCheck) state.plannedCheck();
    else checkTurn(this.ws, state);
    if (state.controller.signal.aborted || !PENDING.has(state.status)) throw new Error("Payment handle is no longer active.");
    if (this.now() >= state.approvalDeadline) throw new Error(state.localCard ? "Wallet approval has expired." : "Link approval has expired.");
    if (state.shop) return state.active();
    if (state.localCard) {
      if (state.store !== this.ws.secureInputs.getCredentials() || state.store.locked) throw new Error("Unlock Wallet and review again.");
    } else if (state.wallet !== this.getWallet() || !state.wallet.isConnected()) throw new Error("Link wallet is not connected.");
  }

  async #resolveBrowserForTab(tabId, browserSelector) {
    const bridge = this.#browserBridge();
    const devices = (bridge?.devices?.() ?? []).filter((d) => d?.connected && d.enabled !== false && (d.kind !== "native" || d.id === "native"));
    const candidates = browserSelector ? [pickBrowser(devices, browserSelector)].filter(Boolean) : devices;
    if (!candidates.length) throw new Error("No matching connected browser is enabled for checkout.");
    const hits = [];
    for (const device of candidates) {
      try {
        const res = await bridge.call("browser_tabs", { browser: device.id });
        const tab = res?.tabs?.find((t) => t.id === tabId);
        if (tab) hits.push({ device, tab });
      } catch {
        // Device errors may include private checkout URLs. Do not guess among remaining browsers.
        throw new Error("Could not check the selected browser. Choose a connected browser and checkout tab.");
      }
    }
    if (hits.length !== 1) throw new Error("Checkout needs one open tab. Specify the browser and tab ID.");
    const { device, tab } = hits[0];
    const tabOrigin = checkoutOrigin(tab.url);
    if (!tabOrigin) throw new Error("Checkout requires a secure merchant origin.");
    return { browserDeviceId: device.id, tabId, tabOrigin };
  }

  async #inspect(state, phase) {
    if (state.acp) {
      try { return await state.acp.inspect(phase, state.controller.signal); }
      catch { throw new Error("The ACP order changed or could not be verified. Do not pay."); }
    }
    if (state.manual && state.credentialType === "card") return manualFillTarget(state);
    const bridge = this.#browserBridge();
    if (!bridge?.paymentInspect) throw new Error("Update the browser to verify itemized checkout before payment.");
    // A structured native summary supplies its own lines. A bare dollar sign
    // still needs the requested currency, and the page must corroborate the name.
    const claim = state.claim ?? (state.browserDeviceId === 'native' && state.credentialType === 'card' &&
      { merchantName: state.merchantName, currency: state.currency });
    const inspect = () => bridge.paymentInspect(state.browserDeviceId, {
      tabId: state.tabId, origin: state.tabOrigin, phase, credentialType: state.credentialType,
      // Marker-free dollar totals need the same currency on every pass. Only
      // review supplies a claimed cart. Rechecks read the page against its pin.
      ...(state.browserDeviceId === "native" && { currency: state.order?.currency ?? state.currency }),
      ...(state.localCard && phase !== 'receipt' && { wallet: true, walletTarget: state.walletTarget }),
      ...(phase === "receipt" && { checkoutId: state.order.checkoutId }),
      ...(phase === "review" && claim && { claimedOrder: claim }),
    }, { signal: phase === "receipt" ? AbortSignal.timeout(8000) : state.controller.signal }).catch(err => {
      if (err?.secretTabProtected) {
        state.secretTabProtected = true;
        throw Object.assign(new Error('The payment tab remains protected. Do not retry checkout.'), { secretTabProtected: true });
      }
      if (phase !== "receipt" && INSPECTION_CODES.has(err?.code)) refuseInspection(state, err.code);
      throw err;
    });
    if (phase === 'receipt') return (await inspect())?.receipt;
    const read = async () => {
      const result = await inspect();
      this.#check(state);
      if (result?.secretTabProtected) {
        state.secretTabProtected = true;
        throw Object.assign(new Error('The payment tab remains protected. Do not retry checkout.'), { secretTabProtected: true });
      }
      if (state.browserDeviceId === 'native' && result?.tabId != null) {
        if (!Number.isSafeInteger(result.tabId) || result.tabId < 1) refuseInspection(state, 'checkout_changed');
        state.tabId = result.tabId;
      }
      return result;
    };
    let result = await read();
    // Hosted forms can mount after the final checkout render. Only take a
    // second look before review. Never repeat approval, fill or submission.
    if (phase === 'review' && state.localCard && result?.supported === false &&
        ['no_card_fields', 'frame_unavailable', 'no_submit_button'].includes(result.refusalCode)) {
      await delay(600, undefined, { signal: state.controller.signal });
      this.#check(state);
      result = await read();
    }
    if (result?.supported === false && result.refusalCode) refuseInspection(state, result.refusalCode);
    if (state.manual) return manualFillTarget(state, result);
    if (phase === "review") state.checkoutRevision = result?.checkoutRevision;
    if (state.localCard) {
      const required = result?.requiredCardFields;
      if (!Array.isArray(required)) throw new Error("Cannot verify the required card fields. Review checkout again.");
      const target = result.walletTarget;
      if (phase === 'review') {
        if (target) {
          const { id, processor } = target;
          if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || typeof processor !== 'string' ||
              !processor.startsWith('https://') || processor !== checkoutOrigin(processor) || processor === state.tabOrigin) {
            refuseInspection(state, 'frame_origin');
          }
          state.walletTarget = { id, processor };
        }
        state.requiredCardFields = [...required];
      } else if (JSON.stringify(required) !== JSON.stringify(state.requiredCardFields) ||
          target?.id !== state.walletTarget?.id || target?.processor !== state.walletTarget?.processor) {
        refuseInspection(state, 'checkout_changed');
      }
    }
    return checkoutOrder(result, state.tabOrigin, state.credentialType);
  }

  #post(state) {
    if (!state.shop && state.intent === "purchase" && (state.orderId || ["uncertain", "invalid"].includes(state.status))) {
      try { this.receipts.finish(state); } catch { /* Never retry payment on a journal failure. */ }
    }
    const { bot, chat, run, status } = state;
    const canCancel = (PENDING.has(status) || status === "scheduled") && !state.dispatched;
    const messages = buildPaymentApprovalA2uiMessages({
      ...state, isUpdate: state.posted, canCancel, canReview: canCancel && !!(state.actionUrl || state.approvalUrl) &&
        (!state.reviewed || status === "requires_action" || status === "pending_approval" || status === "created"),
    });
    applyPaymentReview(this.ws, bot, chat, run, messages);
    state.posted = true;
  }

  #audit(state, action, extra = {}) {
    const { spendRequestId, amount, currency, credentialType, status, chatId, botId, test, providerModeConfirmed } = state;
    state.wallet.recordAudit({
      spendRequestId, merchant: state.order.merchantName, merchantUrl: state.tabOrigin, amount, currency,
      credentialType, status, action, chatId, botId, botName: state.bot.name, test, providerModeConfirmed,
      mode: `${providerModeConfirmed ? "" : "unconfirmed_"}${test ? "test" : "live"}`, ...extra,
    });
  }

  #result(state, extra = {}) {
    const { handle, spendRequestId, amount, currency, credentialType, status, orderId, submitted, applied } = state;
    return JSON.stringify({
      handle, id: spendRequestId, status, amount, currency, credentialType: state.localCard ? "wallet" : credentialType, merchantName: state.order.merchantName,
      ...(state.merchantAccountId && { merchantAccountId: state.merchantAccountId }), formattedAmount: formatMinorUnits(amount, currency),
      applied: applied === true, submitted: submitted === true, ordered: status === "ordered", ...(orderId && { orderId }),
      ...paymentOutcome(state), ...(state.note && { message: state.note }),
      ...(state.followup && status === "uncertain" && { nextReceiptCheck: this.receipts.get(handle)?.next }), ...extra,
    });
  }

  #stop(state, reason = "canceled", note) {
    if (!ACTIVE.has(state.status) && state.status !== "submitting") return;
    // A dispatch may already have reached the merchant. Never report a successful
    // cancellation after crossing this boundary, even if the transport aborted.
    state.status = state.dispatched && state.status !== "filled" ? "uncertain" : reason;
    state.note = state.status === "uncertain" ? "Check for a merchant receipt. Do not order again." :
      note ?? (reason === "invalid" ? "The order could not be verified. Review it again before paying." : "Checkout stopped.");
    state.controller.abort();
    state.finishReview?.(null);
    state.unsubscribe?.();
    if (state.posted) this.#post(state);
  }

  async #cancel(state) {
    if (!ACTIVE.has(state.status) && !(state.voidPending && !state.voiding)) throw new Error("This checkout is no longer active. Check the merchant before retrying.");
    this.#stop(state);
    if (state.localCard) return this.#result(state);
    try {
      const req = await state.wallet.cancelSpendRequest(state.spendRequestId);
      if (req?.status !== "canceled" || req.id !== state.spendRequestId) throw new Error();
      if (state.voidPending) {
        state.voidPending = false;
        state.status = "canceled";
        state.note = "Checkout stopped.";
        this.#post(state);
      }
      this.#audit(state, "canceled");
    } catch {
      state.note = "Stopped here. Check whether Link canceled the request.";
      this.#post(state);
      throw new Error(state.note);
    }
    return this.#result(state);
  }

  // The person changed the order before it reached the page. Void the old Link
  // request first. An approval is never reused for a different amount.
  async #supersede(prior, state) {
    if (prior.dispatched || prior.journal.dispatched() || ["filled", "pending_otp", "submitting"].includes(prior.status)) {
      throw new Error("Checkout already attempted. Check the merchant for a receipt. Do not order again.");
    }
    if (prior.filling) throw new Error("The earlier approval is already being used for this checkout. Wait for it to finish, then check the merchant before changing the order.");
    // Stop first, synchronously: no poll or fill may pick up the old approval.
    if (!prior.voidPending) this.#stop(prior, "superseded");
    if (prior.localCard) {
      prior.supersededBy = state.handle;
      this.#handles.delete(prior.handle);
      this.#superseded.set(prior.handle, prior);
      return;
    }
    prior.voidPending = prior.voiding = true;
    const money = formatMinorUnits(state.amount, state.currency);
    try {
      const req = await prior.wallet.cancelSpendRequest(prior.spendRequestId);
      if (req?.status !== "canceled" || req.id !== prior.spendRequestId) throw new Error();
    } catch {
      // Keep voidPending: the next payment_request for this checkout retries the cancel.
      prior.status = "invalid";
      prior.note = "Could not confirm Link canceled this request. Do not approve it.";
      if (prior.posted) this.#post(prior);
      this.#audit(prior, "supersede_refused");
      throw new Error("Could not cancel the earlier Link approval, so no new request was made. Cancel it in Link, then call payment_request again.");
    } finally {
      prior.voiding = false;
    }
    prior.voidPending = false;
    prior.status = "superseded";
    prior.supersededBy = state.handle;
    prior.note = `Replaced by a new request for ${money}.`;
    if (prior.posted) this.#post(prior);
    this.#audit(prior, "superseded");
    this.#handles.delete(prior.handle);
    this.#superseded.set(prior.handle, prior);
    state.journal.supersede(prior.spendRequestId);
    state.supersedes = prior.spendRequestId;
  }

  // Synchronous routing matches chat.a2uiAction. No payload-supplied URL, tab,
  // terms, handle, or decision is trusted. Repeated Review never approves Link.
  reviewAction(chat, surface, action) {
    if (action.name === "payment_cancel" && action.sourceComponentId === action.name) {
      for (const id of this.plans.jobs.keys()) {
        const p = this.plans.get(id);
        if (p?.surfaceId !== surface.surfaceId || p.chatId !== chat.id || p.botId !== surface.ownerBotId || p.forkId !== chat.activeFork) continue;
        this.plans.cancel(id, chat.id);
        const bot = this.ws.state.bots.find(b => b.id === p.botId);
        const state = this.#handles.get(p.handle) ?? { ...p, bot, chat, run: { id: p.runId }, amount: p.order.amount, currency: p.order.currency,
          localCard: true, intent: "purchase", posted: true };
        Object.assign(state, { status: "canceled", note: "Order plan canceled. Nothing was submitted." });
        this.#post(state);
        return { ok: true, route: "payment", actionId: action.actionId, idempotent: false };
      }
    }
    const state = [...this.#handles.values()].find((s) => s.surfaceId === surface.surfaceId);
    if (!state || state.chatId !== chat.id || state.botId !== surface.ownerBotId || state.chat !== chat ||
        action.name !== action.sourceComponentId) throw new Error("This payment review is no longer available.");
    checkTurn(this.ws, state);
    const answer = { ok: true, route: "payment", actionId: action.actionId, idempotent: false };
    if (action.name === "payment_show_browser") {
      if (state.acp || !this.showBrowser) throw new Error("Show browser is unavailable on this computer.");
      return { ...answer, turn: Promise.resolve(this.showBrowser(state.browserDeviceId, state.tabId, state)) };
    }
    this.#check(state);
    if (action.name === "payment_cancel") return { ...answer, turn: this.#cancel(state) };
    if (action.name === "payment_wallet" && state.localCard) return this.#walletDecision(state, action.context ?? {}, answer);
    if (action.name !== "payment_review") throw new Error("Unknown Link review action.");
    const url = state.actionUrl || state.approvalUrl;
    if (!url) throw new Error("Link has no review page for this request.");
    if (action.context?.openOnDevice === true) {
      const reviewUrl = validateLinkExternalUrl(url, LINK_EXTERNAL_HOSTS, { strict: true });
      state.reviewed = true;
      return { ...answer, reviewUrl };
    }
    const opening = this.openReview(url, () => state.wallet.notifySpendRequestChanged?.(state.spendRequestId));
    state.reviewed = true;
    return { ...answer, turn: Promise.resolve(opening).catch(() => {
      if (PENDING.has(state.status)) {
        state.note = "Could not open Link. Try Review in Link again.";
        this.#post(state);
      }
    }) };
  }

  #walletDecision(state, context, answer) {
    const count = Object.keys(context).length;
    if (!state.finishReview || state.status !== "created") throw new Error("This Wallet review has ended.");
    if (context.openWallet === true && count === 1) {
      if (state.shop) {
        const review=randomUUID(), {order,cards,disclosures}=state.shop;
        const money=n=>formatMinorUnits(n,order.currency);
        state.sheet={review,cards,unavailable:new Map()};
        return {...answer,walletReview:{review,agent:state.bot.name,merchant:order.merchantName,origin:order.origin,
          delivery:order.delivery,total:money(order.amount),cards,disclosures,
          items:order.lineItems.map(l=>({label:l.name,detail:`${l.quantity} × ${money(l.unitAmount)}`,amount:money(l.quantity*l.unitAmount)})),
          costs:order.costs.map(c=>({label:c.label,amount:money(c.amount)}))}};
      }
      const cards = state.store.list().filter(c => c.source === "vault" && c.kind === "payment-card" && /^\d{4}$/.test(c.card?.last4) &&
        c.card.expiryMonth && c.card.expiryYear && Date.UTC(Number(c.card.expiryYear), Number(c.card.expiryMonth)) > this.now())
        .map(c => ({ key: randomUUID(), entry: state.store.find(c.id), cvv: c.fields.includes("cvv") }));
      if (!cards.length) throw new Error("Add a card with a current expiry date in Settings › Credentials › Wallet first.");
      const review = randomUUID();
      const view = walletReview(state, review, cards);
      state.sheet = { review, cards, unavailable: new Map(view.cards.map(c => [c.key, c.unavailable])) };
      return { ...answer, walletReview: view };
    }
    if (!state.sheet || state.sheet.review !== context.review) throw new Error("Reopen Wallet on an updated device to review this order.");
    if (context.decision === "deny" && count === 2) {
      state.approval = "denied";
      this.#stop(state, "denied");
      return answer;
    }
    const selected = state.sheet.cards.find(c => c.key === context.card);
    const processor = state.walletTarget?.processor;
    if (processor && context.processor !== processor) throw new Error('Review the payment site in an updated Wallet before paying.');
    if (context.decision !== "approve" || count !== (processor ? 4 : 3) || !selected) throw new Error("Choose a card in Wallet.");
    const unavailable = state.sheet.unavailable.get(selected.key);
    if (unavailable) throw new Error(unavailable);
    // Record the decision before resuming. A later verification failure cannot undo it.
    if (!state.shop) {
      state.reviewed = true;
      state.approval = "approved";
    }
    state.finishReview(selected);
    return answer;
  }

  async #waitForWallet(state) {
    const selected = await new Promise(resolve => {
      const timer = setTimeout(() => this.#stop(state, "expired"), state.approvalDeadline - this.now());
      state.finishReview = card => {
        clearTimeout(timer);
        delete state.finishReview;
        delete state.sheet;
        resolve(card);
      };
      this.#post(state);
    });
    if (!selected) return this.#result(state);
    this.#check(state);
    state.status = "approved";
    if (state.plan) {
      const planId = this.plans.approve(state, selected);
      state.status = "scheduled";
      state.note = state.plan.notice;
      this.#post(state);
      this.#audit(state, "order_scheduled");
      return this.#result(state, { planId, expiresAt: state.plan.end });
    }
    return this.#fill(state, { tabId: state.tabId, submit: true }, selected);
  }

  #lookupHandle(handle, chat, bot) {
    const entry = typeof handle === "string" && this.#handles.get(handle.trim());
    if (!entry || entry.chatId !== chat.id || entry.botId !== bot.id) throw new Error("Unknown or expired payment handle for this chat.");
    if (entry.expiresAt <= this.now()) {
      this.#stop(entry, "expired");
      this.#handles.delete(entry.handle);
      throw new Error("Payment handle has expired.");
    }
    return entry;
  }

  // An old handle answers with the request that replaced it, never its approval.
  #replaced(handle, chat, bot) {
    let entry = typeof handle === "string" && this.#superseded.get(handle.trim());
    if (!entry || entry.chatId !== chat.id || entry.botId !== bot.id) return null;
    if (entry.expiresAt <= this.now()) {
      this.#superseded.delete(entry.handle);
      return null;
    }
    let latest = entry.supersededBy;
    while (this.#superseded.get(latest)?.supersededBy) latest = this.#superseded.get(latest).supersededBy;
    return this.#result(entry, { supersededBy: entry.supersededBy, ...(latest !== entry.supersededBy && { latestHandle: latest }) });
  }

  verifyCheckoutHandle(handle, { chatId, botId, origin, browserDeviceId = null, tabId = null } = {}) {
    const entry = this.#lookupHandle(handle, { id: chatId }, { id: botId });
    if (entry.localCard) throw new Error("Wallet approvals only apply to the reviewed order.");
    if (!ACTIVE.has(entry.status) || entry.controller.signal.aborted) throw new Error("Payment handle is no longer active.");
    if (!entry.browserDeviceId || !entry.tabId) throw new Error("Payment handle is not bound to a concrete checkout browser tab.");
    if (!origin || entry.tabOrigin !== origin) throw new Error("Payment handle is pinned to another origin.");
    if (browserDeviceId != null && entry.browserDeviceId !== browserDeviceId) throw new Error("Target browser does not match the pinned browser.");
    if (tabId != null && entry.tabId !== tabId) throw new Error("Target tab does not match the pinned tab.");
    return { handle: entry.handle, origin, tabId: entry.tabId, browserDeviceId: entry.browserDeviceId, status: entry.status };
  }

  async #shopPurchase(ctx,args) {
    const service=this.ws.shopWallet;
    if (!service || args.intent!=='purchase' || args.test || args.plan || args.waitForApproval===false ||
        !!args.merchant===!!args.tabId || !args.currency || args.lineItems || args.totals || args.delivery ||
        (args.tabId && (args.browser!=='native' || !Number.isSafeInteger(args.tabId)))) throw new Error('Use a final Shop quote or a native Shopify checkout.');
    const controller=new AbortController();
    this.#creating.set(controller,ctx.chat.id);
    let binding,state,source,sent=false,escalation;
    try {
      if (args.merchant) {
        binding=this.ws.merchant.bindShop(args.merchant,ctx);
        source=binding.source;
      } else {
        const {tabOrigin}=await this.#resolveBrowserForTab(args.tabId,'native');
        if (tabOrigin!==checkoutOrigin(args.merchantUrl)) throw new Error('Wrong tab.');
        source={tabId:args.tabId,origin:tabOrigin,shop:new URL(tabOrigin).hostname};
      }
      const active=()=>{
        checkTurn(this.ws,ctx); controller.signal.throwIfAborted(); binding?.active();
        if (source.tabId && this.ws.workingTab?.paused) throw new Error('Return the tab to Botkins first.');
        if (this.ws.policyFor && !['always','deferred'].includes(this.ws.policyFor(ctx.bot,ctx.chat,ctx.run,ctx.task,'payment_request',{family:'payments'}))) throw new Error('Payments disabled.');
      };
      active();
      const q=shopQuote(await service.read(source,AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])),source);
      active();
      if (q.amount!==args.amount || q.currency!==args.currency.toUpperCase() || (binding && (q.fingerprint!==binding.fingerprint || q.id!==source.id))) throw new Error('Order changed.');
      for (const other of this.#handles.values()) {
        if ((other.shop?.id===q.id || (source.tabId && other.browserDeviceId==='native' && other.tabId===source.tabId)) &&
            (ACTIVE.has(other.status) || other.status==='submitting')) return JSON.stringify({status:'review_in_progress',ordered:false,retry:false});
      }
      state={...ctx,controller,active,shop:q,localCard:true,acp:!!binding,browserDeviceId:'native',tabId:source.tabId,expiresAt:this.now()+600000,
        chatId:ctx.chat.id,botId:ctx.bot.id,status:'created',intent:'purchase',order:q.order,amount:q.amount,currency:q.order.currency,
        handle:`pay_${randomUUID()}`,surfaceId:`payment_approval_${randomUUID()}`,approvalDeadline:this.now()+600000};
      this.#handles.set(state.handle,state);
      let card;
      if (!source.permission) {
        card=await new Promise(resolve=>{
          const timer=setTimeout(()=>this.#stop(state,'expired'),600000);
          state.finishReview=c=>{clearTimeout(timer);delete state.finishReview;delete state.sheet;resolve(c);};
          this.#post(state);
        });
        if (!card) return JSON.stringify({ordered:false,status:state.status});
      }
      this.#check(state);
      state.status='approved';
      const outcome=await service.complete(source,q,card?.key,ctx,()=>this.#check(state),()=>{
        sent=state.dispatched=true; state.status='submitting';
      },url=>{escalation=url;});
      state.status=outcome.status==='declined'?'failed':outcome.status;
      state.orderId=outcome.orderId;
      state.note=escalation?'The store requires review. Continue at checkout.':outcome.ordered?'The merchant confirmed your order.':'Check Wallet for confirmation. Do not order again.';
      this.#post(state);
      return JSON.stringify({...outcome,...(escalation && {next:'merchant_continue'})});
    } catch {
      if (state) this.#stop(state,'invalid');
      if (sent) return JSON.stringify({status:'uncertain',ordered:false,retry:false,message:'Check Wallet. Do not submit again.'});
      throw new Error('Shop checkout is unavailable or changed. Nothing was submitted. Recheck the original quote and order before starting a new protected review.');
    } finally {
      this.#creating.delete(controller);
      if (state) this.#handles.delete(state.handle);
      binding?.release(sent,escalation);
    }
  }

  async #request(ctx, args) {
    if (args.credentialType==='shop_pay') return this.#shopPurchase(ctx,args);
    const wallet = this.getWallet();
    const localCard = args.credentialType === "wallet";
    if (args.plan !== undefined && !localCard) throw new Error("One-order plans require a saved card in Wallet.");
    const store = localCard && this.ws.secureInputs?.getCredentials();
    if (localCard) {
      if (!store || store.locked) throw new Error("Unlock Wallet in Settings › Credentials first.");
      if (args.intent !== "purchase" || args.test || args.waitForApproval === false || args.browser !== "native" ||
          !checkoutOrigin(args.merchantUrl)?.startsWith("https://")) throw new Error("Wallet requires a protected HTTPS purchase in the built-in browser.");
    } else if (!wallet?.isConnected()) throw new Error("Connect Link in Settings › Credentials first.");
    const api = args.credentialType === "shared_payment_token";
    if (args.networkId != null || args.network_id != null || args.credential_type === "shared_payment_token" ||
        api !== (args.merchant !== undefined) || (api && (args.intent !== "purchase" || args.tabId !== undefined || args.browser !== undefined ||
        args.merchantAccountId != null || args.merchantUrl != null || !args.merchant))) {
      throw new Error("ACP requires a purchase intent and a verified merchant handle without browser or destination overrides.");
    }
    const acp = api ? this.ws.merchant.bindPurchase(args.merchant, ctx) : null;
    const input = validateSpendRequestInput(localCard ? { ...args, credentialType: "card" } : acp ? { ...args, networkId: acp.networkId } : args, { localCard });
    if ((input.credentialType === "shared_payment_token") !== !!acp) throw new Error("Invalid ACP checkout.");
    if (acp && acp.test !== (input.test === true)) throw new Error("Test mode does not match the ACP seller.");
    // Older clients requested Link approval first, then manually filled a tab.
    // Never infer purchase permission or auto-resume from that request shape.
    const manual = args.intent === undefined;
    if ((!manual && !["purchase", "fill"].includes(args.intent)) || (!acp && !input.tabId && !(manual && input.credentialType === "card"))) {
      throw new Error("Checkout requires an explicit purchase or fill intent and a concrete checkout browser tab.");
    }
    const controller = new AbortController();
    this.#creating.set(controller, ctx.chat.id);
    const state = {
      ...ctx, wallet, controller, localCard, store, chatId: ctx.chat.id, botId: ctx.bot.id, forkId: ctx.chat.activeFork,
      manual, intent: manual ? "fill" : args.intent,
      merchantName: input.merchantName, browserSelector: input.browser,
      // What the bot says it is buying. A page without item markers is checked
      // against this; the page's own total must still equal the amount.
      ...(!manual && Array.isArray(args.lineItems) && { claim: {
        merchantName: input.merchantName, currency: input.currency, ...(typeof args.delivery === "string" && { delivery: args.delivery }),
        lineItems: args.lineItems.map(({ name, quantity, unitAmount, unit_amount, variant, description, sku }) =>
          ({ name, quantity, unitAmount: unitAmount ?? unit_amount, variant: variant ?? description ?? null, ...(sku && { sku }) })),
        ...(Array.isArray(args.totals) && { totals: args.totals.map(({ type, displayText, display_text, amount }) =>
          ({ type, displayText: displayText ?? display_text, amount })) }),
      } }),
      ...(acp && { acp, networkId: acp.networkId, merchantHandle: args.merchant }),
      credentialType: input.credentialType, test: input.test === true, amount: input.amount, currency: input.currency,
      status: "created", handle: `pay_${randomUUID()}`, surfaceId: `payment_approval_${randomUUID()}`,
      approvalDeadline: this.now() + APPROVAL_WINDOW_MS, expiresAt: this.now() + HANDLE_TTL_MS,
    };
    try {
      if (input.tabId) Object.assign(state, await this.#resolveBrowserForTab(input.tabId, input.browser));
      else state.tabOrigin = checkoutOrigin(input.merchantUrl);
      this.#check(state);
      if (input.credentialType === "card" && !isCardCheckoutTabAllowed(state.tabOrigin, input.merchantUrl)) {
        throw new Error("Checkout tab does not match merchantUrl.");
      }
      const order = state.order = await this.#inspect(state, "review");
      if (args.plan !== undefined) state.plan = this.plans.describe(args.plan, state);
      if (localCard && (state.browserDeviceId !== "native" || order.expressCheckout)) throw new Error("Open the card form in the built-in browser.");
      if (acp) state.tabOrigin = order.origin;
      if (!manual && (order.amount !== input.amount || order.currency !== input.currency.toLowerCase())) refuseInspection(state, "total_mismatch");
      if (!manual) checkOrderTerms(order, { ...args, currency: input.currency });
      state.merchantUrl = order.origin;
      state.merchantAccountId = order.merchantAccountId;
      const journal = state.journal = checkoutJournal(wallet.dir ?? this.ws.dir, manual ? { ...order, checkoutId: state.handle } : order, state);
      if (journal.dispatched()) throw new Error("Checkout already attempted. Check the merchant for a receipt. Do not order again.");
      if ([...this.plans.jobs.keys()].some(id => this.plans.get(id)?.checkoutKey === journal.checkoutKey))
        throw new Error("An approved plan already exists for this order. Cancel it before changing checkout.");
      let prior = null;
      let failedLink;
      for (const other of this.#handles.values()) {
        if (other.shop) {
          if (state.tabId && other.tabId===state.tabId && state.browserDeviceId==='native') throw new Error('Finish the current Shop review first.');
          continue;
        }
        if (other.expiresAt <= this.now()) {
          this.#stop(other, "expired");
          this.#handles.delete(other.handle);
        } else if (unchangedWalletFailure(other, state)) {
          if (other.chatId !== state.chatId || other.botId !== state.botId || other.forkId !== state.forkId) {
            throw new Error('This checkout failed verification. Check the order before requesting another review.');
          }
          return this.#result(other);
        } else if (!localCard && !other.localCard && !other.dispatched && other.status === "invalid" &&
            other.approval === "approved" && other.chatId === state.chatId && other.botId === state.botId &&
            other.forkId === state.forkId && other.browserDeviceId === "native" && state.browserDeviceId === "native" &&
            other.intent === state.intent && other.credentialType === state.credentialType && other.test === state.test && !other.voidPending) {
          if (other.tabId === state.tabId && other.checkoutRevision === state.checkoutRevision &&
              ["verify_tab", "verify_fill", "verify_submit", "browser_fill"].includes(other.fillStage) && sameOrder(other.order, order)) {
            return this.#result(other);
          }
          // A rebuilt form needs a fresh Link spend, even for the same terms.
          if (other.journal.termsKey === journal.termsKey) failedLink = other;
        } else if (other.journal.checkoutKey === journal.checkoutKey && (ACTIVE.has(other.status) || other.voidPending)) {
          if (other.localCard !== localCard || other.chatId !== state.chatId || other.botId !== state.botId || other.browserDeviceId !== state.browserDeviceId ||
              other.tabId !== state.tabId || other.merchantHandle !== state.merchantHandle || !!other.acp !== !!acp) {
            throw new Error("This checkout already has a review.");
          }
          if (other.voiding) throw new Error("Wait for Link to cancel the earlier approval, then check payment_status.");
          if (other.plan?.notice !== state.plan?.notice) throw new Error("Finish or cancel the current review before changing the plan.");
          if (!other.voidPending && sameOrder(other.order, order)) {
            if (other.journal.termsKey !== journal.termsKey) throw new Error("This checkout already has a review.");
            return this.#result(other);
          }
          if (other.manual || state.manual || other.intent !== state.intent || other.credentialType !== state.credentialType || other.test !== state.test) {
            compareOrder(other.order, order);
          }
          prior = other;
          break;
        }
      }
      // A changed order replaces a review that never reached the page. Stop the
      // old one synchronously so no fill can start, then confirm Link voided it.
      if (prior || failedLink) await this.#supersede(prior ?? failedLink, state);
      this.#check(state);
      if (localCard) {
        state.spendRequestId = `wallet_${randomUUID()}`;
        this.#handles.set(state.handle, state);
        return await this.#waitForWallet(state);
      }
      acp?.reserve();
      const { request, fundingSource } = await wallet.createSpendRequest({
        credentialType: input.credentialType, test: state.test, amount: order.amount, currency: order.currency,
        context: input.context, idempotencyKey: journal.idempotencyKey,
        ...(manual ? { lineItems: input.lineItems, totals: input.totals } : linkOrderTerms(order)),
        ...(acp ? { networkId: acp.networkId } : input.credentialType === "card" ? { merchantName: order.merchantName, merchantUrl: order.origin } : { merchantAccountId: order.merchantAccountId }),
      }, { signal: controller.signal });
      this.#check(state);
      if (!/^(?:lsrq|sr|si)_[A-Za-z0-9_-]{1,100}$/.test(request?.id)) throw new Error("Invalid Link spend request ID.");
      state.spendRequestId = request.id;
      verifyTerms(request, state, this.now());
      if (!PENDING.has(request.status)) throw new Error("Link did not return an active approval request.");
      for (const other of this.#handles.values()) {
        if (other.spendRequestId === request.id || (other.journal?.checkoutKey === journal.checkoutKey && ACTIVE.has(other.status)) ||
            (other.shop && state.tabId && other.tabId===state.tabId && state.browserDeviceId==='native')) {
          throw new Error("Refused duplicate spend request. Check the existing payment instead.");
        }
      }
      state.fundingSource = fundingSource;
      state.status = request.status;
      if (request.status === "approved") state.approval = "approved";
      this.#handles.set(state.handle, state);
      state.unsubscribe = wallet.onSpendCancellation?.((id) => { if (!id || id === request.id) this.#stop(state); });
      let url = request.approval_url || request.approval_link;
      if (!url && ["created", "pending_approval"].includes(request.status)) {
        const approval = await wallet.requestApproval(request.id, { signal: controller.signal });
        if (approval.id !== request.id) throw new Error("Link returned a different approval request.");
        url = approval.approvalUrl;
      }
      this.#check(state);
      state.approvalUrl = url && validateLinkExternalUrl(url, LINK_APPROVAL_HOSTS, { allowLoopback: wallet.allowsLoopbackExternalUrls?.() });
      this.#audit(state, "created");
      this.#post(state);
    } catch (err) {
      if (localCard && state.reviewed && state.status === 'created') {
        this.#stop(state, 'invalid', approvedFailure(state, err?.code));
        return this.#result(state);
      }
      // Inspection can fail before the normal duplicate-order checks. Never
      // suggest another route while this tab already has a review or a write.
      const pending = [...this.#handles.values()].some(other => other !== state && (other.tabId === state.tabId || other.tabId === args.tabId) &&
        other.browserDeviceId === state.browserDeviceId && (other.dispatched || other.applied || ACTIVE.has(other.status)));
      const preReview = !state.order && !pending && !err?.secretTabProtected && !controller.signal.aborted;
      const recovery = preReview && checkoutRecovery(state, err?.code);
      const handoff = preReview && !recovery && await offerCheckoutHandoff(this.ws, state, err?.code);
      this.#stop(state, "invalid");
      if (recovery) return recovery;
      if (handoff) return manualStep(handoff);
      throw err;
    } finally {
      this.#creating.delete(controller);
    }
    if (args.waitForApproval === false || state.status === "approved") return this.#result(state);
    return this.#poll(state, args);
  }

  async #poll(state, args) {
    if (state.localCard) return this.#result(state);
    if (state.polling || state.filling || !PENDING.has(state.status)) return this.#result(state);
    this.#check(state);
    state.polling = true;
    const { wallet, controller, spendRequestId } = state;
    try {
      const requestedMs = args.pollTimeoutSec ? Math.max(5000, args.pollTimeoutSec * 1000) : this.pollTimeoutMs;
      const poll = await wallet.pollSpendRequest(spendRequestId, {
        intervalMs: this.pollIntervalMs, timeoutMs: Math.min(requestedMs, state.approvalDeadline - this.now()), signal: controller.signal,
        onUpdate: (req) => {
          this.#check(state);
          verifyTerms(req, state, this.now());
        },
        onAutoResumeAction: (action) => {
          this.#check(state);
          state.status = "requires_action";
          state.actionUrl = validateLinkExternalUrl(action.action_url, LINK_EXTERNAL_HOSTS, { strict: false });
          state.note = "Finish the extra step in Link. Checkout will resume here.";
          this.#post(state);
        },
      });
      this.#check(state);
      const req = poll.request;
      if (poll.aborted || !req) throw new Error("Link approval stopped.");
      verifyTerms(req, state, this.now());
      state.status = req.status;
      if (req.status === "approved" || req.status === "denied") state.approval = req.status;
      if (req.status !== "requires_action") state.actionUrl = null;
      state.note = null;
      if (poll.timedOut) {
        state.note = "Still waiting for Link. Check this request again instead of starting another one.";
      } else if (req.status === "requires_action" && !shouldContinuePolling(req)) {
        state.note = "Finish the required step in Link before continuing.";
        state.actionUrl = validateLinkExternalUrl(req.status_details?.requires_action?.next_action?.action_url, LINK_EXTERNAL_HOSTS, { strict: false });
      } else if (["submitted", "succeeded"].includes(req.status)) {
        state.status = "uncertain";
        state.note = "Check the merchant for a receipt. Do not order again.";
      }
      this.#audit(state, poll.timedOut ? "polling_timeout" : "status_update");
      this.#post(state);
      if (!PENDING.has(state.status)) state.unsubscribe?.();
      if (poll.timedOut) return this.#result(state, { pollingTimeout: true, code: "POLLING_TIMEOUT" });
      if (!state.manual && state.status === "approved" && state.reviewed && args.waitForApproval !== false) {
        return this.#fill(state, { tabId: state.tabId, submit: state.intent === "purchase" });
      }
      return this.#result(state);
    } catch (err) {
      if (state.controller.signal.aborted) return this.#result(state);
      this.#stop(state, "invalid");
      throw err;
    } finally {
      state.polling = false;
    }
  }

  async #reconcile(state, receipt, ctx = state, waitForPage = false) {
    if (state.intent !== "purchase" || !state.dispatched) return this.#result(state);
    if (state.status === "ordered") return this.#result(state);
    const readReceipt = async () => state.acp
      ? this.ws.merchant.bindPurchase(state.merchantHandle, ctx, true).receipt(AbortSignal.timeout(8000))
      : this.#inspect(state, "receipt");
    let id = confirmedOrderId(state.order, receipt);
    const deadline = Date.now() + 2500;
    // A one-page checkout often paints the confirmation after the click
    // returns. Only the initial browser submission gets these read-only probes.
    const signal = state.controller.signal;
    for (const ms of waitForPage && state.browserDeviceId === "native" ? [0, 350, 850] : [0]) {
      if (id || state.orderId) break;
      if (ms) {
        if (Date.now() + ms > deadline || state.task?.stopped) break;
        await delay(ms, undefined, { signal }).catch(() => {});
        if (signal.aborted || state.task?.stopped || state.orderId) break;
      }
      id = confirmedOrderId(state.order, await readReceipt().catch(() => null));
    }
    if (state.orderId) return this.#result(state);
    if (id) {
      state.submitted = true;
      state.orderId = id;
      state.status = "ordered";
      state.note = "The merchant confirmed your order.";
      this.#audit(state, "merchant_confirmed");
    } else {
      state.status = "uncertain";
      state.note = state.followup ? "No matching receipt yet. Botkins will check again at 10 and 30 minutes. Do not submit again."
        : "No matching merchant receipt yet. Check with the merchant. Do not submit again.";
    }
    this.#post(state);
    return this.#result(state);
  }

  async #completeAcp(state) {
    const { wallet, controller, order, spendRequestId, acp, journal } = state;
    let raw, token, receipt;
    state.filling = true;
    try {
      compareOrder(order, await this.#inspect(state, "fill"));
      this.#check(state);
      raw = await wallet.retrieveSpendRequest(spendRequestId, { include: ["shared_payment_token"], signal: controller.signal });
      this.#check(state);
      verifyTerms(raw, state, this.now());
      const credential = raw.shared_payment_token;
      token = typeof credential === "string" ? credential : credential?.id;
      if (credential?.valid_until != null) {
        const expiry = Date.parse(credential.valid_until);
        if (!Number.isFinite(expiry)) throw new Error();
        state.approvalDeadline = Math.min(state.approvalDeadline, expiry);
        this.#check(state);
      }
      if (raw.status !== "approved" || typeof token !== "string" || !/^spt_[A-Za-z0-9_-]{6,240}$/.test(token)) throw new Error();
      this.ws.secureInputs?.rememberSecrets?.([token], LPT_VALIDITY_MS);
      compareOrder(order, await this.#inspect(state, "submit"));
      this.#check(state);
      receipt = await acp.complete(token, journal.idempotencyKey, controller.signal, () => {
        this.#check(state);
        verifyTerms(raw, state, this.now());
        journal.claim(spendRequestId);
        state.dispatched = true;
        state.followup = this.receipts.track(state);
        state.status = "submitting";
      });
    } catch {
      if (!state.dispatched) {
        this.#stop(state, "invalid");
        await Promise.resolve().then(() => wallet.cancelSpendRequest(spendRequestId)).catch(() => {});
        throw new Error("ACP order or approval could not be verified. No order was submitted.");
      }
      // Lost response: only GET the same session. Never repeat /complete.
    } finally {
      if (raw) delete raw.shared_payment_token;
      token = null;
      state.filling = false;
    }
    state.unsubscribe?.();
    state.status = "uncertain";
    this.#audit(state, "acp_dispatched");
    if (controller.signal.aborted) return this.#result(state);
    checkTurn(this.ws, state);
    return this.#reconcile(state, receipt);
  }

  async #recheck(state, phase) {
    const current = await this.#inspect(state, phase);
    try { compareOrder(state.order, current); }
    catch (err) {
      if (approvedNativePurchase(state)) refuseInspection(state, 'order_mismatch');
      throw err;
    }
  }

  async #fill(state, { tabId, browser, submit = false }, selected) {
    this.#check(state);
    if (state.localCard && !selected) throw new Error("Approve this order in Wallet.");
    if ((!state.manual && !state.reviewed) || (submit && state.intent !== "purchase")) throw new Error("This operation requires explicit owner review and Link approval.");
    if (state.filling || state.dispatched) throw new Error("Checkout already attempted. Do not retry.");
    if (state.acp) {
      if (!submit || tabId != null || browser != null) throw new Error("Use payment_status to resume a reviewed ACP order.");
      return this.#completeAcp(state);
    }
    if (!Number.isSafeInteger(tabId) || tabId < 1 || (state.tabId && tabId !== state.tabId)) throw new Error("Target tab does not match the approved merchant and browser.");
    if (!state.browserDeviceId && state.browserSelector && browser && browser !== state.browserSelector) throw new Error("Target browser does not match the request.");
    state.filling = true;
    const { controller, wallet, order, tabOrigin, spendRequestId, credentialType } = state;
    const bridge = this.#browserBridge();
    const isCard = credentialType === "card";
    const payload = {
      tabId, origin: tabOrigin, expectedAmount: order.amount, currency: order.currency, ...(!state.manual && { expectedOrder: structuredClone(order) }),
      idempotencyKey: state.journal.idempotencyKey, submit: submit === true,
      ...(state.localCard && { wallet: true, walletTarget: state.walletTarget }),
      ...(!isCard && { merchantAccountId: order.merchantAccountId }),
    };
    let raw;
    let secrets = [];
    let cvcs = [];
    let outcome;
    let cardMeta;
    state.fillStage = 'verify_tab';
    try {
      const tab = await this.#resolveBrowserForTab(tabId, browser || state.browserDeviceId || state.browserSelector);
      const { browserDeviceId } = tab;
      this.#check(state);
      if ((state.browserDeviceId && browserDeviceId !== state.browserDeviceId) || tab.tabOrigin !== tabOrigin) {
        if (approvedNativePurchase(state)) refuseInspection(state, 'origin_changed');
        throw new Error("Checkout does not match the approved merchant.");
      }
      state.fillStage = 'verify_fill';
      if (!state.manual || !isCard) await this.#recheck(state, 'fill');
      this.#check(state);
      if (!state.localCard) {
        state.fillStage = "link_credential";
        raw = await wallet.retrieveSpendRequest(spendRequestId, { include: [credentialType], signal: controller.signal });
        this.#check(state);
        verifyTerms(raw, state, this.now());
        if (raw.status !== "approved") throw new Error("Cannot fill checkout: spend request is not approved.");
      }
      state.fillStage = 'verify_submit';
      if (submit) await this.#recheck(state, 'submit');
      if (!state.localCard) state.fillStage = 'link_credential';
      this.#check(state);
      if (state.localCard) {
        state.fillStage = 'wallet_card';
        const { entry, cvv } = selected;
        const { store } = state;
        // Saving a credential replaces the entry, even for a same-last-four edit.
        if (store.find(entry.id) !== entry || entry.kind !== "payment-card" || entry.source !== "vault") throw new Error("Wallet card changed.");
        const meta = entry.card;
        raw = { card: { brand: meta.brand, exp_month: meta.expiryMonth, exp_year: meta.expiryYear,
          billing_address: { name: meta.cardholderName, postal_code: meta.billingZip } } };
        raw.card.number = await store.readField(entry.id, "number");
        if (cvv) raw.card.cvc = await store.readField(entry.id, "cvv");
        this.#check(state);
        if (store.find(entry.id) !== entry || !raw.card.number.replace(/\D/g, "").endsWith(meta.last4) ||
            Date.UTC(Number(meta.expiryYear), Number(meta.expiryMonth)) <= this.now()) throw new Error("Wallet card changed or expired.");
      }
      if (isCard) {
        payload.card = wireCard(raw.card);
        if (state.localCard && missingWalletField(state.requiredCardFields, payload.card)) throw new Error("Incomplete Wallet card.");
        const { number, cvc } = payload.card;
        cardMeta = { cardBrand: normalizeCardBrand(raw.card.brand), cardLast4: number.slice(-4) };
        secrets = buildPanScrubVariants(number);
        if (cvc) cvcs = [cvc];
        if (cvc?.length === 4) secrets.push(cvc);
        this.ws.secureInputs?.rememberSecrets?.(secrets, computeCardSecretTtlMs(raw.card.valid_until, this.now()));
        zeroCardObject(raw.card);
      } else {
        if (!raw.link_pay_token || typeof raw.link_pay_token !== "string") throw new Error("Link did not return an approved Link Pay Token.");
        payload.token = raw.link_pay_token;
        delete raw.link_pay_token;
        secrets = [payload.token];
        this.ws.secureInputs?.rememberSecrets?.(secrets, LPT_VALIDITY_MS);
      }
      this.#check(state);
      // No await between the final liveness check, durable claim, and dispatch.
      state.fillStage = 'dispatch_claim';
      state.journal.claim(spendRequestId);
      if (!state.browserDeviceId) Object.assign(state, tab);
      payload.tabId = state.tabId;
      state.dispatched = true;
      state.status = "submitting";
      if (submit && !state.manual) state.followup = this.receipts.track(state);
      state.fillStage = 'browser_fill';
      outcome = await (isCard ? bridge.paymentCardFill : bridge.paymentLptFill).call(bridge, browserDeviceId, payload, { signal: controller.signal });
      if (browserDeviceId === 'native' && outcome?.tabId) state.tabId = outcome.tabId;
    } catch (err) {
      // Once a review has been approved, do not propose alternate routes.
      const handoff = !state.plannedCheck && !state.dispatched && !err?.secretTabProtected && await offerCheckoutHandoff(this.ws, state, err?.code);
      if (approvedNativePurchase(state) && (state.localCard || !state.dispatched)) {
        if (handoff) state.fillStage = 'manual_step';
        this.#stop(state, 'invalid', state.dispatched ? undefined : approvedFailure(state, err?.code));
        if (handoff) return manualStep(handoff, state);
        return state.dispatched ? this.#reconcile(state) : this.#result(state);
      }
      if (handoff) {
        this.#stop(state, "invalid");
        return manualStep(handoff);
      }
      const safe = new Error(redactPaymentSecrets(err?.message || "Payment failed.", secrets, cvcs));
      if (INSPECTION_CODES.has(err?.code)) {
        safe.code = err.code;
        if (state.dispatched) state.wallet.recordAudit({ action: `refused_${safe.code}`, status: "refused", credentialType: state.credentialType, test: state.test });
      }
      if (err?.secretTabProtected === true) {
        safe.secretTabProtected = true;
        safe.message += " (The payment tab remains locked and protected.)";
      }
      if (err?.secureCode) safe.secureCode = err.secureCode;
      this.#stop(state, "invalid");
      if (state.dispatched && submit && !state.manual && ownerTurn(this.ws, state.chat, state.run, state.task) && !state.task?.stopped) return this.#reconcile(state);
      throw safe;
    } finally {
      state.filling = false;
      zeroCardObject(raw?.card);
      if (raw) delete raw.link_pay_token;
      zeroCardObject(payload.card);
      delete payload.token;
      secrets = [];
      cvcs = [];
    }
    if (controller.signal.aborted) return this.#result(state);
    if (!state.plannedCheck) checkTurn(this.ws, state);
    state.applied = outcome?.filled === true;
    state.submitted = outcome?.submitted === true;
    const pageTotal = Number.isSafeInteger(outcome?.pageTotal) ? outcome.pageTotal : null;
    const extra = { secretTabProtected: outcome?.secretTabProtected === true, pageTotal };
    if (state.manual && cardMeta && state.applied) extra.card = { brand: cardMeta.cardBrand || undefined, last4: cardMeta.cardLast4 };
    if (Array.isArray(outcome?.filledFields)) extra.filledFields = outcome.filledFields.filter((k) => ["number", "expiry", "cvc", "cardholderName", "postalCode"].includes(k));
    if (state.submitted && !submit) {
      state.status = "uncertain";
      state.note = "The browser reported an unexpected submission. Check the merchant before trying again.";
      state.unsubscribe?.();
      this.#audit(state, "unexpected_submission");
      this.#post(state);
    } else if (state.submitted) {
      state.status = "submitted";
      state.unsubscribe?.();
      this.#audit(state, "filled_and_submitted", cardMeta);
      await this.#reconcile(state, outcome.receipt, state, true);
    } else if (submit && !outcome?.submitRefused && outcome?.submitted == null) {
      state.status = "uncertain";
      state.unsubscribe?.();
      this.#audit(state, "submission_unconfirmed", cardMeta);
      await this.#reconcile(state, outcome?.receipt, state, outcome?.submitUnknown === true);
    } else if (outcome?.submitRefused || !state.applied || submit) {
      const reason = outcome?.submitRefused;
      extra.submitRefused = ["amount_mismatch", "total_unreadable", "cross_site_action", "origin_changed", "no_submit_button", "order_changed", "order_mismatch"].includes(reason) ? reason : "unverified";
      if (reason === "order_mismatch" && outcome.filled === false && outcome.submitted === false &&
          outcome.secretTabProtected === false && !outcome.submitUnknown && !outcome.receipt && !outcome.filledFields?.length &&
          state.journal.releaseUnwritten()) {
        state.dispatched = false;
        state.unsubscribe?.();
        state.status = "invalid";
        if (!state.localCard) await Promise.resolve().then(() => wallet.cancelSpendRequest(spendRequestId)).catch(() => {});
      }
      extra.approvedAmount = state.amount;
      state.status = reason ? "invalid" : "uncertain";
      if (extra.secretTabProtected) state.secretTabProtected = true;
      state.note = approvedNativePurchase(state) && reason ? approvedFailure(state, reason) :
        !state.dispatched ? "Checkout changed before filling. Review the cart and request re-approval." :
        reason ? "Check with the merchant before requesting re-approval. Do not repeat this payment." : "Check with the merchant before trying again.";
      state.unsubscribe?.();
      this.#audit(state, `submit_refused_${extra.submitRefused}`);
      this.#post(state);
    } else {
      state.status = "filled";
      state.note = "Payment details filled. You place the order.";
      this.#audit(state, "filled", cardMeta);
      this.#post(state);
    }
    return this.#result(state, extra);
  }

  async #profile(ctx, args) {
    if (args.action === "check") return JSON.stringify({ ...walletProfileSummary(this.ws), revision: walletProfile(this.ws).revision });
    if (args.action !== "fill" || !Number.isSafeInteger(args.tabId) || args.tabId < 1 ||
        !["contact", "shipping", "both"].includes(args.fields) || !Number.isInteger(args.revision)) {
      throw new Error("Choose the checkout tab, merchant origin, fields and current Wallet profile revision.");
    }
    const tab = await this.#resolveBrowserForTab(args.tabId, "native");
    checkTurn(this.ws, ctx);
    if (tab.browserDeviceId !== "native" || !tab.tabOrigin.startsWith("https://") || tab.tabOrigin !== args.origin)
      throw new Error("The selected checkout has changed. Check the merchant and tab again.");
    const profile = walletProfile(this.ws);
    if (profile.revision !== args.revision) throw new Error("Wallet changed. Check available addresses again.");
    const address = args.fields === "contact" ? null : profile.addresses.find(a => a.id === (args.addressId ?? profile.defaultAddressId));
    if (!address && args.fields !== "contact") throw new Error("Choose a saved shipping address or add one in Wallet.");
    const contact = args.fields === "shipping" ? {} : profile.contact;
    const bridge = this.#browserBridge();
    if (!bridge?.paymentProfileFill) throw new Error("Update the built-in browser to use a Wallet profile.");
    const { label, id, ...shipping } = address ?? {};
    const values = [...Object.values(contact), ...Object.values(shipping)].filter(v => typeof v === "string" && v.length >= 4);
    this.ws.secureInputs?.rememberSecrets?.(values, 1800000);
    const controller = new AbortController();
    this.#creating.set(controller, ctx.chat.id);
    try {
      const result = await bridge.paymentProfileFill("native", { tabId: tab.tabId, origin: tab.tabOrigin, contact,
        address: address ? shipping : null }, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
      checkTurn(this.ws, ctx);
      const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
      return JSON.stringify({ contactFilled: count(result?.contactFilled), addressFilled: count(result?.addressFilled), submitted: false,
        message: "Check the final delivery option and total again before requesting purchase approval." });
    } catch { throw new Error("Inspect this tab again. Open the missing contact or shipping fields and check what was already filled before continuing."); }
    finally { this.#creating.delete(controller); }
  }

  tools(bot, chat, run, task, { catalog = false } = {}) {
    if (!catalog && !ownerTurn(this.ws, chat, run, task)) return [];
    const ctx = { bot, chat, run, task };
    const tool = (name, description, properties, required, handler) => defineTool(name, {
      family: "payments", description, parameters: { type: "object", additionalProperties: false, properties, required },
      handler: async (args) => {
        checkTurn(this.ws, ctx);
        if (name === "payment_status" || name === "payment_cancel") {
          if (typeof args.handle === 'string' && args.handle.startsWith('handoff_')) {
            const working = this.ws.workingTab;
            const offer = working?.checkout;
            if (!offer || args.handle !== offer.id || offer.botId !== bot.id || offer.chatId !== chat.id || offer.forkId !== chat.activeFork) {
              throw new Error('That checkout handoff is no longer active in this chat.');
            }
            const canceled = name === 'payment_cancel' && await working.releaseCheckout(offer.id);
            return JSON.stringify({ handle: offer.id, status: canceled ? 'canceled' : 'manual_step', ordered: false, submitted: false,
              message: canceled ? 'Take a fresh snapshot of the checkout tab.' : 'Wait for the owner to finish verification in this tab.' });
          }
          for (const id of this.plans.jobs.keys()) {
            const p = this.plans.get(id);
            if (p?.handle !== args.handle || p.botId !== bot.id || p.chatId !== chat.id || p.forkId !== chat.activeFork) continue;
            if (name === "payment_status") return JSON.stringify({ handle: p.handle, status: "scheduled", ordered: false, expiresAt: p.end });
            const result = this.plans.cancel(id, chat.id);
            const state = this.#handles.get(p.handle) ?? { ...p, bot, chat, run: { id: p.runId }, amount: p.order.amount, currency: p.order.currency,
              localCard: true, intent: "purchase", posted: true };
            Object.assign(state, { status: "canceled", note: "Order plan canceled. Nothing was submitted." });
            this.#post(state);
            return JSON.stringify(result);
          }
          if (name === "payment_status") {
            const receipt = this.receipts.status(args.handle, chat, bot);
            const live = this.#handles.get(args.handle);
            if (receipt && (receipt.ordered || !live || live.expiresAt <= this.now())) return JSON.stringify(receipt);
          }
          const replaced = this.#replaced(args.handle, chat, bot);
          if (replaced) return replaced;
        }
        const state = ["payment_request", "payment_profile"].includes(name) ? null : this.#lookupHandle(args.handle, chat, bot);
        if (state?.shop) throw new Error('Use the current Wallet review or check Shop orders in Wallet.');
        // Terminal reviews can be read in a later owner turn on the same fork.
        // No polling, credential access or resumed execution is possible here.
        if (name === "payment_status" && state.forkId === chat.activeFork && !state.dispatched &&
            ["invalid", "denied", "canceled", "expired", "failed"].includes(state.status)) return this.#result(state);
        if (state && state.task !== task && name !== "payment_cancel" && !(name === "payment_status" && state.dispatched)) {
          throw new Error("This approval belongs to a different turn.");
        }
        try {
          return await handler(args, state);
        } catch (err) {
          const message = redactPaymentSecrets(err?.message || "Payment failed.");
          const safe = new Error(this.ws.secureInputs?.scrubRecent?.(message) ?? message);
          if (err?.secretTabProtected) safe.secretTabProtected = true;
          if (err?.secureCode) safe.secureCode = err.secureCode;
          if (err?.code) safe.code = err.code;
          throw safe;
        }
      },
    });
    return [
      tool("payment_request", "Only for explicit owner requests. For a final ACP purchase use intent purchase, shared_payment_token and merchant handle instead of tabId. Match quote amount, currency and test mode. Browser orders require tabId. For saved cards use wallet with intent purchase and browser native. Both wallet and Link card require merchantName and merchantUrl. Wait for final owner approval in Wallet or Link. Only ordered:true confirms purchase. Never click Pay separately. If retry:false, report approval and the failure stage or check the receipt. Do not request approval again for unchanged checkout.",
        requestFields, ["intent", "credentialType", "amount", "context"], (args) => this.#request(ctx, args)),
      tool("payment_profile", "Check saved Wallet contact and address choices before asking for checkout details. For an owner-requested checkout, fill only missing contact or shipping fields in the selected native browser tab. Use the exact HTTPS origin and revision from check. Never submits an order.",
        { action: { type: "string", enum: ["check", "fill"] }, tabId: tabIdSchema, origin: text, revision: { type: "integer", minimum: 0 },
          fields: { type: "string", enum: ["contact", "shipping", "both"] }, addressId: text }, ["action"], args => this.#profile(ctx, args)),
      tool("payment_status", "Check a Wallet or Link approval, reconcile a merchant receipt or check a manual_step using handoff.id as the handle. Approval alone does not confirm a purchase. Changed orders need a new review.",
        { handle: text, ...waitFields }, ["handle"], (args, state) => {
          if (args.updateAmount !== undefined) {
            this.#stop(state, "invalid");
            throw new Error("A changed order needs fresh review and approval.");
          }
          if (["submitted", "uncertain"].includes(state.status)) return this.#reconcile(state, undefined, ctx);
          return this.#poll(state, { ...args, waitForApproval: args.waitForApproval === true });
        }),
      tool("payment_cancel", "Stop an open checkout and cancel its Link spend request. To withdraw an abandoned manual_step, pass handoff.id as the handle. This cannot end private control.", { handle: text }, ["handle"], (_, state) => this.#cancel(state)),
      tool("payment_fill", "Resume a manually deferred, owner-reviewed checkout on the exact tab. Only a reviewed purchase may submit. Never retry after dispatch.",
        { handle: text, tabId: tabIdSchema, browser: text, submit: { type: "boolean" } }, ["handle", "tabId"], (args, state) => this.#fill(state, args)),
    ];
  }
}
