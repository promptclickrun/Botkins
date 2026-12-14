import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { NativeBrowserEngine } from "../desktop/browser/native-engine.mjs";

const executable = findChromiumExecutable();
const card = () => ({ number: "0000000000000000", expMonth: 3, expYear: 2032, cvc: "000" });
const fields = `<input autocomplete="cc-number"><input autocomplete="cc-exp"><input autocomplete="cc-csc">`;
const total = `<span id="total">Order total: $12.34</span>`;
const pay = `<button type="button" onclick="window.clicks++">Pay</button>`;
const terms = { credentialType: "card", currency: "usd", expectedAmount: 1234 };
const refused = /Refused protected checkout/;

async function fixture(t, html) {
  const engine = new NativeBrowserEngine({ executable, persist: false, displayMode: "headless", allowPrivate: true });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(`<!doctype html><title>Fixture</title><script>
      window.clicks = window.inputs = 0;
      document.addEventListener('input', () => window.inputs++);
    </script>${req.url === "/fields" ? fields : html}`);
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await engine.close();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const open = async () => (await engine.call("browser_open", { url: `${origin}/checkout` })).id;
  const tabId = await open();
  // Test harness only: observe fixture counters and booleans, never return input values.
  async function observe(expression) {
    const { result, exceptionDetails } = await engine.cdp.send("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true,
    }, { sessionId: engine.tabsById.get(tabId).sessionId });
    assert.ok(!exceptionDetails);
    return result.value;
  }
  return { engine, open, observe, args: { tabId, origin, ...terms } };
}

describe("Protected native checkout in isolated Chromium", { skip: !executable }, () => {
  it("fills the inspected frame, locks the entire browser and permits one matching submit without refilling", async t => {
    const { engine, args, open, observe } = await fixture(t, `<form>${total}<iframe src="/fields"></iframe>${pay}</form>`);
    const other = await open();
    await engine.call("browser_tabs");
    const pending = engine.paymentInspect(args);
    await assert.rejects(engine.call("browser_snapshot", { tabId: other }), /payment-locked/);
    const inspected = await pending;
    assert.equal(inspected.supported, true);
    assert.equal(inspected.method, "virtual_card");
    assert.equal(inspected.pageTotal, 1234);
    assert.match(inspected.checkoutId, /^[a-f0-9]{64}$/);
    const pinned = { ...args, checkoutId: inspected.checkoutId };
    await assert.rejects(engine.paymentCardFill({ ...pinned, tabId: other, card: card() }), refused);
    const request = { ...pinned, card: card() };
    const result = await engine.paymentCardFill(request);
    assert.deepEqual(request.card, {});
    assert.deepEqual(result, { method: "virtual_card", filled: true, submitted: false, secretTabProtected: true,
      filledFields: ["number", "expiry", "cvc"], pageTotal: 1234 });
    assert.equal(await observe(`Array.from(frames[0].document.querySelectorAll('input'), el => el.value).join('|')
      === '0000000000000000|03/32|000'`), true);
    assert.deepEqual(await observe("[clicks, frames[0].inputs]"), [0, 3]);
    assert.deepEqual((await engine.call("browser_tabs")).tabs, [
      { id: args.tabId, title: "Protected checkout", url: args.origin, paymentLocked: true },
    ]);
    for (const tool of ["browser_snapshot", "browser_screenshot", "browser_eval", "browser_cdp", "browser_close_tab"]) {
      await assert.rejects(engine.call(tool, { tabId: other }), /payment-locked/);
    }
    await assert.rejects(engine.bindTab(args.tabId, args.origin), /payment-locked/);
    await assert.rejects(engine.paymentInspect(args), refused);
    const submit = overrides => engine.paymentCardFill({ ...pinned, card: card(), submit: true, ...overrides });
    await assert.rejects(submit({ expectedAmount: 1235 }), refused);
    await assert.rejects(submit({ tabId: other }), refused);
    assert.equal((await submit()).submitted, true);
    await assert.rejects(submit(), refused);
    assert.deepEqual(await observe("[clicks, frames[0].inputs]"), [1, 3]);
  });

  it("binds Link to the inspected account and clears the synthetic token", async t => {
    const { engine, args, observe } = await fixture(t, `<form data-stripe-merchant-account="acct_fixture">
      ${total}<input type="hidden" name="link_pay_token">${pay}</form>`);
    const link = { ...args, credentialType: "link_pay_token" };
    const inspected = await engine.paymentInspect(link);
    assert.equal(inspected.method, "stripe_dom");
    assert.equal(inspected.merchantAccountId, "acct_fixture");
    const payload = { ...link, checkoutId: inspected.checkoutId, token: "fixture-only", merchantAccountId: "acct_other" };
    await assert.rejects(engine.paymentLptFill(payload), refused);
    assert.ok(!("token" in payload));
    assert.equal(await observe("inputs"), 0);
    const valid = { ...payload, merchantAccountId: inspected.merchantAccountId, token: "fixture-only" };
    assert.deepEqual(await engine.paymentLptFill(valid), { method: "stripe_dom", filled: true, submitted: false,
      pageTotal: 1234, secretTabProtected: true });
    assert.ok(!("token" in valid));
    assert.equal(await observe(`document.querySelector('input').value === 'fixture-only' && clicks === 0`), true);
  });

  it("uses the verified WebMCP merchant once and never echoes its reply", async t => {
    const { engine, args, observe } = await fixture(t, `${total}${pay}<script>
      Object.defineProperty(navigator, 'modelContext', { value: { tools: [
        { name: 'get_link_pay_token_merchant', execute: () => ({ merchant_account_id: 'acct_fixture' }) },
        { name: 'set_link_pay_token', execute: ({ link_pay_token }) => {
          window.inputs++;
          return { ok: link_pay_token === 'fixture-only', text: link_pay_token };
        } }
      ] } });
    </script>`);
    const link = { ...args, credentialType: "link_pay_token" };
    const inspected = await engine.paymentInspect(link);
    assert.equal(inspected.method, "webmcp");
    const fill = submit => engine.paymentLptFill({ ...link, submit, token: "fixture-only",
      checkoutId: inspected.checkoutId, merchantAccountId: inspected.merchantAccountId });
    assert.deepEqual(await fill(false), { method: "webmcp", filled: true, submitted: false,
      pageTotal: 1234, secretTabProtected: true });
    await assert.rejects(fill(true), refused);
    assert.deepEqual(await observe("[inputs, clicks]"), [1, 0]);
  });

  it("rejects stale listings, wrong origins, restricted callers and replaced frame documents", async t => {
    const { engine, args, observe } = await fixture(t, `${total}<iframe src="/fields"></iframe>${pay}`);
    for (const options of [{ member: true }, { unattended: true }]) {
      await assert.rejects(engine.paymentInspect(args, options), refused);
    }
    await assert.rejects(engine.paymentInspect({ ...args, origin: "http://127.0.0.1:1" }), refused);
    await engine.call("browser_tabs");
    await engine.call("browser_navigate", { tabId: args.tabId, action: "reload" });
    await assert.rejects(engine.paymentCardFill({ ...args, card: card() }), refused);
    await engine.call("browser_tabs");
    assert.equal((await engine.paymentInspect(args)).supported, true);
    await observe(`document.querySelector('iframe').hidden = true`);
    assert.equal((await engine.paymentInspect(args)).supported, false);
    await observe(`document.querySelector('iframe').hidden = false`);
    assert.equal((await engine.paymentInspect(args)).supported, true);
    await observe(`new Promise(done => {
      const frame = document.querySelector('iframe');
      frame.onload = () => done(true);
      frame.src = '/fields';
    })`);
    await assert.rejects(engine.paymentCardFill({ ...args, card: card() }), refused);
    assert.equal(await observe("frames[0].inputs"), 0);
    await engine.call("browser_eval", { tabId: args.tabId, expression: "1" });
    await assert.rejects(engine.paymentInspect(args), /Restart built-in Chromium/);
  });

  it("checks amount, currency, conflicting totals and form destination before any write", async t => {
    const { engine, args, observe } = await fixture(t, `<form>${total}${fields}${pay}</form>`);
    const { checkoutId } = await engine.paymentInspect(args);
    assert.ok(checkoutId);
    const fill = overrides => engine.paymentCardFill({ ...args, checkoutId, card: card(), submit: true, ...overrides });
    for (const expectedAmount of [0, 1.5, 50001]) await assert.rejects(fill({ expectedAmount }), refused);
    assert.equal((await fill({ currency: "eur" })).submitRefused, "total_unreadable");
    await observe(`document.querySelector('#total').textContent = '$12.35'`);
    const mismatch = await fill();
    assert.equal(mismatch.submitRefused, "amount_mismatch");
    assert.equal(mismatch.pageTotal, 1235);
    assert.equal(mismatch.secretTabProtected, false);
    await observe(`document.querySelector('button').textContent = 'Pay $12.34'`);
    assert.equal((await fill()).submitRefused, "total_unreadable");
    await observe(`document.querySelector('#total').textContent = '$12.34'; document.forms[0].action = 'http://127.0.0.1:1/'`);
    assert.equal((await engine.paymentInspect(args)).supported, false);
    await assert.rejects(fill(), refused);
    assert.deepEqual(await observe("[inputs, clicks]"), [0, 0]);
  });

  it("keeps a partial fill locked if the total changes during input", async t => {
    const { engine, args, observe } = await fixture(t, `<form oninput="document.querySelector('#total').textContent = '$99.99'">
      ${total}${fields}${pay}</form>`);
    const result = await engine.paymentCardFill({ ...args, card: card(), submit: true });
    assert.equal(result.submitRefused, "amount_mismatch");
    assert.equal(result.pageTotal, null);
    assert.equal(result.secretTabProtected, true);
    assert.equal(result.submitted, false);
    assert.deepEqual(await observe("[inputs, clicks]"), [1, 0]);
    await assert.rejects(engine.call("browser_snapshot", args), /payment-locked/);
  });
});
