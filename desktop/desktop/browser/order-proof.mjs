// Serialized as a function into Chromium's isolated world by both payment adapters.
// No external bindings, page scripts, caller selectors or payment field values. Only
// inspection may await a digest. The final comparison and click share one JS task.
export function orderProof({ phase, tabId, origin, expectedOrder, expectedAmount, currency, merchantAccountId, claimedOrder, newPurchase, entered }, target, mirrored, isAction, pick, readSummary) {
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
    const prior = globalThis.__botkinsOrderPin;
    // Own text only, so a label and its amount can be told apart.
    const own = el => [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.data).join(" ").trim().replace(/\s+/g, " ");
    const thanked = () => {
      const titles = all('[data-order-status],[data-testid="order-confirmation"],.os-step__title,h1,h2,h3,h4');
      return titles.some(el => /^(?:(?:your )?order (?:is |has been )?(?:confirmed|placed)|thank you for your order)[.!]?$/i
          .test(el.innerText.trim().replace(/\s+/g, " "))) &&
        !titles.some(el => /\b(?:failed|pending|cancelled|canceled|declined|processing|refunded)\b/i.test(el.innerText));
    };
    // "Order number: X", "Order #X", or a label node followed by the number. The
    // number must contain a digit, so "Order placed" never counts.
    const labelledIds = () => {
      const numberLabel = s => /^(?:(?:your )?order\s*(?:number|no\.?|id|#)|confirmation\s*(?:number|no\.?|#))\s*:?$/i.test(s.trim());
      return all("*").flatMap(el => {
        const s = own(el);
        const inline = s.match(/^(?:(?:your )?order\s*(?:number|no\.?|id)?|confirmation\s*(?:number|no\.?|#))\s*[:#]?\s*#?\s*([a-z0-9][a-z0-9_-]{3,79})$/i);
        const prev = el.previousElementSibling;
        const split = /^#?\s*[a-z0-9][a-z0-9_-]{3,79}$/i.test(s) && ((prev && visible(prev) && numberLabel((prev.innerText ?? "").replace(/\s+/g, " "))) ||
          (el.parentElement && numberLabel(own(el.parentElement))));
        const id = inline ? inline[1] : split ? s.replace(/^#\s*/, "") : null;
        return id && /\d/.test(id) ? [id] : [];
      });
    };
    // Long store order numbers are fine; anything shaped like a card number is not.
    const cardLike = s => /^[2-6]\d{11,18}$/.test(s) && [...s].reverse()
      .reduce((sum, c, i) => sum + (i % 2 ? (c * 2 > 9 ? c * 2 - 9 : c * 2) : +c), 0) % 10 === 0;
    const orderNumber = ids => {
      const id = distinct(ids);
      if (!/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(id) || /^\d{3,4}$/.test(id) || cardLike(id)) fail();
      return id;
    };
    // A store that loads a new page after payment drops the reviewed document and
    // its pin. The host only asks for a receipt on the locked tab that made the
    // click, so this origin's thank-you page showing the approved total and one
    // order number is the receipt.
    if (receipt && !prior && expectedOrder && !url.pathname.includes("/checkouts/") &&
        !all('[data-checkout-id],[data-order-id]').length) {
      if (!thanked() || all('button,input[type="submit"],[role="button"]').some(el =>
        /^(?:pay|confirm (?:&|and) pay|place order|complete order|submit payment)\b/i.test(el.tagName === "INPUT" ? el.value : el.innerText.trim()))) fail();
      const decimals = new Intl.NumberFormat("en", { style: "currency", currency: expectedOrder.currency }).resolvedOptions().maximumFractionDigits;
      const total = (expectedOrder.amount / 10 ** decimals).toFixed(decimals);
      const totalRow = new RegExp(`^(?:(?:order|grand|estimated) )?total(?: paid| charged)?\\s*:?\\s*(?:US)?[$€£¥]?\\s*${total.replace(".", "\\.")}(?: USD)?$`, "i");
      const paid = all("*").some(el => {
        if (!own(el).replaceAll(",", "").includes(total)) return false;
        for (let node = el, depth = 0; node && depth < 5; node = node.parentElement, depth++) {
          if (totalRow.test(node.innerText.replaceAll(",", "").replace(/\s+/g, " ").trim())) return true;
        }
        return false;
      });
      if (!paid) fail();
      const { origin: _, merchantName, merchantAccountId: paidAccount, amount, currency: paidCurrency, checkoutId } = expectedOrder;
      return { supportsOrderGuard: true, receipt: { origin, merchantName, ...(paidAccount && { merchantAccountId: paidAccount }),
        amount, currency: paidCurrency, checkoutId, orderId: orderNumber(labelledIds()), verified: true, status: "confirmed" } };
    }
    const shop = url.pathname.match(/\/checkouts\/(?:cn\/|c\/)?([a-z0-9_-]{6,160})(?:\/|$)/i)?.[1];
    const ids = all("[data-checkout-id]");
    const rawId = distinct(ids.map(el => clean(el.getAttribute("data-checkout-id"), 200)), true) || shop;
    if (rawId ? !/^[a-z0-9_-]+$/i.test(rawId) : !mirrored) fail();
    // Without a checkout ID, require mirrored controls or a form with a
    // complete native summary. Only a consumed pin can identify a receipt.
    const bare = !rawId && !!mirrored;
    const rows = all('[data-line-item],[data-line-item-id],[data-testid="line-item"],.product[data-variant-id],[itemprop="orderedItem"]');
    if (rows.length > 50) fail();
    const totalSelector = '[data-checkout-payment-due-target],[data-checkout-total],[data-total-cents],[data-stripe-total-amount],'+
      '[data-testid="order-total"],[data-testid="checkout-total"],#order-total,.payment-due__price,[data-total-type="total"]';
    const names = [
      ...all("[data-merchant-name]").map(el => clean(el.getAttribute("data-merchant-name"))),
      ...all('[data-testid="merchant-name"],.logo__text,header .shop-name').map(text),
      ...all('header img.logo__image,header a[href="/"] img[alt]').map(el => clean(el.alt)),
    ];
    // Without a merchant marker, a stated name counts only if it is the origin's own
    // host label or is in the document title. Otherwise use the hostname itself.
    const fold = s => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    // After review, the marker-free pin for this tab already fixed the name.
    const kept = phase !== "quote" && prior && prior.tabId === tabId && (!prior.rawId || (prior.bare && prior.rawId === rawId))
      ? prior.checkout?.merchantName : null;
    const claimName = phase === "quote" ? claimedOrder?.merchantName : null;
    const named = kept || (typeof claimName === "string" && fold(claimName) && (url.hostname.split(".").some(l => fold(l) === fold(claimName)) ||
      fold(doc.title).includes(fold(claimName))) ? claimName : url.hostname);
    // A checkout identified by its URL token but with no item or total markers
    // (Shopify's current one-page checkout) is read like a marker-free page.
    const totals = all(totalSelector);
    const plainId = !!rawId && !rows.length && !totals.length;
    const free = bare || plainId;
    // A partial structured summary must not fall back to a caller-supplied cart.
    const grouped = (!receipt || prior?.structured) && free && !rows.length &&
      readSummary?.({ all, clean, text, integer, distinct, fail, own, visible });
    if (grouped && phase === 'quote') refused.refused = 'total_unreadable';
    if (grouped && totals.length) fail();
    if (receipt && grouped && grouped.snapshot() !== prior.summary) fail();
    const merchantName = clean(!names.length && free ? named : distinct(names), 140);
    const account = distinct([...doc.querySelectorAll("[data-stripe-merchant-account]")]
      .map(el => clean(el.getAttribute("data-stripe-merchant-account"), 120)), true);
    if (merchantAccountId && (!/^acct_[a-z0-9_]+$/i.test(merchantAccountId) || (account && account !== merchantAccountId))) fail();

    // Do not infer currency from the requested spend, or infer USD from a bare '$'.
    const codes = all("[data-currency],[data-checkout-currency],[data-stripe-currency]")
      .flatMap(el => attrs(el, ["data-currency", "data-checkout-currency", "data-stripe-currency"]));
    codes.push(...all('.payment-due__currency,[data-testid="currency"],[itemprop="priceCurrency"]').map(text));
    for (const el of totals) if (!el.children.length) codes.push(...(el.innerText.match(/\b[A-Z]{3}\b/g) || []));
    // A bare '$' means USD only on a marker-free page, only when the approved
    // currency is USD, and only when no other currency is shown next to an amount.
    // Every other '$' currency (CAD, AUD, NZD, MXN, HKD, SGD...) is worth less than
    // USD, so a misread page can never charge more than the person approved.
    const requested = (currency || expectedOrder?.currency || claimedOrder?.currency ||
      (grouped && phase !== 'quote' && prior?.checkout?.currency) || "").toUpperCase();
    const foreign = () => {
      const body = doc.body?.innerText || "";
      if (/(?:CA|AU|NZ|HK|SG|MX|NT|R|C|A)\$|[\u20ac\u00a3\u00a5\u20b9\u20a9]/.test(body)) return true;
      const supported = new Set(Intl.supportedValuesOf("currency"));
      return [...body.matchAll(/\b([A-Z]{3})\s*\$?\s*\d[\d,]*\.\d{2}\b|\d\.\d{2}\s*([A-Z]{3})\b/g)]
        .some(m => { const c = m[1] || m[2]; return supported.has(c) && c !== "USD"; });
    };
    if (grouped && /\bUSD\b|\bUS\$/i.test(grouped.footer?.innerText || '')) codes.push('USD');
    const code = !codes.length && !totals.length && free && requested === "USD" && !foreign() ? "USD" : distinct(codes.map(s => s.toUpperCase()));
    if (grouped && (code !== 'USD' || (requested && requested !== code) || (codes.length && foreign()))) fail();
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
    // Marker-free: every visible amount labelled exactly as the total (not a
    // subtotal, tax or shipping) inside root. They must all agree.
    const sheets = 'dialog,[role="dialog"],[aria-modal="true"]';
    const totalPrefix = /^(?:(?:order |grand )?total(?: due)?|amount due)\b\s*:?\s*/i;
    const totalLabel = s => totalPrefix.test(s.trim()) && !s.trim().replace(totalPrefix, '');
    const dollars = /^(?:US)?\$\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+\.\d+)$/;
    const totalHits = root => [...all("*", root).flatMap(el => {
      const m = own(el).match(/^(.*?)\s*(?:US)?\$\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+\.\d+)$/);
      if (!m) return [];
      const prev = el.previousElementSibling;
      const ok = m[1] ? totalLabel(m[1]) : (!!prev && visible(prev) && totalLabel(prev.innerText.replace(/\s+/g, " "))) ||
        (!!el.parentElement && totalLabel(own(el.parentElement)));
      return ok ? [{ el, amount: price("$" + m[2]) }] : [];
    }), ...all('[role="row"],tr', root).flatMap(row => {
      // A table row whose one header cell is a total label. Its amount is the
      // accessible name of a visible cell element (animated digits split the text).
      const heads = all('[role="rowheader"],th', row);
      if (heads.length !== 1 || !totalLabel(heads[0].innerText.replace(/\s+/g, " "))) return [];
      return all("[aria-label]", row).filter(el => !heads[0].contains(el)).flatMap(el => {
        const m = el.getAttribute("aria-label").trim().match(dollars);
        return m ? [{ el, amount: price("$" + m[1]) }] : [];
      });
    })];
    const labelled = root => grouped ? grouped.otherTotals(root, price, totalPrefix) : totalHits(root).map(hit => hit.amount);
    // Text outside any card sheet. Typing into the sheet must not count as a change.
    const summary = root => all("*", root).filter(el => {
      const sheet = el.closest(sheets);
      return !sheet || sheet === root || !root.contains(sheet);
    }).map(own).filter(Boolean).join("\n");
    let amount = totals.length || !free ? distinct(totals.map(el => money(el, ["data-checkout-payment-due-target", "data-checkout-total", "data-total-cents",
      "data-stripe-total-amount", "data-amount-cents"], /^(?:(?:order |grand |checkout )?total(?: due)?|amount due)\s*:?\s*/i))) : null;
    if ((amount != null && !amount) || (amount != null && expectedAmount != null && amount !== expectedAmount)) fail();
    const base = { origin, merchantName, amount, currency: code.toLowerCase() };
    const accountId = receipt ? account : merchantAccountId;
    if (accountId) base.merchantAccountId = accountId;

    // Never transmit a Shopify checkout URL token or persist it in the host journal.
    const identify = async facts => {
      if (!shop && rawId) return rawId;
      if (!rawId && receipt) {
        // A marker-free confirmation cannot bind a different document. Only
        // accept the consumed SPA pin and the complete original itemization.
        if (!prior?.used || prior.tabId !== tabId || prior.rawId || (!rows.length && !prior.bare) || !same(prior.checkout, expectedOrder)) return null;
        return prior.checkout.checkoutId;
      }
      // A marker-free pin also binds the exact checkout text it was read from.
      const key = shop ? [shop, rawId] : itemless ? [url.pathname, facts, seen, ...(rate ? [rate] : [])] : [url.pathname, facts];
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(key)));
      return (shop ? "shop_" : "dom_") + Array.from(new Uint8Array(hash), n => String.fromCharCode(97 + (n >> 4), 97 + (n & 15))).join("");
    };
    const candidates = all('button,input[type="submit"],[role="button"]').filter(el => isAction ? isAction(el, currency) :
      /^(?:pay|confirm (?:&|and) pay|place order|complete order|submit payment|subscribe)\b/i.test(el.tagName === "INPUT" ? el.value : el.innerText.trim()));
    const chosen = receipt ? null : pick ? pick(candidates, mirrored) : { buttons: candidates, shared: candidates.length > 1 ? mirrored?.(candidates) : null };
    const buttons = receipt ? candidates : chosen?.buttons || candidates;
    const itemless = free && !rows.length;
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
      if (!thanked()) fail();
      const ids = [
        ...all("[data-order-id]").map(el => clean(el.getAttribute("data-order-id"), 80)),
        ...all('.os-order-number,[data-testid="order-number"],[itemprop="orderNumber"]').map(el => text(el).replace(/^(?:order(?: number)?\s*)?#?\s*/i, "")),
      ];
      const pinned = prior?.bare && prior.tabId === tabId && (!rawId || prior.rawId === rawId);
      if (!ids.length && pinned) {
        ids.push(...labelledIds());
      }
      if (pinned && amount == null) {
        // The page total, if shown, must still be the approved amount.
        const shown = labelled(doc.body);
        amount = base.amount = shown.length ? distinct(shown) : prior.checkout.amount;
      }
      const orderId = orderNumber(ids);
      // Reject partial or conflicting itemization instead of silently discarding it.
      if (rows.length && !same(lineItems, expectedOrder.lineItems)) fail();
      base.orderId = orderId;
    }
    const subtotal = (receipt || itemless ? expectedOrder?.lineItems ?? [] : lineItems).reduce((sum, row) => sum + row.quantity * row.unitAmount, 0);
    if (!Number.isSafeInteger(subtotal)) fail();
    const adjustments = [];
    for (const [type, displayText, selector, keys, prefix] of [
      ["subtotal", "Subtotal", '[data-checkout-subtotal-price-target],[data-testid="subtotal"]', ["data-checkout-subtotal-price-target"], /^subtotal\s*:?\s*/i],
      ["shipping", "Shipping", '[data-checkout-shipping-amount-target],[data-shipping-cents],[data-testid="shipping-total"],.shipping-total', ["data-checkout-shipping-amount-target", "data-shipping-cents"], /^(?:shipping|delivery)\s*:?\s*/i],
      ["tax", "Tax", '[data-checkout-total-taxes-target],[data-tax-cents],[data-testid="tax-total"],.tax-total', ["data-checkout-total-taxes-target", "data-tax-cents"], /^(?:estimated )?tax(?:es)?\s*:?\s*/i],
      ["fee", "Fee", '[data-fee-cents]', ["data-fee-cents"], /^fee\s*:?\s*/i],
    ]) {
      const matches = all(`${selector},[data-total-type="${type}"]`);
      if (!matches.length && (receipt || itemless || type !== "shipping")) continue;
      if (matches.length !== 1) fail();
      const value = money(matches[0], [...keys, "data-amount-cents"], prefix, type === "shipping");
      if (type === "subtotal" && value !== subtotal) fail();
      adjustments.push({ type, displayText, amount: value });
    }
    if (all('[data-total-type]').some(el => !["subtotal", "shipping", "tax", "fee", "total"].includes(el.dataset.totalType)) ||
        (!receipt && !itemless && adjustments.reduce((v, row) => v + (row.type === "subtotal" ? 0 : row.amount), subtotal) !== amount) ||
        (itemless && !receipt && adjustments.length)) fail();
    const delivery = distinct([...all("[data-delivery]").map(el => clean(el.dataset.delivery, 240)),
      ...all('[data-testid="delivery-summary"],.delivery-summary').map(text)], true);
    const method = all('[data-testid="shipping-method"],.shipping-method,[data-review-section="shipping-method"] .review-block__content')
      .filter(el => !grouped || !grouped.rateContainer(el));
    const address = all('[data-testid="shipping-address"],.shipping-address,[data-review-section="shipping-address"] .review-block__content');
    const parts = delivery ? [delivery] : [];
    if ((!receipt && !itemless && !delivery) || method.length || address.length) parts.push(distinct(method.map(text)), distinct(address.map(text)));
    if (receipt) {
      if ((parts.length && clean(parts.join(", "), 240) !== expectedOrder.delivery) ||
          adjustments.some(row => !expectedOrder.totals.some(t => same(t, row)))) fail();
      return identify().then(checkoutId => {
        if (checkoutId !== expectedOrder.checkoutId || !Object.keys(base).every(k => k === "orderId" || base[k] === expectedOrder[k])) return refused;
        return { supportsOrderGuard: true, receipt: { ...base, checkoutId, verified: true, status: "confirmed" } };
      });
    }

    const [button] = buttons;
    const shared = chosen?.shared ?? null;
    if (!chosen || !button || (buttons.length > 1 && !shared) || button.tagName !== "BUTTON" || all("[data-order-status],[data-order-id]").length) fail();
    const form = button.form || button.closest("form");
    const structural = !form && shared;
    if (!rawId && !structural && !grouped) fail();
    const scope = grouped ? grouped.scopeFor(button, form) : structural || button.closest('[data-checkout-id],#checkout,.checkout,[data-testid="checkout"]') || form;
    // Marker-free: read a labelled total in the same checkout as the button.
    // The checkout area: the scope itself, or for a token checkout the smallest
    // element holding the order button and every total-labelled amount.
    const checkingPlain = phase === 'check' && readSummary && itemless && prior?.bare && !prior.structured && !grouped;
    let area = scope;
    if (plainId && scope && !grouped) {
      const hits = totalHits(doc.body);
      if (!hits.length) {
        // A missing label cannot locate the sidebar. Use the original area
        // only to check the visible text, never to supply a cached total.
        if (!checkingPlain || !prior.area?.contains(scope)) fail();
        area = prior.area;
      }
      while (area && !hits.every(hit => area.contains(hit.el))) area = area.parentElement;
      if (!area) fail();
    }
    const plain = free && !totals.length;
    const { cart, rate } = grouped ? grouped.read(price, totalLabel, area) : {};
    if (plain) {
      const shown = labelled(area);
      if (cart) shown.push(cart.amount);
      amount = base.amount = distinct(shown, checkingPlain);
      if (amount !== null && (!amount || (expectedAmount != null && amount !== expectedAmount))) {
        if (checkingPlain) refused.refused = 'amount_mismatch';
        fail();
      }
    }
    const caption = text(button).match(/^(?:pay(?: now)?|confirm (?:&|and) pay|place order|complete order|submit payment)(?:\s+(.+))?$/i);
    // A button price can contradict the approval even during a refresh. It
    // never supplies the missing summary amount, which still refuses below.
    if (!caption || (caption[1] && price(caption[1]) !== (amount ?? expectedAmount))) fail();
    const inScope = el => scope.contains(el) || (!structural && shop && el.closest(".order-summary"));
    if (!scope || (!rows.length && !itemless) || !totals.every(inScope) || !rows.every(inScope)) fail();
    const destination = [form?.getAttribute("action"), button.getAttribute("formaction")].map(action => {
      const dest = new URL(action || url.href, doc.baseURI);
      if (dest.origin !== origin || dest.protocol !== url.protocol || dest.username || dest.password) fail();
      return dest.href;
    });
    if (doc.querySelector('base[target]:not([target="_self"])') || [form?.getAttribute("target"), button.getAttribute("formtarget")]
      .some(t => t && t.toLowerCase() !== "_self") || (form && button.type === "submit" &&
        (button.getAttribute("formmethod") || form.getAttribute("method") || "get").toLowerCase() !== "post")) fail();
    const recurring = /\b(?:subscription|subscribe|recurring|renews?|auto[- ]?renew(?:al)?|installments?|per (?:month|week|year)|monthly|annually|free trial)\b/i;
    if (recurring.test(area.innerText) || doc.querySelector('[data-selling-plan-id]:not([data-selling-plan-id=""]),[data-recurring="true"],[data-subscription="true"]')) fail();
    const oneTime = el => el.matches('[data-one-time="true"],[data-purchase-type="one-time"],[data-recurring="false"]') ||
      (shop && el.getAttribute("data-selling-plan-id") === "") || all('[data-testid="purchase-type"],.purchase-option', el)
        .some(node => /^one[- ]time(?: purchase| payment)?$/i.test(text(node)));
    if (rows.some(row => recurring.test(row.innerText) || (!oneTime(scope) && !oneTime(row)))) fail();
    let facts;
    const seen = grouped ? grouped.snapshot() : itemless ? summary(area) : null;
    const pin = prior;
    const sameTarget = pin && !pin.used && pin.tabId === tabId && pin.href === url.href && pin.rawId === rawId &&
      pin.button === button && pin.buttons?.length === buttons.length && buttons.every((el, i) => pin.buttons[i] === el) &&
      pin.scope === scope && pin.form === form && same(pin.destination, destination);
    // Once card entry starts, our own typing changes the page's wording. Only a
    // rendered price line that was there at review and has since changed counts.
    // Rendered lines survive a price being regrouped across elements.
    const priceLines = () => area.innerText.split("\n").map(line => line.replace(/\s+/g, " ").trim())
      .filter(line => /[$€£¥]\s?\d/.test(line));
    const pricesKept = () => {
      const now = priceLines();
      // Text added beside a price is fine; the reviewed line itself must remain.
      return pin.prices.every(line => {
        const at = now.findIndex(current => current.includes(line));
        return at >= 0 && now.splice(at, 1);
      });
    };
    const unchanged = () => pin.summary === seen || (!!entered && (!!grouped || pricesKept()));
    if (cart) {
      if (parts.length && clean(parts.join(', '), 240) !== cart.delivery) fail();
      facts = { ...base, ...cart, expressCheckout: false };
    } else if (itemless) {
      // No item markers: take the stated items once, at review, only if each is
      // visibly in the scope and they add up to the page's own total. After that,
      // the pin's exact scope text stands in for the itemization.
      if (phase !== "quote" && (!pin?.bare || !unchanged())) fail();
      // Animated totals can lose their accessible amount for a render. Only
      // an otherwise unchanged, still-pinned checkout may wait for a new read.
      if (amount === null) {
        if (checkingPlain && sameTarget && pin.facts.merchantName === merchantName &&
            pin.facts.currency === base.currency && same(pin.checkout, expectedOrder)) {
          refused.refused = 'total_unreadable';
        }
        fail();
      }
      const claim = phase === 'quote' ? claimedOrder : pin.facts;
      const flat = area.innerText.replace(/\s+/g, " ").toLowerCase().replace(/(\d),(?=\d{3})/g, "$1");
      const shown = n => n === 0 || [`$${(Math.abs(n) / 100).toFixed(2)}`, `$${Math.abs(n) / 100}`].some(s => flat.includes(s));
      if (!Array.isArray(claim?.lineItems) || !claim.lineItems.length || claim.lineItems.length > 50 ||
          (claim.totals != null && (!Array.isArray(claim.totals) || claim.totals.length > 20)) || decimals !== 2) fail();
      // Some checkouts list no products, only "Subtotal (1 item)". There the
      // stated count and subtotal stand in for the names.
      const count = claim.lineItems.reduce((v, row) => v + Number(row?.quantity), 0);
      const summaryOnly = new RegExp(`\\b${count} items?\\b`).test(flat) &&
        shown(claim.lineItems.reduce((v, row) => v + Number(row?.quantity) * Number(row?.unitAmount), 0));
      const items = claim.lineItems.map(row => {
        const name = clean(row?.name);
        const quantity = integer(String(row.quantity));
        const unitAmount = integer(String(row.unitAmount));
        if (!quantity || (!summaryOnly && (!flat.includes(name.toLowerCase()) ||
            !(shown(unitAmount) || shown(unitAmount * quantity)))) || recurring.test(name)) fail();
        const variant = (row.variant ?? row.description) == null ? null : clean(row.variant ?? row.description);
        const sku = row.sku == null ? null : clean(row.sku, 100);
        return { name, variant, ...(sku && { sku }), quantity, unitAmount };
      });
      const sum = items.reduce((v, row) => v + row.quantity * row.unitAmount, 0);
      const rest = (claim.totals ?? []).filter(row => row?.type !== "total").map(row => {
        if (!["subtotal", "items_base_amount", "items_discount", "discount", "fulfillment", "shipping", "fee", "gift_wrap", "tip", "store_credit", "tax"]
          .includes(row?.type) || !Number.isSafeInteger(row.amount) || !shown(row.amount)) fail();
        if (["subtotal", "items_base_amount"].includes(row.type) && row.amount !== sum) fail();
        return { type: row.type, displayText: clean(row.displayText ?? row.display_text, 120), amount: row.amount };
      });
      if (!Number.isSafeInteger(sum) || rest.reduce((v, row) => v + (["subtotal", "items_base_amount"].includes(row.type) ? 0 : row.amount), sum) !== amount ||
          (claim.totals ?? []).some(row => row?.type === "total" && row.amount !== amount)) fail();
      // Delivery wording is descriptive and rarely matches the page verbatim. Keep
      // the stated text; without one, point the person at the page.
      const stated = claim.delivery == null ? null : clean(claim.delivery, 240);
      facts = { ...base, lineItems: items, totals: rest, delivery: stated || "Shown on the merchant checkout page", expressCheckout: false };
    } else {
      facts = { ...base, lineItems, totals: adjustments, delivery: clean(parts.join(", "), 240), expressCheckout: false };
    }
    const matches = sameTarget && unchanged() && pin.structured === !!grouped && same(pin.rate, rate) && same(pin.facts, facts);
    if (phase === "recheck") {
      if (!matches || !pin.checkout) fail();
      return { supportsOrderGuard: true, checkout: pin.checkout };
    }
    if (phase === "quote") {
      if (pin?.used && !newPurchase) fail();
      const next = { tabId, href: url.href, rawId, button, buttons, form, scope, area, destination, facts, rate, bare: itemless, structured: !!grouped, summary: seen, prices: priceLines() };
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
    pin.summary = seen; // the receipt compares against what was submitted
    return { verified: true };
  } catch {
    return refused;
  }
}
