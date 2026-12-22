// Host-only checkout. No browser_* dispatch, general page script or caller-selected
// selector participates. Link and standalone credential fill retain their own
// processor policy. Only a native Wallet order can review a new recipient.
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from 'node:timers/promises';
import { prepareDocumentLink } from "./link-webmcp.mjs";
import { orderProof } from "./order-proof.mjs";
import { nativeOrderSummary } from './native-order-summary.mjs';
import { checkoutHelp } from './checkout-help.mjs';
import { settlePage } from './ax.mjs';
import { extractSecretNeedles, installNavigationGuard, isApprovedSubmitOrigin, parseAllowedUrl } from "./policy.mjs";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const PROCESSOR = new RegExp(`^(?:checkoutshopper-${LABEL}\\.adyen\\.com|(?:${LABEL}\\.)+squarecdn\\.com)$`);
const CARD_HOSTS = new Set(["js.stripe.com", "assets.braintreegateway.com", "checkout.shopifycs.com", "checkout.pci.shopifyinc.com"]);
const ACCOUNT = /^acct_[A-Za-z0-9_]{1,120}$/;
const REFUSALS = new Set(["order_mismatch", "amount_mismatch", "total_unreadable", "cross_site_action", "origin_changed", "no_submit_button"]);
const cardField = key => ['number', 'expiry', 'expMonth', 'expYear', 'cvc'].includes(key);

// Discovery is not permission to fill. Keep the browser's normal URL policy,
// then bind the exact recipient to the owner's one-order Wallet decision.
function walletFrame(src, engine) {
  try {
    return parseAllowedUrl(src, { allowPrivate: engine.allowPrivate }).protocol === 'https:';
  } catch { return false; }
}

function allowedProcessor(url, card, local) {
  const u = new URL(url);
  if (u.username || u.password) return false;
  if (local && u.origin === local) return true; // Local fixture only, never enabled by payment arguments.
  if (u.protocol !== "https:" || u.port) return false;
  return card ? CARD_HOSTS.has(u.hostname) || PROCESSOR.test(u.hostname) : /(^|\.)stripe\.com$/.test(u.hostname);
}

// A pair of native buttons needs a common form or a bounded checkout root.
// The order proof independently checks the itemized terms in that root.
function mirrored(buttons) {
  const [first] = buttons;
  const caption = el => el.innerText.trim().replace(/\s+/g, ' ');
  // A <button> without a type attribute is a default submitter (el.type === 'submit').
  // Script-driven checkouts repeat the same type=button outside any form (a
  // sidebar and a footer copy). Mixed types and reset never count.
  if (!buttons.every(el => el.tagName === 'BUTTON' && el.type === first.type &&
    (first.type === 'submit' || (first.type === 'button' && !first.form)) &&
    (first.form || (el.matches(':not([type]),[type="submit" i],[type="button" i]') && !el.hasAttribute('form') && !el.closest('form'))) &&
    el.form === first.form && caption(el) === caption(first) &&
    !el.matches('[onclick],:disabled,[aria-disabled="true"],[name],[formnovalidate]') &&
    ['formaction','formmethod','formtarget','formenctype','value'].every(a => el.getAttribute(a) === first.getAttribute(a)))) return null;
  if (first.form) return first.form;
  // Never widen to the whole page to pull in a disconnected sheet or total.
  for (let node = first.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    if (buttons.every(el => node.contains(el))) return node;
  }
  return null;
}

// Choose the order submitters among caption-matched candidates by structure only.
// One mirrored set wins over single, differently-captioned candidates such as a
// "Pay with two cards" option. No caption lists or site selectors are involved.
// Returns null when the choice is ambiguous.
function submitGroup(buttons, equivalent) {
  if (buttons.length < 2) return { buttons, shared: null };
  // Payment options ("Pay with two cards", "Pay later") are already excluded by
  // orderAction. Any remaining distinct action is a second submitter: refuse.
  const whole = equivalent(buttons);
  return whole ? { buttons, shared: whole } : null;
}

class CheckoutRefusal extends Error {}

// Serialized into both inspection and order proof. A payment option may have
// the same native type as a submitter. Only complete actions enter the group
// whose form, common container and order evidence are checked below.
function orderAction(el, currency) {
  const label = (el.tagName === 'INPUT' ? el.value : el.innerText || '').trim().replace(/\s+/g, ' ');
  const action = label.match(/^(?:pay(?: now)?|confirm (?:&|and) pay|place order|complete order|subscribe|checkout|submit payment)(?: (.+))?$/i);
  if (!action || !action[1]) return !!action;
  const price = action[1].match(/^([A-Z]{3}|(?:US|CA|AU)?\$|€|£|¥)?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*([A-Z]{3})?$/i);
  return !!price && [price[1], price[2]].every(code => !code || !/^[a-z]{3}$/i.test(code) || code.toLowerCase() === currency.toLowerCase());
}

// Serialized into a fresh isolated world. The remote object retains the inspected
// nodes, not their values. A navigation destroys the object, even on a same-URL reload.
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
  if (sheet && !hosted && (!controls.has('number') || !controls.has('cvc') ||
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
      if (card && submitting && required(el) && !el.value.trim()) return { refused: "order_mismatch" };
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
            value = el.type === "month" ? `${yyyy}-${mm}` : `${mm}/${/yyyy/i.test(el.placeholder) ? yyyy : yyyy.slice(-2)}`;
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

// The merchant's WebMCP implementation lives in the main world. Only these two
// fixed Link operations can be used. Never return a tool's text or exception.
async function linkMerchant(href, origin, prepare) {
  if (this !== document || location.href !== href) throw new Error();
  const current = await prepare({ href, origin });
  if (current?.refused) throw new Error();
  if (current) return current;
  // Legacy navigator.modelContext implementations dispatch by name or callback.
  const mc = navigator.modelContext;
  const tools = await (mc?.getTools?.() ?? mc?.tools ?? mc?.listTools?.());
  const list = Array.isArray(tools) ? tools : tools?.tools;
  if (!Array.isArray(list)) return { account: null };
  const get = list.filter(t => t.name === "get_link_pay_token_merchant");
  const set = list.filter(t => t.name === "set_link_pay_token");
  if (!set.length) return { account: null };
  if (get.length !== 1 || set.length !== 1) throw new Error();
  const call = (name, tool, args) => typeof mc.callTool === "function" ? mc.callTool(name, args) :
    typeof tool.execute === "function" ? tool.execute(args) : tool.handler(args);
  const reply = await call("get_link_pay_token_merchant", get[0], {});
  const account = typeof reply === "string" ? reply : reply?.merchant_account_id ?? reply?.content?.[0]?.text;
  if (typeof account !== "string" || !/^acct_[A-Za-z0-9_]{1,120}$/.test(account.trim()) || reply?.isError) throw new Error();
  // Finish the asynchronous merchant lookup before the host's last isolated-world
  // amount check. There is no further page callback before the set operation.
  return {
    account: account.trim(),
    apply: async token => {
      if (this !== document || location.href !== href || navigator.modelContext !== mc) return false;
      const result = await call("set_link_pay_token", set[0], { link_pay_token: token });
      return result === true || result?.ok === true || result?.success === true || result?.isError === false;
    },
  };
}

function cardValues(fields, card) {
  const values = {};
  for (const key of fields) {
    const mm = String(card.expMonth).padStart(2, "0");
    if (key === "expiry") values.expiry = `${mm}/${card.expYear}`;
    else if (key === "expMonth") values.expMonth = mm;
    else if (key === "expYear") values.expYear = String(card.expYear);
    else if (["number", "cvc", "cardholderName", "postalCode"].includes(key) && card[key]) values[key] = card[key];
  }
  return values;
}

const frameKey = f => [f.id, f.parentId, f.loaderId, f.securityOrigin, f.url, f.urlFragment].join("\n");
// Only fixed source is serialized. All values travel as separate CDP arguments.
const protectedMerchant = `function(href, origin) { return (${linkMerchant}).call(this, href, origin, ${prepareDocumentLink}); }`;
const nativeProof = `function(options, target) { return (${orderProof})(options, target, ${mirrored}, ${orderAction}, ${submitGroup},
  options.nativeCard ? ${nativeOrderSummary} : null); }`;
const protectedDocument = `function(options) { return (${checkoutDocument})(options, ${nativeProof}, ${mirrored}, ${orderAction}, ${submitGroup}); }`;

class Checkout {
  constructor(engine, tab, args, card, signal) {
    this.engine = engine;
    this.tab = tab;
    this.cdp = engine.cdp;
    this.version = tab.navigationVersion;
    this.signal = signal;
    this.group = randomUUID();
    this.origin = args.origin;
    this.proof = { origin: args.origin, tabId: tab.id, expectedOrder: args.expectedOrder, nativeCard: card && !args.savedCardReview,
      expectedAmount: args.expectedAmount, currency: args.currency,
      // Review only: the stated order, used solely when the page has no item markers.
      ...(args.phase === "review" && args.claimedOrder && { claimedOrder: JSON.parse(JSON.stringify(args.claimedOrder)) }) };
    this.card = card;
    this.wallet = card && args.wallet === true && !args.savedCardReview;
    if (this.wallet && !args.origin.startsWith('https://')) throw new CheckoutRefusal('origin_changed');
    this.local = engine.allowPrivate && new URL(args.origin).protocol === "http:" ? args.origin : "";
    // Loopback integration tests may host the processor on a second port.
    // This is constructor-only, never taken from a tool payload or a page.
    if (this.local && /^http:\/\/127\.0\.0\.1:\d+$/.test(this.local) && /^http:\/\/127\.0\.0\.1:\d+$/.test(engine.payments.fixtureOrigin)) {
      this.local = engine.payments.fixtureOrigin;
    }
    this.currency = (args.currency || "usd").toUpperCase();
    if (!Intl.supportedValuesOf("currency").includes(this.currency)) throw new Error();
    this.decimals = new Intl.NumberFormat("en", { style: "currency", currency: this.currency }).resolvedOptions().maximumFractionDigits;
    this.frames = [];
    this.sessions = new Map([[tab.sessionId, tab.navGuard]]);
    this.touched = new Set();
    this.offNavigation = this.cdp.onEvent((method, params, sessionId) => {
      if (!this.sessions.has(sessionId)) return;
      if (method === "Page.frameStartedLoading" || method === "Page.frameDetached" || method === "Page.navigatedWithinDocument") {
        this.touched.add(params.frameId);
      }
    });
  }

  // Checkouts load and drop tracking and wallet-button frames all the time. Only
  // the merchant page and the frames reviewed for payment can invalidate this.
  get stale() { return this.touched.has(this.tab.targetId) || (this.pinned ?? []).some(f => this.touched.has(f.frame.id)); }

  async send(sessionId, method, params = {}) {
    const { tab, engine } = this;
    if (engine.cdp !== this.cdp || this.stale || this.signal?.aborted || engine.tabsById.get(tab.id) !== tab ||
        tab.navigationVersion !== this.version || tab.pendingDialog || tab.paymentNavigating) throw new Error();
    return this.cdp.send(method, params, { sessionId, signal: this.signal, timeoutMs: 5000 });
  }

  async invoke(sessionId, receiver, fn, args = [], byValue = true) {
    const res = await this.send(sessionId, "Runtime.callFunctionOn", {
      ...receiver, objectGroup: this.group, functionDeclaration: fn.toString(), returnByValue: byValue,
      arguments: args.map(value => ({ value })), awaitPromise: true, silent: true,
    });
    if (res.exceptionDetails || !res.result || (!byValue && !res.result.objectId)) throw new Error();
    return byValue ? res.result.value : res.result.objectId;
  }

  async readProof(phase) {
    const { executionContextId } = await this.send(this.tab.sessionId, "Page.createIsolatedWorld", {
      frameId: this.tab.targetId, worldName: "Botkins protected checkout", grantUniveralAccess: false,
    });
    return this.invoke(this.tab.sessionId, { executionContextId }, nativeProof, [{ ...this.proof, phase }]);
  }

  async open() {
    const { frameTree } = await this.send(this.tab.sessionId, "Page.getFrameTree");
    if (frameTree.frame.parentId || frameTree.frame.id !== this.tab.targetId) throw new Error();
    await this.visit(this.tab.sessionId, frameTree, this.origin, 0);
    // An unrelated address widget must never receive saved billing details.
    const recipients = this.frames.filter(f => this.wallet && !f.top
      ? f.info.fields.some(cardField) : f.info.fields.length || f.webAccount);
    const fields = recipients.flatMap(f => f.info.fields);
    if (this.card) {
      if (fields.length === 1 && fields[0] === 'cvc' && recipients[0].top) throw new CheckoutRefusal('saved_card_only');
      if (!fields.includes("number")) return false;
      if (new Set(fields).size !== fields.length || (fields.includes("expiry") && (fields.includes("expYear") || fields.includes("expMonth")))) throw new CheckoutRefusal('duplicate_fields');
      const processors = new Set(recipients.filter(f => !f.top).map(f => f.origin));
      if (processors.size > 1) throw new CheckoutRefusal('frame_origin');
      if (this.wallet && processors.size) {
        const [processor] = processors;
        if (recipients.some(f => f.top && f.info.fields.some(cardField))) throw new CheckoutRefusal('frame_origin');
        // Some payment forms omit the security code. Never treat a lone
        // number input in an unrelated embed as a complete card group.
        if (!fields.includes('expiry') && !(fields.includes('expMonth') && fields.includes('expYear'))) {
          throw new CheckoutRefusal('invalid_fields');
        }
        if (processor !== this.origin) this.processor = processor;
      }
    } else {
      if (!recipients.length) return false;
      if (recipients.length !== 1) throw new Error();
      this.account = recipients[0].webAccount || recipients[0].info.account;
      this.proof.merchantAccountId = this.account;
      if (!ACCOUNT.test(this.account) || this.frames.some(f => f.info.account != null && f.info.account !== this.account)) throw new Error();
    }
    this.method = this.card ? "virtual_card" : recipients[0].webAccount ? "webmcp" : "stripe_dom";
    this.recipients = recipients;
    // Keep the whole path to a nested field live, not just its leaf. No third
    // origin may mediate the reviewed merchant-to-processor relationship.
    const path = new Set([this.frames[0], ...recipients]);
    for (const recipient of recipients) {
      for (let f = recipient; f; f = f.parent) {
        if (this.wallet && f.origin !== this.origin && f.origin !== this.processor) throw new CheckoutRefusal('frame_origin');
        path.add(f);
      }
    }
    this.relevant = this.frames.filter(f => path.has(f));
    // Re-discover every candidate on each pass, but don't make the approval
    // depend on the loader or URL of an empty, unrelated widget. Keep all
    // paths to payment evidence, even if a frame won't receive any values.
    for (const f of this.frames) {
      const { fields, pay, account, value, refused } = f.info;
      if (fields.length || pay || account != null || value != null || refused) {
        for (let p = f; p; p = p.parent) path.add(p);
      }
    }
    this.pinned = this.frames.filter(f => path.has(f));
    const buttons = this.relevant.filter(f => f.info.pay);
    if (buttons.length > 1) throw new CheckoutRefusal('multiple_submit_buttons');
    this.submitter = buttons[0];
    this.id = createHash("sha256").update(JSON.stringify([
      this.tab.id, this.version, this.tab.paymentFrameVersion, this.method, this.account, this.wallet,
      this.pinned.map(f => [f.key, f.info.identity, f.info.action, f.info.fields, f.info.requiredFields]),
    ])).digest("hex");
    return true;
  }

  // A shipping or help widget embedded beside checkout must not cause the
  // host to close other tabs or remove workers on that widget's origin.
  get cleanupFrames() { return this.wallet ? this.relevant ?? [] : this.frames; }

  // Compare destinations across a host-initiated reload, where DOM and loader IDs must change.
  destinations() {
    return JSON.stringify([this.method, this.account, this.pinned.map(({ frame, info }) =>
      [frame.url, frame.urlFragment, info.action, info.fields, info.requiredFields, info.pay])]);
  }

  async visit(sessionId, tree, origin, depth, parent) {
    const { frame } = tree;
    if (this.wallet && depth && frame.unreachableUrl) throw new CheckoutRefusal('frame_unavailable');
    if (this.frames.length >= 24 || depth > 4 || !frame.loaderId || frame.unreachableUrl || frame.securityOrigin !== origin ||
        !isApprovedSubmitOrigin(frame.url, origin, { allowLocalHttp: !!this.local })) throw new CheckoutRefusal('frame_origin');
    const href = frame.url + (frame.urlFragment || "");
    const stripe = !this.card && allowedProcessor(href, false, this.local);
    this.touched.delete(frame.id);
    const { executionContextId } = await this.send(sessionId, "Page.createIsolatedWorld", {
      frameId: frame.id, worldName: "Botkins protected checkout", grantUniveralAccess: false,
    });
    if (!executionContextId) throw new Error();
    const objectId = await this.invoke(sessionId, { executionContextId }, protectedDocument, [{
      href, origin, top: depth === 0, card: this.card, nativeCard: this.proof.nativeCard, wallet: this.wallet, stripe, currency: this.currency, decimals: this.decimals,
    }], false);
    const run = (fn, ...args) => this.invoke(sessionId, { objectId }, fn, args);
    const info = await run(function() { return this.inspect(); });
    if (['duplicate_fields','invalid_fields','multiple_submit_buttons','ambiguous_scope','no_card_fields'].includes(info.refusalCode)) throw new CheckoutRefusal(info.refusalCode);
    const f = { sessionId, frame, parent, top: depth === 0, key: frameKey(frame), origin, info, run };
    this.frames.push(f);
    if (!this.card && !info.fields.length && (origin === this.origin || stripe)) {
      const docId = await this.invoke(sessionId, { executionContextId }, function() { return document; }, [], false);
      const { node } = await this.send(sessionId, "DOM.describeNode", { objectId: docId });
      const { object } = await this.send(sessionId, "DOM.resolveNode", { backendNodeId: node.backendNodeId, objectGroup: this.group });
      if (!object.objectId) throw new Error();
      f.merchant = async () => {
        const objectId = await this.invoke(sessionId, { objectId: object.objectId }, protectedMerchant, [href, origin], false);
        const account = await this.invoke(sessionId, { objectId }, function() { return this.account; });
        if (account !== null && (typeof account !== "string" || !ACCOUNT.test(account))) throw new Error();
        f.apply = token => this.invoke(sessionId, { objectId }, function(value) { return this.apply(value); }, [token]);
        return account;
      };
      f.webAccount = await f.merchant();
    }
    // Out-of-process iframes are absent from the parent's frame tree. Only attach
    // to an allowed visible child resolved from this exact parent DOM node.
    for (const [i, src] of info.children.entries()) {
      if (!src) continue;
      if (this.wallet) {
        if (!walletFrame(src, this.engine)) continue;
      } else if (!allowedProcessor(src, this.card, this.local) && (this.card || new URL(src).origin !== this.origin)) continue;
      const childId = await this.invoke(sessionId, { objectId }, function(index) { return this.child(index); }, [i], false);
      const { node } = await this.send(sessionId, "DOM.describeNode", { objectId: childId });
      if (!node.frameId || node.nodeName !== "IFRAME") throw new Error();
      let child = tree.childFrames?.find(item => item.frame.id === node.frameId);
      let childSession = sessionId;
      const expectedOrigin = new URL(src).origin;
      if (!child) {
        const targetId = node.frameId;
        const { targetInfo } = await this.send(null, "Target.getTargetInfo", { targetId });
        if (targetInfo.type !== "iframe" || targetInfo.parentFrameId !== frame.id || new URL(targetInfo.url).origin !== expectedOrigin) {
          throw new CheckoutRefusal('frame_origin');
        }
        ({ sessionId: childSession } = await this.send(null, "Target.attachToTarget", { targetId, flatten: true }));
        this.sessions.set(childSession, null);
        await this.send(childSession, "Page.enable");
        this.sessions.set(childSession, await installNavigationGuard(this.cdp, childSession, {
          lookup: this.engine.lookup, allowPrivate: this.engine.allowPrivate,
        }));
        ({ frameTree: child } = await this.send(childSession, "Page.getFrameTree"));
      }
      if (child.frame.id !== node.frameId || child.frame.parentId !== frame.id) throw new Error();
      await this.visit(childSession, child, expectedOrigin, depth + 1, f);
    }
  }

  async verify(amount, submitting = false) {
    const keys = new Set();
    const collect = tree => {
      keys.add(frameKey(tree.frame));
      tree.childFrames?.forEach(collect);
    };
    for (const session of new Set([this.tab.sessionId, ...this.pinned.map(f => f.sessionId)])) {
      collect((await this.send(session, "Page.getFrameTree")).frameTree);
    }
    if (this.pinned.some(f => !keys.has(f.key))) throw new Error();
    for (const f of this.relevant) {
      const needsAmount = f.info.value != null;
      const check = await f.run(function(expected, submitting) { return this.check(expected, submitting); }, needsAmount ? amount : null, submitting);
      if (check.refused) return check;
      if (check.value != null && check.value !== amount) return { refused: "amount_mismatch", value: check.value };
    }
    return { value: amount };
  }

  async fill(args, lock) {
    const amount = args.expectedAmount;
    const fields = [];
    let filled = false;
    const outcome = ({ refused, value, submitted } = {}) => {
      if (refused && !REFUSALS.has(refused)) throw new Error();
      // Do not reflect any page-derived number after the first possible write.
      return {
        method: this.method, filled, submitted: submitted === true, secretTabProtected: lock.active,
        ...(this.card && { filledFields: fields }), ...(refused && { submitRefused: refused }),
        pageTotal: !refused ? amount : !lock.active && refused === "amount_mismatch" && Number.isSafeInteger(value) ? value : null,
      };
    };
    const before = await this.verify(amount);
    if (before.refused) return outcome(before);
    // Check every processor frame before writing even the first field.
    if (this.card && args.submit && this.recipients.some(({ info }) => info.requiredFields.some(key =>
      key === "expiry" ? !args.card.expMonth || !args.card.expYear : !String(args.card[key] ?? "").trim()))) {
      return outcome({ refused: "order_mismatch" });
    }
    const guards = [];
    // Stripe.js sends the payment to its own API, not back to the card frame.
    const processorOrigins = this.card && this.recipients.some(f => f.origin === 'https://js.stripe.com')
      ? ['https://api.stripe.com'] : [];
    for (const [sessionId, guard] of this.sessions) {
      const frame = this.frames.find(f => f.sessionId === sessionId);
      const needles = extractSecretNeedles([{ key: "token", value: this.card ? args.card.number : args.token }]);
      guards.push(guard.armSubmitGuard({ expectedOrigin: frame.origin, mainFrameId: frame.frame.id,
        // Analytics that post off-site are still blocked. Only a request carrying
        // the card, or a navigation, stops the payment.
        allowLocalHttp: !!this.local, settleMs: 10_000, secrets: needles, cardFillOnly: this.card, processorOrigins }));
    }
    const guarded = () => guards.every(guard => guard.active && !guard.blocked);
    // One read-only settling budget for the entire hosted fill. Never replay
    // apply or submit. Revalidate the frame tree and controls after every wait.
    const hosted = this.card && this.recipients.some(f => !f.top);
    const waits = [50, 100, 200, 300];
    const verifyStep = async (submitting = false) => {
      for (;;) {
        const fresh = await this.verify(amount, submitting);
        if (fresh.refused) return fresh;
        const proof = await this.readProof('check');
        if (proof?.verified) return fresh;
        // Keep the existing unwritten-refusal and journal semantics until
        // at least one field has been written on a hosted checkout.
        if (!hosted || !fields.length) return { refused: 'order_mismatch' };
        if (proof?.refused === 'amount_mismatch') return { refused: 'amount_mismatch' };
        if (proof?.refused !== 'total_unreadable') return { refused: 'order_mismatch' };
        if (!waits.length) return { refused: 'total_unreadable' };
        if (!guarded()) return { refused: 'cross_site_action' };
        await delay(waits.shift(), undefined, { signal: this.signal });
      }
    };
    for (const recipient of this.recipients) {
      if (recipient.webAccount && await recipient.merchant() !== this.account) throw new Error();
      const fresh = await verifyStep();
      if (fresh.refused) return outcome(fresh);
      if (!guarded()) return outcome({ refused: "cross_site_action" });
      lock.active = true;
      this.tab.refMap.clear();
      if (recipient.webAccount) {
        if (await recipient.apply(args.token) !== true) throw new Error();
      } else {
        const values = this.card ? cardValues(recipient.info.fields, args.card) : { token: args.token };
        try {
          const check = await recipient.run(function(expected, values, order) {
            return this.apply(expected, values, order);
          }, recipient.info.value != null ? amount : null, values, recipient.top ? { ...this.proof, phase: "check" } : null);
          if (check.refused) return outcome(check);
          if (this.card) { fields.push(...Object.keys(values)); this.proof.entered = true; }
        } finally {
          for (const key of Object.keys(values)) delete values[key];
        }
      }
    }
    filled = true;
    for (const recipient of this.recipients) {
      if (recipient.webAccount && await recipient.merchant() !== this.account) throw new Error();
    }
    const last = hosted && args.submit === true ? await verifyStep(true) : await this.verify(amount, args.submit === true);
    if (last.refused) return outcome(last);
    if (!guarded()) return outcome({ refused: "cross_site_action" });
    if (args.submit !== true) return outcome();
    if (!this.submitter) return outcome({ refused: "no_submit_button" });
    // Navigation can destroy the isolated world before CDP returns the click.
    // Only a refusal from the pre-click checks can undo this receipt binding.
    lock.order = structuredClone(this.proof.expectedOrder);
    const unknown = () => ({ ...outcome(), submitted: null, submitUnknown: true, pageTotal: null });
    try {
      const result = await this.submitter.run(function(order) { return this.submit(null, order); },
        { ...this.proof, expectedOrder: lock.order, phase: "submit" });
      if (REFUSALS.has(result?.refused) && result.submitted == null) {
        delete lock.order;
        return outcome(result);
      }
      if (result?.submitted !== true) return unknown();
      await Promise.all(guards.map(guard => guard.waitForBlock(150, this.signal)));
      return guards.some(guard => guard.blocked) ? unknown() : outcome(result);
    } catch {
      return unknown();
    }
  }

  async close() {
    this.offNavigation();
    await Promise.all([...this.sessions].map(async ([sessionId, guard]) => {
      await this.cdp.send("Runtime.releaseObjectGroup", { objectGroup: this.group }, { sessionId, timeoutMs: 1000 }).catch(() => {});
      if (sessionId !== this.tab.sessionId) {
        guard?.();
        await this.cdp.send("Target.detachFromTarget", { sessionId }, { timeoutMs: 1000 }).catch(() => {});
      }
    }));
  }
}

// Chromium tabs share a process-level debugging connection. A per-tab guard
// cannot cover opener references, popups, cross-target CDP or history restores.
// Keep the whole pipe protected, including on partial fills. A new host purchase
// uses the typed payment path without reopening the pipe to general tools.
export class NativePayments {
  constructor(engine, fixtureOrigin = null) {
    this.fixtureOrigin = fixtureOrigin;
    this.engine = engine;
    this.locks = new WeakMap();
    this.scriptEpoch = new WeakMap();
    this.cleaned = new WeakMap();
    this.hooks = new WeakMap();
    this.inspections = new WeakMap();
    this.usedPurchases = new WeakSet();
    this.busy = false;
  }

  get locked() { return this.locks.get(this.engine.cdp)?.active === true; }

  noteFrameHistory(tab, frameId) {
    // Even a route change and back inside a reviewed frame invalidates its
    // authorization. This does not mean the merchant document was scripted.
    if (this.inspections.get(tab)?.frameIds.has(frameId)) {
      tab.paymentFrameVersion = (tab.paymentFrameVersion ?? 0) + 1;
    }
  }

  markScripted(tab) {
    this.scriptEpoch.set(this.engine.cdp, Symbol());
    if (!this.hooks.has(tab)) this.hooks.set(tab, { scripts: new Map(), bindings: new Set() });
    return this.hooks.get(tab);
  }

  async removeHooks(signal) {
    const { cdp, tabsById } = this.engine;
    let complete = true;
    for (const owner of [...tabsById.values()]) {
      const hooks = this.hooks.get(owner);
      if (!hooks) continue;
      const remove = (method, params) => cdp.send(method, params, { sessionId: owner.sessionId, signal, timeoutMs: 3000 });
      try {
        for (const [identifier, method] of hooks.scripts) await remove(method, { identifier });
        for (const name of hooks.bindings) await remove('Runtime.removeBinding', { name });
        if (hooks.interception) await remove('Network.setRequestInterception', { patterns: [] });
        if (hooks.unknown) complete = false;
        else this.hooks.delete(owner);
      } catch (error) {
        if (signal?.aborted || cdp.closed) throw error;
        complete = false;
      }
    }
    return complete;
  }

  async closeRelatedTabs(tab, origins, signal) {
    const { cdp } = this.engine;
    const send = (method, params = {}) => cdp.send(method, params, { signal, timeoutMs: 3000 });
    const pages = async () => (await send('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
    const related = new Set([tab.targetId]);
    const closing = new Set();
    let replace = false;
    const deadline = Date.now() + 3000;
    while (true) {
      const targets = await pages();
      for (const { targetId, url, openerId } of targets) {
        if (URL.canParse(url) && origins.has(new URL(url).origin)) related.add(targetId);
        if (openerId === tab.targetId || (targetId === tab.targetId && openerId)) replace = true;
      }
      // Keep opener links even if an intermediate popup disappears during cleanup.
      let size;
      do {
        size = related.size;
        for (const { targetId, openerId } of targets) {
          if (openerId && (related.has(targetId) || related.has(openerId))) {
            related.add(targetId);
            related.add(openerId);
          }
        }
      } while (related.size !== size);
      const siblings = targets.filter(t => t.targetId !== tab.targetId && related.has(t.targetId));
      if (!siblings.length) return replace;
      if (Date.now() >= deadline) throw new Error();
      for (const { targetId } of siblings) {
        if (closing.has(targetId)) continue;
        closing.add(targetId);
        try {
          await send('Target.closeTarget', { targetId });
        } catch (error) {
          if (signal?.aborted || cdp.closed || (await pages()).some(t => t.targetId === targetId)) throw error;
        }
      }
      // closeTarget acknowledges the request before the renderer has exited.
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }

  async cleanCheckout(tab, origin, origins, signal) {
    const { engine } = this;
    const { cdp } = engine;
    const version = tab.navigationVersion;
    const current = (target, expected) => {
      engine.checkWorkingStep?.();
      if (signal?.aborted || engine.cdp !== cdp || cdp.closed || engine.tabsById.get(target.id) !== target ||
          engine.tabIdByTarget.get(target.targetId) !== target.id || target.navigationVersion !== expected ||
          target.paymentNavigating || target.pendingDialog || target.secretLock) throw new Error();
    };
    current(tab, version);
    const send = (method, params = {}) => cdp.send(method, params, { sessionId: tab.sessionId, signal, timeoutMs: 3000 });
    const { frameTree: { frame } } = await send('Page.getFrameTree');
    const url = new URL(frame.url + (frame.urlFragment || ''));
    if (!frame.loaderId || frame.id !== tab.targetId || url.origin !== origin || url.username || url.password) throw new Error();
    const oldToken = tab.docToken;
    let replace = !await this.removeHooks(signal);
    if (await this.closeRelatedTabs(tab, origins, signal)) replace = true;
    for (const site of origins) {
      current(tab, version);
      await send('Storage.clearDataForOrigin', { origin: site, storageTypes: 'service_workers,cache_storage' });
    }
    current(tab, version);
    let target = tab;
    let expected = version + 1;
    if (!replace) {
      // A framework can write history state while the one fresh document
      // mounts. Count only exact-URL events after that commit. A second
      // document or even a temporary URL change still fails current().
      let committedLoader;
      const off = cdp.onEvent((method, params) => {
        if (method === 'Page.frameNavigated' && params.frame?.id === tab.targetId) {
          const next = params.frame;
          if (next.loaderId !== frame.loaderId && next.url + (next.urlFragment || '') === url.href) committedLoader = next.loaderId;
        } else if (committedLoader && method === 'Page.navigatedWithinDocument' && params.frameId === tab.targetId && params.url === url.href) {
          expected++;
        }
      }, { sessionId: tab.sessionId });
      try {
        await send('Page.reload', { loaderId: frame.loaderId, ignoreCache: true });
        await settlePage(cdp, tab.sessionId, { signal });
        const fresh = (await send('Page.getFrameTree')).frameTree.frame;
        replace = !committedLoader || fresh.loaderId !== committedLoader || fresh.id !== tab.targetId || !!fresh.unreachableUrl;
      } catch {
        replace = true;
      } finally { off(); }
    }
    if (replace) {
      current(tab, version);
      const opened = await engine._open({ url: url.href, active: engine.activeTabId === tab.id }, signal);
      current(tab, version);
      target = engine.tabsById.get(opened.tabId);
      if (!target || target === tab || opened.url !== url.href) throw new Error();
      expected = target.navigationVersion;
    }
    current(target, expected);
    const bound = await engine._bindTab(target.id, origin, { signal, allowLocalHttp: engine.allowPrivate });
    current(target, expected);
    if (!bound.docToken || bound.docToken === oldToken || bound.url !== url.href) throw new Error();
    if (replace) {
      current(tab, version);
      await engine._closeTab({ tabId: tab.id }, signal);
      current(target, expected);
    }
    this.cleaned.set(target, { epoch: this.scriptEpoch.get(cdp), origins, version: expected });
    target.paymentListedVersion = expected;
    return target;
  }

  redactedTabs() {
    const { tabId, origin } = this.locks.get(this.engine.cdp);
    const tabs = this.engine.tabsById.has(tabId) ? [{ id: tabId, title: "Protected checkout", url: origin, paymentLocked: true }] : [];
    return { browser: "native", kind: "native", tabs };
  }

  assertAvailable() {
    if (this.busy || this.locked) throw new Error("Built-in Chromium is payment-locked. Use payment_request directly on this tab for a new purchase.");
  }

  async withCredentialAccess(fn) {
    this.assertAvailable();
    this.engine.inFlight++;
    try { return await fn(); } finally { this.engine.inFlight--; }
  }

  async run(action, args, options = {}) {
    const { engine } = this;
    const inspect = action === "inspect";
    const receipt = inspect && args?.phase === "receipt";
    const card = action === "card" || (inspect && args?.credentialType === "card");
    let tab = engine.tabsById.get(args?.tabId);
    // Cleanup can close the original tab. Even a pre-review refusal must
    // point at the replacement, never at the old tab or a current selection.
    const refused = refusalCode => ({ supported: false, refusalCode,
      ...(tab && tab.id !== args.tabId && { tabId: tab.id }) });
    const cdp = engine.cdp;
    let lock = this.locks.get(cdp);
    const purchase = options.purchase;
    let checkout;
    let acquired = false;
    let reloaded = false;
    try {
      if (options.member || options.unattended || options.signal?.aborted || !cdp || cdp.closed ||
          !Number.isSafeInteger(args?.tabId) || args.tabId < 1 || !tab || tab.id !== args.tabId ||
          engine.tabIdByTarget.get(tab.targetId) !== tab.id || this.busy || engine.inFlight) throw new Error();
      if (typeof args.origin !== "string" || !isApprovedSubmitOrigin(args.origin, args.origin, { allowLocalHttp: engine.allowPrivate })) throw new Error();
      // AgentPayments lists tabs before fetching a credential from Link. Reject a
      // reload during that await, even when it returns to the same merchant URL.
      if (!inspect && tab.paymentListedVersion != null && tab.paymentListedVersion !== tab.navigationVersion) throw new Error();
      if (receipt && (!lock?.active || lock.purchase !== purchase || !lock.order || lock.order.checkoutId !== args.checkoutId || lock.tabId !== tab.id ||
          lock.origin !== args.origin || lock.action !== args.credentialType)) throw new Error();
      const repeat = !receipt && lock?.active;
      if (repeat && (!lock.purchase || !purchase || typeof purchase !== 'object' || this.usedPurchases.has(purchase) ||
          lock.tabId !== tab.id || lock.origin !== args.origin || args.savedCardReview ||
          (!inspect && args.submit !== true))) throw new Error();
      if (!inspect) {
        if (!Number.isSafeInteger(args.expectedAmount) || args.expectedAmount < 1 || !/^[a-z]{3}$/i.test(args.currency) ||
            (args.currency.toLowerCase() === "usd" && args.expectedAmount > 50000)) throw new Error();
        if (card) {
          const c = args.card;
          if (typeof c?.number !== "string" || !/^\d{12,19}$/.test(c.number) || !Number.isInteger(c.expMonth) || c.expMonth < 1 || c.expMonth > 12 ||
              !Number.isInteger(c.expYear) || c.expYear < 2000 || c.expYear > 9999 || (c.cvc != null && !/^\d{3,4}$/.test(c.cvc))) throw new Error();
        } else if (typeof args.token !== "string" || !args.token.trim() || !ACCOUNT.test(args.merchantAccountId)) throw new Error();
      }
      this.busy = acquired = true;
      engine.inFlight++;
      engine._touch();
      const previous = this.cleaned.get(tab);
      const dirty = this.scriptEpoch.get(cdp) !== previous?.epoch || (!!previous && previous.version !== tab.navigationVersion);
      const pin = this.inspections.get(tab);
      if (repeat && (dirty || ((!inspect || args.phase !== 'review') && pin?.purchase !== purchase))) throw new Error();
      let destinations;
      let reviewedOrder;
      let docToken = args.docToken;
      if (dirty && !receipt) {
        if (args.savedCardReview && (!docToken || docToken !== tab.docToken)) throw new Error();
        const origins = new Set([args.origin]);
        const recheck = !inspect || args.phase !== 'review';
        if (card || recheck) {
          // Use the same verified frame traversal as fill, including out-of-process frames.
          checkout = new Checkout(engine, tab, args, card, options.signal);
          const supported = await checkout.open();
          for (const frame of checkout.cleanupFrames) origins.add(frame.origin);
          if (recheck) {
            // Scripting between review and fill cannot excuse a stale approval.
            if (pin?.card !== card || !supported || pin.id !== checkout.id) throw new CheckoutRefusal('checkout_changed');
            destinations = checkout.destinations();
            reviewedOrder = (await checkout.readProof('recheck'))?.checkout;
            if (!reviewedOrder) throw new CheckoutRefusal('order_mismatch');
          }
          await checkout.close();
          const version = checkout.version;
          checkout = null;
          if (version !== tab.navigationVersion) throw new CheckoutRefusal('checkout_changed');
        }
        try {
          tab = await this.cleanCheckout(tab, args.origin, origins, options.signal);
        } catch {
          throw new CheckoutRefusal('checkout_changed');
        }
        docToken = tab.docToken;
        reloaded = true;
      }
      checkout = new Checkout(engine, tab, args, card, options.signal);
      if (receipt) {
        checkout.proof.expectedOrder = lock.order;
        // A new document may be replacing the submit page. A missing execution
        // context is not a refusal or a receipt. Leave the original lock intact.
        const result = await checkout.readProof("receipt").catch(() => null);
        return result?.receipt ? result : { supported: false };
      }
      let supported;
      // A checkout just reloaded may still be drawing its card frame and order
      // summary. Review only reads the page, so give it a few seconds.
      for (let attempt = 0; ; attempt++) {
        const wait = reloaded && inspect && args.phase === 'review' && attempt < 8 && !options.signal?.aborted;
        try {
          supported = await checkout.open();
          if (!wait || (supported && (await checkout.readProof('quote'))?.checkout)) break;
        } catch (error) {
          if (!wait || (error instanceof CheckoutRefusal && !['no_card_fields', 'frame_unavailable', 'order_mismatch', 'multiple_submit_buttons'].includes(error.message))) throw error;
        }
        await checkout.close();
        checkout = null;
        await delay(1000, undefined, { signal: options.signal });
        checkout = new Checkout(engine, tab, args, card, options.signal);
      }
      const cleaned = this.cleaned.get(tab);
      if (card && cleaned && checkout.cleanupFrames.some(f => !cleaned.origins.has(f.origin))) {
        this.cleaned.delete(tab);
        throw new CheckoutRefusal('checkout_changed');
      }
      if (destinations && (!supported || destinations !== checkout.destinations())) throw new CheckoutRefusal('checkout_changed');
      if (reviewedOrder) {
        // The isolated world's order pin is document-local. Rebuild it from the refreshed page.
        checkout.proof.claimedOrder = reviewedOrder;
        const fresh = await checkout.readProof('quote');
        if (JSON.stringify(fresh?.checkout) !== JSON.stringify(reviewedOrder)) throw new CheckoutRefusal('order_mismatch');
      }
      const reviewedId = destinations ? pin.id : checkout.id;
      // The tab's latest inspection can be superseded while the owner is
      // reviewing. Match the original sheet as well, before any credential write.
      let walletTarget;
      if (checkout.wallet && (checkout.processor || args.walletTarget)) {
        if (!checkout.processor) throw new CheckoutRefusal('checkout_changed');
        if (inspect && args.phase === 'review') {
          walletTarget = { id: checkout.id, processor: checkout.processor };
        } else {
          walletTarget = pin?.walletTarget;
          if (!walletTarget || walletTarget.processor !== checkout.processor || args.walletTarget?.id !== walletTarget.id ||
              args.walletTarget.processor !== walletTarget.processor) throw new CheckoutRefusal('checkout_changed');
        }
      }
      // A saved card has a separate, one-use authorization. Never broaden it to
      // merchant fields or another checkout reviewed while the prompt was open.
      if (args.savedCardReview) {
        const targets = checkout.recipients?.filter(f => f.info.fields.some(cardField)) || [];
        const keys = new Set(targets.flatMap(f => f.info.fields));
        const processor = targets[0]?.origin;
        if (!card || !supported || args.submit || !docToken || docToken !== tab.docToken ||
            targets.some(f => f.top || f.origin !== processor) || processor === args.origin ||
            !keys.has('number') || !keys.has('cvc') || !(keys.has('expiry') || (keys.has('expMonth') && keys.has('expYear'))) ||
            (!inspect && (args.savedCardReview !== reviewedId || processor !== args.processor))) throw new Error();
        checkout.processor = processor;
      }
      if (inspect) {
        if (!supported) {
          const code = checkout.wallet && checkout.frames.length > 1 ? 'frame_unavailable' : 'no_card_fields';
          return refused(card ? code : 'no_token_target');
        }
        if (!checkout.submitter?.top) return refused('no_submit_button');
        if (!["review", "fill", "submit"].includes(args.phase) ||
            (args.phase !== "review" && pin?.id !== reviewedId)) return refused('checkout_changed');
        if (repeat && args.phase === 'review') checkout.proof.newPurchase = true;
        const proof = await checkout.readProof(args.phase === "review" ? "quote" : "recheck");
        if (!proof?.checkout) return refused(proof?.refused === 'total_unreadable' ? 'total_unreadable' : 'order_mismatch');
        const check = await checkout.verify(proof.checkout.amount);
        if (check.refused || !check.value) return refused(REFUSALS.has(check.refused) ? check.refused : 'total_unreadable');
        const frameIds = new Set(checkout.pinned.map(f => f.frame.id));
        this.inspections.set(tab, { id: checkout.id, card, walletTarget, frameIds, purchase });
        if (repeat && args.phase === 'review') tab.paymentListedVersion = tab.navigationVersion;
        return { ...proof, supported: true, method: checkout.method, pageTotal: check.value,
          ...(card && { requiredCardFields: checkout.recipients.flatMap(f => f.info.requiredFields) }),
          ...(dirty && { tabId: tab.id, ...(args.savedCardReview && { docToken: tab.docToken }) }),
          ...(walletTarget && { walletTarget: { ...walletTarget } }),
          ...(args.savedCardReview && { processor: checkout.processor, savedCardReview: checkout.id }),
          ...(!card && { merchantAccountId: checkout.account }) };
      }
      if (!supported || !checkout.submitter?.top || !args.expectedOrder || (!card && checkout.account !== args.merchantAccountId) ||
          pin?.card !== card || reviewedId !== pin.id) throw new Error();
      if (purchase) this.usedPurchases.add(purchase);
      // A refusal before the next write must not unlock a prior protected fill.
      lock = { tabId: tab.id, origin: args.origin, action, active: !!repeat, purchase };
      this.locks.set(cdp, lock);
      const result = await checkout.fill(args, lock);
      return tab.id === args.tabId ? result : { ...result, tabId: tab.id };
    } catch (cause) {
      // CDP, document and WebMCP exceptions may include values. Never propagate them.
      const code = cause instanceof CheckoutRefusal ? cause.message : 'checkout_unverified';
      if (inspect && !receipt && cause instanceof CheckoutRefusal && code !== 'frame_origin') return refused(code);
      const error = new Error(checkoutHelp(code));
      error.code = code;
      if (this.locked) error.secretTabProtected = true;
      throw error;
    } finally {
      if (!inspect && args) {
        if (args.card) for (const key of Object.keys(args.card)) delete args.card[key];
        delete args.token;
      }
      if (acquired) {
        try { await checkout?.close(); } finally {
          engine.inFlight--;
          this.busy = false;
          engine._touch();
        }
      }
    }
  }
}
