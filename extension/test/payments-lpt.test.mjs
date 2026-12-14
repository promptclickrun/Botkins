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

test("an ambiguous iframe submit never falls back to a second click", async () => {
  for (const reply of [null, { frames: [] }, { frames: [{ result: { ok: false } }] }]) {
    let calls = 0;
    const controller = new BrowserController({});
    controller.execDriver = async () => {
      calls++;
      if (!reply) throw new Error("Document replaced");
      return reply;
    };
    const result = await controller.submitPayment(55, {}, { frameId: 10 }, { frameId: 0 });
    assert.deepEqual(result, { submitted: null, submitUnknown: true });
    assert.equal(calls, 1);
  }
});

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

  return {
    win,
    lptInput,
    isSubmitted: () => submitted,
    setTotal: (c) => {
      totalEl.setAttribute("data-stripe-total-amount", String(c));
      totalEl.innerText = `$${(c / 100).toFixed(2)}`;
      totalEl.textContent = totalEl.innerText;
      payBtn.innerText = `Pay $${(c / 100).toFixed(2)}`;
      payBtn.textContent = payBtn.innerText;
    },
  };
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

  // Stripe frame: mismatched total MUST refuse BEFORE injecting LPT (High #5)
  const stripe = makeFakeCheckoutWindow({ hostname: "checkout.stripe.com", totalCents: 4200 });
  const driver = createDomDriver(stripe.win);
  const insp = driver.inspectLinkPayDom({ currency: "usd" });
  assert.equal(insp.supported, true);
  assert.equal(insp.merchantAccountId, "acct_1StripeDemo");
  assert.equal(insp.pageTotal, 4200);

  const payload = { token: SECRET_TOKEN, expectedAmount: 3500, currency: "usd", merchantAccountId: "acct_1StripeDemo", submit: true };
  const mismatch = driver.fillLinkPayDom(payload);
  assert.equal(mismatch.ok, true);
  assert.equal(mismatch.filled, false, "LPT must NOT be injected when total mismatches");
  assert.equal(mismatch.submitted, false);
  assert.equal(mismatch.submitRefused, "amount_mismatch");
  assert.equal(mismatch.pageTotal, 4200);
  assert.equal(stripe.lptInput.value, "", "link_pay_token input must remain empty on mismatch");
  assert.equal(payload.token, "", "token must still be zeroed in payload on mismatch");
  assert.equal(stripe.isSubmitted(), false);

  // Matching total injects LPT and submits checkout
  stripe.setTotal(3500);
  const exactPayload = { token: SECRET_TOKEN, expectedAmount: 3500, currency: "usd", merchantAccountId: "acct_1StripeDemo", submit: true };
  const exact = driver.fillLinkPayDom(exactPayload);
  assert.equal(exact.ok, true);
  assert.equal(exact.filled, true);
  assert.equal(exact.submitted, true);
  assert.equal(exact.pageTotal, 3500);
  assert.equal(exactPayload.token, "", "token must be zeroed after fill");
  assert.equal(stripe.lptInput.value, SECRET_TOKEN);
  assert.equal(stripe.isSubmitted(), true);
});

test("DOM driver excludes subtotals, enforces strict currency matching, and surfaces no_submit_button (High #5)", () => {
  // Subtotal-only page must NOT satisfy checkout total verification
  const subtotalEl = makeFakeElement({ tag: "div", attrs: { "data-testid": "subtotal-amount" }, text: "Subtotal $35.00" });
  const subtotalDoc = {
    title: "Subtotal only",
    URL: "https://checkout.stripe.com/c/pay/cs_sub",
    baseURI: "https://checkout.stripe.com/c/pay/cs_sub",
    documentElement: { children: [subtotalEl] },
    body: { children: [subtotalEl] },
    querySelector: () => null,
    querySelectorAll: (sel) => (sel.includes("subtotal") || sel.includes("total") || sel.includes("*") ? [subtotalEl] : []),
  };
  const subWin = {
    location: { protocol: "https:", hostname: "checkout.stripe.com", origin: "https://checkout.stripe.com", href: subtotalDoc.URL },
    document: subtotalDoc,
    Event: globalThis.Event,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  subWin.top = subWin;
  subtotalDoc.defaultView = subWin;
  subtotalEl.ownerDocument = subtotalDoc;
  const subDriver = createDomDriver(subWin);
  const subCheck = subDriver.verifyCheckoutTotal({ expectedAmount: 3500, currency: "usd" });
  assert.equal(subCheck.matches, false);
  assert.equal(subCheck.submitRefused, "total_unreadable");

  // Currency mismatch (EUR on page vs USD expected) must fail closed
  const eurEl = makeFakeElement({ tag: "div", attrs: { "data-testid": "checkout-total" }, text: "Total €35.00" });
  const eurDoc = {
    title: "Euro Checkout",
    URL: "https://checkout.stripe.com/c/pay/cs_eur",
    baseURI: "https://checkout.stripe.com/c/pay/cs_eur",
    documentElement: { children: [eurEl] },
    body: { children: [eurEl] },
    querySelector: (sel) => (sel.includes("checkout-total") ? eurEl : null),
    querySelectorAll: (sel) => (sel.includes("checkout-total") ? [eurEl] : []),
  };
  const eurWin = {
    location: { protocol: "https:", hostname: "checkout.stripe.com", origin: "https://checkout.stripe.com", href: eurDoc.URL },
    document: eurDoc,
    Event: globalThis.Event,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  eurWin.top = eurWin;
  eurDoc.defaultView = eurWin;
  eurEl.ownerDocument = eurDoc;
  const eurDriver = createDomDriver(eurWin);
  const eurCheck = eurDriver.verifyCheckoutTotal({ expectedAmount: 3500, currency: "usd" });
  assert.equal(eurCheck.matches, false);
  assert.equal(eurCheck.submitRefused, "total_unreadable");
  const eurOk = eurDriver.verifyCheckoutTotal({ expectedAmount: 3500, currency: "eur" });
  assert.equal(eurOk.matches, true);
  assert.equal(eurOk.pageTotal, 3500);

  // Matching total with no submit button returns submitRefused: "no_submit_button"
  const noBtn = eurDriver.submitCheckoutVerified({ expectedAmount: 3500, currency: "eur" });
  assert.equal(noBtn.ok, true);
  assert.equal(noBtn.submitted, false);
  assert.equal(noBtn.submitRefused, "no_submit_button");
});

test("BrowserController scopes LPT to verified frames only (never allFrames), locks tab unconditionally, and survives MV3 SW restart (Crit #2, #3, High #5)", async () => {
  const SECRET_TOKEN = "lpt_SECRET_WEBMCP_77889900";
  const executeCalls = [];
  const webmcpTokensByFrame = new Map();
  let capturedDocToken = null;
  const sessionStore = new Map();
  const fakeTab = { id: 55, windowId: 1, url: "https://shop.example.com/checkout", title: "Demo Store", status: "complete" };
  const fakeFrames = [
    { frameId: 0, url: "https://shop.example.com/checkout" },
    { frameId: 10, url: "https://js.stripe.com/v3/elements-inner-link.html" },
    { frameId: 99, url: "https://evil-ad.tracker.test/pixel.html" },
  ];

  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    storage: {
      session: {
        get: async (key) => ({ [key]: sessionStore.get(key) }),
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v);
        },
        remove: async (key) => sessionStore.delete(key),
      },
    },
    tabs: {
      get: async (id) => (id === 55 ? fakeTab : null),
      query: async () => [fakeTab],
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    },
    webNavigation: {
      getAllFrames: async () => fakeFrames,
      onCommitted: { addListener: () => {}, removeListener: () => {} },
    },
    debugger: { onDetach: { addListener: () => {} } },
    scripting: {
      executeScript: async ({ target, func, args }) => {
        executeCalls.push({ target, funcName: func?.name || null, cmd: args?.[0] || null });
        // NEVER broadcast payment calls with allFrames: true
        assert.notEqual(target.allFrames, true, `executeScript must never use allFrames: true (got ${func?.name || args?.[0]})`);
        const fids = target.frameIds || [0];
        // Third-party evil iframe 99 must NEVER receive any payment inspect or fill script!
        assert.equal(fids.includes(99), false, `untrusted frame 99 must never be targeted (${func?.name || args?.[0]})`);

        if (func?.name === "WEBMCP_INSPECT_LPT_FUNC") {
          return fids.map((fid) =>
            fid === 10
              ? { frameId: 10, result: { ok: true, webmcp: true, supported: true, merchantAccountId: "acct_1WebMcpDemo", merchantName: "Demo Store" } }
              : { frameId: fid, result: { ok: true, webmcp: false, supported: false } },
          );
        }
        if (func?.name === "WEBMCP_SET_LPT_FUNC") {
          assert.deepEqual(fids, [10], "LPT must be injected ONLY into the single verified target frame");
          webmcpTokensByFrame.set(fids[0], args[0]);
          return [{ frameId: 10, result: { ok: true, webmcp: true, filled: true, method: "webmcp" } }];
        }
        if (args?.[0] === "verifyCheckoutTotal") {
          const expected = args?.[1]?.expectedAmount;
          const matches = expected === 3500;
          return fids.map((fid) =>
            fid === 0
              ? { frameId: 0, result: { ok: true, matches, pageTotal: 3500, ...(matches ? {} : { submitRefused: "amount_mismatch" }) } }
              : { frameId: fid, result: { ok: true, matches: false, submitRefused: "total_unreadable", pageTotal: null } },
          );
        }
        if (args?.[0] === "markPaymentLocked") {
          capturedDocToken = "doc-token-locked-55";
          return [{ frameId: 0, result: { ok: true, docToken: capturedDocToken } }];
        }
        if (args?.[0] === "secretStatus") {
          return [{ frameId: 0, result: { ok: true, docToken: capturedDocToken, active: false, secretCount: 0 } }];
        }
        if (args?.[0] === "submitCheckoutVerified") {
          // Cross-frame submit: frame 10 has no button, top frame 0 has the verified checkout button
          return fids.map((fid) =>
            fid === 0
              ? { frameId: 0, result: { ok: true, submitted: true, pageTotal: 3500 } }
              : { frameId: fid, result: { ok: true, submitted: false, submitRefused: "no_submit_button", pageTotal: null } },
          );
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

    // 1. Inspect via WebMCP (must target only same-origin [0] and *.stripe.com [10], excluding evil [99])
    const inspected = await controller.runPaymentInspect({ tabId: 55, origin: "https://shop.example.com" });
    assert.equal(inspected.supported, true);
    assert.equal(inspected.method, "webmcp");
    assert.equal(inspected.merchantAccountId, "acct_1WebMcpDemo");

    // 2. Mismatched expectedAmount refuses BEFORE injecting LPT (webmcpTokensByFrame stays empty)
    const refusedArgs = {
      tabId: 55,
      origin: "https://shop.example.com",
      token: SECRET_TOKEN,
      expectedAmount: 9999,
      currency: "usd",
      submit: true,
    };
    const refused = await controller.runPaymentLptFill(refusedArgs);
    assert.equal(refused.filled, false, "must refuse BEFORE injecting LPT on total mismatch");
    assert.equal(refused.submitRefused, "amount_mismatch");
    assert.equal(webmcpTokensByFrame.size, 0, "no frame may receive LPT on total mismatch");
    assert.equal(refusedArgs.token, undefined, "token must still be zeroed on pre-inject refusal");

    // 3. Matching expectedAmount injects LPT into frame 10 ONLY, locks tab, and submits
    const fillArgs = {
      tabId: 55,
      origin: "https://shop.example.com",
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
    assert.equal(webmcpTokensByFrame.get(10), SECRET_TOKEN);
    assert.equal(webmcpTokensByFrame.has(99), false);
    assert.equal(fillArgs.token, undefined, "token must be zeroed and deleted from args");
    assert.equal(JSON.stringify(res).includes(SECRET_TOKEN), false, "token must never appear in fill result");
    assert.ok(capturedDocToken, "top frame must be stamped with a payment lock docToken");

    // 4. Unconditional payment-locked guards block ALL bot browser interactions (including non-pay click, ref/x-y click, type, press, select, scroll, screenshot, snapshot, eval, cdp)
    for (const [tool, toolArgs] of [
      ["browser_eval", { tabId: 55, expression: "1+1" }],
      ["browser_cdp", { tabId: 55, method: "DOM.getDocument" }],
      ["browser_snapshot", { tabId: 55 }],
      ["browser_screenshot", { tabId: 55 }],
      ["browser_click", { tabId: 55, text: "Continue" }],
      ["browser_click", { tabId: 55, ref: "e1" }],
      ["browser_click", { tabId: 55, x: 100, y: 200 }],
      ["browser_type", { tabId: 55, text: "hello" }],
      ["browser_press", { tabId: 55, key: "Enter" }],
      ["browser_scroll", { tabId: 55, direction: "down" }],
    ]) {
      await assert.rejects(() => controller.run(tool, toolArgs), /payment|securely filled/i, `${tool} must be blocked on payment-locked tab`);
    }

    // 5. Simulated MV3 Service Worker restart: fresh BrowserController hydrating from chrome.storage.session
    // MUST preserve the payment lock (previously dropped by stale navGen check!).
    const restartedController = new BrowserController({
      getSettings: async () => ({ enabled: true, mode: "all" }),
      uploadScreenshot: async () => "/tmp/shot.jpg",
    });
    await assert.rejects(
      () => restartedController.run("browser_click", { tabId: 55, ref: "e1" }),
      /payment|securely filled/i,
      "payment lock must survive MV3 service worker restart",
    );
    await assert.rejects(
      () => restartedController.run("browser_snapshot", { tabId: 55 }),
      /payment|securely filled/i,
      "snapshot block must survive MV3 service worker restart",
    );
  } finally {
    globalThis.chrome = prevChrome;
  }
});
