import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findChromiumExecutable } from '../desktop/browser/chromium.mjs';
import { NativeBrowserEngine } from '../desktop/browser/native-engine.mjs';
import { checkoutJournal, checkoutOrder, linkOrderTerms } from '../desktop/link-checkout.mjs';

const chromium = { skip: !findChromiumExecutable() };

// The stability cases use explicit markers. Summary cases replace the entire
// itemization and omit every order marker, including the checkout ID.
async function checkout(t, { wallet = false, hydrate = '', summary, sidebar = false } = {}) {
  let loads = 0;
  let processor;
  const serve = (req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    if (req.url === '/fields') return res.end(`<!doctype html><form>
      <input autocomplete="cc-number" required><input autocomplete="cc-exp" required><input autocomplete="cc-csc" required>
      </form><script>document.oninput = () => parent.postMessage('edited', '*')</script>`);
    if (req.url !== '/checkout') return res.end('<!doctype html><p>Help</p>');
    loads++;
    res.end(`<!doctype html><title>Fixture checkout</title><main class="wc-block-checkout">
      <form class="wc-block-checkout__form" method="post" ${summary ? '' :
        'data-checkout-id="fixture" data-one-time="true" data-merchant-name="Fixture" data-currency="USD"'}>
      <fieldset><legend>Contact</legend><input autocomplete="email" type="email"></fieldset>
      <fieldset><legend>Shipping</legend><input autocomplete="section-shipping shipping given-name"></fieldset>
      <label><input type="radio" name="payment" checked>Card</label>
      <iframe id="card" src="${processor}/fields"></iframe><iframe id="help" src="/help"></iframe>
      ${summary ? (sidebar ? '' : summary) : `<div class="wc-block-components-order-summary">
        <div data-line-item data-has-variants="false" data-quantity="1" data-unit-amount="1200"><span class="item-name">Notebook</span> × 1 $12.00</div>
        <div data-testid="subtotal">Subtotal $12.00</div><div class="delivery-summary">Ground</div>
        <div class="shipping-total">Shipping $3.00</div><div id="order-total">Total $15.00</div>
      </div>`}<button type="button">Place order</button></form>
      ${sidebar ? summary : ''}</main>
      <script>window.edits = window.clicks = 0;
        onmessage = e => { if (e.data === 'edited' && e.origin === '${processor}') edits++ };
        document.querySelector('button').onclick = () => clicks++;
        ${hydrate}
      </script>`);
  };
  let server;
  if (wallet) {
    const cwd = mkdtempSync(join(tmpdir(), 'checkout-tls-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
      '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd, stdio: 'pipe' });
    server = createSecureServer({ key: readFileSync(join(cwd, 'key.pem')), cert: readFileSync(join(cwd, 'cert.pem')) }, serve);
  } else server = createServer(serve);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const engine = new NativeBrowserEngine({ persist: false, displayMode: 'headless', allowPrivate: true,
    extraArgs: wallet ? ['--ignore-certificate-errors'] : [] });
  t.after(async () => { await engine.close(); server.closeAllConnections(); server.close(); });
  const origin = `${wallet ? 'https' : 'http'}://127.0.0.1:${server.address().port}`;
  processor = wallet ? origin.replace('127.0.0.1', 'localhost') : origin;
  const { tabId } = await engine.call('browser_open', { url: `${origin}/checkout` });
  const tab = engine.tabsById.get(tabId);
  // Direct fixture controls are not browser_eval. Return only counters or booleans.
  const simulate = async expression => {
    const reply = await engine.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, { sessionId: tab.sessionId });
    assert.ok(!reply.exceptionDetails);
    return reply.result.value;
  };
  // Opening returns once the page itself is quiet, while a frame of another origin may still be loading. The page
  // counts as navigating until that frame is there, and a checkout is not read then: wait for what the engine knows.
  for (let waited = 0; tab.paymentNavigating && waited < 3000; waited++) await new Promise(resolve => setTimeout(resolve, 10));
  const activity = async () => ({ loads, ...await simulate('({ edits, clicks })') });
  const args = { tabId, origin, credentialType: 'card', wallet };
  const inspect = (phase = 'review', walletTarget) => engine.paymentInspect({ ...args, phase, walletTarget });
  const profile = () => engine.paymentProfileFill({ tabId, origin, contact: { email: 'test@example.invalid' }, address: { name: 'Fixture Buyer' } });
  const script = () => engine.call('browser_eval', { tabId, expression: 'window.scripted = true' });
  const changeFrame = (id, src) => simulate(`new Promise(resolve => {
    const frame = document.getElementById(${JSON.stringify(id)});
    frame.onload = () => resolve(true); frame.src = ${JSON.stringify(src)};
  })`);
  return { engine, args, tab, processor, activity, simulate, inspect, profile, script, changeFrame };
}

const item = (name, count, line, unit) => `<div class="wc-block-components-order-summary-item">
  <div class="wc-block-components-order-summary-item__image">
    <div class="wc-block-components-order-summary-item__quantity"><span aria-hidden="true">${count}</span><span class="screen-reader-text">${count} items</span></div>
  </div>
  <div class="wc-block-components-order-summary-item__description">
    <h3 class="wc-block-components-product-name">${name}</h3>
    ${unit ? `<span class="wc-block-components-order-summary-item__individual-prices price wc-block-components-product-price"><span class="wc-block-components-product-price__value">${unit}</span></span>` : ''}
  </div>
  <span class="wc-block-components-order-summary-item__total-price"><span class="screen-reader-text">Total price for ${count} items:</span>
    <span class="price wc-block-components-product-price"><span class="wc-block-components-formatted-money-amount wc-block-components-product-price__value">${line}</span></span>
  </span></div>`;
const row = (label, value, kind = '') => `<div class="wc-block-components-totals-item ${kind}">
  <span class="wc-block-components-totals-item__label">${label}</span>
  <div class="wc-block-components-totals-item__value"><span class="wc-block-components-formatted-money-amount">${value}</span></div></div>`;
const notebook = item('Notebook', 1, '$12.00', '$12.00');
const ground = row('UPS 2nd Day Air', '$3.00', 'wc-block-components-totals-shipping');
const tax = row('Tax', '$1.30');
const coupon = row('Discount', '−$2.00', 'wc-block-components-totals-discount');
const footer = value => row('Total', value, 'wc-block-components-totals-footer-item');
const summaryHtml = ({ items = notebook, subtotal = '$12.00', shipping = ground, extra = '', total = 'USD $15.00', split = false } = {}) =>
  `<aside class="wc-block-components-checkout-order-summary__content">
    <div class="wc-block-components-order-summary"><div class="wc-block-components-order-summary__content">${items}</div></div>
    ${split ? '</aside><aside>' : ''}
    ${row('Subtotal', subtotal)}${shipping}${extra}${footer(total)}</aside>`;

test('only the spend is single-use, including across restarts with legacy DOM and cart files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'checkout-claim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cart = { origin: 'https://store.invalid', currency: 'usd', amount: 1000, checkoutId: 'dom_' + 'a'.repeat(64),
    lineItems: ['A', 'B'].map(name => ({ name, variant: null, quantity: 1, unitAmount: 500 })) };
  const first = checkoutJournal(dir, cart, { handle:'one', spendRequestId:'first' });
  const rerender = checkoutJournal(dir, { ...cart, lineItems: [...cart.lineItems].reverse(), checkoutId: 'dom_' + 'b'.repeat(64) }, { handle:'two' });
  assert.notEqual(first.termsKey, rerender.termsKey);
  first.claim('first');
  assert.equal(first.dispatched(), true);
  assert.throws(() => rerender.claim('first'), /already been used/);
  assert.equal(rerender.dispatched(), false);
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const legacyCart = hash([cart.origin, 'dom-cart', cart.currency, cart.amount,
    cart.lineItems.map(item => hash([item.name, item.variant, item.sku, item.quantity, item.unitAmount])).sort()]);
  for (const key of [legacyCart, hash([cart.origin, cart.checkoutId]), `review-${legacyCart}`]) {
    writeFileSync(join(dir, 'link-checkouts', key), 'prior dispatch', { flag: 'wx' });
  }
  const fresh = checkoutJournal(dir, cart, { handle:'three', spendRequestId:'fresh' });
  assert.equal(fresh.dispatched(), false);
  assert.equal(fresh.termsKey, first.termsKey);
  assert.notEqual(fresh.idempotencyKey, first.idempotencyKey);
  assert.throws(() => fresh.claim('first'), /already been used/);
  fresh.claim('fresh');
  assert.equal(fresh.dispatched(), true);
  assert.throws(() => checkoutJournal(dir, cart, { handle:'four' }).claim('fresh'), /already been used/);
});

for (const wallet of [false, true]) {
  const mode = wallet ? 'Wallet' : 'Link card';
  test(`${mode}: read an unmarked item and named rate without a supplied cart`, chromium, async t => {
    const f = await checkout(t, { wallet, summary: summaryHtml() });
    const r = await f.inspect();
    assert.ok(r.supported, r.refusalCode);
    assert.match(r.checkout.checkoutId, /^dom_[a-p]{64}$/);
    assert.deepEqual(checkoutOrder(r, f.args.origin, 'card'), {
      checkoutId: r.checkout.checkoutId, origin: f.args.origin, merchantName: '127.0.0.1', expressCheckout: false,
      currency: 'usd', amount: 1500, delivery: 'UPS 2nd Day Air',
      lineItems: [{ name: 'Notebook', variant: null, quantity: 1, unitAmount: 1200 }],
      totals: [{ type: 'subtotal', displayText: 'Subtotal', amount: 1200 }, { type: 'shipping', displayText: 'UPS 2nd Day Air', amount: 300 }],
    });
    assert.deepEqual((await f.inspect('fill', r.walletTarget)).checkout, r.checkout);
    assert.deepEqual((await f.inspect('submit', r.walletTarget)).checkout, r.checkout);
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  });

  test(`${mode}: take a named rate from the shipping section and bind the visible variant`, chromium, async t => {
    const items = notebook.replace('</h3>', '</h3><div class="wc-block-components-item-variant">Blue</div>');
    const shipping = `<div class="wc-block-components-totals-shipping">${row('Parcel service', '$3.00')}</div>`;
    const f = await checkout(t, { wallet, summary: summaryHtml({ items, shipping, total: '$15.00' }) });
    const r = await f.engine.paymentInspect({ ...f.args, phase: 'review', claimedOrder: { merchantName: 'Fixture', currency: 'usd' } });
    assert.ok(r.supported, r.refusalCode);
    assert.equal(r.checkout.merchantName, 'Fixture');
    assert.equal(r.checkout.delivery, 'Parcel service');
    assert.equal(r.checkout.lineItems[0].variant, 'Blue');
    await f.simulate(`document.querySelector('.wc-block-components-item-variant').textContent = 'Red'`);
    assert.equal((await f.inspect('fill', r.walletTarget)).refusalCode, 'order_mismatch');
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  });

  test(`${mode}: keep personalization and coupon codes out of review and Link, but pin changes`, chromium, async t => {
    const items = notebook.replace('</h3>', '</h3><div class="wc-block-components-product-details">Gift note: FixtureOnly</div>');
    const extra = row('Coupon: PRIVATE-FIXTURE', '-$2.00');
    const f = await checkout(t, { wallet, summary: summaryHtml({ items, extra, total: 'USD $13.00' }) });
    const r = await f.inspect();
    assert.ok(r.supported, r.refusalCode);
    const terms = linkOrderTerms(checkoutOrder(r, f.args.origin, 'card'));
    assert.ok(!/FixtureOnly|PRIVATE-FIXTURE/.test(JSON.stringify([r, terms])));
    assert.deepEqual(terms.totals.at(-1), { type: 'discount', display_text: 'Discount', amount: -200 });
    await f.simulate(`document.querySelector('.wc-block-components-product-details').textContent = 'New note'`);
    assert.equal((await f.inspect('fill', r.walletTarget)).refusalCode, 'order_mismatch');
    await f.simulate(`document.querySelector('.wc-block-components-product-details').textContent = 'Gift note: FixtureOnly';
      document.querySelectorAll('.wc-block-components-totals-item__label')[2].textContent = 'Coupon: DIFFERENT'`);
    assert.equal((await f.inspect('submit', r.walletTarget)).refusalCode, 'order_mismatch');
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  });

  test(`${mode}: reject recurring charges outside the item rows`, chromium, async t => {
    const f = await checkout(t, { wallet, summary: summaryHtml() });
    for (const terms of ['Billed every four weeks', 'Every 2 months', 'Reorders weekly', 'USD 15.00 / yr',
      '<select name="billing_frequency"><option selected>Every 14 days</option></select>',
      '<label><input type="radio" name="purchase_type" checked>Ongoing</label>']) {
      await f.simulate(`document.querySelector('main').insertAdjacentHTML('beforeend', ${JSON.stringify(`<div id="terms">${terms}</div>`)}); true`);
      assert.equal((await f.inspect()).refusalCode, 'total_unreadable', terms);
      await f.simulate(`document.querySelector('#terms').remove()`);
    }
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  });

  test(`${mode}: check every secondary total even outside the summary`, chromium, async t => {
    const f = await checkout(t, { wallet, summary: summaryHtml() });
    const secondary = html => f.simulate(`document.querySelector('#second')?.remove();
      document.querySelector('main').insertAdjacentHTML('beforeend', ${JSON.stringify(`<div id="second">${html}</div>`)}); true`);
    await secondary('Order total: USD 15.00');
    assert.ok((await f.inspect()).supported);
    for (const html of ['Total USD 17.00', 'Grand total: USD $17.00', 'Total due: 17.00 USD',
      '<span>Amount due</span><strong><span>USD 17.00</span></strong>', 'Total: pending', '<span aria-label="Total USD 17.00">$15.00</span>',
      '<table><tr><th>Total</th><td aria-label="USD 17.00">$15.00</td></tr></table>']) {
      await secondary(html);
      assert.equal((await f.inspect()).refusalCode, 'total_unreadable', html);
    }
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  });

  test(`${mode}: cosmetic edits cannot replay a spend or block a fresh review`, chromium, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'summary-journal-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const f = await checkout(t, { wallet, summary: summaryHtml() });
    const journal = review => checkoutJournal(dir, checkoutOrder(review, f.args.origin, 'card'), { credentialType: 'card' });
    const before = await f.inspect();
    assert.ok(before.supported, before.refusalCode);
    const attempt = journal(before);
    attempt.claim('synthetic-first-dispatch');
    await f.simulate(`document.querySelector('.wc-block-components-order-summary-item').insertAdjacentHTML('beforeend', '<small>Help</small>')`);
    assert.equal((await f.inspect('submit', before.walletTarget)).refusalCode, 'order_mismatch');
    const after = await f.inspect();
    assert.ok(after.supported, after.refusalCode);
    assert.notEqual(before.checkout.checkoutId, after.checkout.checkoutId);
    const restarted = journal(after);
    assert.equal(restarted.dispatched('synthetic-first-dispatch'), true);
    assert.throws(() => restarted.claim('synthetic-first-dispatch'), /already been used/);
    restarted.claim('synthetic-new-review');
    await f.simulate(`document.querySelector('.wc-block-components-product-name').textContent = 'Different product'`);
    assert.equal(journal(await f.inspect()).dispatched(), false);
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  });

  test(`${mode}: refuse a stale sidebar after the selected shipping rate changes`, chromium, async t => {
    const rates = `<fieldset class="wc-block-components-shipping-rates-control"><legend>Shipping options</legend>
      <label><input type="radio" name="rates" checked><span>UPS 2nd Day Air</span> <span>$3.00</span></label>
      <label><input type="radio" name="rates">Ground $3.00</label></fieldset>`;
    const f = await checkout(t, { wallet, sidebar: true, summary: summaryHtml() });
    await f.simulate(`document.querySelector('form').insertAdjacentHTML('afterbegin', ${JSON.stringify(rates)})`);
    const r = await f.inspect();
    assert.ok(r.supported, r.refusalCode);
    await f.simulate(`document.querySelectorAll('[name=rates]')[1].checked = true`);
    assert.equal((await f.inspect('submit', r.walletTarget)).refusalCode, 'order_mismatch');
    assert.equal((await f.inspect()).refusalCode, 'total_unreadable');
    await f.simulate(`document.querySelectorAll('[name=rates]')[1].checked = false`);
    assert.equal((await f.inspect()).refusalCode, 'total_unreadable');
    await f.simulate(`document.querySelector('fieldset').outerHTML = '<select name="shipping_method[0]"><option>UPS 2nd Day Air $4.00</option></select>'`);
    assert.equal((await f.inspect()).refusalCode, 'total_unreadable');
    await f.simulate(`document.querySelector('select').className = 'shipping-method';
      document.querySelector('option').textContent = 'UPS 2nd Day Air $3.00'`);
    const valid = await f.inspect();
    assert.ok(valid.supported, valid.refusalCode);
    await f.simulate(`document.querySelector('option').value = 'new-rate'`);
    assert.equal((await f.inspect('submit', valid.walletTarget)).refusalCode, 'order_mismatch');
    await f.simulate(`document.querySelector('select').remove()`);
    assert.equal((await f.inspect('fill', valid.walletTarget)).refusalCode, 'order_mismatch');
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  });

  test(`${mode}: reconcile multiple lines, quantity, free shipping, tax and a coupon`, chromium, async t => {
    const summary = summaryHtml({ items: notebook + item('Pencils', 3, '$4.50'), subtotal: '$16.50',
      shipping: row('Free shipping', 'Free'), extra: tax + coupon, total: '$15.80' });
    const f = await checkout(t, { wallet, summary, sidebar: true });
    const r = await f.engine.paymentInspect({ ...f.args, phase: 'review', claimedOrder: { merchantName: 'Fixture', currency: 'usd' } });
    assert.ok(r.supported, r.refusalCode);
    const order = checkoutOrder(r, f.args.origin, 'card');
    assert.equal(order.amount, 1580);
    assert.deepEqual(order.lineItems, [{ name: 'Notebook', variant: null, quantity: 1, unitAmount: 1200 },
      { name: 'Pencils', variant: null, quantity: 3, unitAmount: 150 }]);
    assert.deepEqual(order.totals.map(r => [r.type, r.amount]), [['subtotal', 1650], ['shipping', 0], ['tax', 130], ['discount', -200]]);
    assert.equal(order.delivery, 'Free shipping');
    assert.deepEqual((await f.inspect('submit', r.walletTarget)).checkout, r.checkout);
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  });

  test(`${mode}: ambiguous or inconsistent unmarked evidence refuses before review`, chromium, async t => {
    const f = await checkout(t, { wallet, summary: summaryHtml() });
    for (const [reason, html] of Object.entries({
      extraPrice: summaryHtml({ items: notebook.replace('</h3>', '</h3><span class="product-price">$99.00</span>') }),
      invisiblePrice: summaryHtml({ items: notebook.replace('class="wc-block-components-product-price__value"', 'class="wc-block-components-product-price__value" style="opacity:0"') }),
      extraTotal: summaryHtml({ extra: '<div>Total: USD $17.00</div>' }),
      separated: summaryHtml({ split: true }),
      wrongCount: summaryHtml({ items: notebook.replace('for 1 items', 'for 2 items') }),
      hiddenCount: summaryHtml({ items: notebook.replace('aria-hidden="true"', 'hidden').replace('<span class="screen-reader-text">1 items</span>', '') }),
      unknownFee: summaryHtml({ shipping: row('Express processing fee', '$3.00') }),
      missingItem: summaryHtml({ items: '' }), missingShipping: summaryHtml({ shipping: '', total: 'USD $12.00' }),
      unaccounted: summaryHtml({ extra: '<div><span>Gift wrap</span><span>$6.00</span></div>' }),
      extraDiscount: summaryHtml({ extra: coupon + coupon, total: 'USD $11.00' }),
      wrongRate: summaryHtml({ shipping: row('Free shipping', '$3.00') }),
      total: summaryHtml({ total: 'USD $15.01' }), subtotal: summaryHtml({ subtotal: '$11.00' }),
      conflictingUnit: summaryHtml({ items: item('Notebook', 2, '$12.00', '$5.99') }),
      fractionalCent: summaryHtml({ items: item('Notebook', 7, '$12.00') }),
      quantity: summaryHtml({ items: notebook.replace('1 items', '2 items') }),
      missingQuantity: summaryHtml({ items: notebook.replace('__quantity', '__unknown') }),
      duplicate: summaryHtml({ extra: footer('USD $15.00') }), rates: summaryHtml({ extra: ground, total: 'USD $18.00' }),
      unknown: summaryHtml({ extra: row('Fee', '$1.00'), total: 'USD $16.00' }),
      currency: summaryHtml({ subtotal: 'CA$12.00' }), secret: summaryHtml({ items: item('tok_fixture', 1, '$12.00') }),
      recurring: summaryHtml({ items: item('Monthly delivery', 1, '$12.00') }),
    })) {
      await f.simulate(`document.querySelectorAll('aside').forEach(el => el.remove());
        document.querySelector('form').insertAdjacentHTML('beforeend', ${JSON.stringify(html)}); true`);
      const r = await f.engine.paymentInspect({ ...f.args, phase: 'review', claimedOrder: {
        currency: 'usd', lineItems: [{ name: 'Notebook', quantity: 1, unitAmount: 1200 }], totals: [{ type: 'shipping', amount: 300, displayText: 'Shipping' }] } });
      assert.equal(r.supported, false, reason);
      assert.equal(r.checkout, undefined, reason);
      assert.match(r.refusalCode, /^(order|total)_unreadable$/, reason);
    }
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  });

  test(`${mode}: refuse a repriced summary after credential dispatch but before the click`, chromium, async t => {
    const f = await checkout(t, { wallet, summary: summaryHtml() });
    const r = await f.inspect();
    assert.ok(r.supported, r.refusalCode);
    const send = f.engine.cdp.send.bind(f.engine.cdp);
    f.engine.cdp.send = async (method, params, ...rest) => {
      if (method === 'Runtime.callFunctionOn' && params.arguments?.[0]?.value?.phase === 'submit') {
        await f.simulate(`document.querySelector('.wc-block-components-totals-footer-item .wc-block-components-formatted-money-amount').textContent = 'USD $19.00'`);
      }
      return send(method, params, ...rest);
    };
    const card = { number: '0'.repeat(16), expMonth: 4, expYear: 2040, cvc: '0'.repeat(3) };
    const result = await f.engine.paymentCardFill({ ...f.args, card, submit: true, expectedOrder: r.checkout,
      walletTarget: r.walletTarget, expectedAmount: 1500, currency: 'usd' });
    assert.deepEqual(Object.keys(card), []);
    assert.equal(result.submitRefused, 'order_mismatch');
    assert.ok(result.filled && result.secretTabProtected && !result.submitted);
    assert.equal(result.pageTotal, null);
    assert.deepEqual(await f.activity(), { loads: 1, edits: 3, clicks: 0 });
  });

  test(`${mode}: bind a compact line price and shipping description across rechecks`, chromium, async t => {
    const items = `<div class="order-summary-item"><span class="item-name">Book</span>
      <span class="item-quantity">2</span><span class="formatted-money-amount">$12.00</span></div>`;
    const shipping = row('Shipping', '$3.00').replace('</div></div>', '</div><div class="totals-item__description">Postal service</div></div>');
    const f = await checkout(t, { wallet, summary: summaryHtml({ items, shipping }) });
    const r = await f.inspect();
    assert.ok(r.supported, r.refusalCode);
    assert.deepEqual(r.checkout.lineItems, [{ name: 'Book', variant: null, quantity: 2, unitAmount: 600 }]);
    assert.equal(r.checkout.delivery, 'Postal service');
    await f.simulate(`document.querySelector('.item-quantity').textContent = '3'`);
    assert.equal((await f.inspect('submit', r.walletTarget)).refusalCode, 'order_mismatch');
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  });

  test(`${mode}: pin a differently prefixed summary and allow only one synthetic submit`, chromium, async t => {
    const summary = summaryHtml().replaceAll('wc-block-components-', 'store-');
    const f = await checkout(t, { wallet, summary });
    const r = await f.inspect();
    assert.ok(r.supported, r.refusalCode);
    const submit = async () => {
      const card = { number: '0'.repeat(16), expMonth: 4, expYear: 2040, cvc: '0'.repeat(3) };
      try {
        return await f.engine.paymentCardFill({ ...f.args, card, submit: true, expectedOrder: r.checkout,
          walletTarget: r.walletTarget, expectedAmount: 1500, currency: 'usd' });
      } finally { assert.deepEqual(Object.keys(card), []); }
    };
    await f.simulate(`document.querySelector('.store-product-name').textContent = 'Other'`);
    assert.equal((await f.inspect('submit', r.walletTarget)).refusalCode, 'order_mismatch');
    await f.simulate(`document.querySelector('.store-product-name').textContent = 'Notebook';
      document.querySelector('.store-totals-shipping .store-totals-item__label').textContent = 'Ground'`);
    assert.equal((await submit()).submitRefused, 'order_mismatch');
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
    await f.simulate(`document.querySelector('.store-totals-shipping .store-totals-item__label').textContent = 'UPS 2nd Day Air'`);
    const result = await submit();
    assert.ok(result.submitted && result.secretTabProtected);
    assert.ok(!JSON.stringify(result).includes('0'.repeat(16)));
    await assert.rejects(submit(), { secretTabProtected: true });
    assert.deepEqual(await f.activity(), { loads: 1, edits: 3, clicks: 1 });
    const receipt = () => f.engine.paymentInspect({ ...f.args, phase: 'receipt', checkoutId: r.checkout.checkoutId });
    await f.simulate(`document.querySelector('button').remove();
      document.querySelector('main').insertAdjacentHTML('afterbegin', '<h1>Order confirmed</h1><p>Order number: ABC-5123</p>');
      document.querySelector('.store-product-name').textContent = 'Different item'`);
    assert.equal((await receipt()).receipt, undefined);
    await f.simulate(`document.querySelector('.store-product-name').textContent = 'Notebook'`);
    assert.equal((await receipt()).receipt?.orderId, 'ABC-5123');
  });
}

for (const wallet of [false, true]) {
  const mode = wallet ? 'Wallet' : 'Link card';
  test(`${mode}: same-URL hydration after required cleanup keeps the verified checkout`, chromium, async t => {
    const f = await checkout(t, { wallet, hydrate: `history.replaceState({ ready: true }, '', location.href)` });
    await f.script();
    assert.deepEqual(await f.profile(), { code: 'checkout_changed', filled: 0, contactFilled: 0, addressFilled: 0 });
    const first = await f.inspect();
    const second = await f.inspect();
    assert.deepEqual([first.refusalCode, second.refusalCode], [undefined, undefined]);
    assert.ok(first.supported && second.supported);
    assert.equal(first.checkout.amount, 1500);
    assert.equal(await f.simulate('!!window.scripted'), false);
    assert.equal((await f.inspect('submit', second.walletTarget)).supported, true);
    assert.deepEqual(await f.activity(), { loads: 2, edits: 0, clicks: 0 });
  });

  test(`${mode}: a refreshed help frame is not a recipient; a refreshed card frame needs new review`, chromium, async t => {
    const f = await checkout(t, { wallet });
    const review = await f.inspect();
    assert.ok(review.supported, review.refusalCode);
    if (wallet) assert.equal(review.walletTarget.processor, f.processor);
    const recheck = () => f.inspect('submit', review.walletTarget);
    await f.changeFrame('help', '/help?refresh');
    const stable = await recheck();
    assert.ok(stable.supported, stable.refusalCode);
    await f.simulate(`document.querySelector('#help').contentWindow.history.replaceState(null, '', '/help#next')`);
    assert.equal(f.tab.url, `${f.args.origin}/checkout`);
    assert.ok((await recheck()).supported);
    await f.changeFrame('card', `${f.processor}/fields`);
    assert.equal((await recheck()).refusalCode, 'checkout_changed');
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  });

  test(`${mode}: re-discover widgets and permit only one synthetic dispatch to the pinned fields`, chromium, async t => {
    const f = await checkout(t, { wallet });
    const { checkout: expectedOrder, walletTarget } = await f.inspect();
    assert.ok(expectedOrder);
    await f.changeFrame('help', `${f.processor}/fields`);
    assert.equal((await f.inspect('fill', walletTarget)).refusalCode, 'duplicate_fields');
    await f.changeFrame('help', '/help?back');
    assert.ok((await f.inspect('fill', walletTarget)).supported);
    await f.simulate(`document.querySelector('.item-name').textContent = 'Other item'`);
    assert.equal((await f.inspect('submit', walletTarget)).refusalCode, 'order_mismatch');
    await f.simulate(`document.querySelector('.item-name').textContent = 'Notebook'`);
    assert.ok((await f.inspect('submit', walletTarget)).supported);
    assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
    const submit = async () => {
      const card = { number: '0'.repeat(16), expMonth: 4, expYear: 2040, cvc: '0'.repeat(3) };
      try {
        return await f.engine.paymentCardFill({ ...f.args, card, submit: true, expectedOrder,
          walletTarget, expectedAmount: 1500, currency: 'usd' });
      } finally { assert.equal(Object.keys(card).length, 0); }
    };
    const result = await submit();
    assert.ok(result.submitted && result.secretTabProtected);
    assert.ok(!JSON.stringify(result).includes('0'.repeat(16)));
    await assert.rejects(submit(), { secretTabProtected: true });
    assert.deepEqual(await f.activity(), { loads: 1, edits: 3, clicks: 1 });
  });
}

test('passive frame and DOM reads do not taint the page or prevent protected profile fill', chromium, async t => {
  const f = await checkout(t);
  const read = async (method, params) => (await f.engine.call('browser_cdp', { tabId: f.args.tabId, method, params })).result;
  await read('Page.getFrameTree');
  await read('Page.getLayoutMetrics');
  const { root } = await read('DOM.getDocument');
  const query = { nodeId: root.nodeId, selector: 'form' };
  const { nodeId } = await read('DOM.querySelector', query);
  await read('DOM.querySelectorAll', query);
  await read('DOM.describeNode', { nodeId });
  await read('DOM.getAttributes', { nodeId });
  assert.deepEqual(await f.profile(), { code: 'filled', filled: 2, contactFilled: 1, addressFilled: 1 });
  assert.ok((await f.inspect()).supported);
  assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
  await assert.rejects(f.script(), /securely filled/);
  await assert.rejects(read('Page.getFrameTree'), /securely filled/);
});

test('cleanup refuses an intervening top-level URL change even if the final URL matches', chromium, async t => {
  const f = await checkout(t, { hydrate: `history.replaceState(null, '', '/other'); history.replaceState(null, '', '/checkout')` });
  await f.script();
  assert.equal((await f.inspect()).refusalCode, 'checkout_changed');
  assert.deepEqual(await f.activity(), { loads: 2, edits: 0, clicks: 0 });
});

test('a pinned child changing its route and back still invalidates the review', chromium, async t => {
  const f = await checkout(t);
  assert.ok((await f.inspect()).supported);
  await f.simulate(`{
    const frame = document.querySelector('#card').contentWindow;
    frame.history.replaceState(null, '', '/other');
    frame.history.replaceState(null, '', '/fields');
  }`);
  assert.equal(f.tab.url, `${f.args.origin}/checkout`);
  assert.equal((await f.inspect('fill')).refusalCode, 'checkout_changed');
  assert.deepEqual(await f.activity(), { loads: 1, edits: 0, clicks: 0 });
});

test('a passive read cannot erase prior scripting or turn a second document into hydration', chromium, async t => {
  const f = await checkout(t, { hydrate: `if (sessionStorage.reload === 'once') { sessionStorage.clear(); location.reload() }` });
  const cdp = (method, params) => f.engine.call('browser_cdp', { tabId: f.args.tabId, method, params });
  await cdp('Runtime.evaluate', { expression: `sessionStorage.reload = 'once'; true` });
  await cdp('Page.getFrameTree');
  assert.equal((await f.profile()).code, 'checkout_changed');
  assert.equal((await f.inspect()).refusalCode, 'checkout_changed');
  assert.deepEqual(await f.activity(), { loads: 3, edits: 0, clicks: 0 });
});
