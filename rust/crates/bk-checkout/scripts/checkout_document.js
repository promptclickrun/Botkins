function checkoutDocument({ href, origin, top, card, nativeCard, wallet, stripe, currency, decimals }, proof, equivalent, isAction, pick) {
  const doc = document;
  const live = () => document === doc && location.href === href && globalThis.origin === origin &&
    (window === window.top) === top && doc.readyState === "complete" && !doc.prerendering;
  if (!live()) throw new Error();
  const all = (selector, root = doc) => Array.from(root.querySelectorAll(selector));
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    return el.isConnected && rect.width > 0 && rect.height > 0 &&
      el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && !el.closest("[inert], [hidden]");
  };
  // Below the fold is still usable. Reject only controls outside the scrollable
  // document or clipped away, including visually hidden autofill copies.
  const usable = el => {
    if (!visible(el) || el.closest('[aria-hidden="true" i]')) return false;
    // A scroll container can bring its content into view, so above it the
    // container is what must not be clipped away or off the page.
    let r = el.getBoundingClientRect();
    for (let node = el; node; node = node.parentElement) {
      const css = getComputedStyle(node);
      if (css.position === 'fixed' && (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight)) return false;
      if (el.tabIndex < 0 && (css.clip !== 'auto' || css.clipPath !== 'none')) return false;
      if (node === el) continue;
      const box = node.getBoundingClientRect();
      if (['hidden','clip'].includes(css.overflowX) && (box.width === 0 || r.left >= box.right || r.right <= box.left)) return false;
      if (node !== doc.body && node !== doc.documentElement && /auto|scroll/.test(css.overflowY) &&
          node.scrollHeight > node.clientHeight && box.height > 0) r = { left: r.left, right: r.right, top: box.top, bottom: box.bottom };
      else if (['hidden','clip'].includes(css.overflowY) && (box.height === 0 || r.top >= box.bottom || r.bottom <= box.top)) return false;
    }
    return !(r.right + scrollX <= 0 || r.bottom + scrollY <= 0 ||
        r.left + scrollX >= doc.documentElement.scrollWidth || r.top + scrollY >= doc.documentElement.scrollHeight);
  };
  const label = (el) => (el.tagName === "INPUT" ? el.value : el.innerText || "").trim().replace(/\s+/g, " ");
  const buttons = () => all("button,input[type=submit],[role=button]").filter((el) => visible(el) &&
    (isAction(el, currency) || el.matches('[data-testid="hosted-payment-submit-button"],[data-testid="pay-button"]')));
  const formOf = (el) => el?.form || el?.closest("form") || null;
  const reject = refusalCode => ({ inspect: () => ({ refusalCode }) });
  const picked = pick(buttons(), equivalent);
  if (!picked) return reject('multiple_submit_buttons');
  const { buttons: submitters, shared } = picked;
  const [button] = submitters;
  const sheetSelector = 'dialog[open],[role="dialog"],[aria-modal="true"]';
  const cardSheets = () => {
    if (!card) return [];
    const candidates = all(sheetSelector).filter(el => visible(el) &&
      all('iframe,input[autocomplete*="cc-"],input[id="number"],input[name="number"],input[id*="card" i],input[name*="card" i]', el).some(usable));
    return candidates.filter(el => !candidates.some(child => child !== el && el.contains(child)));
  };
  const sheets = cardSheets();
  if (sheets.length > 1) return reject('ambiguous_scope');
  const [sheet] = sheets;
  const group = !button?.form && (shared || button?.closest('[data-checkout-id],#checkout,.checkout,[data-testid="checkout"]'));
  if (shared && sheet && !shared.contains(sheet)) return reject('ambiguous_scope');
  const fields = () => {
    const found = new Map();
    const add = (key, el) => {
      if (found.has(key)) throw 'duplicate_fields';
      found.set(key, el);
    };
    if (!card) {
      if (stripe) for (const el of all('input[name="link_pay_token"],input[data-stripe-link-pay-token],input#link_pay_token')) {
        if (!el.matches('input:is([type=hidden],[type=text],:not([type]))') || el.disabled || el.readOnly) throw new Error();
        add("token", el);
      }
      return found;
    }
    const kinds = [
      ["number", /^(?:ccnum(?:ber)?|(?:encrypted|credit)?cardnum(?:ber)?|pan)$/],
      ["cvc", /^(?:cccsc|cardcvc|cardcvv|cvv2?|cvc2?|csc|(?:encrypted)?securitycode)$/],
      ["expiry", /^(?:(?:cc|card|encrypted)?exp(?:iry|iration)?(?:date)?|mmyy(?:yy)?)$/],
      ["expMonth", /^(?:cc|card|encrypted)?exp(?:iry|iration)?month$/],
      ["expYear", /^(?:cc|card|encrypted)?exp(?:iry|iration)?year$/],
      ["cardholderName", /^(?:ccname|cardholder(?:name)?|nameoncard|holdername)$/],
      ["postalCode", /^(?:billing)?(?:postalcode|zipcode|postcode)$/],
    ];
    const plainNumbers = [];
    for (const el of all("input,select")) {
      if (sheet && !sheet.contains(el)) continue;
      if (!sheet && group && (!group.contains(el) || formOf(el))) continue;
      if (!sheet && button?.form && formOf(el) !== button.form) continue;
      if (!usable(el) || el.matches(":disabled") || el.readOnly || !/^(text|tel|password|number|month|select-one)$/.test(el.type)) continue;
      // Shipping and billing may both advertise postal-code. Never fill shipping from a card.
      if (el.matches('[autocomplete~="shipping" i]')) continue;
      const keys = new Set();
      for (const attr of ["autocomplete", "data-elements-stable-field-name", "data-fieldtype", "data-braintree-name", "data-testid", "name", "id", "aria-label", "placeholder"]) {
        let name = el.getAttribute(attr)?.toLowerCase().trim();
        if (!name) continue;
        if (attr === "autocomplete") name = name.split(/\s+/).pop();
        const normalized = name.replace(/[\s_/\[\]-]/g, "");
        const key = kinds.find(([, re]) => re.test(normalized))?.[0];
        if (key) keys.add(key);
        if (!top && normalized === "number" && attr === "name") keys.add("number");
      }
      if (keys.size > 1) throw 'duplicate_fields';
      if (top && sheet && !keys.size && el.tagName === "INPUT" && ["", "on", "off"].includes(el.autocomplete) &&
          [el.name, el.id].some(name => name.toLowerCase() === "number")) plainNumbers.push(el);
      for (const key of keys) {
        if (el.tagName === "SELECT" && !["expMonth", "expYear"].includes(key)) throw new Error();
        add(key, el);
      }
    }
    // A bare 'number' is meaningful only in a complete, bounded card group.
    if (found.has('cvc') && (found.has('expiry') || (found.has('expMonth') && found.has('expYear')))) {
      for (const el of plainNumbers) add('number', el);
    }
    return found;
  };

  let controls;
  try { controls = fields(); } catch (err) {
    return reject(err === 'duplicate_fields' ? err : 'invalid_fields');
  }
  const visibleFrames = all('iframe').filter(usable);
  const hosted = sheet && visibleFrames.some(el => sheet.contains(el));
  // The merchant can omit the security code. A bare 'number' still needs
  // the complete group above before it can be identified as a card field.
  if (sheet && !hosted && (!controls.has('number') ||
      !(controls.has('expiry') || (controls.has('expMonth') && controls.has('expYear'))))) return reject('no_card_fields');
  const form = formOf(button || controls.values().next().value);
  const required = el => el.required || el.getAttribute("aria-required")?.trim().toLowerCase() === "true";
  if (sheet && [...controls.values()].some(el => formOf(el) !== form)) return reject('ambiguous_scope');
  const container = '[data-testid*="checkout" i],[class*="checkout" i],[id*="checkout" i],[class*="payment" i],[id*="payment" i]';
  const scope = group || (form || button || controls.values().next().value)?.closest(container) || form || doc;
  // Do not extend discovery from a checkout to every embed in the document.
  const children = wallet && top && !sheet && scope === doc ? [] : visibleFrames;
  const sources = children.map(el => (!sheet || sheet.contains(el)) && scope.contains(el) && formOf(el) === form ? el.src : "");
  // A hosted form may already have a valid billing ZIP even when Link's
  // virtual card omits it. Leave the value on the page for both card routes.
  const existingZip = nativeCard && top && !controls.has('number') && sources.some(Boolean) && controls.get('postalCode');
  const keepZip = Boolean(existingZip?.value?.trim() && existingZip.validity.valid);
  const writable = [...controls.keys()].filter(key => !(keepZip && key === 'postalCode'));
  const requiredFields = writable.filter(key => card && required(controls.get(key)));
  const merchant = () => {
    if (card) return null;
    const accounts = new Set(all("[data-stripe-merchant-account]").map(el => el.getAttribute("data-stripe-merchant-account").trim()));
    if (accounts.size > 1) throw new Error();
    return accounts.values().next().value ?? null;
  };
  const account = merchant();
  const actionKey = () => JSON.stringify([doc.baseURI, form?.getAttribute("action"), form?.getAttribute("method"),
    button?.getAttribute("formaction"), button?.getAttribute("formmethod"),
    submitters.length > 1 && submitters.map(el => [label(el), el.getAttribute('value'), el.getAttribute('formtarget'), el.getAttribute('formenctype')])]);
  const action = actionKey();
  const destinationOK = () => {
    if (doc.querySelector('base[target]:not([target="_self"])')) return false;
    for (const el of [form, button, ...all("[formaction],[formtarget]").filter(el => form && formOf(el) === form)]) {
      if (!el) continue;
      const target = el.getAttribute(el === form ? "target" : "formtarget");
      if (target && target.toLowerCase() !== "_self") return false;
      const raw = el.getAttribute(el === form ? "action" : "formaction");
      const u = new URL(raw || href, doc.baseURI);
      if (u.protocol !== location.protocol || u.origin !== origin || u.username || u.password) return false;
    }
    return true;
  };

  // Require one amount in the checkout's own form/container. Do not parse
  // subtotals, free text elsewhere in the document, or partial currency strings.
  const total = () => {
    const attrs = ["data-stripe-total-amount", "data-checkout-total", "data-total-cents", "data-amount-cents"];
    const tags = ["data-stripe-currency", "data-currency", "data-checkout-currency"];
    const selector = attrs.map(a => `[${a}]`).join(",") + ',[data-testid="order-total"],[data-testid="checkout-total"],[data-testid="payment-total"],[class*="totalAmount" i],[class*="order-total" i],[class*="checkout-total" i],[aria-label*="total" i],#total,#total-amount,#order-total';
    const amounts = new Set();
    const symbols = new Map([["$", "USD"], ["US$", "USD"], ["CA$", "CAD"], ["AU$", "AUD"], ["€", "EUR"], ["£", "GBP"], ["¥", "JPY"]]);
    for (const el of new Set([button, ...all(selector), ...(form?.matches(selector) ? [form] : [])])) {
      if (!el || !visible(el) || !scope.contains(el) || (formOf(el) && formOf(el) !== form)) continue;
      const text = label(el);
      if (/sub[\s_-]*total/i.test([el.id, el.className, el.getAttribute("data-testid"), el.getAttribute("aria-label"), text].join(" "))) continue;
      let explicit = false;
      for (let node = el; node; node = node.parentElement) for (const a of tags) {
        if (!node.hasAttribute(a)) continue;
        if (node.getAttribute(a).trim().toUpperCase() !== currency) return -1;
        explicit = true;
      }
      const raw = attrs.filter(a => el.hasAttribute(a)).map(a => el.getAttribute(a).trim());
      const cleaned = text.replace(/^(?:(?:grand |order |payment |checkout |final )?total(?: due)?|amount due|pay(?: now)?|confirm (?:&|and) pay|place order|complete order|subscribe|checkout|submit payment)\s*:?\s*/i, "");
      if (cleaned && (el !== button || /[\d\p{Sc}]/u.test(cleaned))) {
        const match = cleaned.match(/^([A-Z]{3}|(?:US|CA|AU)?\$|€|£|¥)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*([A-Z]{3})?$/i);
        if (!match) return -1;
        const [, before, integer, fraction = "", after] = match;
        for (const code of [before, after].filter(Boolean)) {
          if ((symbols.get(code.toUpperCase()) || code.toUpperCase()) !== currency) return -1;
          explicit = true;
        }
        if (!explicit || fraction.length > decimals) return -1;
        amounts.add(Number(integer.replaceAll(",", "") + fraction.padEnd(decimals, "0")));
      }
      for (const amount of raw) {
        if (!explicit || !/^\d+$/.test(amount)) return -1;
        amounts.add(Number(amount));
      }
    }
    // Marker-free structural checkout: the same rule as orderProof. Read only
    // amounts whose label is exactly a total label, inside the mirrored scope.
    if (!amounts.size && shared && currency === "USD") {
      const own = el => [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.data).join(" ").trim().replace(/\s+/g, " ");
      const isTotal = s => /^(?:(?:order|grand) )?total(?: due)?:?$|^amount due:?$/i.test(s.trim());
      for (const el of all("*", scope)) {
        const t = own(el);
        const m = t && visible(el) && t.match(/^(.*?)[\s:]*(?:US)?\$\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/);
        if (!m) continue;
        const prev = el.previousElementSibling;
        const labelled = m[1] ? isTotal(m[1]) : (prev && visible(prev) && isTotal(label(prev))) || (el.parentElement && isTotal(own(el.parentElement)));
        if (!labelled) continue;
        if ((m[3] || "").length > decimals) return -1;
        amounts.add(Number(m[2].replaceAll(",", "") + (m[3] || "").padEnd(decimals, "0")));
      }
    }
    const value = amounts.values().next().value;
    return amounts.size === 0 ? null : amounts.size === 1 && Number.isSafeInteger(value) ? value : -1;
  };
  const check = (expected, submitting = false) => {
    if (!live() || merchant() !== account) throw new Error();
    const now = fields();
    const current = pick(buttons(), equivalent);
    const pay = current?.buttons || [];
    const currentSheets = cardSheets();
    if (!current || (group && !group.contains(button)) || (shared && sheet && !shared.contains(sheet)) ||
        currentSheets.length !== sheets.length || currentSheets[0] !== sheet ||
        pay.length !== submitters.length || pay.some((el, i) => el !== submitters[i]) ||
        current.shared !== shared || controls.size !== now.size ||
        (button && formOf(button) !== form) || children.some((el, i) => sources[i] &&
          (!usable(el) || el.src !== sources[i] || (sheet && !sheet.contains(el)) || !scope.contains(el) || formOf(el) !== form))) throw new Error();
    for (const [key, el] of controls) {
      if (el !== now.get(key) || formOf(el) !== form) throw new Error();
      if (key === 'postalCode' && keepZip) {
        if (!el.value.trim() || !el.validity.valid) return { refused: 'order_mismatch' };
        continue;
      }
      // Processors mark fields required while the card is typed (Shopify flips
      // the security code once it knows the brand). Only an empty one matters.
      if (card && submitting && required(el) && !el.value.trim()) return { refused: "missing_card_fields", value: [key] };
    }
    if (!destinationOK() || actionKey() !== action) return { refused: "cross_site_action" };
    // The shared order proof reads the merchant total. Independently check
    // processor totals, if present, without treating a line price as the total.
    const value = top ? null : total();
    if (value === -1 || (expected != null && value == null)) return { refused: "total_unreadable" };
    if (expected != null && expected !== value) return { refused: "amount_mismatch", value };
    return { value };
  };
  // The named isolated world survives a second host invocation in the same document.
  const ids = globalThis.__botkinsCheckoutIds ??= new WeakMap();
  const identity = [doc, form, group, sheet, ...submitters, ...controls.values()].filter(Boolean).map(node => {
    if (!ids.has(node)) ids.set(node, crypto.randomUUID());
    return ids.get(node);
  });
  return {
    inspect() {
      return { ...check(), identity, action, account, fields: writable, requiredFields, pay: Boolean(button),
        children: sources };
    },
    child(i) { return children[i]; },
    check,
    apply(expected, values, order) {
      try {
        for (const [key, raw] of Object.entries(values)) {
          const result = check(expected);
          if (result.refused) return result;
          const el = controls.get(key);
          let value = raw;
          if (key === "expiry") {
            const [mm, yyyy] = raw.split("/");
            const mask = el.placeholder?.trim().match(/^mm(\s*[/-]?\s*)(yyyy|yy)$/i);
            const separator = mask ? mask[1] : el.maxLength === 4 ? "" : "/";
            const year = (mask ? mask[2].length === 4 : /yyyy/i.test(el.placeholder)) ? yyyy : yyyy.slice(-2);
            value = el.type === "month" ? `${yyyy}-${mm}` : mm + separator + year;
          }
          if (key === "expYear" && (el.maxLength === 2 || /^yy$/i.test(el.placeholder))) value = raw.slice(-2);
          if (el.tagName === "SELECT") {
            const alt = key === "expYear" ? raw.slice(-2) : String(Number(raw));
            const opt = [...el.options].find(o => !o.disabled && [raw, alt].includes(o.value));
            if (!opt) throw new Error();
            value = opt.value;
          }
          if (top && !proof(order)?.verified) return { refused: "order_mismatch" };
          el.value = value;
          el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          const normalize = s => key === "number" || key === "expiry" ? s.replace(/[\s-]/g, "") : s;
          if (normalize(el.value) !== normalize(value)) throw new Error();
          if (order) order.entered = true;
        }
        return check(expected);
      } finally {
        for (const key of Object.keys(values)) values[key] = "";
      }
    },
    submit(expected, order) {
      const result = check(expected, true);
      if (result.refused) return result;
      if (!button || button.matches(':disabled,[aria-disabled="true"]')) return { refused: "no_submit_button" };
      // Never put payment fields in a GET URL, even on the approved origin.
      if (form && button.type === "submit" && (button.getAttribute("formmethod") || form.getAttribute("method") || "get").toLowerCase() !== "post" &&
          [...controls.values()].some(el => el.name)) return { refused: "cross_site_action" };
      if (!top || !proof(order, button)?.verified) return { refused: "order_mismatch" };
      button.click();
      return { submitted: true };
    },
  };
}