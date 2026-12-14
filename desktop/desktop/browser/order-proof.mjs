// Serialized as a function into Chromium's isolated world by both payment adapters.
// No external bindings, page scripts, caller selectors or payment field values. Only
// inspection may await a digest. The final comparison and click share one JS task.
export function orderProof({ phase, tabId, origin, expectedOrder, expectedAmount, currency, merchantAccountId }, target, mirrored, isAction) {
  const fail = () => { throw new Error(); };
  const refused = { refused: "order_mismatch" };
  try {
    const doc = document;
    const url = new URL(location.href);
    if (window !== window.top || globalThis.origin !== origin || url.origin !== origin || url.username || url.password ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname))) ||
        !Number.isSafeInteger(tabId) || tabId < 1 || doc.readyState !== "complete" || doc.prerendering) fail();
    const visible = el => el.isConnected && el.getClientRects().length && !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
      el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const all = (selector, root = doc) => [...root.querySelectorAll(selector)].filter(visible);
    const clean = (value, max = 160) => {
      const s = value?.trim().replace(/\s+/g, " ");
      if (!s || s.length > max || /[\p{Cc}\p{Cf}]|(?:\d[ -]?){12,}|\b(?:lpt|sk|tok|pm|lsrq)_[a-z0-9_]+/iu.test(s)) fail();
      return s;
    };
    const text = el => clean(el.innerText, 240);
    const distinct = (values, optional = false) => {
      const set = new Set(values);
      if (optional && !set.size) return null;
      if (set.size !== 1) fail();
      return values[0];
    };
    const attrs = (root, names) => names.filter(k => root.hasAttribute(k)).map(k => clean(root.getAttribute(k), 240));
    const read = (root, names, selector, optional = false) => distinct([
      ...attrs(root, names), ...all(selector, root).map(text),
    ], optional);
    const integer = s => {
      if (!/^\d+$/.test(s) || !Number.isSafeInteger(Number(s))) fail();
      return Number(s);
    };
    const same = (a, b) => a === b || (!!a && !!b && typeof a === "object" && typeof b === "object" &&
      Array.isArray(a) === Array.isArray(b) && Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every(k => Object.hasOwn(b, k) && same(a[k], b[k])));

    const receipt = phase === "receipt";
    const shop = url.pathname.match(/\/checkouts\/(?:cn\/|c\/)?([a-z0-9_-]{6,160})(?:\/|$)/i)?.[1];
    const ids = all("[data-checkout-id]");
    const rawId = distinct(ids.map(el => clean(el.getAttribute("data-checkout-id"), 200)), true) || shop;
    if (rawId ? !/^[a-z0-9_-]+$/i.test(rawId) : !mirrored) fail();
    const merchantName = clean(distinct([
      ...all("[data-merchant-name]").map(el => clean(el.getAttribute("data-merchant-name"))),
      ...all('[data-testid="merchant-name"],.logo__text,header .shop-name').map(text),
      ...all('header img.logo__image,header a[href="/"] img[alt]').map(el => clean(el.alt)),
    ]), 140);
    const account = distinct([...doc.querySelectorAll("[data-stripe-merchant-account]")]
      .map(el => clean(el.getAttribute("data-stripe-merchant-account"), 120)), true);
    if (merchantAccountId && (!/^acct_[a-z0-9_]+$/i.test(merchantAccountId) || (account && account !== merchantAccountId))) fail();

    // Do not infer currency from the requested spend, or infer USD from a bare '$'.
    const totalSelector = '[data-checkout-payment-due-target],[data-checkout-total],[data-total-cents],[data-stripe-total-amount],'+
      '[data-testid="order-total"],[data-testid="checkout-total"],#order-total,.payment-due__price,[data-total-type="total"]';
    const totals = all(totalSelector);
    const codes = all("[data-currency],[data-checkout-currency],[data-stripe-currency]")
      .flatMap(el => attrs(el, ["data-currency", "data-checkout-currency", "data-stripe-currency"]));
    codes.push(...all('.payment-due__currency,[data-testid="currency"],[itemprop="priceCurrency"]').map(text));
    for (const el of totals) if (!el.children.length) codes.push(...(el.innerText.match(/\b[A-Z]{3}\b/g) || []));
    const code = distinct(codes.map(s => s.toUpperCase()));
    if (!Intl.supportedValuesOf("currency").includes(code) || (currency && code !== currency.toUpperCase())) fail();
    const decimals = new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits;
    const price = raw => {
      const m = raw.match(/^(?:([a-z]{3})\s*)?(US\$|CA\$|AU\$|[$€£¥])?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*([a-z]{3})?$/i);
      if (!m || [m[1], m[5]].some(s => s && s.toUpperCase() !== code) || (m[4]?.length || 0) > decimals) fail();
      if (m[2] && !({ "$": ["USD", "CAD", "AUD", "NZD"], "US$": ["USD"], "CA$": ["CAD"], "AU$": ["AUD"],
        "€": ["EUR"], "£": ["GBP"], "¥": ["JPY", "CNY"] })[m[2].toUpperCase()]?.includes(code)) fail();
      return integer(m[3].replaceAll(",", "") + (m[4] || "").padEnd(decimals, "0"));
    };
    const money = (el, names, label, free = false) => {
      const values = attrs(el, names).map(integer);
      // A form/container can carry a machine total in addition to a separate price node.
      if (!values.length || !el.querySelector("input,button,[data-line-item],.product")) {
        const raw = text(el).replace(label, "").trim();
        values.push(free && /^free$/i.test(raw) ? 0 : price(raw));
      }
      return distinct(values);
    };
    const amount = distinct(totals.map(el => money(el, ["data-checkout-payment-due-target", "data-checkout-total", "data-total-cents",
      "data-stripe-total-amount", "data-amount-cents"], /^(?:(?:order |grand |checkout )?total(?: due)?|amount due)\s*:?\s*/i)));
    if (!amount || (expectedAmount != null && amount !== expectedAmount)) fail();
    const base = { origin, merchantName, amount, currency: code.toLowerCase() };
    const accountId = receipt ? account : merchantAccountId;
    if (accountId) base.merchantAccountId = accountId;

    // Never transmit a Shopify checkout URL token or persist it in the host journal.
    const identify = async facts => {
      if (!shop && rawId) return rawId;
      if (!rawId && receipt) {
        // A marker-free confirmation cannot bind a different document. Only
        // accept the consumed SPA pin and the complete original itemization.
        const prior = globalThis.__botkinsOrderPin;
        if (!prior?.used || prior.tabId !== tabId || prior.rawId || !rows.length || !same(prior.checkout, expectedOrder)) return null;
        return prior.checkout.checkoutId;
      }
      const key = shop ? [shop, rawId] : [url.pathname, facts];
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(key)));
      return (shop ? "shop_" : "dom_") + Array.from(new Uint8Array(hash), n => String.fromCharCode(97 + (n >> 4), 97 + (n & 15))).join("");
    };
    const buttons = all('button,input[type="submit"],[role="button"]').filter(el => isAction ? isAction(el, currency) :
      /^(?:pay|place order|complete order|submit payment|subscribe)\b/i.test(el.tagName === "INPUT" ? el.value : el.innerText.trim()));
    const rows = all('[data-line-item],[data-line-item-id],[data-testid="line-item"],.product[data-variant-id],[itemprop="orderedItem"]');
    if (rows.length > 50) fail();
    const lineItems = rows.map(row => {
      const name = clean(read(row, ["data-name", "data-product-name"], '.product__description__name,[data-testid="product-name"],[itemprop="name"],.item-name'));
      const variant = read(row, ["data-variant"], '.product__description__variant,[data-testid="variant"],.item-variant,[itemprop="model"]', true);
      if (!variant && !row.matches('[data-has-variants="false"]')) fail();
      const sku = read(row, ["data-sku"], '[itemprop="sku"],[data-testid="sku"],.sku', true);
      const variantId = row.getAttribute("data-variant-id");
      const quantity = integer(read(row, ["data-quantity"], '.product-thumbnail__quantity,.product__quantity,[data-testid="quantity"],[itemprop="orderQuantity"],.item-quantity'));
      if (!quantity || row.querySelector('input,select,textarea')) fail();
      const units = attrs(row, ["data-unit-amount", "data-unit-price-cents"]).map(integer);
      for (const el of all('[data-testid="unit-price"],.unit-price,[itemprop="price"]', row)) units.push(price(text(el)));
      for (const el of all('.product__price,[data-testid="line-price"],.line-total', row)) units.push(price(text(el)) / quantity);
      const unitAmount = distinct(units);
      if (!Number.isSafeInteger(unitAmount)) fail();
      const identity = [sku, variantId].filter(Boolean).join(" / ");
      return { name, variant: variant && clean(variant), ...(identity && { sku: clean(identity, 100) }), quantity, unitAmount };
    });
    if (receipt) {
      if (!expectedOrder || account !== (expectedOrder.merchantAccountId ?? null) || buttons.length ||
          all('[data-order-status]').some(el => !/^(confirmed|ordered)$/i.test(el.getAttribute("data-order-status")))) fail();
      const status = all('[data-order-status],[data-testid="order-confirmation"],.os-step__title,h1,h2')
        .some(el => /^(?:your )?order (?:is |has been )?(?:confirmed|placed)[.!]?$/i.test(el.innerText.trim()));
      if (!status || all('[data-order-status],[data-testid="order-confirmation"],.os-step__title,h1,h2')
        .some(el => /\b(?:failed|pending|cancelled|canceled|declined|processing|refunded)\b/i.test(el.innerText))) fail();
      const orderId = distinct([
        ...all("[data-order-id]").map(el => clean(el.getAttribute("data-order-id"), 80)),
        ...all('.os-order-number,[data-testid="order-number"],[itemprop="orderNumber"]').map(el => text(el).replace(/^(?:order(?: number)?\s*)?#?\s*/i, "")),
      ]);
      if (!/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(orderId) || /^\d{3,4}$/.test(orderId)) fail();
      // Reject partial or conflicting itemization instead of silently discarding it.
      if (rows.length && !same(lineItems, expectedOrder.lineItems)) fail();
      base.orderId = orderId;
    }
    const subtotal = (receipt ? expectedOrder.lineItems : lineItems).reduce((sum, row) => sum + row.quantity * row.unitAmount, 0);
    if (!Number.isSafeInteger(subtotal)) fail();
    const adjustments = [];
    for (const [type, displayText, selector, keys, prefix] of [
      ["subtotal", "Subtotal", '[data-checkout-subtotal-price-target],[data-testid="subtotal"]', ["data-checkout-subtotal-price-target"], /^subtotal\s*:?\s*/i],
      ["shipping", "Shipping", '[data-checkout-shipping-amount-target],[data-shipping-cents],[data-testid="shipping-total"],.shipping-total', ["data-checkout-shipping-amount-target", "data-shipping-cents"], /^(?:shipping|delivery)\s*:?\s*/i],
      ["tax", "Tax", '[data-checkout-total-taxes-target],[data-tax-cents],[data-testid="tax-total"],.tax-total', ["data-checkout-total-taxes-target", "data-tax-cents"], /^(?:estimated )?tax(?:es)?\s*:?\s*/i],
      ["fee", "Fee", '[data-fee-cents]', ["data-fee-cents"], /^fee\s*:?\s*/i],
    ]) {
      const matches = all(`${selector},[data-total-type="${type}"]`);
      if (!matches.length && (receipt || type !== "shipping")) continue;
      if (matches.length !== 1) fail();
      const value = money(matches[0], [...keys, "data-amount-cents"], prefix, type === "shipping");
      if (type === "subtotal" && value !== subtotal) fail();
      adjustments.push({ type, displayText, amount: value });
    }
    if (all('[data-total-type]').some(el => !["subtotal", "shipping", "tax", "fee", "total"].includes(el.dataset.totalType)) ||
        (!receipt && adjustments.reduce((v, row) => v + (row.type === "subtotal" ? 0 : row.amount), subtotal) !== amount)) fail();
    const delivery = distinct([...all("[data-delivery]").map(el => clean(el.dataset.delivery, 240)),
      ...all('[data-testid="delivery-summary"],.delivery-summary').map(text)], true);
    const method = all('[data-testid="shipping-method"],.shipping-method,[data-review-section="shipping-method"] .review-block__content');
    const address = all('[data-testid="shipping-address"],.shipping-address,[data-review-section="shipping-address"] .review-block__content');
    const parts = delivery ? [delivery] : [];
    if ((!receipt && !delivery) || method.length || address.length) parts.push(distinct(method.map(text)), distinct(address.map(text)));
    if (receipt) {
      if ((parts.length && clean(parts.join(", "), 240) !== expectedOrder.delivery) ||
          adjustments.some(row => !expectedOrder.totals.some(t => same(t, row)))) fail();
      return identify().then(checkoutId => {
        if (checkoutId !== expectedOrder.checkoutId || !Object.keys(base).every(k => k === "orderId" || base[k] === expectedOrder[k])) return refused;
        return { supportsOrderGuard: true, receipt: { ...base, checkoutId, verified: true, status: "confirmed" } };
      });
    }

    const [button] = buttons;
    const shared = buttons.length > 1 ? mirrored?.(buttons) : null;
    if (!button || (buttons.length > 1 && !shared) || button.tagName !== "BUTTON" || all("[data-order-status],[data-order-id]").length) fail();
    const caption = text(button).match(/^(?:pay(?: now)?|place order|complete order|submit payment)(?:\s+(.+))?$/i);
    if (!caption || (caption[1] && price(caption[1]) !== amount)) fail();
    const form = button.form || button.closest("form");
    const structural = !form && shared;
    if (!rawId && !structural) fail();
    const scope = structural || button.closest('[data-checkout-id],#checkout,.checkout,[data-testid="checkout"]') || form;
    const inScope = el => scope.contains(el) || (!structural && shop && el.closest(".order-summary"));
    if (!scope || !rows.length || !totals.every(inScope) || !rows.every(inScope)) fail();
    const destination = [form?.getAttribute("action"), button.getAttribute("formaction")].map(action => {
      const dest = new URL(action || url.href, doc.baseURI);
      if (dest.origin !== origin || dest.protocol !== url.protocol || dest.username || dest.password) fail();
      return dest.href;
    });
    if (doc.querySelector('base[target]:not([target="_self"])') || [form?.getAttribute("target"), button.getAttribute("formtarget")]
      .some(t => t && t.toLowerCase() !== "_self") || (form && button.type === "submit" &&
        (button.getAttribute("formmethod") || form.getAttribute("method") || "get").toLowerCase() !== "post")) fail();
    const recurring = /\b(?:subscription|subscribe|recurring|renews?|auto[- ]?renew(?:al)?|installments?|per (?:month|week|year)|monthly|annually|free trial)\b/i;
    if (recurring.test(scope.innerText) || doc.querySelector('[data-selling-plan-id]:not([data-selling-plan-id=""]),[data-recurring="true"],[data-subscription="true"]')) fail();
    const oneTime = el => el.matches('[data-one-time="true"],[data-purchase-type="one-time"],[data-recurring="false"]') ||
      (shop && el.getAttribute("data-selling-plan-id") === "") || all('[data-testid="purchase-type"],.purchase-option', el)
        .some(node => /^one[- ]time(?: purchase| payment)?$/i.test(text(node)));
    if (rows.some(row => recurring.test(row.innerText) || (!oneTime(scope) && !oneTime(row)))) fail();
    const facts = { ...base, lineItems, totals: adjustments, delivery: clean(parts.join(", "), 240), expressCheckout: false };
    const pin = globalThis.__botkinsOrderPin;
    const matches = pin && pin.tabId === tabId && pin.href === url.href && pin.rawId === rawId && pin.button === button &&
      pin.buttons?.length === buttons.length && buttons.every((el, i) => pin.buttons[i] === el) &&
      pin.scope === scope && pin.form === form && same(pin.destination, destination) && same(pin.facts, facts) && !pin.used;
    if (phase === "recheck") {
      if (!matches || !pin.checkout) fail();
      return { supportsOrderGuard: true, checkout: pin.checkout };
    }
    if (phase === "quote") {
      if (pin?.used) fail();
      const next = { tabId, href: url.href, rawId, button, buttons, form, scope, destination, facts };
      globalThis.__botkinsOrderPin = next;
      return identify(facts).then(checkoutId => {
        next.checkout = { checkoutId, ...facts };
        return { supportsOrderGuard: true, checkout: next.checkout };
      });
    }
    if (!matches || !pin.checkout || !same(pin.checkout, expectedOrder) || expectedAmount !== amount || !currency) fail();
    if (phase === "check") return { verified: true };
    if (phase !== "submit" || target !== button || button.matches(':disabled,[aria-disabled="true"]')) fail();
    pin.used = true;
    return { verified: true };
  } catch {
    return refused;
  }
}
