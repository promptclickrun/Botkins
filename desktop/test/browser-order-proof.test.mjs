import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { BrowserTools } from "../desktop/link/browser.mjs";
import { NativeBrowserEngine } from "../desktop/browser/native-engine.mjs";
import { BrowserRouter } from "../desktop/browser/router.mjs";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { WorkingTab } from "../desktop/browser/working-tab.mjs";

const executable = [process.env.CHROME_PATH, process.env.CHROMIUM_PATH, "/usr/bin/chromium", chromium.executablePath()].find(p => p && existsSync(p));
const extension = fileURLToPath(new URL("../../extension/src/", import.meta.url));

// Exercise chrome.scripting, isolated worlds, document IDs and session storage in
// a real MV3 worker. Only the encrypted network hop is replaced by a JSON copy.
async function paired(t, dir, url) {
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Synthetic checkout", version: "1",
    permissions: ["scripting", "tabs", "webNavigation", "storage", "debugger"], host_permissions: ["http://127.0.0.1/*"],
    background: { service_worker: "worker.js" } }));
  await build({ bundle: true, target: "chrome116", outfile: join(dir, "worker.js"), stdin: { resolveDir: extension,
    contents: `import { BrowserController } from './browser-controller.mjs';
      globalThis.controller = new BrowserController({ serverId: "synthetic", getSettings: async () => ({ enabled: true }) });` } });
  await build({ bundle: true, target: "chrome116", entryPoints: [join(extension, "dom-driver.mjs")], outfile: join(dir, "dist/dom-driver.js") });
  const context = await chromium.launchPersistentContext("", { executablePath: executable, headless: true,
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`] });
  t.after(() => context.close());
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", { timeout: 8000 });
  const page = await context.newPage();
  await page.goto(url);
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, url);
  const bridge = new BrowserTools({ store: { data: { devices: [{ id: "paired", kind: "browser", browser: { enabled: true, tabViewV1: true } }] } }, isLive: () => true });
  return { tabId, page, worker, loseSubmitReply: () => worker.evaluate(() => {
    const exec = controller.execDriver.bind(controller);
    controller.execDriver = async (id, action, ...args) => {
      if (action !== "submitCheckoutVerified") return exec(id, action, ...args);
      if (!controller.submittedOrders.has(id)) throw new Error("Missing pending order");
      await exec(id, action, ...args);
      throw new Error("Document replaced");
    };
  }), async call(method, payload) {
    const pending = bridge[method]("paired", payload);
    const [ask] = bridge.asksFor("paired");
    if (!ask) return pending;
    const result = await worker.evaluate(({ tool, args }) => {
      if (tool === "screen.tab") return controller.viewTab(args);
      const name = { "payment.inspect": "runPaymentInspect", "payment.cardFill": "runPaymentCardFill", "payment.lptFill": "runPaymentLptFill" }[tool];
      return controller[name](args);
    }, JSON.parse(JSON.stringify(ask)));
    bridge.answer("paired", ask.id, { ok: true, result });
    assert.ok(!ask.args.card && !ask.args.token);
    return pending;
  } };
}

async function native(t, dir, url) {
  const engine = new NativeBrowserEngine({ executable: findChromiumExecutable() || executable, allowPrivate: true, persist: false, displayMode: "headless", dataDir: dir });
  t.after(() => engine.close());
  const router = new BrowserRouter({ nativeEngine: engine, nativeEnabled: () => true, extension: { devices: () => [] } });
  const tab = await router.call("browser_open", { browser: "native", url });
  return { tabId: tab.id ?? tab.tabId, call: (method, payload) => router[method]("native", payload), loseSubmitReply() {
    const send = engine.cdp.send.bind(engine.cdp);
    engine.cdp.send = async (method, params, ...rest) => {
      if (method !== "Runtime.callFunctionOn" || params.arguments?.[0]?.value?.phase !== "submit") return send(method, params, ...rest);
      if (!engine.payments.locks.get(engine.cdp)?.order) throw new Error("Missing pending order");
      await send(method, params, ...rest);
      throw new Error("Document replaced");
    };
  } };
}

test("paired live control delivers a private frame and owner input through the extension worker", { skip: !executable }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "paired-view-"));
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end('<!doctype html><input autofocus aria-label="Notebook">');
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir,{recursive:true,force:true}); });
  const { tabId, page, call } = await paired(t, dir, `http://127.0.0.1:${server.address().port}/`);
  await page.locator('input').focus();
  const working = new WorkingTab({});
  working.pairedTransport = () => Object.assign(args => call("workingTab", { ...args, tabId }), { available: () => true });
  working.target("paired", tabId);
  const owner = {};
  const { frame } = await working.request("show", owner);
  assert.ok(frame.jpeg && frame.width && frame.height);
  const { lease } = await working.request("take", owner);
  await working.request("input", owner, { lease, events: [{ type: "text", text: "Synthetic" }] });
  assert.equal(await page.locator('input').inputValue(), "Synthetic");
  await working.request("back", owner, { lease, confirmed: true });
  assert.equal(working.paused, false);
  await working.request("stop", owner);
});

for (const open of [native, paired]) for (const scenario of ["card", "link_pay_token", "change", "unconfirmed", "wrongReceipt", "noCurrency", "fill", "navigate", "navigateToken", ...(open === paired ? ['repeat','repeatToken'] : [])]) {
  test(`${open.name} guarded checkout: ${scenario}`, { skip: !executable && "No Chromium binary" }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "checkout-fixture-"));
    const navigate = scenario.startsWith("navigate");
    const repeat = scenario.startsWith('repeat');
    const token = scenario === "link_pay_token" || scenario === "navigateToken" || scenario === 'repeatToken';
    const processing = Promise.withResolvers();
    const confirmed = Promise.withResolvers();
    const events = [];
    const server = createServer((req, res) => {
      if (req.url !== "/") events.push(req.url);
      if (req.url === "/processing") { processing.resolve(() => res.end()); return; }
      if (req.url === "/confirmed") confirmed.resolve();
      if (req.url === "/click" && navigate) {
        res.setHeader("Content-Type", "text/html");
        return res.end(`<!doctype html><main data-checkout-id="cart-7" data-merchant-name="Bookshop" data-currency="USD"
          ${token ? 'data-stripe-merchant-account="acct_synthetic"' : ''}>
          <h1 data-order-id="order-17">Processing</h1><div id="order-total">Total $35.00</div></main>
          <script>onload = async () => {
            await fetch('/processing');
            document.querySelector('h1').textContent = 'Order confirmed';
            fetch('/confirmed');
          }</script>`);
      }
      if (req.url !== "/") return res.end();
      res.setHeader("Content-Type", "text/html");
      res.end(`<!doctype html><form method="post" data-checkout-id="cart-7" ${scenario === "noCurrency" ? '' : 'data-currency="USD"'} data-merchant-name="Bookshop"
          data-one-time="true" ${token ? 'data-stripe-merchant-account="acct_synthetic"' : ''}>
        <div data-line-item data-quantity="2" data-unit-amount="1500"><span class="item-name">Book</span>
          <span class="item-variant">Hardcover</span></div>
        <div class="shipping-total">Shipping $5.00</div><div class="delivery-summary">Standard, Friday</div>
        <div id="order-total">Total $35.00</div>
        <input ${token ? 'type="hidden" name="link_pay_token"' : 'autocomplete="cc-number"'}>
        <button type="button">Pay now</button></form>
        <script>
          document.querySelector('input').oninput = () => {
            fetch('/input', { keepalive: true });
            if (${scenario === "change"}) document.querySelector('.item-variant').textContent = 'Paperback';
          };
          document.querySelector('button').onclick = () => {
            if (${navigate}) { location.assign('/click'); return; }
            fetch('/click');
            if (${repeat}) return;
            if (${scenario === "wrongReceipt"}) document.querySelector('form').dataset.checkoutId = 'other-cart';
            document.querySelector('form').innerHTML = '<h1 data-order-id="order-17">${scenario === "unconfirmed" ? "Processing" : "Order confirmed"}</h1><div id="order-total">Total $35.00</div>';
          };
        </script>`);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    t.after(() => { server.closeAllConnections(); server.close(); });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { tabId, call, loseSubmitReply, page, worker } = await open(t, dir, origin + "/");
    const credentialType = token ? "link_pay_token" : "card";
    let idempotencyKey = repeat ? 'botkins_' + 'a'.repeat(64) : 'synthetic-checkout';
    const inspect = (phase, checkoutId) => call("paymentInspect", { phase, origin, credentialType, tabId, checkoutId, ...(repeat && {idempotencyKey}) });
    const quote = await inspect("review");
    if (scenario === "noCurrency") {
      assert.equal(quote.supported, false);
      assert.equal(quote.checkout, undefined);
      return;
    }
    assert.equal(quote.supportsOrderGuard, true, JSON.stringify(quote));
    const expectedOrder = { checkoutId: "cart-7", origin, merchantName: "Bookshop", amount: 3500, currency: "usd",
      ...(token && { merchantAccountId: "acct_synthetic" }), expressCheckout: false, delivery: "Standard, Friday",
      lineItems: [{ name: "Book", variant: "Hardcover", quantity: 2, unitAmount: 1500 }],
      totals: [{ type: "shipping", displayText: "Shipping", amount: 500 }] };
    assert.deepEqual(quote.checkout, expectedOrder);
    assert.deepEqual((await inspect("fill")).checkout, expectedOrder);
    if (scenario !== "fill") assert.deepEqual((await inspect("submit")).checkout, expectedOrder);
    const fill = order => call(token ? "paymentLptFill" : "paymentCardFill", { origin, tabId, expectedAmount: 3500, currency: "usd",
      expectedOrder: order, idempotencyKey, submit: scenario !== "fill", ...(token ? { merchantAccountId: "acct_synthetic", token: "synthetic-only" } :
        { card: { number: "4242424242424242", expMonth: 12, expYear: 2030 } }) });
    const refused = await fill({ ...expectedOrder, delivery: "Overnight" });
    assert.equal(refused.submitRefused, "order_mismatch");
    assert.equal(refused.secretTabProtected, false);
    assert.equal(refused.submitted, false);
    assert.equal(refused.filled, false);
    if (navigate) await loseSubmitReply();
    const result = await fill(expectedOrder);
    assert.equal(result.secretTabProtected, true, JSON.stringify(result));
    const submit = !["change", "fill"].includes(scenario);
    assert.equal(result.submitted, navigate ? null : submit, JSON.stringify(result));
    if (repeat) {
      const first = idempotencyKey;
      assert.equal((await inspect('review')).supported, false);
      assert.equal((await fill(expectedOrder)).submitted, false);
      const current = await page.evaluateHandle(() => document);
      idempotencyKey = 'botkins_' + 'b'.repeat(64);
      const other = await worker.evaluate(async args => {
        const prev = controller.serverId;
        controller.serverId = 'other';
        try { return await controller.runPaymentInspect(args); }
        finally { controller.serverId = prev; }
      }, {phase:'review',tabId,origin,credentialType,idempotencyKey});
      assert.equal(other.supported, false);
      assert.deepEqual((await inspect('review')).checkout, expectedOrder);
      assert.deepEqual((await inspect('fill')).checkout, expectedOrder);
      assert.deepEqual((await inspect('submit')).checkout, expectedOrder);
      const next = idempotencyKey;
      idempotencyKey = first;
      assert.equal((await fill(expectedOrder)).submitted, false);
      idempotencyKey = next;
      assert.equal((await fill(expectedOrder)).submitted, true);
      assert.equal((await fill(expectedOrder)).submitted, false);
      assert.equal(await current.evaluate(doc => doc === document), true);
      assert.equal(await worker.evaluate(async tabId => controller.isTabPaymentLocked(await chrome.tabs.get(tabId)), tabId), true);
      await new Promise(resolve => setTimeout(resolve,50));
      assert.equal(events.filter(e => e === '/click').length,2);
      return;
    }
    if (navigate) {
      assert.equal(result.submitUnknown, true);
      assert.equal(result.filled, true);
      assert.equal(result.submitRefused, undefined);
      const deadline = AbortSignal.timeout(5000);
      const timeout = new Promise((_, reject) => deadline.addEventListener("abort", () => reject(deadline.reason)));
      const release = await Promise.race([processing.promise, timeout]);
      assert.equal((await inspect("receipt", "cart-7")).receipt, undefined);
      release();
      await Promise.race([confirmed.promise, timeout]);
    }
    if (scenario === "change") assert.equal(result.submitRefused, "order_mismatch");
    if (submit) {
      const { receipt } = await inspect("receipt", "cart-7");
      if (["unconfirmed", "wrongReceipt"].includes(scenario)) assert.equal(receipt, undefined);
      else assert.deepEqual(receipt, { verified: true, status: "confirmed", orderId: "order-17", checkoutId: "cart-7",
        origin, merchantName: "Bookshop", amount: 3500, currency: "usd", ...(token && { merchantAccountId: "acct_synthetic" }) });
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(events.filter(e => e === "/input").length, 1);
    assert.equal(events.filter(e => e === "/click").length, Number(submit));
  });
}
