import type { ShopOrder, ShopPeriod, ShopPermission, ShopWalletAction } from "./shopWallet";

export const shopCapability = "shop-wallet-v1";
export const browserInfo = "You can check out in the built-in browser. Review the order there before you pay.";
export const shopConsent = "Bots can spend within these limits without asking you each time. Review and approve this permission in Shop.";
export function stopInfo(shop?: string) {
  return shop ? "Botkins will stop using this permission on your computer. To revoke it, remove the permission in Shop too."
    : "Botkins will stop using Shop on your computer. Open Shop to review and revoke any remaining store permissions.";
}
export const periods: { value: ShopPeriod; label: string }[] = [
  { value: "week", label: "Weekly" }, { value: "month", label: "Monthly" }, { value: "total", label: "Total" },
];
export const fields = [
  { key: "shop", label: "Store domain", placeholder: "store.myshopify.com" },
  { key: "currency", label: "Currency code", placeholder: "USD" },
  { key: "purpose", label: "What can bots buy?", placeholder: "Coffee beans and filters" },
  { key: "perOrder", label: "Maximum per order", placeholder: "" },
  { key: "limit", label: "Budget", placeholder: "" },
] as const;
export type ShopDraft = Record<typeof fields[number]["key"], string> & { period: ShopPeriod };
export const emptyGrant: ShopDraft = { shop: "", currency: "", purpose: "", perOrder: "", limit: "", period: "month" };

export function recentStores(orders: ShopOrder[]) {
  const stores = new Map<string, Pick<ShopOrder, "shop" | "currency">>();
  for (const { shop, currency } of orders) {
    stores.set(`${shop} · ${currency}`, { shop, currency });
    if (stores.size === 5) break;
  }
  return [...stores];
}

function money(currency: string) {
  return new Intl.NumberFormat(undefined, { style: "currency", currency, currencyDisplay: "code" });
}

function minorUnits(value: string, digits: number) {
  const match = /^(\d+)(?:[.,](\d+))?$/.exec(value.trim());
  const fraction = match?.[2] ?? "";
  if (!match || fraction.length > digits) return 0;
  const amount = Number(match[1] + fraction.padEnd(digits, "0"));
  return Number.isSafeInteger(amount) ? amount : 0;
}

export function grantInput(draft: ShopDraft): ShopWalletAction | string {
  const shop = draft.shop.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shop)) return "Enter the exact store.myshopify.com domain without a path or https://.";
  const currency = draft.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return "Enter a three-letter currency code.";
  const digits = money(currency).resolvedOptions().maximumFractionDigits ?? 2;
  const perOrder = minorUnits(draft.perOrder, digits);
  const limit = minorUnits(draft.limit, digits);
  if (perOrder <= 0 || limit <= 0) return `Enter positive amounts in ${currency} with ${digits ? `up to ${digits} decimal places` : "no decimals"}.`;
  if (perOrder > limit) return "The maximum per order cannot exceed the budget.";
  if (limit > 1_000_000_000) return `Enter a budget of ${amount(1_000_000_000, currency)} or less.`;
  const purpose = draft.purpose.trim().replace(/\s+/g, " ");
  if (purpose.length > 200 || !/^\p{L}[\p{L}\p{M} '&’,\-]*$/u.test(purpose)) {
    return "Describe the products in up to 200 characters. Use words only, without links, addresses or numbers.";
  }
  const price = (value: number) => `${currency} ${(value / 10 ** digits).toFixed(digits)}`;
  const period = draft.period === "total" ? "in total" : `per ${draft.period}`;
  const intent = `I authorize my bots to buy only these products from this store: ${purpose}. Each order may cost up to ${price(perOrder)}, with a budget of ${price(limit)} ${period}.`;
  return { action: "grant", shop, currency, perOrder, limit, period: draft.period, intent };
}

function amount(value: number, currency: string) {
  const format = money(currency);
  return format.format(value / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}

export function balance(p: ShopPermission) {
  const display = (value: number) => amount(value, p.currency);
  return `${p.active ? "Active" : "Inactive"} · ${display(p.remaining)} left of ${display(p.limit)} ${p.period === "total" ? "total" : `per ${p.period}`}\n${display(p.perOrder)} per order · ${display(p.used)} used · ${display(p.pending)} pending`;
}

export function orderDetails(order: ShopOrder) {
  return [amount(order.amount, order.currency), order.status, order.orderId, new Date(order.at).toLocaleString()].filter(Boolean).join(" · ");
}

export function approvalLink(action: ShopWalletAction["action"] | undefined, url?: string) {
  if (!url || (action !== "connect" && action !== "grant")) return;
  if (!/^https:\/\/(?:accounts\.shop\.app|shop\.app|shop\.com|pay\.shopify\.com)(?:[/?#]|$)/i.test(url)) throw new Error("Shop returned an invalid approval link.");
  return url;
}
