// ACP 2026-04-17. Only create and retrieve a quote. No buyer data, payment
// delegation, arbitrary endpoints, or order completion on this transport.
import { createHash, randomUUID } from "node:crypto";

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

function inspect(session, state) {
  valid(id(session.id) && (!state.checkoutId || session.id === state.checkoutId));
  valid(["incomplete", "not_ready_for_payment", "requires_escalation", "ready_for_payment"].includes(session.status));
  valid(!session.order && (!session.expires_at || Date.parse(session.expires_at) > Date.now()));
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
  const fingerprint = digest([result, session.line_items, session.continue_url, session.selected_fulfillment_options,
    session.fulfillment_details, session.messages, handlers, session.expires_at]);
  valid(!state.quoted || state.quoted === fingerprint);
  return { result, fingerprint };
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

  const call = async body => {
    const key = acpKey(state.store);
    valid(key && ctx.ws.vault.has(key));
    const headers = { "API-Version": VERSION, "Request-Id": randomUUID(), "Content-Type": "application/json" };
    if (body) headers["Idempotency-Key"] = randomUUID();
    return transport(ctx, state.store, null, {
      key, headers, body, path: body ? "/checkout_sessions" : `/checkout_sessions/${state.checkoutId}`,
    });
  };
  // A lost create response is ambiguous. Never create a replacement on this handle.
  state.stopped = true;
  if (create) {
    const session = await call({ line_items: state.items.map(id => ({ id })), currency: state.currency, capabilities: {} });
    state.quoted = inspect(session, state).fingerprint;
    state.checkoutId = session.id;
  }
  const session = await call();
  const { result } = inspect(session, state);
  return { result, continuation: session.continue_url };
}
