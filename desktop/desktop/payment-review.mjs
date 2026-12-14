import { A2UI_BOTKINS_CATALOG_ID, A2UI_VERSION } from "./link/a2ui.mjs";
import { formatMinorUnits, normalizeCardBrand } from "./link-wallet.mjs";

const badges = {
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
  isUpdate = false, canReview, canCancel, orderId, acp,
}) {
  const money = (value) => formatMinorUnits(value, currency);
  const [label, tone] = badges[status] ?? ["Waiting for approval", "accent"];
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
  text("site", ["Link", order?.origin, test && "Test mode"].filter(Boolean).join(" · "), "caption");
  add({ id: "status", component: "Badge", label, tone });
  for (const [i, item] of (order?.lineItems ?? []).entries()) {
    const name = [item.name, item.variant, item.sku].filter(Boolean).join(" · ");
    text(`item_${i}`, `${item.quantity} × ${name} at ${money(item.unitAmount)} each · ${money(item.quantity * item.unitAmount)}`);
  }
  for (const [i, total] of (order?.totals ?? []).entries()) {
    if (total.type !== "total") text(`cost_${i}`, `${total.displayText} · ${money(total.amount)}`);
  }
  if (order?.delivery) text("delivery", `Delivery · ${order.delivery}`);
  add({ id: "amount_metric", component: "Metric", label: `Total · ${currency.toUpperCase()}${test ? " · Test mode" : ""}`, value: money(amount) });
  text("funding", funding, "caption");
  if (orderId) text("receipt", `Order ${orderId}`);
  if (note) text("note", note, "caption");
  if (canReview) {
    const prompt = intent === "purchase"
      ? `Place this order for ${money(amount)} after you approve in Link?`
      : `Fill payment details for ${money(amount)} after you approve in Link? You place the order.`;
    text("intent", prompt);
    button("payment_review", "Review in Link", "primary", { prompt, confirmLabel: "Review in Link", cancelLabel: "Back", tone: "warning" });
  }
  if (canCancel) button("payment_cancel", "Cancel", "default", {
    prompt: "Cancel this payment request?", confirmLabel: "Cancel request", cancelLabel: "Keep request", tone: "negative",
  });
  if (!acp && order?.checkoutId && !["ordered", "canceled", "expired", "denied", "superseded"].includes(status)) button("payment_show_browser", "Show browser", "borderless");
  return [
    ...(!isUpdate ? [{ version: A2UI_VERSION, createSurface: { surfaceId, catalogId: A2UI_BOTKINS_CATALOG_ID } }] : []),
    { version: A2UI_VERSION, updateComponents: { surfaceId, components } },
  ];
}
