import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { NativeBrowserEngine } from "../desktop/browser/native-engine.mjs";
import { BrowserRouter } from "../desktop/browser/router.mjs";
import {
  isVerifiedShopifyCheckoutPath,
  verifyShopifyCheckoutOrigin,
} from "../desktop/browser/shop-webmcp.mjs";

const executable = findChromiumExecutable();

function renderCheckoutPage({ state, mode = "single", extraScript = "" }) {
  return `<!doctype html>
<title>Shopify Checkout Fixture</title>
<main>Checkout</main>
<script>
(() => {
  const mode = ${JSON.stringify(mode)};
  let state = ${JSON.stringify(state)};
  const counts = window.__counts = {
    get: 0, update: 0, navigate: 0, complete: 0, unexpected: 0, navContextReads: 0,
  };
  Object.defineProperty(navigator, "modelContext", {
    get() { counts.navContextReads++; return undefined; },
  });

  const listeners = new Set();
  const makeTools = () => {
    const base = [
      { name: "get_checkout", origin: location.origin, window },
      { name: "update_checkout", origin: location.origin, window },
      { name: "complete_checkout", origin: location.origin, window },
      // Decoys: non-checkout tools and non-local descriptors must never be selected.
      { name: "navigate_to_storefront", origin: location.origin, window },
      { name: "search_catalog", origin: location.origin, window },
      { name: "get_checkout", origin: "https://other.myshopify.com", window },
      { name: "complete_checkout", origin: location.origin, window: null },
    ];
    if (mode === "multi" || mode === "multi_no_review" || mode === "multi_reload") {
      base.push({ name: "navigate_checkout", origin: location.origin, window });
    }
    return base;
  };
  let tools = makeTools();

  const clone = (v) => JSON.parse(JSON.stringify(v));

  window.__setState = (next) => { state = next; };
  window.__patchState = (fn) => { fn(state); };
  window.__setTools = (next) => { tools = next; };
  window.__fireToolChange = () => { for (const fn of listeners) fn(new Event("toolchange")); };

  const mc = {
    addEventListener(type, fn) { if (type === "toolchange") listeners.add(fn); },
    removeEventListener(type, fn) { if (type === "toolchange") listeners.delete(fn); },
    async getTools() { return tools; },
    async executeTool(tool, rawArgs) {
      // Shopify spec (Chrome 153+): arguments MUST arrive as a JSON string.
      if (typeof rawArgs !== "string") {
        counts.unexpected++;
        throw new TypeError("Failed to parse input arguments");
      }
      const args = JSON.parse(rawArgs);
      if (tool.name === "get_checkout") {
        counts.get++;
        if (typeof window.__onGet === "function") window.__onGet();
        return JSON.stringify(clone(state));
      }
      if (tool.name === "update_checkout") {
        counts.update++;
        const next = args.checkout || {};
        if (next.buyer) state.buyer = { ...state.buyer, ...next.buyer };
        if (next.fulfillment) state.fulfillment = next.fulfillment;
        if (next.discounts) {
          const codes = Array.isArray(next.discounts.codes) ? next.discounts.codes : [];
          const applied = codes.includes("WELCOME10")
            ? [{ title: "WELCOME10", code: "WELCOME10", amount: 880 }]
            : [];
          state.discounts = { codes, applied };
          const total = state.totals.find((t) => t.type === "total");
          if (total) total.amount = applied.length ? 9919 : 10799;
        }
        if (next.declared_fields) state.declared_fields = next.declared_fields;
        if (next.payment?.instruments?.length) {
          const id = next.payment.instruments[0].id;
          if (id && state.payment?.instruments) {
            state.payment.instruments = state.payment.instruments.map((i) => ({ ...i, selected: i.id === id }));
          }
        }
        return JSON.stringify(clone(state));
      }
      if (tool.name === "navigate_checkout") {
        counts.navigate++;
        const dest = args.destination;
        const step = state.webmcp?.step;
        if (!step) {
          return JSON.stringify({
            ucp: { version: "2026-08-25", status: "error" },
            error: { code: "navigation_failed", message: "No step state." },
          });
        }
        const curIdx = step.all.indexOf(step.current);
        const destIdx = step.all.indexOf(dest);
        if (destIdx === -1 || destIdx > curIdx + 1) {
          return JSON.stringify({
            ucp: { version: "2026-08-25", status: "error" },
            error: { code: "navigation_failed", message: "Cannot jump to that step." },
            webmcp: clone(state.webmcp),
          });
        }
        if (mode === "multi_reload" && dest !== step.current) {
          location.assign("/checkouts/cn/fixture-reload/" + dest);
          return null;
        }
        step.current = dest;
        const basePath = location.pathname.replace(/\\/(?:information|shipping|payment|review)$/, "");
        history.pushState({}, "", basePath + "/" + dest);
        if (dest === "review") {
          state.status = "requires_escalation";
          state.messages = [{
            type: "error",
            code: "buyer_review_required",
            content: "Review order before submitting.",
            severity: "requires_buyer_review",
          }];
        } else {
          state.status = "ready_for_complete";
          delete state.messages;
        }
        return JSON.stringify(clone(state));
      }
      if (tool.name === "complete_checkout") {
        counts.complete++;
        if (typeof window.__onComplete === "function") {
          return window.__onComplete(state, clone);
        }
        state.status = "completed";
        delete state.messages;
        state.order = {
          id: "gid://shopify/Order/1042",
          label: "#1042",
          permalink_url: location.origin + "/orders/1042/status",
        };
        return JSON.stringify(clone(state));
      }
      counts.unexpected++;
      throw new Error("Unexpected tool: " + tool.name);
    },
  };
  Object.defineProperty(document, "modelContext", { value: mc, configurable: true });
  ${extraScript}
})();
</script>`;
}

function baseSingleCheckout() {
  return {
    ucp: { version: "2026-08-25", status: "success" },
    id: "gid://shopify/Checkout/7f3a9e",
    status: "ready_for_complete",
    currency: "USD",
    buyer: { email: "buyer@example.invalid", phone_number: "" },
    line_items: [{
      id: "gid://shopify/CartLine/line-1",
      item: { id: "gid://shopify/ProductVariant/12345678901", title: "Crewneck Sweater", price: 8800 },
      quantity: 1,
    }],
    payment: {
      instruments: [
        { id: "saved_card_1", type: "card", selected: true, display: { brand: "visa", last_digits: "4242" } },
        { id: "saved_card_2", type: "card", selected: false, display: { brand: "mastercard", last_digits: "8888" } },
      ],
    },
    totals: [{ type: "total", display_text: "Total", amount: 10799 }],
  };
}

function baseMultiCheckout({ withReview = true, current = "information" } = {}) {
  return {
    ...baseSingleCheckout(),
    webmcp: {
      step: {
        current,
        all: withReview
          ? ["information", "shipping", "payment", "review"]
          : ["information", "shipping", "payment"],
      },
    },
  };
}

async function startFixture(t, routes, startPath = "/checkouts/cn/fixture-1p") {
  const engine = new NativeBrowserEngine({
    executable,
    persist: false,
    displayMode: "headless",
    allowPrivate: true,
  });
  const router = new BrowserRouter({ nativeEngine: engine, nativeEnabled: true });
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    const body = typeof routes === "function" ? routes(pathname) : (routes[pathname] ?? "<!doctype html><p>Not found</p>");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(body);
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await engine.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { id: tabId } = await engine.call("browser_open", { url: `${origin}${startPath}` });
  const shop = (payload, options) =>
    router.paymentShopCheckout("native", { tabId, origin, ...payload }, options);
  const observe = async (expression, targetTabId = tabId) => {
    const res = await engine.cdp.send("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true,
    }, { sessionId: engine.tabsById.get(targetTabId).sessionId });
    assert.ok(!res.exceptionDetails, JSON.stringify(res.exceptionDetails));
    return res.result.value;
  };
  return { engine, router, origin, tabId, shop, observe };
}

describe("Shopify Checkout WebMCP routing, origin and path contract", () => {
  it("gates paymentShopCheckout to native interactive owner only and never exposes it as a generic browser tool", async () => {
    let called = false;
    const target = { paymentShopCheckout() { called = true; } };
    const router = new BrowserRouter({ extension: target, nativeEngine: target, nativeEnabled: true });
    for (const id of ["builtin", "chromium", "extension-1", undefined]) {
      await assert.rejects(router.paymentShopCheckout(id, { tabId: 1, origin: "https://store.myshopify.com", operation: "get_checkout", args: {} }), /native/);
    }
    for (const options of [{ member: true }, { unattended: true }]) {
      await assert.rejects(router.paymentShopCheckout("native", { tabId: 1, origin: "https://store.myshopify.com", operation: "get_checkout", args: {} }, options), /owner/);
    }
    await assert.rejects(
      new BrowserRouter({ nativeEngine: target, nativeEnabled: false }).paymentShopCheckout("native", { tabId: 1, origin: "https://store.myshopify.com", operation: "get_checkout", args: {} }),
      /turned off/,
    );
    assert.equal(called, false);
    assert.ok(!router.tools().some((t) => /shop|webmcp|checkout/i.test(t.name)));
  });

  it("verifies canonical Shopify origins, shared-edge custom domains, and rejects spoofed or non-Shopify hosts", async () => {
    const publicDns = async () => [{ address: "93.184.216.34" }];
    const shopifyEdgeV4 = async () => [{ address: "23.227.38.65" }];
    const shopifyEdgeV6 = async () => [{ address: "2620:127:f00f:5::" }];
    const mixedDns = async () => [{ address: "23.227.38.65" }, { address: "93.184.216.34" }];
    const privateDns = async () => [{ address: "127.0.0.1" }];

    for (const origin of ["https://coffee.myshopify.com", "https://shop.app", "https://checkout.shopify.com", "https://pay.shopify.com"]) {
      const ok = await verifyShopifyCheckoutOrigin(origin, { lookup: publicDns });
      assert.equal(ok.origin, origin);
      assert.equal(ok.local, false);
    }
    assert.equal((await verifyShopifyCheckoutOrigin("https://brand-store.com", { lookup: shopifyEdgeV4 })).origin, "https://brand-store.com");
    assert.equal((await verifyShopifyCheckoutOrigin("https://checkout.brand-store.com", { lookup: shopifyEdgeV6 })).origin, "https://checkout.brand-store.com");
    assert.equal((await verifyShopifyCheckoutOrigin("http://127.0.0.1:4321", { allowPrivate: true })).local, true);

    const bad = [
      ["https://evil.com", { lookup: publicDns }],
      ["https://evil.com", { lookup: publicDns, allowPrivate: true }],
      ["https://brand-store.com", { lookup: mixedDns }],
      ["https://coffee.myshopify.com", { lookup: privateDns }],
      ["http://coffee.myshopify.com", { lookup: shopifyEdgeV4 }],
      ["https://coffee.myshopify.com:8443", { lookup: shopifyEdgeV4 }],
      ["https://a.b.myshopify.com", { lookup: publicDns }],
      ["https://coffee.myshopify.com.evil.com", { lookup: publicDns }],
      ["https://coffee.myshopify.com/", { lookup: shopifyEdgeV4 }],
      ["https://user:pass@coffee.myshopify.com", { lookup: shopifyEdgeV4 }],
      ["https://23.227.38.65", { lookup: shopifyEdgeV4 }],
      ["http://127.0.0.1:4321", { allowPrivate: false }],
    ];
    for (const [origin, opts] of bad) {
      await assert.rejects(verifyShopifyCheckoutOrigin(origin, opts), { code: "unverified_origin" }, origin);
    }
  });

  it("verifies Shopify checkout and Thank You / receipt paths", () => {
    for (const p of [
      "/checkouts/cn/abc123",
      "/checkouts/cn/abc123/en-us",
      "/checkouts/7f3a9e/review",
      "/checkouts/cn/abc123/thank-you",
      "/en-ca/checkouts/cn/abc123/shipping",
      "/12345678/checkouts/abc123/thank_you",
      "/checkout/7f3a9e",
      "/pay/checkouts/7f3a9e",
    ]) {
      assert.equal(isVerifiedShopifyCheckoutPath(p), true, p);
    }
    assert.equal(isVerifiedShopifyCheckoutPath("/orders/1042/status"), false);
    assert.equal(isVerifiedShopifyCheckoutPath("/orders/1042/status", { allowReceipt: true }), true);
    assert.equal(isVerifiedShopifyCheckoutPath("/12345678/orders/tok123", { allowReceipt: true }), true);
    for (const bad of ["/", "/cart", "/products/mug", "/checkout", "/admin", "/checkouts/../admin", "/checkouts/%2e%2e/admin"]) {
      assert.equal(isVerifiedShopifyCheckoutPath(bad, { allowReceipt: true }), false, bad);
    }
  });
});

describe("Shopify Checkout WebMCP in isolated Chromium", { skip: !executable }, () => {
  it("runs single-page get_checkout, update_checkout, exact expected complete_checkout, and blocks arbitrary tools", async (t) => {
    const { shop, observe } = await startFixture(t, {
      "/checkouts/cn/fixture-1p": renderCheckoutPage({ state: baseSingleCheckout(), mode: "single" }),
    });

    const initial = await shop({ operation: "get_checkout", args: {} });
    assert.deepEqual(initial, baseSingleCheckout());
    assert.equal(await observe("__counts.navContextReads"), 0);

    // Reject arbitrary / non-checkout tools and bad args without invoking page tools.
    for (const bad of [
      { operation: "navigate_to_storefront", args: {} },
      { operation: "search_catalog", args: {} },
      { operation: "get_checkout", args: { extra: 1 } },
      { operation: "update_checkout", args: { checkout: { line_items: [] } } },
      { operation: "update_checkout", args: { checkout: { payment: { instruments: [{ id: "saved_card_1", credential: "pan" }] } } } },
      { operation: "complete_checkout", args: {} },
    ]) {
      await assert.rejects(shop(bad), { code: "invalid_request" });
    }
    await assert.rejects(shop({ operation: "navigate_checkout", args: { destination: "shipping" } }), { code: "tool_unavailable" });

    // Valid update_checkout (discount + saved Shop Pay card selection).
    const updated = await shop({
      operation: "update_checkout",
      args: {
        checkout: {
          discounts: { codes: ["WELCOME10"] },
          payment: { instruments: [{ id: "saved_card_2" }] },
        },
      },
    });
    assert.equal(updated.totals[0].amount, 9919);
    assert.equal(updated.payment.instruments[1].selected, true);

    // Stale expected checkout must be refused without ever calling complete_checkout.
    await assert.rejects(
      shop({ operation: "complete_checkout", args: {}, expected: initial }),
      { code: "checkout_mismatch" },
    );
    assert.equal(await observe("__counts.complete"), 0);

    // Incomplete or non-review escalation must also refuse without calling complete_checkout.
    await observe(`__patchState(s => { s.status = "incomplete"; })`);
    const incomplete = await shop({ operation: "get_checkout", args: {} });
    await assert.rejects(
      shop({ operation: "complete_checkout", args: {}, expected: incomplete }),
      { code: "checkout_not_ready" },
    );
    await observe(`__patchState(s => { s.status = "requires_escalation"; s.messages = [{ type: "error", code: "payment_challenge" }]; })`);
    const challenged = await shop({ operation: "get_checkout", args: {} });
    await assert.rejects(
      shop({ operation: "complete_checkout", args: {}, expected: challenged }),
      { code: "buyer_action_required" },
    );
    assert.equal(await observe("__counts.complete"), 0);

    // Restore ready_for_complete, re-read exact checkout, and complete once.
    await observe(`__patchState(s => { s.status = "ready_for_complete"; delete s.messages; })`);
    const fresh = await shop({ operation: "get_checkout", args: {} });
    const done = await shop({ operation: "complete_checkout", args: {}, expected: fresh });
    assert.equal(done.status, "completed");
    assert.equal(done.order.id, "gid://shopify/Order/1042");
    assert.equal(done.totals[0].amount, 9919);
    assert.deepEqual(await observe("[__counts.complete, __counts.unexpected]"), [1, 0]);

    // Second complete_checkout refuses before dispatching.
    await assert.rejects(
      shop({ operation: "complete_checkout", args: {}, expected: fresh }),
      { code: "already_completed" },
    );
    assert.equal(await observe("__counts.complete"), 1);
  });

  it("handles one-page review step, Thank You navigation returning null, and never retries failed completion", async (t) => {
    let reviewOpened = false;
    const completedState = {
      ...baseSingleCheckout(),
      status: "completed",
      order: { id: "gid://shopify/Order/2048", label: "#2048", permalink_url: "https://example.invalid/orders/2048/status" },
    };
    const { shop, observe } = await startFixture(t, {
      "/checkouts/cn/fixture-review": renderCheckoutPage({
        state: baseSingleCheckout(),
        mode: "single",
        extraScript: `
          window.__onComplete = (state, clone) => {
            if (state.status === "ready_for_complete") {
              state.status = "requires_escalation";
              state.continue_url = location.origin + "/checkouts/cn/fixture-review/review";
              state.messages = [{ type: "error", code: "buyer_review_required", severity: "requires_buyer_review", content: "Review order." }];
              return JSON.stringify(clone(state));
            }
            // Second complete redirects to Thank You page and returns null per Chrome WebMCP spec.
            location.assign("/checkouts/cn/fixture-review/thank-you");
            return null;
          };
        `,
      }),
      "/checkouts/cn/fixture-review/thank-you": renderCheckoutPage({ state: completedState, mode: "single" }),
    }, "/checkouts/cn/fixture-review");

    const before = await shop({ operation: "get_checkout", args: {} });
    const review = await shop({ operation: "complete_checkout", args: {}, expected: before });
    reviewOpened = review.status === "requires_escalation";
    assert.equal(reviewOpened, true);
    assert.equal(review.messages[0].code, "buyer_review_required");
    assert.equal(await observe("__counts.complete"), 1);

    const reviewRead = await shop({ operation: "get_checkout", args: {} });
    const receipt = await shop({ operation: "complete_checkout", args: {}, expected: reviewRead });
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.order.id, "gid://shopify/Order/2048");

    // On a checkout whose complete_checkout returns UCP completion_failed, throw once with zero retries.
    const f2 = await startFixture(t, {
      "/checkouts/cn/fixture-fail": renderCheckoutPage({
        state: baseSingleCheckout(),
        mode: "single",
        extraScript: `
          window.__onComplete = () => JSON.stringify({
            ucp: { version: "2026-08-25", status: "error" },
            error: { code: "completion_failed", message: "SECRET_SHOULD_NOT_LEAK" },
          });
        `,
      }),
    }, "/checkouts/cn/fixture-fail");
    const prior = await f2.shop({ operation: "get_checkout", args: {} });
    await assert.rejects(
      f2.shop({ operation: "complete_checkout", args: {}, expected: prior }),
      (err) => err.code === "completion_failed" && !err.message.includes("SECRET_SHOULD_NOT_LEAK"),
    );
    assert.equal(await f2.observe("__counts.complete"), 1);
  });

  it("handles multi-page (three-page) checkout with review step, without review, and full-reload step navigation", async (t) => {
    // 1) Three-page checkout with review step (information -> shipping -> payment -> review).
    const { shop, observe } = await startFixture(t, {
      "/checkouts/cn/fixture-3p/information": renderCheckoutPage({
        state: baseMultiCheckout({ withReview: true, current: "information" }),
        mode: "multi",
      }),
    }, "/checkouts/cn/fixture-3p/information");

    const infoStep = await shop({ operation: "get_checkout", args: {} });
    assert.equal(infoStep.webmcp.step.current, "information");

    // Cannot complete from information, shipping, or payment when review is last step.
    await assert.rejects(shop({ operation: "complete_checkout", args: {}, expected: infoStep }), { code: "not_on_last_step" });
    await assert.rejects(
      shop({ operation: "navigate_checkout", args: { destination: "review" } }),
      (err) => err.code === "navigation_failed" && err.webmcp?.step?.current === "information",
    );

    const shipStep = await shop({ operation: "navigate_checkout", args: { destination: "shipping" } });
    assert.equal(shipStep.webmcp.step.current, "shipping");
    await assert.rejects(shop({ operation: "complete_checkout", args: {}, expected: shipStep }), { code: "not_on_last_step" });

    const payStep = await shop({ operation: "navigate_checkout", args: { destination: "payment" } });
    assert.equal(payStep.webmcp.step.current, "payment");
    await assert.rejects(shop({ operation: "complete_checkout", args: {}, expected: payStep }), { code: "not_on_last_step" });

    // Going back to information and advancing again works cleanly.
    const back = await shop({ operation: "navigate_checkout", args: { destination: "information" } });
    assert.equal(back.webmcp.step.current, "information");
    await shop({ operation: "navigate_checkout", args: { destination: "shipping" } });
    await shop({ operation: "navigate_checkout", args: { destination: "payment" } });
    const reviewStep = await shop({ operation: "navigate_checkout", args: { destination: "review" } });
    assert.equal(reviewStep.webmcp.step.current, "review");
    assert.equal(reviewStep.status, "requires_escalation");
    assert.equal(await observe("__counts.complete"), 0);

    const exactReview = await shop({ operation: "get_checkout", args: {} });
    const done = await shop({ operation: "complete_checkout", args: {}, expected: exactReview });
    assert.equal(done.status, "completed");
    assert.equal(await observe("__counts.complete"), 1);

    // 2) Three-page checkout without review step: payment IS the last step.
    const fNoReview = await startFixture(t, {
      "/checkouts/cn/fixture-3p-pay/payment": renderCheckoutPage({
        state: baseMultiCheckout({ withReview: false, current: "payment" }),
        mode: "multi_no_review",
      }),
    }, "/checkouts/cn/fixture-3p-pay/payment");
    const payLast = await fNoReview.shop({ operation: "get_checkout", args: {} });
    const doneNoReview = await fNoReview.shop({ operation: "complete_checkout", args: {}, expected: payLast });
    assert.equal(doneNoReview.status, "completed");
    assert.equal(await fNoReview.observe("__counts.complete"), 1);

    // 3) Full-page reload during navigate_checkout recovers the new step cleanly via read-only get_checkout.
    const fReload = await startFixture(t, {
      "/checkouts/cn/fixture-reload/information": renderCheckoutPage({
        state: baseMultiCheckout({ withReview: false, current: "information" }),
        mode: "multi_reload",
      }),
      "/checkouts/cn/fixture-reload/shipping": renderCheckoutPage({
        state: baseMultiCheckout({ withReview: false, current: "shipping" }),
        mode: "multi_reload",
      }),
    }, "/checkouts/cn/fixture-reload/information");
    const moved = await fReload.shop({ operation: "navigate_checkout", args: { destination: "shipping" } });
    assert.equal(moved.webmcp.step.current, "shipping");
  });

  it("enforces tab identity, checkout path, descriptor integrity, toolchange, script isolation, and abort", async (t) => {
    const receiptState = {
      ...baseSingleCheckout(),
      status: "completed",
      order: { id: "gid://shopify/Order/3001", label: "#3001" },
    };
    const { engine, origin, tabId, shop, observe } = await startFixture(t, {
      "/checkouts/cn/fixture-sec": renderCheckoutPage({ state: baseSingleCheckout(), mode: "single" }),
      "/cart": renderCheckoutPage({ state: baseSingleCheckout(), mode: "single" }),
      "/orders/3001/status": renderCheckoutPage({ state: receiptState, mode: "single" }),
    }, "/checkouts/cn/fixture-sec");

    const prior = await shop({ operation: "get_checkout", args: {} });

    // Wrong tab id or wrong origin refuses before any page call.
    await assert.rejects(shop({ tabId: tabId + 99, operation: "get_checkout", args: {} }), { code: "checkout_changed" });
    await assert.rejects(shop({ origin: "http://127.0.0.1:1", operation: "get_checkout", args: {} }), { code: "checkout_changed" });

    // Aborted signal refuses cleanly without touching page.
    await assert.rejects(
      shop({ operation: "complete_checkout", args: {}, expected: prior }, { signal: AbortSignal.abort() }),
      { code: "stopped" },
    );

    // Duplicate local tools -> ambiguous_tool; contradictory source/window -> tool_unavailable.
    await observe(`__setTools([
      { name: "get_checkout", origin: location.origin, window },
      { name: "get_checkout", origin: location.origin, source: window },
    ])`);
    await assert.rejects(shop({ operation: "get_checkout", args: {} }), { code: "ambiguous_tool" });

    await observe(`__setTools([
      { name: "get_checkout", origin: location.origin, window, source: null },
    ])`);
    await assert.rejects(shop({ operation: "get_checkout", args: {} }), { code: "tool_unavailable" });

    // Restore valid tools; if toolchange fires during re-read, complete_checkout is aborted.
    await observe(`__setTools([
      { name: "get_checkout", origin: location.origin, window },
      { name: "complete_checkout", origin: location.origin, window },
    ]); window.__onGet = () => { window.__onGet = null; __fireToolChange(); };`);
    await assert.rejects(shop({ operation: "complete_checkout", args: {}, expected: prior }), { code: "checkout_changed" });
    assert.equal(await observe("__counts.complete"), 0);

    // Missing webmcp.step when navigate_checkout is registered -> fail closed (not_on_last_step).
    await observe(`__setTools([
      { name: "get_checkout", origin: location.origin, window },
      { name: "navigate_checkout", origin: location.origin, window },
      { name: "complete_checkout", origin: location.origin, window },
    ])`);
    await assert.rejects(shop({ operation: "complete_checkout", args: {}, expected: prior }), { code: "not_on_last_step" });
    assert.equal(await observe("__counts.complete"), 0);

    // Non-checkout /cart tab is rejected; /orders/... allows get_checkout receipt only (not mutations).
    const { id: cartTab } = await engine.call("browser_open", { url: `${origin}/cart` });
    await assert.rejects(shop({ tabId: cartTab, operation: "get_checkout", args: {} }), { code: "checkout_changed" });

    const { id: orderTab } = await engine.call("browser_open", { url: `${origin}/orders/3001/status` });
    const receipt = await shop({ tabId: orderTab, operation: "get_checkout", args: {} });
    assert.equal(receipt.order.id, "gid://shopify/Order/3001");
    await assert.rejects(shop({ tabId: orderTab, operation: "update_checkout", args: { checkout: {} } }), { code: "checkout_changed" });
    await assert.rejects(shop({ tabId: orderTab, operation: "complete_checkout", args: {}, expected: prior }), { code: "checkout_changed" });

    // browser_eval on the browser invalidates checkout trust and refuses.
    await engine.call("browser_eval", { tabId, expression: "1" });
    await assert.rejects(shop({ operation: "get_checkout", args: {} }), { code: "checkout_changed" });
    assert.equal(engine.payments.busy, false);
  });
});
