// Agent Payment tools (Stripe Link Agent Wallet): payment_request, payment_status,
// payment_cancel, payment_fill.
//
// Security invariants:
// 1. Offered ONLY in interactive, private owner chats. Withheld in routines, tasks, workflows,
//    helpers, subagents, panel refreshes, and member / multi-person chats.
// 2. Model context NEVER receives PAN, CVC, Link Pay Token, or OAuth tokens. The model gets an
//    opaque handle plus safe metadata (status, amount, currency, merchant, card brand/last4).
// 3. Credentials (Link Pay Token in PR 1, virtual card in PR 2) are fetched from Link at the
//    exact point of use inside `payment_fill`, sent straight to the paired browser extension over
//    the internal sealed `payment.lptFill` / `payment.cardFill` ask, and immediately wiped in
//    memory.
// 4. Final-submit guard: `payment_fill { submit: true }` refuses to click "Pay" unless the cart
//    total read from the checkout page by the host/extension equals the approved spend-request
//    amount (±0 minor units). On mismatch it refuses and tells the model to update the spend
//    request and get re-approval.
// 5. Approval UX: posts and updates an A2UI v1.0 approval card in the chat with an "Open in Link"
//    button (openUrl) and live status updates across desktop and phone.
import { randomUUID } from "node:crypto";
import { defineTool } from "./providers/provider.mjs";
import { applyBotA2uiMessages } from "./a2ui-host.mjs";
import { A2UI_BOTKINS_CATALOG_ID, A2UI_VERSION } from "./link/a2ui.mjs";
import {
  CARD_VALIDITY_MS,
  LINK_APPROVAL_HOSTS,
  LINK_EXTERNAL_HOSTS,
  LPT_VALIDITY_MS,
  formatMinorUnits,
  normalizeCardBrand,
  redactPaymentSecrets,
  sanitizeSpendRequestForModel,
  shouldContinuePolling,
  validateLinkExternalUrl,
  validateSpendRequestInput,
} from "./link-wallet.mjs";
import { turnLive } from "./child-work.mjs";

const HANDLE_TTL_MS = 35 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_POLL_TIMEOUT_MS = 120_000;
const MAX_CARD_SCRUB_TTL_MS = 24 * 60 * 60_000;

function isLoopbackHost(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

function parseExactAllowedOrigin(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (!parsed.origin || parsed.origin === "null") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  return parsed;
}

function urlOrigin(rawUrl) {
  const parsed = parseExactAllowedOrigin(rawUrl);
  return parsed ? parsed.origin : "";
}

/**
 * Verifies that a target browser tab is permitted to receive a virtual card for this spend request:
 * - Compares exact parsed origin (`scheme + host + port`), rejecting URL credentials, sibling
 *   subdomains, different ports, and credential aliases.
 * - Allows `https:` only, or loopback `http:` only when both tab and approved origin are loopback.
 * - Any separate checkout origin must have been explicitly pinned at approval time (`pinnedTabOrigin`).
 */
export function isCardCheckoutTabAllowed(tabUrl, merchantUrl, pinnedTabOrigin = null) {
  const parsedTab = parseExactAllowedOrigin(tabUrl);
  if (!parsedTab) return false;
  const expectedRaw = pinnedTabOrigin || merchantUrl;
  const parsedExpected = parseExactAllowedOrigin(expectedRaw);
  if (!parsedExpected) return false;
  if (parsedTab.protocol !== parsedExpected.protocol) return false;
  if (parsedTab.protocol === "http:") {
    if (!isLoopbackHost(parsedTab.hostname) || !isLoopbackHost(parsedExpected.hostname)) return false;
  } else if (parsedTab.protocol !== "https:") {
    return false;
  }
  return parsedTab.origin === parsedExpected.origin;
}

function buildPanScrubVariants(panDigits) {
  const digits = String(panDigits || "").replace(/\D/g, "");
  if (digits.length < 12) return [];
  const variants = new Set([digits]);
  const groups4 = digits.match(/.{1,4}/g) || [];
  if (groups4.length > 1) {
    variants.add(groups4.join(" "));
    variants.add(groups4.join("-"));
  }
  if (digits.length === 15) {
    const amex = [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10)];
    variants.add(amex.join(" "));
    variants.add(amex.join("-"));
  }
  return [...variants];
}

function computeCardSecretTtlMs(validUntil, now) {
  if (typeof validUntil === "string" && validUntil.trim()) {
    const parsed = Date.parse(validUntil);
    if (Number.isFinite(parsed) && parsed > now) {
      return Math.max(LPT_VALIDITY_MS, Math.min(MAX_CARD_SCRUB_TTL_MS, parsed - now + 60_000));
    }
  }
  return CARD_VALIDITY_MS;
}

export function zeroCardObject(card) {
  if (!card || typeof card !== "object") return;
  const stringFields = [
    "number",
    "cvc",
    "cvv",
    "security_code",
    "cardholderName",
    "cardholder_name",
    "postalCode",
    "postal_code",
    "last4",
    "brand",
    "valid_until",
  ];
  for (const field of stringFields) {
    if (field in card) {
      card[field] = "";
      delete card[field];
    }
  }
  const numFields = ["expMonth", "expYear", "exp_month", "exp_year"];
  for (const field of numFields) {
    if (field in card) {
      card[field] = 0;
      delete card[field];
    }
  }
  if (card.billing_address && typeof card.billing_address === "object") {
    for (const key of Object.keys(card.billing_address)) {
      const val = card.billing_address[key];
      if (typeof val === "string") card.billing_address[key] = "";
      else if (typeof val === "number") card.billing_address[key] = 0;
      delete card.billing_address[key];
    }
    delete card.billing_address;
  }
}

function verifyApprovedSpendRequestMatchesState(retrieved, state, { log = (line) => console.warn(line) } = {}) {
  const safeId =
    typeof state?.spendRequestId === "string" && /^(?:lsrq|sr|si)_[A-Za-z0-9_-]{1,80}$/.test(state.spendRequestId.trim())
      ? state.spendRequestId.trim()
      : "redacted";
  const fail = (field, reason, message) => {
    if (typeof log === "function") {
      log(
        `[agent-payments] approved_spend_request_terms_mismatch: ` +
          `field=${field} reason=${reason} spendRequestId=${safeId} ` +
          `expectedCredentialType=${state?.credentialType || "unknown"} expectedTest=${state?.test === true}`,
      );
    }
    throw new Error(message);
  };
  if (!retrieved || typeof retrieved !== "object") {
    fail("response", "not_found", "Spend request was not found in Link.");
  }
  if (typeof retrieved.id !== "string" || !retrieved.id.trim() || retrieved.id.trim() !== String(state.spendRequestId)) {
    fail("id", typeof retrieved.id === "string" && retrieved.id.trim() ? "mismatch" : "missing", "Refused payment fill: retrieved spend request ID does not match the approved handle.");
  }
  if (retrieved.status !== "approved") {
    // Fixed error message so arbitrary upstream status strings cannot leak pre-registration.
    fail("status", "not_approved", "Cannot fill checkout: spend request is not approved.");
  }
  const retrievedType = typeof retrieved.credential_type === "string" ? retrieved.credential_type.trim() : "";
  if (retrievedType !== state.credentialType) {
    fail("credential_type", retrievedType ? "mismatch" : "missing", "Refused payment fill: retrieved credential type does not match the approved spend request.");
  }
  if (
    retrieved.amount === null ||
    retrieved.amount === undefined ||
    retrieved.amount === "" ||
    !Number.isInteger(Number(retrieved.amount)) ||
    Number(retrieved.amount) !== Number(state.amount)
  ) {
    const missing = retrieved.amount === null || retrieved.amount === undefined || retrieved.amount === "";
    fail("amount", missing ? "missing" : "mismatch", "Refused payment fill: retrieved approved amount does not match local spend request state.");
  }
  if (typeof retrieved.currency !== "string" || retrieved.currency.trim().toLowerCase() !== state.currency) {
    const missing = typeof retrieved.currency !== "string" || !retrieved.currency.trim();
    fail("currency", missing ? "missing" : "mismatch", "Refused payment fill: retrieved approved currency does not match local spend request state.");
  }
  if (state.credentialType === "card") {
    if (typeof retrieved.merchant_url !== "string" || !retrieved.merchant_url.trim() || !state.merchantUrl) {
      fail("merchant_url", "missing", "Refused payment fill: retrieved merchant URL is missing or does not match the approved merchant origin.");
    }
    const retrievedOrigin = urlOrigin(retrieved.merchant_url);
    const stateOrigin = urlOrigin(state.merchantUrl);
    if (!retrievedOrigin || !stateOrigin || retrievedOrigin !== stateOrigin) {
      fail("merchant_url", "origin_mismatch", "Refused payment fill: retrieved merchant URL does not match the approved merchant origin.");
    }
  } else if (state.credentialType === "link_pay_token") {
    if (
      typeof retrieved.merchant_account_id !== "string" ||
      !retrieved.merchant_account_id.trim() ||
      !state.merchantAccountId ||
      retrieved.merchant_account_id.trim() !== String(state.merchantAccountId).trim()
    ) {
      const missing = typeof retrieved.merchant_account_id !== "string" || !retrieved.merchant_account_id.trim();
      fail("merchant_account_id", missing ? "missing" : "mismatch", "Refused payment fill: retrieved merchant account ID does not match the approved spend request.");
    }
  }
  const expectedTest = state.test === true;
  if (retrieved.test !== undefined && retrieved.test !== null && typeof retrieved.test !== "boolean") {
    fail("test_mode", "invalid_test_flag_type", "Refused payment fill: retrieved test mode flag does not match the approved spend request.");
  }
  if (retrieved.livemode !== undefined && retrieved.livemode !== null && typeof retrieved.livemode !== "boolean") {
    fail("test_mode", "invalid_livemode_flag_type", "Refused payment fill: retrieved livemode flag does not match the approved spend request.");
  }
  const hasExplicitTest = typeof retrieved.test === "boolean";
  const hasExplicitLivemode = typeof retrieved.livemode === "boolean";
  if (hasExplicitTest && retrieved.test !== expectedTest) {
    fail("test_mode", "test_flag_mismatch", "Refused payment fill: retrieved test mode flag does not match the approved spend request.");
  }
  if (hasExplicitLivemode && retrieved.livemode === expectedTest) {
    fail("test_mode", "livemode_flag_mismatch", "Refused payment fill: retrieved livemode flag does not match the approved spend request.");
  }
  const providerModeConfirmed = hasExplicitTest || hasExplicitLivemode;
  const mode = providerModeConfirmed
    ? (expectedTest ? "test" : "live")
    : (expectedTest ? "unconfirmed_test" : "unconfirmed_live");
  return { test: expectedTest, providerModeConfirmed, mode };
}

const text = { type: "string" };

const lineItemSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name"],
  properties: {
    name: text,
    quantity: { type: "integer", minimum: 1 },
    unitAmount: { type: "integer", minimum: 0 },
    unit_amount: { type: "integer", minimum: 0 },
    description: text,
    sku: text,
    url: text,
    imageUrl: text,
    productUrl: text,
  },
};

const totalSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "displayText", "amount"],
  properties: {
    type: {
      type: "string",
      enum: [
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
      ],
    },
    displayText: text,
    amount: { type: "integer" },
  },
};

function cleanLine(s, limit = 140) {
  if (typeof s !== "string") return "";
  return s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, limit);
}

function browserLabel(device) {
  const name = cleanLine(device?.name, 80);
  if (name) return name;
  const parts = [cleanLine(device?.browser, 40), cleanLine(device?.profile, 60)].filter(Boolean);
  return parts.join(" ") || cleanLine(device?.id, 40) || "Connected browser";
}

function pickBrowser(browsers, selector) {
  const query = cleanLine(selector, 120);
  if (!query) return null;
  const byId = browsers.find((d) => d.id === query);
  if (byId) return byId;
  const lower = query.toLowerCase();
  const exact = browsers.filter((d) => (d.name || "").toLowerCase() === lower || (d.profile || "").toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  const partial = browsers.filter((d) => (d.name || "").toLowerCase().includes(lower) || (d.profile || "").toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  return null;
}

function statusBadgeFor(status) {
  switch (status) {
    case "approved":
    case "submitted":
    case "succeeded":
      return { label: status === "approved" ? "Approved" : status === "succeeded" ? "Paid" : "Submitted", tone: "positive" };
    case "denied":
    case "failed":
      return { label: status === "denied" ? "Denied" : "Failed", tone: "negative" };
    case "expired":
    case "canceled":
      return { label: status === "expired" ? "Expired" : "Canceled", tone: "neutral" };
    case "requires_action":
      return { label: "Action needed", tone: "warning" };
    default:
      return { label: "Waiting for approval", tone: "accent" };
  }
}

/**
 * Builds A2UI v1.0 messages for the Link spend-request approval card (renders on desktop and phone).
 * Contains only safe metadata + the approval_url button (openUrl). Never contains credentials.
 */
export function buildPaymentApprovalA2uiMessages({
  surfaceId,
  merchant,
  amount,
  currency,
  context,
  status,
  approvalUrl,
  actionUrl,
  spendRequestId,
  credentialType,
  cardBrand,
  cardLast4,
  test = false,
  note,
  isUpdate = false,
  allowLoopback = false,
}) {
  const badge = statusBadgeFor(status);
  const formatted = formatMinorUnits(amount, currency);
  const rawOpenTarget = actionUrl || approvalUrl || "";
  const openTarget = rawOpenTarget
    ? validateLinkExternalUrl(rawOpenTarget, LINK_EXTERNAL_HOSTS, { allowLoopback, strict: false }) || ""
    : "";
  const showOpenBtn = Boolean(
    openTarget && ["created", "pending_approval", "requires_action"].includes(status),
  );
  const summaryParts = [
    `${merchant} · ${formatted}`,
    credentialType === "link_pay_token" ? "Link Pay Token" : "Link virtual card",
    test ? "Test mode" : null,
    cardBrand && cardLast4 ? `${cardBrand} •••• ${cardLast4}` : null,
  ].filter(Boolean);

  const components = [
    {
      id: "root",
      component: "Card",
      child: "body",
    },
    {
      id: "body",
      component: "Column",
      children: [
        "header_row",
        "amount_metric",
        "context_text",
        ...(note ? ["note_text"] : []),
        ...(showOpenBtn ? ["open_btn"] : []),
        "footer_meta",
      ],
    },
    {
      id: "header_row",
      component: "Row",
      justify: "spaceBetween",
      align: "center",
      children: ["title_text", "status_badge"],
    },
    {
      id: "title_text",
      component: "Text",
      text: "Approve purchase in Link",
      variant: "h4",
    },
    {
      id: "status_badge",
      component: "StatusBadge",
      label: badge.label,
      tone: badge.tone,
    },
    {
      id: "amount_metric",
      component: "Metric",
      label: summaryParts.join(" · "),
      value: formatted,
    },
    {
      id: "context_text",
      component: "Text",
      text: cleanLine(context, 400),
      variant: "body",
    },
    ...(note
      ? [
          {
            id: "note_text",
            component: "Text",
            text: cleanLine(note, 260),
            variant: "caption",
          },
        ]
      : []),
    ...(showOpenBtn
      ? [
          {
            id: "open_btn",
            component: "Button",
            child: "open_btn_label",
            variant: "primary",
            action: {
              functionCall: {
                "@call": "openUrl",
                args: { url: openTarget },
              },
            },
          },
          {
            id: "open_btn_label",
            component: "Text",
            text: status === "requires_action" ? "Continue in Link" : "Open in Link",
          },
        ]
      : []),
    {
      id: "footer_meta",
      component: "Text",
      text: `Request ${cleanLine(spendRequestId, 64)} · Approved inside Link — Botkins never sees your card number or token.`,
      variant: "caption",
    },
  ];

  const messages = [];
  if (!isUpdate) {
    messages.push({
      version: A2UI_VERSION,
      createSurface: {
        surfaceId,
        catalogId: A2UI_BOTKINS_CATALOG_ID,
      },
    });
  }
  messages.push({
    version: A2UI_VERSION,
    updateComponents: {
      surfaceId,
      components,
    },
  });
  return messages;
}

export class AgentPayments {
  #handles = new Map(); // handle -> { handle, spendRequestId, chatId, botId, botName, credentialType, amount, currency, merchantName, merchantUrl, merchantAccountId, tabId, browserDeviceId, tabOrigin, surfaceId, approvalUrl, context, status, createdAt, expiresAt }
  #inFlight = new Map(); // AbortController -> chatId

  constructor(
    ws,
    {
      linkWallet,
      browserTools,
      pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
      pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
      now = Date.now,
    } = {},
  ) {
    this.ws = ws;
    this.linkWallet = linkWallet;
    this.browserTools = browserTools;
    this.pollIntervalMs = pollIntervalMs;
    this.pollTimeoutMs = pollTimeoutMs;
    this.now = now;
  }

  getWallet() {
    return typeof this.linkWallet === "function" ? this.linkWallet() : this.linkWallet ?? null;
  }

  #browserBridge() {
    return typeof this.browserTools === "function" ? this.browserTools() : this.browserTools ?? null;
  }

  cancel(chatId) {
    for (const [controller, id] of this.#inFlight) {
      if (!chatId || id === chatId) controller.abort();
    }
  }

  async #resolveBrowserForTab(tabId, browserSelector) {
    const bridge = this.#browserBridge();
    if (!bridge) {
      throw new Error("No connected Botkins browser extension is available.");
    }
    const devices = typeof bridge.devices === "function"
      ? (bridge.devices() || []).filter((d) => d && d.kind !== "native" && d.connected && d.enabled !== false)
      : [];
    if (!devices.length) {
      throw new Error("No connected Botkins Chromium extension is enabled on this host. Connect the extension and try again.");
    }
    let candidates = devices;
    if (browserSelector) {
      const picked = pickBrowser(devices, browserSelector);
      if (!picked) {
        const available = devices.map((d) => `${browserLabel(d)} (${d.id})`).join(", ");
        throw new Error(`Could not match browser "${browserSelector}". Connected browsers: ${available}.`);
      }
      candidates = [picked];
    }
    const hits = [];
    for (const device of candidates) {
      try {
        const res = await bridge.call("browser_tabs", { browser: device.id });
        const tabs = Array.isArray(res?.tabs) ? res.tabs : [];
        const match = tabs.find((t) => t.id === tabId);
        if (match) hits.push({ device, tab: match });
      } catch {}
    }
    if (hits.length === 0) {
      throw new Error(`Tab ${tabId} is not open or not eligible in the connected browser.`);
    }
    if (hits.length > 1) {
      const choices = hits.map(({ device }) => `${browserLabel(device)} (${device.id})`).join(", ");
      throw new Error(`Tab ${tabId} matches more than one browser (${choices}). Specify browser as well.`);
    }
    const { device, tab } = hits[0];
    let origin = "";
    try {
      origin = new URL(tab.url || "").origin;
    } catch {}
    return {
      deviceId: device.id,
      browserLabel: browserLabel(device),
      tabId: tab.id,
      tabUrl: tab.url || "",
      tabOrigin: origin,
      tabTitle: cleanLine(tab.title, 140),
    };
  }

  #postApprovalCard(bot, chat, run, state, { isUpdate = false } = {}) {
    try {
      const wallet = this.getWallet();
      const allowLoopback = Boolean(wallet?.allowsLoopbackExternalUrls?.());
      const messages = buildPaymentApprovalA2uiMessages({
        surfaceId: state.surfaceId,
        merchant: state.merchantName || state.merchantAccountId || "Stripe Checkout",
        amount: state.amount,
        currency: state.currency,
        context: state.context,
        status: state.status,
        approvalUrl: state.approvalUrl,
        actionUrl: state.actionUrl,
        spendRequestId: state.spendRequestId,
        credentialType: state.credentialType,
        cardBrand: state.cardBrand,
        cardLast4: state.cardLast4,
        test: state.test === true,
        note: state.note,
        isUpdate,
        allowLoopback,
      });
      applyBotA2uiMessages(this.ws, bot, chat, run, messages, { allowMembers: false });
    } catch {
      // Never break payment execution if A2UI surface attachment is unavailable in a minimal test harness.
    }
  }

  #scrubError(err, extraSecrets = [], extraCvcs = []) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    let msg = redactPaymentSecrets(rawMsg, extraSecrets, extraCvcs);
    if (this.ws.secureInputs?.scrubRecent) {
      msg = this.ws.secureInputs.scrubRecent(msg);
    }
    const out = new Error(msg);
    if (err && typeof err === "object" && "code" in err) out.code = err.code;
    if (err && typeof err === "object" && "secureCode" in err) out.secureCode = err.secureCode;
    if (err && typeof err === "object" && err.secretTabProtected === true) out.secretTabProtected = true;
    return out;
  }

  #lookupHandle(handle, chat, bot) {
    const clean = typeof handle === "string" ? handle.trim() : "";
    const entry = clean ? this.#handles.get(clean) : null;
    if (!entry || entry.chatId !== chat.id || entry.botId !== bot.id) {
      throw new Error("Unknown or expired payment handle for this chat.");
    }
    if (entry.expiresAt <= this.now()) {
      this.#handles.delete(clean);
      throw new Error("Payment handle has expired.");
    }
    return entry;
  }

  /**
   * Verify an active checkout payment handle (`pay_<uuid>`) for interoperability with protected OTP
   * handles (`secure-input.mjs`), enforcing the same chat, bot, active non-canceled status,
   * established checkout origin, and pinned browser/tab without exposing payment credentials.
   */
  verifyCheckoutHandle(handle, { chatId, botId, origin, browserDeviceId = null, tabId = null } = {}) {
    const clean = typeof handle === "string" ? handle.trim() : "";
    const entry = clean ? this.#handles.get(clean) : null;
    if (!entry || entry.chatId !== chatId || entry.botId !== botId) {
      throw new Error("Unknown or expired payment handle for this chat.");
    }
    if (entry.expiresAt <= this.now()) {
      this.#handles.delete(clean);
      throw new Error("Payment handle has expired.");
    }
    const status = String(entry.status ?? "created").trim().toLowerCase();
    const ACTIVE_STATUSES = new Set(["created", "pending_approval", "requires_action", "approved", "filled", "pending_otp"]);
    if (!ACTIVE_STATUSES.has(status)) {
      throw new Error(`Payment handle is no longer active (${status}).`);
    }
    if (!entry.browserDeviceId || typeof entry.browserDeviceId !== "string" || entry.tabId == null || !Number.isInteger(entry.tabId) || entry.tabId < 1) {
      throw new Error("Payment handle is not bound to a concrete checkout browser tab; bind or fill the checkout tab first.");
    }
    let pinnedOrigin = "";
    if (entry.tabOrigin) {
      try {
        const parsed = new URL(entry.tabOrigin);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") pinnedOrigin = parsed.origin;
      } catch {
        pinnedOrigin = "";
      }
    }
    if (!pinnedOrigin) {
      throw new Error("Payment handle does not have an established checkout origin.");
    }
    if (!origin || pinnedOrigin !== origin) {
      throw new Error(`Payment handle is pinned to ${pinnedOrigin}, not ${origin || "unknown"}.`);
    }
    if (browserDeviceId != null && entry.browserDeviceId !== browserDeviceId) {
      throw new Error("Target browser does not match the active checkout payment handle's pinned browser.");
    }
    if (tabId != null && entry.tabId !== tabId) {
      throw new Error("Target tab does not match the active checkout payment handle's pinned tab.");
    }
    return {
      handle: clean,
      origin: pinnedOrigin,
      tabId: entry.tabId,
      browserDeviceId: entry.browserDeviceId,
      status,
    };
  }

  /**
   * Payment tools offered ONLY in an interactive, private owner chat.
   * Withheld in routines, tasks, workflows, helpers, subagents, panel refreshes, and member chats.
   */
  tools(bot, chat, run, task, { catalog = false } = {}) {
    if (
      !catalog &&
      (!task ||
        !run ||
        chat.helper ||
        chat.subagent ||
        chat.channel ||
        chat.temporary ||
        run.panelId ||
        run.scheduleId != null ||
        run.taskId ||
        run.workflowRunId ||
        run.reaction ||
        run.proactive ||
        run.recovery?.proactiveCheck ||
        task.unattended)
    ) {
      return [];
    }

    const active = () => {
      if (task.stopped || task.ended || this.ws.closing || !turnLive(this.ws, chat, task)) {
        throw new Error("This turn has ended.");
      }
    };

    const privateOwnerChat = () => {
      if (chat.channel || chat.subagent || chat.temporary || chat.helper) return false;
      if (run?.reaction || run?.proactive || run?.recovery?.proactiveCheck) return false;
      if (typeof this.ws.accessForTurn === "function" && this.ws.accessForTurn(chat, task)?.member) return false;
      if (typeof this.ws.peopleOf === "function") {
        try {
          const people = this.ws.peopleOf(chat.id);
          if (!people || !Array.isArray(people.invited) || people.invited.length !== 0) return false;
        } catch {
          return false;
        }
      }
      return true;
    };

    if (!catalog && !privateOwnerChat()) {
      return [];
    }

    const checkPrivate = () => {
      active();
      if (!privateOwnerChat()) {
        throw new Error("Agent payments are only allowed in an interactive private owner chat.");
      }
    };

    const paymentRequest = defineTool("payment_request", {
      family: "payments",
      description:
        "Create a Stripe Link spend request for the person to approve inside Link, display an inline approval card with an Open in Link button, and poll for approval. For Stripe checkouts supporting Link Pay Token, pass credentialType: \"link_pay_token\" and tabId (Botkins reads the merchant account directly from the checkout tab). For virtual cards, pass credentialType: \"card\" with merchantName and merchantUrl. Amount is in minor units (max 50000 cents USD) and context must be at least 100 characters explaining what is being bought and why. Returns an opaque handle, status, amount, merchant, and brand/last4 only — never a card number, CVC, or token.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["credentialType", "amount", "context"],
        properties: {
          credentialType: { type: "string", enum: ["link_pay_token", "card"] },
          amount: { type: "integer", minimum: 1, description: "Amount in minor units (e.g. 3500 for $35.00 USD; max 50000 cents USD)." },
          currency: { type: "string", description: "Three-letter ISO currency code (default usd)." },
          merchantName: { type: "string", description: "Required for card requests; omit for link_pay_token." },
          merchantUrl: { type: "string", description: "Required for card requests; omit for link_pay_token." },
          tabId: { type: "integer", minimum: 1, description: "Required for link_pay_token (optional for card to pin the checkout tab origin)." },
          browser: { type: "string", description: "Optional browser extension name or ID when multiple browsers are connected." },
          test: { type: "boolean", description: "Link test mode (virtual cards only). Returns test card credentials without charging a real payment method." },
          context: { type: "string", minLength: 100, description: "At least 100 characters describing what is being purchased and why (shown to the user in Link)." },
          lineItems: { type: "array", items: lineItemSchema },
          totals: { type: "array", items: totalSchema },
          idempotencyKey: { type: "string", description: "Optional idempotency key (1-255 bytes, no PII)." },
          paymentDetails: { type: "string", description: "Optional eligible payment method ID." },
          waitForApproval: { type: "boolean", description: "Poll for approval after posting the card (default true)." },
          pollTimeoutSec: { type: "integer", minimum: 5, maximum: 600, description: "How long to wait before returning POLLING_TIMEOUT (default 120s)." },
        },
      },
      handler: async (args) => {
        checkPrivate();
        const wallet = this.getWallet();
        if (!wallet || !wallet.isConnected()) {
          throw new Error("Link wallet is not connected. Ask the user to connect Link in Settings › Credentials or run `botkins payments connect`.");
        }

        // Validate input upfront before touching the browser or Link API.
        const validated = validateSpendRequestInput(args);
        let tabInfo = null;
        let merchantAccountId = validated.merchantAccountId;
        let merchantLabel = validated.merchantName || "";

        if (validated.credentialType === "link_pay_token") {
          const bridge = this.#browserBridge();
          if (validated.tabId != null) {
            tabInfo = await this.#resolveBrowserForTab(validated.tabId, validated.browser);
            checkPrivate();
            if (typeof bridge?.paymentInspect !== "function") {
              throw new Error("The connected browser extension does not support Link Pay Token inspection. Update the extension.");
            }
            const inspected = await bridge.paymentInspect(tabInfo.deviceId, {
              tabId: tabInfo.tabId,
              origin: tabInfo.tabOrigin,
            });
            if (!inspected?.supported || !inspected?.merchantAccountId) {
              throw new Error(
                inspected?.reason ||
                  "This checkout page does not expose Link Pay Token support (WebMCP get_link_pay_token_merchant or data-stripe-merchant-account). Use a virtual card instead.",
              );
            }
            merchantAccountId = inspected.merchantAccountId;
            merchantLabel = cleanLine(inspected.merchantName || tabInfo.tabTitle || merchantAccountId, 120);
          }
          if (!merchantAccountId) {
            throw new Error("Could not determine the Stripe merchant account ID from the checkout page.");
          }
        } else if (validated.tabId != null) {
          tabInfo = await this.#resolveBrowserForTab(validated.tabId, validated.browser);
          checkPrivate();
          if (!isCardCheckoutTabAllowed(tabInfo.tabUrl, validated.merchantUrl, null)) {
            throw new Error(
              `Refused payment request: tab ${validated.tabId} (${tabInfo.tabOrigin}) does not match merchantUrl (${validated.merchantUrl}).`,
            );
          }
        }

        const controller = new AbortController();
        this.#inFlight.set(controller, chat.id);
        try {
          const { request: created, providerModeConfirmed = false } = await wallet.createSpendRequest(
            {
              ...validated,
              ...(merchantAccountId && { merchantAccountId }),
            },
            { signal: controller.signal },
          );
          checkPrivate();

          const allowLoopback = Boolean(wallet.allowsLoopbackExternalUrls?.());
          let approvalUrl = created.approval_url || created.approval_link || "";
          if (approvalUrl) {
            approvalUrl = validateLinkExternalUrl(approvalUrl, LINK_APPROVAL_HOSTS, { allowLoopback, strict: true });
          } else if (["created", "pending_approval"].includes(created.status)) {
            const approval = await wallet.requestApproval(created.id, { signal: controller.signal });
            approvalUrl = approval.approvalUrl;
          }

          const handle = `pay_${randomUUID()}`;
          const surfaceId = `payment_approval_${created.id}`;
          const nextMerchantUrl = validated.merchantUrl || created.merchant_url || tabInfo?.tabUrl || "";
          const nextMerchantAccountId = merchantAccountId || created.merchant_account_id || "";
          const nextTest = validated.test === true;

          // Reject conflicting duplicate spendRequestId against existing handles.
          for (const existing of this.#handles.values()) {
            if (existing.expiresAt <= this.now()) continue;
            if (existing.spendRequestId !== created.id) continue;
            const sameOrigin =
              validated.credentialType !== "card" ||
              urlOrigin(existing.merchantUrl) === urlOrigin(nextMerchantUrl);
            if (
              existing.credentialType !== validated.credentialType ||
              existing.amount !== validated.amount ||
              existing.currency !== validated.currency ||
              existing.test !== nextTest ||
              !sameOrigin ||
              (validated.credentialType === "link_pay_token" && existing.merchantAccountId !== nextMerchantAccountId)
            ) {
              throw new Error(
                "Refused duplicate spend request: an active handle for this spendRequestId has conflicting payment terms.",
              );
            }
          }

          const state = {
            handle,
            spendRequestId: created.id,
            chatId: chat.id,
            botId: bot.id,
            botName: bot.name,
            credentialType: validated.credentialType,
            amount: validated.amount,
            currency: validated.currency,
            merchantName: merchantLabel || created.merchant_name || merchantAccountId || "Merchant",
            merchantUrl: nextMerchantUrl,
            merchantAccountId: nextMerchantAccountId,
            tabId: tabInfo?.tabId ?? validated.tabId ?? null,
            browserDeviceId: tabInfo?.deviceId ?? null,
            tabOrigin: tabInfo?.tabOrigin ?? null,
            surfaceId,
            approvalUrl,
            actionUrl: null,
            context: validated.context,
            status: created.status || "pending_approval",
            cardBrand: normalizeCardBrand(created.card?.brand) ?? null,
            cardLast4: typeof created.card?.last4 === "string" && /^\d{4}$/.test(created.card.last4) ? created.card.last4 : null,
            test: nextTest,
            note: null,
            createdAt: this.now(),
            expiresAt: this.now() + HANDLE_TTL_MS,
          };
          this.#handles.set(handle, state);

          wallet.recordAudit({
            spendRequestId: state.spendRequestId,
            merchant: state.merchantName,
            merchantUrl: state.merchantUrl,
            amount: state.amount,
            currency: state.currency,
            credentialType: state.credentialType,
            status: state.status,
            action: "created",
            chatId: chat.id,
            botId: bot.id,
            botName: bot.name,
            test: state.test,
            providerModeConfirmed,
            mode: providerModeConfirmed
              ? (state.test ? "test" : "live")
              : (state.test ? "unconfirmed_test" : "unconfirmed_live"),
          });

          // Render inline A2UI approval card with Open in Link button.
          this.#postApprovalCard(bot, chat, run, state, { isUpdate: false });

          let finalReq = created;
          let timedOut = false;

          if (args.waitForApproval !== false && shouldContinuePolling(created)) {
            const timeoutMs = args.pollTimeoutSec
              ? Math.min(Math.max(Number(args.pollTimeoutSec) * 1000, 5000), 600_000)
              : this.pollTimeoutMs;

            const pollResult = await wallet.pollSpendRequest(created.id, {
              intervalMs: this.pollIntervalMs,
              timeoutMs,
              signal: controller.signal,
              onAutoResumeAction: (nextAction) => {
                state.status = "requires_action";
                const safeActionUrl = nextAction.action_url
                  ? validateLinkExternalUrl(nextAction.action_url, LINK_EXTERNAL_HOSTS, { allowLoopback, strict: false })
                  : null;
                state.actionUrl = safeActionUrl || state.approvalUrl;
                state.note = "Link needs a quick follow-up action. Click Continue in Link; approval will resume automatically.";
                this.#postApprovalCard(bot, chat, run, state, { isUpdate: true });
              },
            });

            if (pollResult.request) {
              finalReq = pollResult.request;
              state.status = finalReq.status;
              state.cardBrand = normalizeCardBrand(finalReq.card?.brand) ?? state.cardBrand;
              state.cardLast4 =
                (typeof finalReq.card?.last4 === "string" && /^\d{4}$/.test(finalReq.card.last4) ? finalReq.card.last4 : null) ??
                state.cardLast4;
              if (finalReq.status === "requires_action" && finalReq.status_details?.requires_action?.next_action?.action_url) {
                state.actionUrl = validateLinkExternalUrl(
                  finalReq.status_details.requires_action.next_action.action_url,
                  LINK_EXTERNAL_HOSTS,
                  { allowLoopback, strict: false },
                );
              } else if (finalReq.status !== "requires_action") {
                state.actionUrl = null;
              }
              if (pollResult.timedOut) {
                timedOut = true;
                state.note = "Still waiting for approval in Link. Call payment_status on this handle instead of creating a new request.";
              } else if (finalReq.status === "approved") {
                state.note = "Approved in Link. Ready for checkout.";
              } else if (finalReq.status === "denied") {
                state.note = "Declined in Link.";
              } else if (finalReq.status === "expired") {
                state.note = "Approval window expired.";
              } else if (finalReq.status === "canceled") {
                state.note = "Spend request canceled.";
              } else if (finalReq.status === "failed") {
                state.note = finalReq.status_details?.failed?.message || "Payment failed.";
              }
              this.#postApprovalCard(bot, chat, run, state, { isUpdate: true });
            }

            if (!pollResult.aborted) {
              wallet.recordAudit({
                spendRequestId: state.spendRequestId,
                merchant: state.merchantName,
                merchantUrl: state.merchantUrl,
                amount: state.amount,
                currency: state.currency,
                credentialType: state.credentialType,
                status: state.status,
                action: timedOut ? "polling_timeout" : "status_update",
                chatId: chat.id,
                botId: bot.id,
                botName: bot.name,
                cardBrand: state.cardBrand ?? undefined,
                cardLast4: state.cardLast4 ?? undefined,
                test: state.test,
              });
            }
          }

          const safe = sanitizeSpendRequestForModel(finalReq, {
            handle,
            merchantName: state.merchantName,
            merchantUrl: state.merchantUrl,
            merchantAccountId: state.merchantAccountId,
            allowLoopback,
          });
          return JSON.stringify({
            ...safe,
            ...(timedOut && {
              pollingTimeout: true,
              code: "POLLING_TIMEOUT",
              message: "The spend request is still pending approval in Link. Call payment_status with this handle to continue checking — do not create a duplicate request.",
            }),
          });
        } catch (err) {
          throw this.#scrubError(err);
        } finally {
          this.#inFlight.delete(controller);
        }
      },
    });

    const paymentStatus = defineTool("payment_status", {
      family: "payments",
      description:
        "Check (and optionally continue polling) the current status of a Link spend request created earlier in this chat using its opaque handle. Can also update the spend request amount and re-request approval when a checkout total changes before use. Never returns PAN, CVC, or tokens.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["handle"],
        properties: {
          handle: text,
          waitForApproval: { type: "boolean", description: "Continue polling if still pending approval (default false)." },
          pollTimeoutSec: { type: "integer", minimum: 5, maximum: 600 },
          updateAmount: { type: "integer", minimum: 1, description: "Optional new total in minor units (not the delta) to update the spend request and re-request approval." },
        },
      },
      handler: async ({ handle, waitForApproval = false, pollTimeoutSec, updateAmount }) => {
        checkPrivate();
        const wallet = this.getWallet();
        if (!wallet || !wallet.isConnected()) {
          throw new Error("Link wallet is not connected.");
        }
        const state = this.#lookupHandle(handle, chat, bot);
        const allowLoopback = Boolean(wallet.allowsLoopbackExternalUrls?.());
        const controller = new AbortController();
        this.#inFlight.set(controller, chat.id);
        try {
          if (updateAmount !== undefined) {
            const updated = await wallet.updateSpendRequest(
              state.spendRequestId,
              { amount: updateAmount, currency: state.currency },
              { signal: controller.signal },
            );
            state.amount = updateAmount;
            state.status = updated.status || "pending_approval";
            const approval = await wallet.requestApproval(state.spendRequestId, { signal: controller.signal });
            if (approval.approvalUrl) state.approvalUrl = approval.approvalUrl;
            state.note = `Updated total to ${formatMinorUnits(updateAmount, state.currency)}. Re-approval requested in Link.`;
            wallet.recordAudit({
              spendRequestId: state.spendRequestId,
              merchant: state.merchantName,
              merchantUrl: state.merchantUrl,
              amount: state.amount,
              currency: state.currency,
              credentialType: state.credentialType,
              status: state.status,
              action: "updated",
              chatId: chat.id,
              botId: bot.id,
              botName: bot.name,
              test: state.test,
            });
            this.#postApprovalCard(bot, chat, run, state, { isUpdate: true });
          }

          let req = await wallet.retrieveSpendRequest(state.spendRequestId, { signal: controller.signal });
          if (!req) throw new Error("Spend request was not found in Link.");
          let timedOut = false;

          if (waitForApproval && shouldContinuePolling(req)) {
            const timeoutMs = pollTimeoutSec
              ? Math.min(Math.max(Number(pollTimeoutSec) * 1000, 5000), 600_000)
              : this.pollTimeoutMs;
            const pollResult = await wallet.pollSpendRequest(state.spendRequestId, {
              intervalMs: this.pollIntervalMs,
              timeoutMs,
              signal: controller.signal,
              onAutoResumeAction: (nextAction) => {
                state.status = "requires_action";
                const safeActionUrl = nextAction.action_url
                  ? validateLinkExternalUrl(nextAction.action_url, LINK_EXTERNAL_HOSTS, { allowLoopback, strict: false })
                  : null;
                state.actionUrl = safeActionUrl || state.approvalUrl;
                state.note = "Link needs a quick follow-up action. Click Continue in Link.";
                this.#postApprovalCard(bot, chat, run, state, { isUpdate: true });
              },
            });
            if (pollResult.request) req = pollResult.request;
            timedOut = pollResult.timedOut === true;
          }

          state.status = req.status;
          state.cardBrand = normalizeCardBrand(req.card?.brand) ?? state.cardBrand;
          state.cardLast4 =
            (typeof req.card?.last4 === "string" && /^\d{4}$/.test(req.card.last4) ? req.card.last4 : null) ??
            state.cardLast4;
          if (req.status === "requires_action" && req.status_details?.requires_action?.next_action?.action_url) {
            state.actionUrl = validateLinkExternalUrl(
              req.status_details.requires_action.next_action.action_url,
              LINK_EXTERNAL_HOSTS,
              { allowLoopback, strict: false },
            );
          } else if (req.status !== "requires_action") {
            state.actionUrl = null;
          }
          if (req.status === "approved") state.note = "Approved in Link. Ready for checkout.";
          else if (timedOut) state.note = "Still pending approval in Link.";
          this.#postApprovalCard(bot, chat, run, state, { isUpdate: true });

          const safe = sanitizeSpendRequestForModel(req, {
            handle: state.handle,
            merchantName: state.merchantName,
            merchantUrl: state.merchantUrl,
            merchantAccountId: state.merchantAccountId,
            allowLoopback,
          });
          return JSON.stringify({
            ...safe,
            ...(timedOut && {
              pollingTimeout: true,
              code: "POLLING_TIMEOUT",
              message: "The spend request is still pending approval in Link. Check again with payment_status rather than creating a duplicate request.",
            }),
          });
        } catch (err) {
          throw this.#scrubError(err);
        } finally {
          this.#inFlight.delete(controller);
        }
      },
    });

    const paymentCancel = defineTool("payment_cancel", {
      family: "payments",
      description:
        "Cancel an open Link spend request (in created, pending_approval, or approved status) by its opaque handle.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["handle"],
        properties: {
          handle: text,
        },
      },
      handler: async ({ handle }) => {
        checkPrivate();
        const wallet = this.getWallet();
        if (!wallet || !wallet.isConnected()) {
          throw new Error("Link wallet is not connected.");
        }
        const state = this.#lookupHandle(handle, chat, bot);
        try {
          const canceled = await wallet.cancelSpendRequest(state.spendRequestId);
          state.status = canceled.status || "canceled";
          state.note = "Spend request canceled.";
          this.#postApprovalCard(bot, chat, run, state, { isUpdate: true });

          wallet.recordAudit({
            spendRequestId: state.spendRequestId,
            merchant: state.merchantName,
            merchantUrl: state.merchantUrl,
            amount: state.amount,
            currency: state.currency,
            credentialType: state.credentialType,
            status: state.status,
            action: "canceled",
            chatId: chat.id,
            botId: bot.id,
            botName: bot.name,
            test: state.test,
          });

          return JSON.stringify(
            sanitizeSpendRequestForModel(canceled, {
              handle: state.handle,
              merchantName: state.merchantName,
              merchantUrl: state.merchantUrl,
              merchantAccountId: state.merchantAccountId,
              allowLoopback: Boolean(wallet.allowsLoopbackExternalUrls?.()),
            }),
          );
        } catch (err) {
          throw this.#scrubError(err);
        }
      },
    });

    const paymentFill = defineTool("payment_fill", {
      family: "payments",
      description:
        "Inject an approved Link Pay Token or Link virtual card into the checkout tab without exposing the token, PAN, or CVC to model context. The host fetches the credential at the point of use, delivers it directly to the browser extension (WebMCP/Stripe DOM for Link Pay Tokens, or top frame + allow-listed payment iframes for virtual cards), marks the tab secret-bearing, and zeroes the value immediately. Pass submit: true only when you want Botkins to submit checkout after verifying that the page's displayed total equals the approved amount (±0). On a total mismatch, submit is refused and you must update the spend request and re-approve.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["handle", "tabId"],
        properties: {
          handle: text,
          tabId: { type: "integer", minimum: 1 },
          browser: { type: "string" },
          submit: { type: "boolean", description: "Submit checkout after verifying the page total equals the approved amount (default false)." },
        },
      },
      handler: async ({ handle, tabId, browser, submit = false }) => {
        checkPrivate();
        const wallet = this.getWallet();
        if (!wallet || !wallet.isConnected()) {
          throw new Error("Link wallet is not connected.");
        }
        const state = this.#lookupHandle(handle, chat, bot);
        const bridge = this.#browserBridge();

        const isCard = state.credentialType === "card";
        if (!isCard && state.credentialType !== "link_pay_token") {
          throw new Error(`Unsupported payment credential type: ${state.credentialType}`);
        }
        if (isCard) {
          if (typeof bridge?.paymentCardFill !== "function") {
            throw new Error("The connected browser extension does not support virtual card fill.");
          }
        } else if (typeof bridge?.paymentLptFill !== "function") {
          throw new Error("The connected browser extension does not support Link Pay Token fill.");
        }

        const tabInfo = await this.#resolveBrowserForTab(tabId, browser);
        checkPrivate();

        if (isCard) {
          if (!isCardCheckoutTabAllowed(tabInfo.tabUrl, state.merchantUrl, state.tabOrigin)) {
            throw new Error(
              `Refused virtual card fill: tab ${tabId} (${tabInfo.tabOrigin || "unknown"}) does not match the approved merchant (${state.tabOrigin || state.merchantUrl}).`,
            );
          }
        } else if (state.tabOrigin && tabInfo.tabOrigin && state.tabOrigin !== tabInfo.tabOrigin) {
          throw new Error(
            `Refused payment fill: tab ${tabId} is on ${tabInfo.tabOrigin}, which does not match the approved checkout origin ${state.tabOrigin}.`,
          );
        }

        const controller = new AbortController();
        this.#inFlight.set(controller, chat.id);
        let token = "";
        let cardPayload = null;
        let retrievedCard = null;
        let activeSecrets = [];
        let activeCvcs = [];
        let modeInfo = {
          test: state.test === true,
          providerModeConfirmed: false,
          mode: state.test === true ? "unconfirmed_test" : "unconfirmed_live",
        };
        try {
          let outcome;
          if (isCard) {
            // Retrieve the virtual card only at the exact point of use; never persist.
            const retrieved = await wallet.retrieveSpendRequest(state.spendRequestId, {
              include: ["card"],
              signal: controller.signal,
            });
            retrievedCard = retrieved?.card && typeof retrieved.card === "object" ? retrieved.card : null;
            modeInfo = verifyApprovedSpendRequestMatchesState(retrieved, state, { log: wallet.log });

            const panDigits = typeof retrievedCard?.number === "string"
              ? retrievedCard.number.replace(/\D/g, "")
              : "";
            const expMonth = Number(retrievedCard?.exp_month);
            const expYear = Number(retrievedCard?.exp_year);
            const cvc = typeof retrievedCard?.cvc === "string" ? retrievedCard.cvc.trim() : "";
            if (panDigits.length < 12 || panDigits.length > 19 || !Number.isInteger(expMonth) || expMonth < 1 || expMonth > 12 || !Number.isInteger(expYear) || expYear < 2000) {
              throw new Error("Link did not return complete virtual card credentials for this approved spend request.");
            }

            // Validate brand against known enum and always derive last4 from panDigits.slice(-4).
            state.cardBrand = normalizeCardBrand(retrievedCard.brand) ?? null;
            state.cardLast4 = panDigits.slice(-4);

            const billing = retrievedCard.billing_address && typeof retrievedCard.billing_address === "object"
              ? retrievedCard.billing_address
              : null;
            const cardholderName = typeof billing?.name === "string" ? billing.name.trim() : "";
            const postalCode = typeof billing?.postal_code === "string" ? billing.postal_code.trim() : "";

            activeSecrets = [
              ...buildPanScrubVariants(panDigits),
              ...(cvc.length >= 4 ? [cvc] : []),
            ];
            if (/^\d{3,4}$/.test(cvc)) {
              activeCvcs = [cvc];
            }
            const scrubTtlMs = computeCardSecretTtlMs(retrievedCard.valid_until, this.now());
            // Do not globally redact standalone last4; remember only PAN variants (and 4-digit CVC).
            this.ws.secureInputs?.rememberSecrets?.(activeSecrets, scrubTtlMs);

            cardPayload = {
              number: panDigits,
              expMonth,
              expYear,
              ...(cvc ? { cvc } : {}),
              ...(cardholderName ? { cardholderName } : {}),
              ...(postalCode ? { postalCode } : {}),
            };

            // Zero raw retrieved card fields immediately after building the transient wire payload.
            zeroCardObject(retrievedCard);

            outcome = await bridge.paymentCardFill(
              tabInfo.deviceId,
              {
                tabId: tabInfo.tabId,
                origin: tabInfo.tabOrigin,
                card: cardPayload,
                expectedAmount: state.amount,
                currency: state.currency,
                submit: submit === true,
              },
              { signal: controller.signal },
            );

            // Scrub immediately from local scope.
            zeroCardObject(cardPayload);
            cardPayload = null;
          } else {
            // Retrieve the Link Pay Token only at the exact point of use.
            const retrieved = await wallet.retrieveSpendRequest(state.spendRequestId, {
              include: ["link_pay_token"],
              signal: controller.signal,
            });
            modeInfo = verifyApprovedSpendRequestMatchesState(retrieved, state, { log: wallet.log });
            token = typeof retrieved.link_pay_token === "string" ? retrieved.link_pay_token : "";
            if (!token) {
              throw new Error("Link did not return a Link Pay Token for this approved spend request. Check status or re-request.");
            }
            activeSecrets = [token];

            // Remember secret for the full Link Pay Token validity window (30 min) for host-side scrubbing.
            this.ws.secureInputs?.rememberSecrets?.([token], LPT_VALIDITY_MS);

            // Send token straight to extension over dedicated internal ask (never through model context).
            outcome = await bridge.paymentLptFill(
              tabInfo.deviceId,
              {
                tabId: tabInfo.tabId,
                origin: tabInfo.tabOrigin,
                token,
                expectedAmount: state.amount,
                currency: state.currency,
                merchantAccountId: state.merchantAccountId || undefined,
                submit: submit === true,
              },
              { signal: controller.signal },
            );

            // Scrub immediately from local scope.
            token = "";
          }

          const actualLocked = outcome?.secretTabProtected === true;
          const credentialLabel = isCard ? "virtual card" : "Link Pay Token";
          const safeCardMeta = isCard
            ? {
                ...(state.cardBrand && { brand: state.cardBrand }),
                ...(state.cardLast4 && { last4: state.cardLast4 }),
              }
            : null;
          const baseMeta = isCard
            ? {
                credentialType: "card",
                method: "virtual_card",
                ...(safeCardMeta && Object.keys(safeCardMeta).length ? { card: safeCardMeta } : {}),
                ...(Array.isArray(outcome?.filledFields) ? { filledFields: outcome.filledFields } : {}),
              }
            : {
                credentialType: "link_pay_token",
                method: outcome?.method || "webmcp",
              };

          if (outcome?.submitRefused === "amount_mismatch") {
            const pageTotal = outcome.pageTotal;
            wallet.recordAudit({
              spendRequestId: state.spendRequestId,
              merchant: state.merchantName,
              merchantUrl: state.merchantUrl,
              amount: state.amount,
              currency: state.currency,
              credentialType: state.credentialType,
              status: state.status,
              action: "submit_refused_mismatch",
              chatId: chat.id,
              botId: bot.id,
              botName: bot.name,
              cardBrand: state.cardBrand ?? undefined,
              cardLast4: state.cardLast4 ?? undefined,
              test: modeInfo.test,
              providerModeConfirmed: modeInfo.providerModeConfirmed,
              mode: modeInfo.mode,
              note: `Page total ${pageTotal ?? "unknown"} != approved ${state.amount}`,
            });
            return JSON.stringify({
              applied: outcome.filled === true,
              ...baseMeta,
              submitted: false,
              submitRefused: "amount_mismatch",
              approvedAmount: state.amount,
              pageTotal: outcome.pageTotal ?? null,
              currency: state.currency,
              secretTabProtected: actualLocked,
              message:
                `Final submit refused${outcome.filled === true ? "" : ` (${credentialLabel} was not injected)`}: the checkout page total (${pageTotal != null ? formatMinorUnits(pageTotal, state.currency) : "unreadable"}) does not equal the approved amount (${formatMinorUnits(state.amount, state.currency)}). ` +
                "Update the spend request with payment_status { handle, updateAmount } and obtain re-approval from the user before submitting.",
            });
          }

          if (outcome?.submitRefused === "total_unreadable") {
            wallet.recordAudit({
              spendRequestId: state.spendRequestId,
              merchant: state.merchantName,
              merchantUrl: state.merchantUrl,
              amount: state.amount,
              currency: state.currency,
              credentialType: state.credentialType,
              status: state.status,
              action: "submit_refused_unreadable_total",
              chatId: chat.id,
              botId: bot.id,
              botName: bot.name,
              cardBrand: state.cardBrand ?? undefined,
              cardLast4: state.cardLast4 ?? undefined,
              test: modeInfo.test,
              providerModeConfirmed: modeInfo.providerModeConfirmed,
              mode: modeInfo.mode,
            });
            return JSON.stringify({
              applied: outcome.filled === true,
              ...baseMeta,
              submitted: false,
              submitRefused: "total_unreadable",
              approvedAmount: state.amount,
              currency: state.currency,
              secretTabProtected: actualLocked,
              message:
                `${outcome.filled === true ? `${isCard ? "Virtual card" : "Token"} filled, but final` : "Final"} submit was refused${outcome.filled === true ? "" : ` without injecting the ${credentialLabel}`} because Botkins could not verify the checkout page total against the approved amount. Ask the user to verify and click Pay, or confirm the page total.`,
            });
          }

          if (outcome?.submitRefused === "cross_site_action" || outcome?.submitRefused === "origin_changed") {
            wallet.recordAudit({
              spendRequestId: state.spendRequestId,
              merchant: state.merchantName,
              merchantUrl: state.merchantUrl,
              amount: state.amount,
              currency: state.currency,
              credentialType: state.credentialType,
              status: state.status,
              action: `submit_refused_${outcome.submitRefused}`,
              chatId: chat.id,
              botId: bot.id,
              botName: bot.name,
              cardBrand: state.cardBrand ?? undefined,
              cardLast4: state.cardLast4 ?? undefined,
              test: modeInfo.test,
              providerModeConfirmed: modeInfo.providerModeConfirmed,
              mode: modeInfo.mode,
            });
            return JSON.stringify({
              applied: outcome.filled === true,
              ...baseMeta,
              submitted: false,
              submitRefused: outcome.submitRefused,
              amount: state.amount,
              currency: state.currency,
              formattedAmount: formatMinorUnits(state.amount, state.currency),
              ...(outcome?.pageTotal !== undefined && { pageTotal: outcome.pageTotal }),
              secretTabProtected: actualLocked,
              message:
                outcome.submitRefused === "cross_site_action"
                  ? "Refused to submit the checkout form because its form action points to a different unapproved site. Ask the user to verify before submitting."
                  : "Refused to submit checkout because the page navigated to a different origin before submission.",
            });
          }

          if (outcome?.submitRefused === "no_submit_button") {
            state.note = `${isCard ? "Virtual card" : "Link Pay Token"} applied, but Botkins could not find the checkout submit button. Ask the user to click Pay.`;
            this.#postApprovalCard(bot, chat, run, state, { isUpdate: true });
            wallet.recordAudit({
              spendRequestId: state.spendRequestId,
              merchant: state.merchantName,
              merchantUrl: state.merchantUrl,
              amount: state.amount,
              currency: state.currency,
              credentialType: state.credentialType,
              status: state.status,
              action: "filled_submit_button_missing",
              chatId: chat.id,
              botId: bot.id,
              botName: bot.name,
              cardBrand: state.cardBrand ?? undefined,
              cardLast4: state.cardLast4 ?? undefined,
              test: modeInfo.test,
              providerModeConfirmed: modeInfo.providerModeConfirmed,
              mode: modeInfo.mode,
            });
            return JSON.stringify({
              applied: outcome.filled === true,
              ...baseMeta,
              submitted: false,
              submitRefused: "no_submit_button",
              amount: state.amount,
              currency: state.currency,
              formattedAmount: formatMinorUnits(state.amount, state.currency),
              ...(outcome?.pageTotal !== undefined && { pageTotal: outcome.pageTotal }),
              secretTabProtected: actualLocked,
              message:
                `${isCard ? "Virtual card" : "Link Pay Token"} applied and page total matched, but Botkins could not find a Pay/Submit button in the verified checkout frame. Ask the user to click Pay to finish.`,
            });
          }

          const nextStatus = outcome?.submitted ? "submitted" : state.status;
          state.status = nextStatus;
          // Bind concrete browser/tab/origin onto the handle once filled so checkout OTP handles pin to this exact tab.
          if (outcome?.filled === true && tabInfo?.deviceId && tabInfo?.tabId != null && tabInfo?.tabOrigin) {
            state.browserDeviceId = tabInfo.deviceId;
            state.tabId = tabInfo.tabId;
            state.tabOrigin = tabInfo.tabOrigin;
          }
          state.note = outcome?.submitted
            ? `Checkout submitted for ${formatMinorUnits(state.amount, state.currency)}.`
            : `${isCard ? "Virtual card" : "Link Pay Token"} applied to checkout. Waiting for final submission.`;
          this.#postApprovalCard(bot, chat, run, state, { isUpdate: true });

          wallet.recordAudit({
            spendRequestId: state.spendRequestId,
            merchant: state.merchantName,
            merchantUrl: state.merchantUrl,
            amount: state.amount,
            currency: state.currency,
            credentialType: state.credentialType,
            status: nextStatus,
            action: outcome?.submitted ? "filled_and_submitted" : "filled",
            chatId: chat.id,
            botId: bot.id,
            botName: bot.name,
            cardBrand: state.cardBrand ?? undefined,
            cardLast4: state.cardLast4 ?? undefined,
            test: modeInfo.test,
            providerModeConfirmed: modeInfo.providerModeConfirmed,
            mode: modeInfo.mode,
          });

          return JSON.stringify({
            applied: outcome?.filled === true,
            ...baseMeta,
            submitted: outcome?.submitted === true,
            amount: state.amount,
            currency: state.currency,
            formattedAmount: formatMinorUnits(state.amount, state.currency),
            ...(outcome?.pageTotal !== undefined && { pageTotal: outcome.pageTotal }),
            secretTabProtected: actualLocked,
          });
        } catch (err) {
          const scrubbed = this.#scrubError(err, activeSecrets, activeCvcs);
          if (err?.secretTabProtected === true) {
            scrubbed.secretTabProtected = true;
            if (!scrubbed.message.includes("payment tab remains locked")) {
              scrubbed.message = `${scrubbed.message} (The payment tab remains locked and protected.)`;
            }
          }
          throw scrubbed;
        } finally {
          token = "";
          zeroCardObject(cardPayload);
          zeroCardObject(retrievedCard);
          activeSecrets = [];
          activeCvcs = [];
          this.#inFlight.delete(controller);
        }
      },
    });

    return [paymentRequest, paymentStatus, paymentCancel, paymentFill];
  }
}
