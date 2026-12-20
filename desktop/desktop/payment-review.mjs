import { A2UI_BOTKINS_CATALOG_ID, A2UI_VERSION } from "./link/a2ui.mjs";
import { formatMinorUnits, normalizeCardBrand } from "./link-wallet.mjs";

const badges = {
  scheduled: ["Approved for later", "accent"],
  approved: ["Link approved", "accent"], requires_action: ["Action needed", "warning"],
  submitting: ["Submitting", "accent"], submitted: ["Checking order", "warning"],
  ordered: ["Ordered", "positive"], filled: ["Filled", "accent"], uncertain: ["Check with merchant", "warning"],
  denied: ["Declined", "negative"], failed: ["Stopped", "negative"], invalid: ["Needs new approval", "warning"],
  canceled: ["Canceled", "neutral"], expired: ["Expired", "neutral"], superseded: ["Replaced", "neutral"],
};

// Native catalog components only. Never interpolate model context, provider
// errors, approval URLs, request ids, or the virtual credential into the card.
export function buildPaymentApprovalA2uiMessages({
  surfaceId, order, amount, currency, merchant, fundingSource, intent, test, status, note,
  isUpdate = false, canReview, canCancel, orderId, acp, localCard, plan, reviewed, dispatched, approval,
}) {
  const money = (value) => formatMinorUnits(value, currency);
  const [label, tone] = ((localCard && reviewed) || approval === 'approved') && status === 'invalid'
    ? [dispatched ? 'Check with merchant' : 'Checkout stopped', 'warning']
    : badges[status] ?? ["Waiting for approval", "accent"];
  const brand = normalizeCardBrand(fundingSource?.brand);
  const funding = brand && brand !== "unknown" && /^\d{4}$/.test(fundingSource?.last4)
    ? `${brand[0].toUpperCase()}${brand.slice(1)} •••• ${fundingSource.last4}` : "Check payment method in Link";
  const children = [];
  const components = [
    { id: "root", component: "Card", child: "body" },
    { id: "body", component: "Column", children },
  ];
  const add = (component) => { children.push(component.id); components.push(component); };
  const text = (id, value, variant = "body") => add({ id, component: "Text", text: value, variant });
  const button = (id, value, variant, confirm) => {
    add({ id, component: "Button", child: `${id}_label`, variant, action: { event: { name: id } }, ...(confirm && { confirm }) });
    components.push({ id: `${id}_label`, component: "Text", text: value });
  };

  text("title", order?.merchantName ?? merchant, "h3");
  text("site", [localCard ? "Wallet" : "Link", order?.origin, test && "Test mode"].filter(Boolean).join(" · "), "caption");
  add({ id: "status", component: "Badge", label, tone });
  for (const [i, item] of (order?.lineItems ?? []).entries()) {
    const name = [item.name, item.variant, item.sku].filter(Boolean).join(" · ");
    const price = item.quantity === 1 ? money(item.unitAmount) : `${money(item.unitAmount)} each · ${money(item.quantity * item.unitAmount)}`;
    text(`item_${i}`, `${item.quantity} × ${name} · ${price}`);
  }
  for (const [i, total] of (order?.totals ?? []).entries()) {
    if (total.type !== "total") text(`cost_${i}`, `${total.displayText} · ${money(total.amount)}`);
  }
  if (order?.delivery) text("delivery", localCard ? order.delivery : `Delivery · ${order.delivery}`);
  add({ id: "amount_metric", component: "Metric", label: `Total · ${currency.toUpperCase()}${test ? " · Test mode" : ""}`, value: money(amount) });
  if (!localCard) text("funding", funding, "caption");
  if (orderId) text("receipt", `Order ${orderId}`);
  if (orderId && !localCard && !test) text("protections", "Check Link Activity or your confirmation email for purchase protection eligibility and claim deadlines.", "caption");
  if (note) text("note", note, "caption");
  if (localCard && canCancel && status === "created") {
    text("intent", plan ? plan.notice : "Choose a card and approve this order in Wallet.");
    button("payment_wallet", "Yes, review in Wallet", "primary");
  } else if (canReview) {
    const prompt = intent === "purchase"
      ? `Place this order for ${money(amount)} using your Link approval?`
      : `Fill payment details for ${money(amount)} using your Link approval? You place the order.`;
    text("intent", intent === "purchase" ? "After you approve in Link, Botkins submits this order." : "After you approve in Link, Botkins fills the payment details. You place the order.");
    // Opening a pending request is navigation. Keep explicit confirmation
    // when Link has already authorized the spend before the owner taps.
    button("payment_review", "Review in Link", "primary", status === "approved" &&
      { prompt, confirmLabel: "Review in Link", cancelLabel: "Back", tone: "warning" });
  }
  if (canCancel) button("payment_cancel", status === "scheduled" ? "Cancel plan" : localCard ? "No, cancel" : "Cancel", "default", {
    prompt: "Cancel this payment request?", confirmLabel: "Cancel request", cancelLabel: "Keep request", tone: "negative",
  });
  if (!acp && order?.checkoutId && !["ordered", "canceled", "expired", "denied", "superseded", "scheduled"].includes(status)) button("payment_show_browser", "Show browser", "borderless");
  return [
    ...(!isUpdate ? [{ version: A2UI_VERSION, createSurface: { surfaceId, catalogId: A2UI_BOTKINS_CATALOG_ID } }] : []),
    { version: A2UI_VERSION, updateComponents: { surfaceId, components } },
  ];
}

export function missingWalletField(required, card) {
  if (required.includes("cvc") && !card.cvc) return "This store requires a security code. Update the card in Wallet or choose another card.";
  if (required.includes("cardholderName") && !card.cardholderName?.trim()) return "Add the cardholder name in Wallet or choose another card.";
  if (required.includes("postalCode") && !card.postalCode?.trim()) return "Add the billing postal code in Wallet or choose another card.";
}

export function walletReview({ bot, order, currency, amount, requiredCardFields, plan, walletTarget }, review, cards) {
  const money = value => formatMinorUnits(value, currency);
  const choices = cards.map(({ key, entry, cvv }) => {
    const { brand, last4, cardholderName, billingZip } = entry.card;
    const name = entry.name.normalize("NFKC").trim().replace(/\s+/gu, " ");
    // A free-form credential name might itself contain a card number or code.
    const nickname = /^[\p{L}\p{M} .’'&-]+$/u.test(name) ? name : undefined;
    const unavailable = missingWalletField(requiredCardFields, { cvc: cvv, cardholderName, postalCode: billingZip });
    return { key, brand: normalizeCardBrand(brand) || "Card", last4, nickname, unavailable };
  });
  const labels = new Map();
  const masks = new Set();
  const repeated = new Set();
  for (const choice of choices) {
    const mask = `${choice.brand}:${choice.last4}`;
    if (masks.has(mask)) repeated.add(mask);
    masks.add(mask);
    const label = `${mask}:${choice.nickname?.toLowerCase() ?? ""}`;
    const previous = labels.get(label);
    if (previous) previous.unavailable = choice.unavailable = "Rename these cards in Wallet so you can tell them apart.";
    else labels.set(label, choice);
  }
  for (const choice of choices) {
    if (!repeated.has(`${choice.brand}:${choice.last4}`)) delete choice.nickname;
  }
  return {
    review, agent: bot.name, merchant: order.merchantName, origin: order.origin,
    ...(walletTarget && { processor: walletTarget.processor,
      disclosures: [`Your card details go to \`${walletTarget.processor}\`. Approve only if you trust this payment site.`] }),
    delivery: plan ? `${order.delivery}\n${plan.notice}` : order.delivery, ...(plan && { scheduled: true }),
    total: `${money(amount)} ${currency.toUpperCase()}`,
    items: order.lineItems.map(item => ({
      label: [item.name, item.variant, item.sku].filter(Boolean).join(" · "),
      detail: `${item.quantity} × ${money(item.unitAmount)}`, amount: money(item.quantity * item.unitAmount),
    })),
    costs: order.totals.filter(row => row.type !== "total").map(row => ({ label: row.displayText, amount: money(row.amount) })),
    cards: choices,
  };
}
