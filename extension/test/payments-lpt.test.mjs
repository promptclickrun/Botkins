// Extension integration tests for Link Pay Token checkout:
// - WebMCP discovery (`get_link_pay_token_merchant`) + injection (`set_link_pay_token`)
// - Stripe DOM fallback (`data-stripe-merchant-account` + `link_pay_token` input) restricted to *.stripe.com frames
// - Final-submit total verification (±0 equality; mismatch refuses submit)
// - Secret-tab protection: browser_eval, browser_cdp, and browser_snapshot refused after LPT fill;
//   raw browser_click on Pay/Submit refused; token value zeroed from args after fill.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BrowserController } from "../src/browser-controller.mjs";
import { createDomDriver } from "../src/dom-driver.mjs";

function makeFakeElement({ tag = "div", attrs = {}, text = "", value = "", visible = true, onClick } = {}) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs));
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: attrs.id || "",
    type: attrs.type || "",
    value,
    innerText: text,
    textContent: text,
    disabled: false,
    readOnly: false,
    isConnected: true,
    children: [],
    childNodes: [],
    ownerDocument: null,
    getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
    hasAttribute: (k) => attrMap.has(k),
    setAttribute: (k, v) => attrMap.set(k, String(v)),
    getBoundingClientRect: () => (visible ? { left: 10, top: 10, width: 120, height: 40 } : { left: 0, top: 0, width: 0, height: 0 }),
    focus: () => {},
    scrollIntoView: () => {},
    click: () => {
      if (onClick) onClick();
    },
    addEventListener: (ev, fn) => {
      const list = listeners.get(ev) || [];
      list.push(fn);
      listeners.set(ev, list);
    },
    removeEventListener: (ev, fn) => {
      const list = listeners.get(ev) || [];
      listeners.set(ev, list.filter((f) => f !== fn));
    },
    dispatchEvent: (event) => {
      if (event?.type === "click" && onClick) onClick();
      const list = listeners.get(event?.type) || [];
      for (const fn of list) fn(event);
      return true;
    },
  };
  return el;
}

function makeFakeCheckoutWindow({ hostname = "checkout.stripe.com", protocol = "https:", merchantAccountId = "acct_1StripeDemo", totalCents = 3500 }) {
  let submitted = false;
  const merchantEl = makeFakeElement({
    tag: "div",
    attrs: { "data-stripe-merchant-account": merchantAccountId },
  });
  const lptInput = makeFakeElement({
    tag: "input",
    attrs: { name: "link_pay_token", type: "text" },
  });
  const totalEl = makeFakeElement({
    tag: "div",
    attrs: { "data-stripe-total-amount": String(totalCents) },
    text: `$${(totalCents / 100).toFixed(2)}`,
  });
  const payBtn = makeFakeElement({
    tag: "button",
    attrs: { type: "submit", "data-testid": "hosted-payment-submit-button" },
    text: `Pay $${(totalCents / 100).toFixed(2)}`,
    onClick: () => {
      submitted = true;
    },
  });

  const doc = {
    title: "Stripe Demo Checkout",
    URL: `${protocol}//${hostname}/c/pay/cs_1`,
    baseURI: `${protocol}//${hostname}/c/pay/cs_1`,
    documentElement: { children: [merchantEl, lptInput, totalEl, payBtn] },
    body: { children: [merchantEl, lptInput, totalEl, payBtn] },
    querySelector: (sel) => {
      if (sel.includes("data-stripe-merchant-account")) return merchantAccountId ? merchantEl : null;
      if (sel.includes("link_pay_token")) return lptInput;
      if (sel.includes("data-stripe-total-amount")) return totalEl;
      if (sel.includes("hosted-payment-submit-button") || sel.includes("type='submit'")) return payBtn;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel.includes("hosted-payment-submit-button") || sel.includes("button")) return [payBtn];
      return [];
    },
  };

  const win = {
    location: { protocol, hostname, origin: `${protocol}//${hostname}`, href: doc.URL },
    document: doc,
    Event: globalThis.Event,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  win.top = win;
  doc.defaultView = win;
  for (const el of [merchantEl, lptInput, totalEl, payBtn]) el.ownerDocument = doc;

  return { win, lptInput, isSubmitted: () => submitted, setTotal: (c) => totalEl.setAttribute("data-stripe-total-amount", String(c)) };
}

test("DOM driver Link Pay Token fallback enforces *.stripe.com frame allowlist, total equality, and zeroes token", () => {
  const SECRET_TOKEN = "lpt_SECRET_DOM_FALLBACK_99112233";

  // Non-Stripe frame MUST be refused
  const evil = makeFakeCheckoutWindow({ hostname: "evil.example.com" });
  const evilDriver = createDomDriver(evil.win);
  const evilRes = evilDriver.fillLinkPayDom({ token: SECRET_TOKEN, expectedAmount: 3500, currency: "usd", submit: true });
  assert.equal(evilRes.ok, false);
  assert.equal(evilRes.code, "disallowed_frame");
  assert.equal(evil.lptInput.value, "");
  assert.equal(evil.isSubmitted(), false);

  // Stripe frame: mismatched total fills token but refuses submit
  const stripe = makeFakeCheckoutWindow({ hostname: "checkout.stripe.com", totalCents: 4200 });
  const driver = createDomDriver(stripe.win);
  const insp = driver.inspectLinkPayDom({ currency: "usd" });
  assert.equal(insp.supported, true);
  assert.equal(insp.merchantAccountId, "acct_1StripeDemo");
  assert.equal(insp.pageTotal, 4200);

  const payload = { token: SECRET_TOKEN, expectedAmount: 3500, currency: "usd", merchantAccountId: "acct_1StripeDemo", submit: true };
  const mismatch = driver.fillLinkPayDom(payload);
  assert.equal(mismatch.ok, true);
  assert.equal(mismatch.filled, true);
  assert.equal(mismatch.submitted, false);
  assert.equal(mismatch.submitRefused, "amount_mismatch");
  assert.equal(mismatch.pageTotal, 4200);
  assert.equal(payload.token, "", "token must be zeroed in payload after fill");
  assert.equal(stripe.isSubmitted(), false);

  // Exact match submits checkout
  stripe.setTotal(3500);
  const exact = driver.submitCheckoutVerified({ expectedAmount: 3500, currency: "usd" });
  assert.equal(exact.ok, true);
  assert.equal(exact.submitted, true);
  assert.equal(exact.pageTotal, 3500);
  assert.equal(stripe.isSubmitted(), true);
});

test("BrowserController WebMCP LPT fill marks tab secret-bearing, blocks eval/cdp/snapshot/raw-pay-click, and zeroes token", async () => {
  const SECRET_TOKEN = "lpt_SECRET_WEBMCP_77889900";
  let webmcpSubmittedToken = null;
  const fakeTab = { id: 55, windowId: 1, url: "https://checkout.stripe.com/c/pay/cs_live_1", title: "Demo Store", status: "complete" };

  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    tabs: {
      get: async (id) => (id === 55 ? fakeTab : null),
      query: async () => [fakeTab],
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    },
    webNavigation: { onCommitted: { addListener: () => {}, removeListener: () => {} } },
    debugger: { onDetach: { addListener: () => {} } },
    scripting: {
      executeScript: async ({ target, func, args }) => {
        // Handle MAIN-world WebMCP calls
        if (func?.name === "WEBMCP_INSPECT_LPT_FUNC") {
          return [{ frameId: 0, result: { ok: true, webmcp: true, supported: true, merchantAccountId: "acct_1WebMcpDemo", merchantName: "Demo Store" } }];
        }
        if (func?.name === "WEBMCP_SET_LPT_FUNC") {
          webmcpSubmittedToken = args[0];
          return [{ frameId: 0, result: { ok: true, webmcp: true, filled: true, method: "webmcp" } }];
        }
        // Handle isolated-world driver calls
        if (args?.[0] === "submitCheckoutVerified") {
          return [{ frameId: 0, result: { ok: true, submitted: true, pageTotal: 3500 } }];
        }
        return [{ frameId: 0, result: { ok: true } }];
      },
    },
  };

  try {
    const controller = new BrowserController({
      getSettings: async () => ({ enabled: true, mode: "all" }),
      uploadScreenshot: async () => "/tmp/shot.jpg",
    });

    // 1. Inspect via WebMCP
    const inspected = await controller.runPaymentInspect({ tabId: 55, origin: "https://checkout.stripe.com" });
    assert.equal(inspected.supported, true);
    assert.equal(inspected.method, "webmcp");
    assert.equal(inspected.merchantAccountId, "acct_1WebMcpDemo");

    // 2. Fill LPT via WebMCP
    const fillArgs = {
      tabId: 55,
      origin: "https://checkout.stripe.com",
      token: SECRET_TOKEN,
      expectedAmount: 3500,
      currency: "usd",
      submit: true,
    };
    const res = await controller.runPaymentLptFill(fillArgs);
    assert.equal(res.filled, true);
    assert.equal(res.method, "webmcp");
    assert.equal(res.submitted, true);
    assert.equal(res.pageTotal, 3500);
    assert.equal(webmcpSubmittedToken, SECRET_TOKEN);
    assert.equal(fillArgs.token, undefined, "token must be zeroed and deleted from args");
    assert.equal(JSON.stringify(res).includes(SECRET_TOKEN), false, "token must never appear in fill result");

    // 3. Secret-tab guards block eval, cdp, snapshot, and raw pay click
    await assert.rejects(() => controller.run("browser_eval", { tabId: 55, expression: "1+1" }), /securely filled value/i);
    await assert.rejects(() => controller.run("browser_cdp", { tabId: 55, method: "DOM.getDocument" }), /securely filled value/i);
    await assert.rejects(() => controller.run("browser_snapshot", { tabId: 55 }), /securely filled value/i);
    await assert.rejects(() => controller.run("browser_click", { tabId: 55, text: "Pay $35.00" }), /Final submit is guarded/i);
  } finally {
    globalThis.chrome = prevChrome;
  }
});
