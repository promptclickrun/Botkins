// ACP 2026-04-17. Only AgentPayments can complete a pinned checkout.
import { createHash, randomUUID } from "node:crypto";
import { checkoutOrder } from "./link-checkout.mjs";

const VERSION = "2026-04-17";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const valid = condition => { if (!condition) throw new Error("Invalid ACP quote"); };
const types = new Set(["items_base_amount", "items_discount", "subtotal", "discount", "fulfillment", "tax", "fee", "gift_wrap", "tip", "store_credit", "total"]);

export function acpKey(host) {
  if (typeof host !== "string" || host.length > 190 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) return null;
  return `acp-${digest(host)}`;
}

function totals(rows) {
  valid(Array.isArray(rows) && rows.length <= 40);
  return rows.map(({ type, amount }) => {
    valid(types.has(type) && Number.isSafeInteger(amount) && (type !== "total" || amount >= 0));
    return { type, amount };
  });
}

function inspect(session, state, completed = false) {
  valid(id(session.id) && (!state.checkoutId || session.id === state.checkoutId));
  if (completed) valid(session.status === "completed" && session.order?.checkout_session_id === state.checkoutId);
  else {
    valid(["incomplete", "not_ready_for_payment", "requires_escalation", "ready_for_payment"].includes(session.status));
    valid(!session.order && (!session.expires_at || Date.parse(session.expires_at) > Date.now()));
  }
  valid(session.currency === state.currency && (!session.presentment_currency || session.presentment_currency === state.currency));
  valid(Array.isArray(session.line_items) && session.line_items.length === state.items.length);
  const wanted = new Set(state.items);
  const lines = session.line_items.map(line => {
    valid(wanted.delete(line.item.id) && line.quantity === 1 && (!line.availability_status || ["in_stock", "low_stock"].includes(line.availability_status)));
    const price = line.unit_amount ?? line.item.unit_amount;
    valid(Number.isSafeInteger(price) && price >= 0 && (line.item.unit_amount == null || line.item.unit_amount === price));
    return { variantId: line.item.id, quantity: 1, price, totals: totals(line.totals) };
  });
  const summary = totals(session.totals);
  valid(summary.filter(row => row.type === "total").length === 1);
  const handlers = session.capabilities?.payment?.handlers ?? [];
  valid(Array.isArray(handlers) && handlers.length <= 32);
  // Do not expose handler configuration, links, arbitrary seller strings or session IDs.
  const result = { protocol: "acp", status: session.status, currency: state.currency.toUpperCase(), lines,
    totals: summary, final: false, buyerRequired: true, canContinue: !!session.continue_url,
    paymentHandlers: handlers.length, submitted: false };
  const terms = digest([session.id, session.currency, lines, summary, session.line_items.map(line =>
    [line.id, line.name, line.item.name, line.variant_options, line.custom_attributes, line.marketplace_seller_details]),
    session.selected_fulfillment_options, session.fulfillment_details]);
  const fingerprint = digest([terms, session.status, session.continue_url, session.fulfillment_options,
    session.fulfillment_groups, session.buyer, session.messages, session.line_items.map(line => line.disclosures), handlers, session.expires_at]);
  if (completed) valid(state.purchase?.terms === terms);
  else valid(!state.quoted || state.quoted === fingerprint);
  return { result, fingerprint, terms };
}

// Link Agent Wallet issues an SPT for a Stripe business profile, not an acct_ ID.
// A handler requiring a separate delegation call cannot accept this direct flow.
function purchase(session, state, { result, terms }) {
  if (session.status !== "ready_for_payment") return null;
  const handlers = session.capabilities.payment.handlers;
  const matches = handlers.filter(h => h?.name === "dev.acp.tokenized.card" && h.psp === "stripe" &&
    h.requires_delegate_payment === false && h.requires_pci_compliance === false && id(h.id));
  valid(matches.length === 1);
  const [{ id: handlerId, config }] = matches;
  valid(handlers.filter(h => h.id === handlerId).length === 1 && (!config.psp || config.psp === "stripe"));
  const networkId = config.business_profile ?? config.network_id ?? config.merchant_id;
  valid(typeof networkId === "string" && /^profile_[A-Za-z0-9_-]{1,110}$/.test(networkId) &&
    (config.network_id == null || config.network_id === networkId));
  valid(["production", "livemode", "test", "testmode", "sandbox"].includes(config.environment));
  const test = !["production", "livemode"].includes(config.environment);
  const selections = session.selected_fulfillment_options;
  valid(Array.isArray(selections) && selections.length > 0);
  // The spec names line IDs; the published examples use catalog item IDs.
  // Accept either when the reference resolves to exactly one purchased line.
  const remaining = new Set(session.line_items);
  valid(new Set(session.line_items.map(line => line.id)).size === remaining.size && session.line_items.every(line => id(line.id)));
  const takeLine = key => {
    const matches = session.line_items.filter(line => line.id === key || line.item.id === key);
    return matches.length === 1 && remaining.delete(matches[0]);
  };
  const delivery = selections.map(selection => {
    const options = session.fulfillment_options.filter(o => o.id === selection.option_id && o.type === selection.type);
    valid(options.length === 1 && typeof options[0].title === "string" && options[0].title.trim() &&
      ["shipping", "digital", "pickup", "local_delivery"].includes(selection.type) &&
      Array.isArray(selection.item_ids) && selection.item_ids.length && selection.item_ids.every(takeLine));
    const address = session.fulfillment_details?.address;
    const ships = ["shipping", "local_delivery"].includes(selection.type);
    if (ships) valid(address?.city && address?.postal_code && address?.line_one && address?.country);
    const destination = ships ? `${address.city}, ${address.postal_code}` : options[0].location?.name;
    return `${selection.type}: ${options[0].title}${destination ? ` (${destination})` : ""}`;
  }).join("; ");
  valid(!remaining.size && !session.messages?.some(m => m.type === "error" || m.type === "warning"));
  const lineItems = result.lines.map(({ variantId, price }, i) => {
    const line = session.line_items[i];
    const variant = [...(line.variant_options ?? []), ...(line.custom_attributes ?? [])].map(v => {
      const name = v.name ?? v.display_name;
      valid(typeof name === "string" && typeof v.value === "string");
      return `${name}: ${v.value}`;
    }).join(", ") || null;
    return { name: line.name ?? line.item.name, sku: variantId, variant, quantity: 1, unitAmount: price };
  });
  const totals = result.totals.map(row => ({ ...row, displayText: row.type.replaceAll("_", " ") }));
  const origin = `https://${state.store}`;
  const order = checkoutOrder({ supportsOrderGuard: true, supported: true, checkout: {
    checkoutId: `acp_${digest(session.id)}`, merchantName: state.store, origin, amount: totals.find(row => row.type === "total").amount,
    currency: session.currency, delivery, lineItems, totals,
  } }, origin, "shared_payment_token");
  return { order: { ...order, networkId, handlerId, acpRevision: state.quoted }, networkId, handlerId, terms, test,
    expiresAt: session.expires_at == null ? state.expires : Date.parse(session.expires_at) };
}

function call(ctx, state, transport, body, completeKey) {
  const key = acpKey(state.store);
  valid(key && ctx.ws.vault.has(key));
  const headers = { "API-Version": VERSION, "Request-Id": randomUUID(), "Content-Type": "application/json" };
  if (body) headers["Idempotency-Key"] = completeKey || randomUUID();
  const path = state.checkoutId ? `/checkout_sessions/${state.checkoutId}${completeKey ? "/complete" : ""}` : "/checkout_sessions";
  return transport(ctx, state.store, null, { key, headers, body, path, complete: !!completeKey });
}

function receipt(session, state) {
  inspect(session, state, true);
  const { order } = state.purchase;
  const record = session.order;
  if (record.line_items != null) {
    valid(Array.isArray(record.line_items) && record.line_items.length === order.lineItems.length);
    const pending = new Set(order.lineItems);
    for (const row of record.line_items) {
      const matches = [...pending].filter(item => row.title === item.name && (row.product_id == null || row.product_id === item.sku));
      valid(matches.length === 1 && row.quantity?.ordered === 1 && row.quantity.current === 1 && row.status !== "removed" &&
        (row.unit_price == null || row.unit_price === matches[0].unitAmount) && (row.subtotal == null || row.subtotal === matches[0].unitAmount));
      pending.delete(matches[0]);
    }
  }
  valid(record.status == null || ["confirmed", "processing", "shipped", "completed"].includes(record.status));
  valid((record.currency == null || record.currency === order.currency) && (record.total == null || record.total === order.amount));
  if (record.totals) {
    const total = totals(record.totals).filter(row => row.type === "total");
    valid(total.length === 1 && total[0].amount === order.amount);
  }
  return { ...order, verified: true, status: "confirmed", orderId: record.id };
}

export function acpPayment(ctx, state, transport) {
  const { networkId, test, handlerId } = state.purchase;
  return {
    networkId, test,
    async inspect(phase, signal) {
      const session = await call({ ...ctx, signal }, state, transport);
      if (phase === "receipt") return receipt(session, state);
      return purchase(session, state, inspect(session, state)).order;
    },
    async complete(token, key, signal, beforeSend) {
      const body = { payment_data: { handler_id: handlerId, instrument: {
        type: "card", credential: { type: "spt", token },
      } } };
      try {
        const session = await call({ ...ctx, signal, beforeSend }, state, transport, body, key);
        return receipt(session, state);
      } finally { delete body.payment_data.instrument.credential.token; }
    },
  };
}

export async function acpQuote(ctx, state, args, transport) {
  const create = !state.checkoutId;
  if (create) {
    // The published Item schema disallows quantity. Never silently collapse repeated items.
    valid(Array.isArray(args.itemIds) && args.itemIds.length > 0 && args.itemIds.length <= 20 &&
      args.itemIds.every(id) && new Set(args.itemIds).size === args.itemIds.length);
    valid(typeof args.currency === "string" && /^[a-zA-Z]{3}$/.test(args.currency) && Intl.supportedValuesOf("currency").includes(args.currency.toUpperCase()));
    state.items = [...args.itemIds];
    state.currency = args.currency.toLowerCase();
  } else valid(args.itemIds === undefined && args.currency === undefined);

  // A lost create response is ambiguous. Never create a replacement on this handle.
  state.stopped = true;
  if (create) {
    const session = await call(ctx, state, transport, { line_items: state.items.map(id => ({ id })), currency: state.currency, capabilities: {},
      ...(ctx.fulfillment && { fulfillment_details: ctx.fulfillment }), ...(ctx.buyer && { buyer: ctx.buyer }) });
    if (ctx.fulfillment) {
      const returned = session.fulfillment_details?.address;
      valid(returned && Object.entries(ctx.fulfillment.address).every(([field, value]) => !value || returned[field] === value));
    }
    state.quoted = inspect(session, state).fingerprint;
    state.checkoutId = session.id;
  }
  const session = await call(ctx, state, transport);
  const checked = inspect(session, state);
  const { result } = checked;
  state.purchase = null;
  try { state.purchase = purchase(session, state, checked); } catch { /* quote only */ }
  if (state.purchase) {
    const { order, test } = state.purchase;
    Object.assign(result, { final: true, buyerRequired: false, paymentTool: "payment_request", credentialType: "shared_payment_token",
      test, amount: order.amount, delivery: order.delivery, lineItems: order.lineItems });
  }
  return { result, continuation: session.continue_url };
}
