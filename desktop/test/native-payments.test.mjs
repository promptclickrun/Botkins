import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { NativeBrowserEngine } from "../desktop/browser/native-engine.mjs";
import { BrowserRouter } from "../desktop/browser/router.mjs";
import { NativePayments } from '../desktop/browser/native-payments.mjs';

const executable = findChromiumExecutable();
const card = () => ({ number: "0000000000000000", expMonth: 3, expYear: 2032, cvc: "000" });
const fields = `<input autocomplete="cc-number"><input autocomplete="cc-exp"><input autocomplete="cc-csc">`;
const total = `<h1 data-testid="merchant-name">Fixture Store</h1>
  <div data-line-item data-one-time="true" data-sku="mug-blue">
    <span class="item-name">Mug</span> <span class="item-variant">Blue</span>
    <span class="item-quantity">2</span> at <span class="unit-price">$6.17</span>
  </div>
  <div class="delivery-summary">Standard delivery to Fixture Lane</div>
  <div class="shipping-total">Shipping: Free</div>
  <span id="total" data-testid="order-total" data-currency="USD">Order total: $12.34</span>`;
const pay = `<button type="button" onclick="window.clicks++">Pay</button>`;
const terms = { credentialType: "card", currency: "usd", expectedAmount: 1234 };
const refused = error => Boolean(error.code && !error.message.includes(error.code) && error.message.length > 15);

function reviewed(args, inspected) {
  assert.equal(inspected.supported, true);
  assert.equal(inspected.supportsOrderGuard, true);
  assert.deepEqual(inspected.checkout, {
    checkoutId: "fixture-checkout", origin: args.origin, merchantName: "Fixture Store", amount: 1234, currency: "usd",
    ...(args.credentialType === "link_pay_token" && { merchantAccountId: "acct_fixture" }),
    lineItems: [{ name: "Mug", variant: "Blue", sku: "mug-blue", quantity: 2, unitAmount: 617 }],
    totals: [{ type: "shipping", displayText: "Shipping", amount: 0 }],
    delivery: "Standard delivery to Fixture Lane", expressCheckout: false,
  });
  return { ...args, expectedOrder: inspected.checkout };
}

function worker(res) {
  res.writeHead(200, { 'content-type': 'application/javascript' });
  res.end('self.addEventListener("activate", event => event.waitUntil(clients.claim()))');
}

async function registerWorker(engine, tabId) {
  const { value } = await engine.call('browser_eval', { tabId, expression: `(async () => {
    await caches.open('fixture');
    await navigator.serviceWorker.register('/worker.js');
    return !!(await navigator.serviceWorker.ready).active;
  })()` });
  assert.equal(value, true);
}

async function fixture(t, html, { plain = false, path = '/checkout' } = {}) {
  const engine = new NativeBrowserEngine({ executable, persist: false, displayMode: "headless", allowPrivate: true });
  const server = http.createServer((req, res) => {
    if (req.url === '/worker.js') return worker(res);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(`<!doctype html><title>Fixture</title><script>
      window.clicks = window.inputs = 0;
      document.addEventListener('input', () => window.inputs++);
    </script>${req.url === "/fields" ? fields : plain ? `<body><div id="app-shell">${html}</div></body>` : `<main data-checkout-id="fixture-checkout">${html}</main>`}`);
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await engine.close();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const open = async () => (await engine.call("browser_open", { url: `${origin}${path}` })).id;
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
  for (const requirement of ['required', 'aria-required="true"', '']) it(`checks missing security code before writing: ${requirement || 'optional'}`, async t => {
    const inputs = fields.replace('autocomplete="cc-csc"', `autocomplete="cc-csc" ${requirement}`);
    const { engine, args, observe } = await fixture(t, `<form>${total}${inputs}${pay}</form>`);
    const inspection = await engine.paymentInspect({ ...args, phase: 'review' });
    const request = reviewed(args, inspection);
    const result = await engine.paymentCardFill({ ...request, card: { ...card(), cvc: undefined }, submit: true });
    assert.deepEqual(await observe('[inputs, clicks]'), requirement ? [0, 0] : [2, 1]);
    assert.equal(result.submitted, !requirement);
    assert.deepEqual(inspection.requiredCardFields, requirement ? ['cvc'] : []);
  });
  it('clears legacy interception on the checkout session and rechecks a late script before filling', async t => {
    const { engine, args, observe } = await fixture(t, `<form>${total}${fields}${pay}</form>`);
    const request = reviewed(args, await engine.paymentInspect({ ...args, phase: 'review' }));
    const { tabId } = args;
    const send = engine.cdp.send.bind(engine.cdp);
    const patterns = [];
    // Current Chromium removed this CDP method. Emulate only its acknowledgement.
    engine.cdp.send = async (method, params, options) => {
      if (method !== 'Network.setRequestInterception') return send(method, params, options);
      assert.equal(options.sessionId, engine.tabsById.get(tabId).sessionId);
      patterns.push(params.patterns);
      return {};
    };
    await engine.call('browser_cdp', { tabId, method: 'Network.setRequestInterception', params: { patterns: [{ urlPattern: '*' }] } });
    await engine.call('browser_eval', { tabId, expression: 'window.beforeFill = true' });
    assert.equal((await engine.paymentCardFill({ ...request, card: card() })).filled, true);
    assert.deepEqual(patterns, [[{ urlPattern: '*' }], []]);
    assert.deepEqual(await observe('[!!window.beforeFill, inputs]'), [false, 3]);
  });
  it('does not carry approval through a same-price order change before cleanup', async t => {
    const { engine, args, observe } = await fixture(t, `<form>${total}${fields}${pay}</form>`);
    const request = reviewed(args, await engine.paymentInspect({ ...args, phase: 'review' }));
    await engine.call('browser_eval', { tabId: args.tabId, expression: `document.querySelector('.item-name').textContent = 'Bowl'` });
    await assert.rejects(engine.paymentCardFill({ ...request, card: card() }), { code: 'order_mismatch' });
    assert.equal(await observe('inputs'), 0);
  });
  it('removes a scripted worker and cache before checkout review and fill', async t => {
    const { engine, args, observe } = await fixture(t, `<form>${total}${fields}${pay}</form>`);
    await registerWorker(engine, args.tabId);
    const request = reviewed(args, await engine.paymentInspect({ ...args, phase: 'review' }));
    assert.deepEqual(await observe(`Promise.all([navigator.serviceWorker.getRegistrations().then(r => r.length),
      caches.has('fixture'), !!navigator.serviceWorker.controller, inputs])`), [0, false, false, 0]);
    assert.equal((await engine.paymentCardFill({ ...request, card: card() })).filled, true);
  });
  it('late review: a post-cleanup refusal reports the live replacement tab', async t => {
    const html = `<form>${total}<input autocomplete="postal-code">${pay}</form>`;
    const { engine, args } = await fixture(t, html);
    await engine.call('browser_eval', { tabId: args.tabId, expression:'1' });
    const popup = await engine.cdp.send('Runtime.evaluate', {userGesture:true,awaitPromise:true,
      expression:`new Promise(resolve => { const w = open('/fields'); w.onload = () => resolve(!!w.opener) })`},
      {sessionId: engine.tabsById.get(args.tabId).sessionId});
    assert.equal(popup.result.value,true);
    const review = await engine.paymentInspect({...args,phase:'review'});
    assert.equal(review.refusalCode,'no_card_fields');
    assert.ok(!engine.tabsById.has(args.tabId));
    assert.ok(engine.tabsById.has(review.tabId));
    assert.equal(engine.payments.locked,false);
  });
  it('closes a popup holding the checkout handle and replaces the checkout', async t => {
    const { engine, args } = await fixture(t, `<form>${total}${fields}${pay}</form>`);
    const pipe = engine.cdp;
    await engine.call('browser_eval', { tabId: args.tabId, expression: '1' });
    const { result } = await pipe.send('Runtime.evaluate', { userGesture: true, awaitPromise: true,
      expression: `new Promise(resolve => { const w = open('/fields'); w.onload = () => resolve(w.opener === window) })` },
      { sessionId: engine.tabsById.get(args.tabId).sessionId });
    assert.equal(result.value, true);
    const pages = async () => (await pipe.send('Target.getTargets')).targetInfos.filter(p => p.type === 'page' && p.url.startsWith(args.origin));
    const before = await pages();
    assert.equal(before.length, 2);
    const review = await engine.paymentInspect({ ...args, phase: 'review' });
    const request = reviewed({ ...args, tabId: review.tabId }, review);
    assert.notEqual(review.tabId, args.tabId);
    assert.deepEqual((await pages()).map(p => p.targetId), [engine.tabsById.get(review.tabId).targetId]);
    assert.equal((await engine.paymentCardFill({ ...request, card: card() })).filled, true);
    assert.equal(engine.cdp, pipe);
  });
  it('continues cleanup when a sibling closes during enumeration', async t => {
    const { engine, args, open } = await fixture(t, `<form>${total}${fields}${pay}</form>`);
    const sibling = await open();
    const id = engine.tabsById.get(sibling).targetId;
    await engine.call('browser_eval', { tabId: sibling, expression: '1' });
    const send = engine.cdp.send.bind(engine.cdp);
    engine.cdp.send = async (method, params, options) => {
      if (method === 'Target.closeTarget' && params.targetId === id) {
        const destroyed = new Promise(resolve => {
          const off = engine.cdp.onEvent((event, data) => {
            if (event === 'Target.targetDestroyed' && data.targetId === id) { off(); resolve(); }
          });
        });
        await send(method, params, options);
        await destroyed;
      }
      return send(method, params, options);
    };
    reviewed(args, await engine.paymentInspect({ ...args, phase: 'review' }));
    assert.equal(engine.tabsById.has(sibling), false);
  });
  it('refuses the fill when clearing storage fails', async t => {
    const { engine, args, observe } = await fixture(t, `<form>${total}${fields}${pay}</form>`);
    const request = reviewed(args, await engine.paymentInspect({ ...args, phase: 'review' }));
    await engine.call('browser_eval', { tabId: args.tabId, expression: '1' });
    const send = engine.cdp.send.bind(engine.cdp);
    engine.cdp.send = async (method, ...rest) => {
      if (method === 'Storage.clearDataForOrigin') throw new Error('fixture');
      return send(method, ...rest);
    };
    await assert.rejects(engine.paymentCardFill({ ...request, card: card() }), { code: 'checkout_changed' });
    assert.equal(await observe('inputs'), 0);
  });
  for (const fallback of [false, true]) it(`cleans persistent hooks and fills after ${fallback ? 'tab replacement' : 'reload'}`, async t => {
    const path = '/checkout?cart=fixture#payment';
    const { engine, args } = await fixture(t, `<form>${total}${fields}${pay}</form>`, { path });
    const pipe = engine.cdp;
    const other = [...engine.tabsById.values()].find(tab => tab.id !== args.tabId);
    const read = async (tab, expression) => (await pipe.send('Runtime.evaluate', { expression, returnByValue: true }, { sessionId: tab.sessionId })).result.value;
    await read(other, `document.body.appendChild(document.createElement('textarea')).value = 'unsaved'`);
    const cdp = (method, params) => engine.call('browser_cdp', { tabId: args.tabId, method, params });
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'window.fixtureHook = true' });
    await cdp('Runtime.addBinding', { name: 'fixtureBinding' });
    await assert.rejects(cdp('Fetch.enable', {}), /blocked/);
    const send = pipe.send.bind(pipe);
    const calls = [];
    pipe.send = async (method, params, options) => {
      calls.push(method);
      if (fallback && method === 'Page.removeScriptToEvaluateOnNewDocument') throw new Error('fixture');
      return send(method, params, options);
    };
    const review = await engine.paymentInspect({ ...args, phase: 'review' });
    const tabId = review.tabId ?? args.tabId;
    const tab = engine.tabsById.get(tabId);
    assert.equal(tabId !== args.tabId, fallback);
    assert.equal(engine.tabsById.has(args.tabId), !fallback);
    assert.equal(await read(tab, 'location.href'), args.origin + path);
    assert.equal(await read(tab, `!window.fixtureHook && !window.fixtureBinding`), true);
    if (!fallback) for (const method of ['Page.removeScriptToEvaluateOnNewDocument','Runtime.removeBinding']) {
      assert.ok(calls.includes(method) && calls.indexOf(method) < calls.indexOf('Page.reload'));
    }
    const request = reviewed({ ...args, tabId }, review);
    assert.equal((await engine.paymentCardFill({ ...request, card: card() })).filled, true);
    assert.equal(await read(tab, 'inputs'), 3);
    assert.equal(engine.cdp, pipe);
    assert.equal(await read(other, `document.querySelector('textarea').value`), 'unsaved');
  });
  it('uses the summary on a token checkout and checks any price on the button (#978)', async t => {
    const { engine, args, observe } = await fixture(t, `<main><form method="post">${fields}
      <button>Pay now</button></form>
      <section role="table"><div role="row">Mug 1 $12.34</div>
        <div role="row">Subtotal $12.34</div>
        <div role="row"><div role="rowheader">Total</div><div role="cell">USD
          <span aria-label="$12.34"><span>$12</span><span>.34</span></span></div></div>
      </section></main>`, { plain: true, path: '/checkouts/cn/fixture-token/en-us' });
    const claimedOrder = { merchantName: 'Fixture', lineItems: [{ name: 'Mug', quantity: 1, unitAmount: 1234 }] };
    const review = () => engine.paymentInspect({ ...args, phase: 'review', claimedOrder });
    const button = label => observe(`document.querySelector('button').textContent = ${JSON.stringify(label)}`);
    for (const label of ['Pay now', 'Place order', 'Pay now $12.34']) {
      await button(label);
      const result = await review();
      assert.equal(result.supported, true, JSON.stringify(result));
      assert.equal(result.checkout.amount, 1234);
      assert.equal(result.checkout.merchantName, 'Fixture');
      assert.equal((await engine.paymentInspect({ ...args, phase: 'submit', expectedOrder: result.checkout })).supported, true);
    }
    await button('Pay now $15.00');
    assert.equal((await review()).supported, false);
    await button('Place order');
    await observe(`document.querySelector('section').insertAdjacentHTML('beforeend', '<div>Grand total $15.00</div>')`);
    assert.equal((await review()).supported, false);
    await observe(`document.querySelector('section').lastElementChild.remove(); document.querySelector('[role=rowheader]').parentElement.remove()`);
    assert.equal((await review()).supported, false);
    await button('Pay now $12.34');
    assert.equal((await review()).supported, false);
    assert.equal(await observe('inputs'), 0);
  });
  for (const saved of [false, true]) it(`one-page checkout with a separate PCI origin (${saved ? 'saved' : 'virtual'} card)`, async t => {
    const pci = http.createServer((req, res) => {
      if (req.url === '/worker.js') return worker(res);
      res.setHeader('Content-Type','text/html');
      res.end(`<!doctype html><form>${fields}</form><script>document.addEventListener('input', () => parent.postMessage('field', '*'))</script>`);
    });
    await new Promise(resolve => pci.listen(0, '127.0.0.1', resolve));
    t.after(() => pci.close());
    const processor = `http://127.0.0.1:${pci.address().port}`;
    const { engine, args, observe } = await fixture(t, `<form>${total}
      <label>Contact<input type=email></label><label>Delivery<input autocomplete="shipping street-address"></label>
      <label>Shipping method<select><option>Standard</option></select></label>
      <input autocomplete="billing postal-code">
      <div style="position:absolute;left:-9999px"><input id="autofill_firstName"><input id="autofill_address1">
        <input id="autofill_postalCode" autocomplete="postal-code"></div>
      <input tabindex="-1" style="position:absolute;clip:rect(0,0,0,0)" autocomplete="cc-number">
      <input style="width:0;height:0;border:0;padding:0" autocomplete="cc-exp"><div inert>${fields}</div>
      <iframe src="${processor}/card"></iframe><button type="button">Pay now</button></form>
      <script>window.eventsSeen=0;onmessage=e=>{if(e.origin==='${processor}'&&e.data==='field')eventsSeen++}</script>`);
    engine.payments = new NativePayments(engine, processor);
    const bound = await engine.bindTab(args.tabId, args.origin, { allowLocalHttp: true });
    let sibling;
    if (saved) {
      sibling = (await engine.call('browser_open', { url: `${processor}/card` })).id;
      await registerWorker(engine, sibling);
      await engine.call('browser_eval', { tabId: args.tabId, expression: 'window.beforeReview = true' });
    }
    const review = await engine.paymentInspect({ ...args, phase: 'review', ...(saved && { savedCardReview: true, docToken: bound.docToken }) });
    const request = reviewed(args, review);
    if (saved) {
      assert.equal(review.processor, processor);
      assert.equal(engine.tabsById.has(sibling), false);
      const session = { sessionId: engine.tabsById.get(args.tabId).sessionId };
      const { frameTree } = await engine.cdp.send('Page.getFrameTree', {}, session);
      const { executionContextId } = await engine.cdp.send('Page.createIsolatedWorld', {
        frameId: frameTree.childFrames[0].frame.id,
      }, session);
      const { result } = await engine.cdp.send('Runtime.evaluate', {
        contextId: executionContextId, awaitPromise: true, returnByValue: true,
        expression: `Promise.all([location.origin, navigator.serviceWorker.getRegistrations().then(r => r.length), caches.has('fixture')])`,
      }, session);
      assert.deepEqual(result.value, [processor, 0, false]);
      assert.ok(review.docToken && review.docToken !== bound.docToken);
      assert.equal(await observe('!!window.beforeReview'), false);
      Object.assign(request, { processor, savedCardReview: review.savedCardReview, docToken: review.docToken });
      await assert.rejects(engine.paymentCardFill({ ...request, docToken: bound.docToken, card: card() }), refused);
      await assert.rejects(engine.paymentCardFill({ ...request, processor: args.origin, card: card() }), refused);
    }
    const result = await engine.paymentCardFill({ ...request, submit: false, card: card() });
    assert.equal(result.filled, true);
    assert.deepEqual(result.filledFields.sort(), ['cvc','expiry','number']);
    assert.deepEqual(await observe('[eventsSeen,inputs,clicks]'), [3,0,0]);
  });
  it('excludes autofill mirrors but rejects a second active card field', async t => {
    const { engine, args, observe } = await fixture(t, `<form>${total}${fields}
      <input type="hidden" autocomplete="cc-number"><div aria-hidden="TRUE"><input id="autofill_cvv" autocomplete="cc-csc"></div>
      <input autocomplete="shipping postal-code"><input autocomplete="billing postal-code">${pay}</form>`);
    const review = () => engine.paymentInspect({ ...args, phase: 'review' });
    reviewed(args, await review());
    await observe(`document.querySelector('[aria-hidden]').removeAttribute('aria-hidden')`);
    assert.equal((await review()).refusalCode, 'duplicate_fields');
    assert.equal(await observe('inputs'), 0);
  });
  it("pins mirrored submitters and fills only the open card sheet", async t => {
    const place = '<button type="submit">Place order</button>';
    const { engine, args, observe } = await fixture(t, `<form method="post" onsubmit="event.preventDefault(); clicks++">
      ${place}${total}<input id="cvv"><dialog open><input id="number"><input id="expirationDate"><input id="cvv"></dialog>${place}</form>`);
    const review = { ...args, phase: "review" };
    const pinned = reviewed(args, await engine.paymentInspect(review));
    const submit = () => engine.paymentCardFill({ ...pinned, card: card(), submit: true });
    await observe(`document.querySelector('button:last-child').setAttribute('formaction','/different')`);
    assert.equal((await engine.paymentInspect(review)).refusalCode, 'multiple_submit_buttons');
    await observe(`document.querySelector('button:last-child').removeAttribute('formaction')`);
    assert.equal((await submit()).submitted, true);
    assert.deepEqual(await observe(`[inputs,clicks,document.querySelector('form > input').value === '',[...document.querySelectorAll('dialog input')].every(el=>!!el.value)]`), [3,1,true,true]);
  });

  it("distinguishes saved-card only, ambiguous fields and unrelated submitters", async t => {
    const { engine, args, observe } = await fixture(t, `${total}<input id="cvv">${pay}`);
    const reason = async () => (await engine.paymentInspect({ ...args, phase: 'review' })).refusalCode;
    assert.equal(await reason(), 'saved_card_only');
    await observe(`document.querySelector('#cvv').hidden = true`);
    assert.equal(await reason(), 'no_card_fields');
    await observe(`document.querySelector('#cvv').hidden = false`);
    await observe(`document.querySelector('main').insertAdjacentHTML('beforeend','${fields}')`);
    assert.equal(await reason(), 'duplicate_fields');
    await observe(`document.querySelector('#cvv').remove(); document.querySelector('main').insertAdjacentHTML('beforeend','${pay}')`);
    assert.equal(await reason(), 'multiple_submit_buttons');
    assert.deepEqual(await observe('[inputs,clicks]'), [0,0]);
  });
  it('distinguishes split payment from mirrored default order buttons', async t => {
    const place = '<button>Place order</button>';
    const { engine, args, observe } = await fixture(t, `
      <button role="button" aria-label="Pay with two cards">Pay with two cards</button>
      ${place}${total}<input id="cvv">
      <div role="dialog" aria-label="Add card"><input id="number"><input id="expirationDate"><input id="cvv"></div>${place}
      <script>window.actions = []; document.addEventListener('click', e => actions.push(e.target.innerText))</script>`, { plain: true });
    const review = () => engine.paymentInspect({ ...args, phase: 'review' });
    const inspected = await review();
    assert.equal(inspected.supported, true, inspected.refusalCode);
    for (const caption of ['Pay later', 'PayPal', 'Pay now', 'Pay $12.34']) {
      await observe(`document.querySelector('button').textContent = '${caption}'`);
      const next = await review();
      if (caption === 'Pay later' || caption === 'PayPal') assert.equal(next.supported, true);
      else assert.equal(next.refusalCode, 'multiple_submit_buttons');
    }
    await observe(`document.querySelector('button').textContent = 'Pay with two cards'`);
    for (const [attr, value] of [['type','button'],['type','reset'],['formmethod','post'],['formenctype','text/plain']]) {
      await observe(`document.querySelectorAll('button')[2].setAttribute('${attr}','${value}')`);
      assert.equal((await review()).refusalCode, 'multiple_submit_buttons');
      await observe(`document.querySelectorAll('button')[2].removeAttribute('${attr}')`);
    }
    const result = await engine.paymentCardFill({ ...args, expectedOrder: inspected.checkout, card: card(), submit: true });
    assert.equal(result.submitted, true);
    assert.deepEqual(await observe(`[inputs, actions, document.querySelector('#app-shell > input').value === '',
      [...document.querySelectorAll('[role=dialog] input')].every(el => !!el.value)]`), [3, ['Place order'], true, true]);
  });

  it("recognizes a bare number with generic autocomplete only inside a complete card sheet", async t => {
    const place = '<button type="submit">Place order</button>';
    const { engine, args, observe } = await fixture(t, `${place}${total}<input id="cvv">${place}
      <div role="dialog">
        <input id="number" name="number" type="text" autocomplete="on">
        <input id="expirationDate" name="expirationDate" autocomplete="on">
        <input id="cvv" name="cvv" type="tel" autocomplete="on">
      </div><script>document.addEventListener('click', () => clicks++)</script>`, { plain: true });
    const inspect = () => engine.paymentInspect({ ...args, phase: 'review' });
    const setHint = hint => observe(`document.querySelector('#number').autocomplete = '${hint}'`);
    const inspected = await inspect();
    assert.equal(inspected.supported, true, inspected.refusalCode);
    await setHint('tel');
    assert.equal((await inspect()).refusalCode, 'no_card_fields');
    for (const hint of ['', 'off']) {
      await setHint(hint);
      assert.equal((await inspect()).supported, true, `autocomplete="${hint}"`);
    }
    await setHint('on');
    const result = await engine.paymentCardFill({ ...args, expectedOrder: inspected.checkout, card: card(), submit: false });
    assert.equal(result.submitted, false);
    assert.deepEqual(await observe(`[inputs, clicks, document.querySelector('#app-shell > input').value === '',
      [...document.querySelectorAll('[role=dialog] input')].every(el => !!el.value)]`), [3, 0, true, true]);
  });

  it("fills a formless card sheet and clicks only the pinned submitter", async t => {
    const place = '<button type="submit">Place order</button>';
    const { engine, args, observe } = await fixture(t, `${place}${total}<input id="cvv">${place}
      <div role="dialog" hidden><input id="number"><input id="expirationDate"><input id="cvv"></div>
      <script>document.querySelectorAll('button').forEach((b,i) => b.addEventListener('click', () => clicks += i + 1))</script>`, { plain: true });
    const review = { ...args, phase: 'review' };
    assert.equal((await engine.paymentInspect(review)).refusalCode, 'saved_card_only');
    await observe(`document.querySelector('[role=dialog]').hidden = false`);
    const inspected = await engine.paymentInspect(review);
    assert.equal(inspected.supported, true);
    assert.match(inspected.checkout.checkoutId, /^dom_[a-p]{64}$/);
    const pinned = { ...args, expectedOrder: inspected.checkout };
    assert.deepEqual(await engine.paymentInspect({ ...pinned, phase: 'submit' }), inspected);
    const fill = () => engine.paymentCardFill({ ...pinned, card: card(), submit: true });
    for (const attr of ['value','name','formaction','formtarget']) {
      await observe(`document.querySelectorAll('button')[1].setAttribute('${attr}','different')`);
      await assert.rejects(fill(), refused);
      await observe(`document.querySelectorAll('button')[1].removeAttribute('${attr}')`);
    }
    assert.deepEqual(await observe('[document.forms.length, inputs, clicks]'), [0,0,0]);
    assert.equal((await fill()).submitted, true);
    assert.deepEqual(await observe(`[inputs, clicks, document.querySelector('#app-shell > input').value === '', [...document.querySelectorAll('[role=dialog] input')].every(el=>!!el.value)]`), [3,1,true,true]);
    const receipt = () => engine.paymentInspect({ ...args, phase: 'receipt', checkoutId: inspected.checkout.checkoutId });
    await observe(`document.querySelectorAll('button').forEach(b => b.remove()); document.querySelector('#app-shell').insertAdjacentHTML('beforeend','<h2 data-order-id="ord_fixture">Order confirmed</h2>'); document.querySelector('.item-name').textContent = 'Wrong item'`);
    assert.equal((await receipt()).supported, false);
    await observe(`document.querySelector('.item-name').textContent = 'Mug'`);
    assert.equal((await receipt()).receipt?.orderId, 'ord_fixture');
  });

  it("refuses disconnected checkout evidence and rechecks the pinned container", async t => {
    const place = '<button type="submit">Place order</button>';
    const { engine, args, observe } = await fixture(t, `<section>${place}${fields}${total}${place}</section>`, { plain: true });
    const review = () => engine.paymentInspect({ ...args, phase: 'review' });
    const inspected = await review();
    assert.equal(inspected.supported, true);
    await observe(`const root = document.querySelector('section'); const shell = root.parentElement; shell.append(document.querySelector('#total'))`);
    const attempt = () => engine.paymentCardFill({ ...args, expectedOrder: inspected.checkout, card: card(), submit: true });
    const blocked = await attempt();
    assert.equal(blocked.submitRefused, 'order_mismatch');
    assert.equal(blocked.filled, false);
    assert.equal(blocked.submitted, false);
    assert.equal((await review()).supported, false);
    await observe(`root.append(document.querySelector('#total')); shell.append(...document.querySelectorAll('input'))`);
    assert.equal((await review()).supported, false);
    await observe(`root.append(...document.querySelectorAll('input')); document.body.append(document.querySelector('button'))`);
    assert.equal((await review()).supported, false);
    await observe(`root.prepend(document.body.lastElementChild); const replacement = document.createElement('div'); replacement.append(...root.childNodes); root.replaceWith(replacement)`);
    await assert.rejects(attempt(), refused);
    assert.deepEqual(await observe('[inputs, clicks]'), [0,0]);
  });

  it("keeps hosted fields inside nested sheet wrappers and ignores unrelated dialogs", async t => {
    const { engine, args } = await fixture(t, `<form>${total}<input id="cvv"><dialog open>Help</dialog>
      <div aria-modal="true"><div role="dialog"><iframe src="/fields"></iframe></div></div>${pay}</form>`);
    reviewed(args, await engine.paymentInspect({ ...args, phase: "review" }));
  });

  it("fills the inspected frame and locks the entire browser against any later submit", async t => {
    const { engine, args, open, observe } = await fixture(t, `<form>${total}<iframe src="/fields"></iframe>${pay}</form>`);
    const other = await open();
    await engine.call("browser_tabs");
    const pending = engine.paymentInspect({ ...args, phase: "review" });
    await assert.rejects(engine.call("browser_snapshot", { tabId: other }), /payment-locked/);
    const inspected = await pending;
    assert.equal(inspected.supported, true);
    assert.equal(inspected.method, "virtual_card");
    assert.equal(inspected.pageTotal, 1234);
    const pinned = reviewed(args, inspected);
    assert.deepEqual(await engine.paymentInspect({ ...pinned, phase: "fill" }), inspected);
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
    await assert.rejects(engine.paymentInspect({ ...args, phase: "review" }), refused);
    const submit = overrides => engine.paymentCardFill({ ...pinned, card: card(), submit: true, ...overrides });
    await assert.rejects(submit({ expectedAmount: 1235 }), refused);
    await assert.rejects(submit({ tabId: other }), refused);
    await assert.rejects(submit(), refused);
    assert.deepEqual(await observe("[clicks, frames[0].inputs]"), [0, 3]);
  });

  it("fills and submits the reviewed frame once without allowing replay", async t => {
    const { engine, args, observe } = await fixture(t, `<form>${total}<iframe src="/fields"></iframe>${pay}</form>`);
    const inspected = await engine.paymentInspect({ ...args, phase: "review" });
    const pinned = reviewed(args, inspected);
    assert.deepEqual(await engine.paymentInspect({ ...pinned, phase: "submit" }), inspected);
    const submit = () => engine.paymentCardFill({ ...pinned, card: card(), submit: true });
    assert.equal((await submit()).submitted, true);
    await assert.rejects(submit(), refused);
    await assert.rejects(engine.call("browser_snapshot", args), /payment-locked/);
    assert.deepEqual(await observe("[clicks, frames[0].inputs]"), [1, 3]);
  });

  it("binds Link to the inspected account and clears the synthetic token", async t => {
    const { engine, args, observe, open } = await fixture(t, `<form data-stripe-merchant-account="acct_fixture">
      ${total}<input type="hidden" name="link_pay_token">${pay}</form>`);
    const sibling = await open();
    await engine.call('browser_cdp', { tabId: sibling, method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: 'window.fixtureHook = true' } });
    await observe('window.beforeReview = true');
    const link = { ...args, credentialType: "link_pay_token" };
    const inspected = await engine.paymentInspect({ ...link, phase: "review" });
    assert.equal(await observe('!!window.beforeReview'), false);
    assert.equal(engine.tabsById.has(sibling), false);
    assert.equal(inspected.method, "stripe_dom");
    assert.equal(inspected.merchantAccountId, "acct_fixture");
    const payload = { ...reviewed(link, inspected), token: "fixture-only", merchantAccountId: "acct_other" };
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
    const inspected = await engine.paymentInspect({ ...link, phase: "review" });
    assert.equal(inspected.method, "webmcp");
    const pinned = reviewed(link, inspected);
    const fill = submit => engine.paymentLptFill({ ...pinned, submit, token: "fixture-only",
      merchantAccountId: inspected.merchantAccountId });
    assert.deepEqual(await fill(false), { method: "webmcp", filled: true, submitted: false,
      pageTotal: 1234, secretTabProtected: true });
    await assert.rejects(fill(true), refused);
    assert.deepEqual(await observe("[inputs, clicks]"), [1, 0]);
  });

  it("uses only the current document's two Link tool objects and decodes Chromium replies", async t => {
    const { engine, args, observe } = await fixture(t, `${total}${pay}<script>
      const get = { name: 'get_link_pay_token_merchant', origin, source: window };
      const set = { name: 'set_link_pay_token', origin, source: window };
      window.unexpected = 0;
      Object.defineProperty(navigator, 'modelContext', { get() { unexpected++; } });
      Object.defineProperty(document, 'modelContext', { value: {
        async getTools() {
          return [{ ...set, source: null }, { ...get, origin: 'https://other.test' },
            { name: 'other', origin, window }, get, set];
        },
        async executeTool(tool, args) {
          if (tool === get && !Object.keys(args).length) {
            return JSON.stringify({ content: [{ type: 'text', text: 'acct_fixture' }] });
          }
          if (tool === set && Object.keys(args).length === 1 && args.link_pay_token === 'fixture-only') {
            inputs++;
            return JSON.stringify({ isError: false, text: args.link_pay_token });
          }
          unexpected++;
          throw new Error('Unexpected tool');
        }
      } });
    </script>`);
    const link = { ...args, credentialType: "link_pay_token" };
    const inspected = await engine.paymentInspect({ ...link, phase: "review" });
    assert.equal(inspected.method, "webmcp");
    const pinned = reviewed(link, inspected);
    const fill = () => engine.paymentLptFill({ ...pinned, token: "fixture-only", merchantAccountId: "acct_fixture" });
    await observe(`set.source = null`);
    await assert.rejects(fill(), refused);
    assert.deepEqual(await observe("[inputs, clicks]"), [0, 0]);
    await observe(`set.source = window; unexpected = 0`);
    assert.deepEqual(await fill(), { method: "webmcp", filled: true, submitted: false,
      pageTotal: 1234, secretTabProtected: true });
    assert.deepEqual(await observe("[inputs, clicks, unexpected]"), [1, 0, 0]);
  });

  it("rejects stale listings, wrong origins, restricted callers and replaced frame documents", async t => {
    const { engine, args, observe, open } = await fixture(t, `${total}<iframe src="/fields"></iframe>${pay}`);
    const review = { ...args, phase: "review" };
    const router = new BrowserRouter({ nativeEngine: engine, nativeEnabled: true });
    for (const options of [{ member: true }, { unattended: true }]) {
      assert.ok(!router.tools(options).some(tool => tool.name === 'browser_restart'));
      await assert.rejects(router.restartNative(options, async () => true));
      await assert.rejects(engine.paymentInspect(review, options), refused);
    }
    await assert.rejects(engine.paymentInspect({ ...review, origin: "http://127.0.0.1:1" }), refused);
    const listed = reviewed(args, await engine.paymentInspect(review));
    await engine.call("browser_tabs");
    await engine.call("browser_navigate", { tabId: args.tabId, action: "reload" });
    await assert.rejects(engine.paymentCardFill({ ...listed, card: card() }), refused);
    await engine.call("browser_tabs");
    assert.equal((await engine.paymentInspect(review)).supported, true);
    await observe(`document.querySelector('iframe').hidden = true`);
    assert.equal((await engine.paymentInspect(review)).supported, false);
    await observe(`document.querySelector('iframe').hidden = false`);
    const pinned = reviewed(args, await engine.paymentInspect(review));
    await observe(`new Promise(done => {
      const frame = document.querySelector('iframe');
      frame.onload = () => done(true);
      frame.src = '/fields';
    })`);
    await assert.rejects(engine.paymentCardFill({ ...pinned, card: card() }), refused);
    assert.equal(await observe("frames[0].inputs"), 0);
    await engine.call("browser_eval", { tabId: args.tabId, expression: "1" });
    assert.equal((await engine.paymentInspect(review)).supported, true);
    assert.ok(router.tools().some(tool => tool.name === 'browser_restart'));
    const pipe = engine.cdp;
    const tab = engine.tabsById.get(args.tabId);
    assert.equal(await engine.hasPendingEdits(tab), true); // embedded editor, unknown state
    await assert.rejects(router.restartNative({}, async () => false));
    assert.equal(engine.cdp, pipe);
    await router.restartNative({}, async () => true);
    assert.notEqual(engine.cdp, pipe);
    assert.equal((await engine.paymentInspect({ ...review, tabId: await open() })).supported, true);
  });

  it("requires review and rejects changed merchants or items at the same price before writing", async t => {
    const { engine, args, observe } = await fixture(t, `<form>${total}${fields}${pay}</form>`);
    for (const phase of [undefined, "fill", "submit"]) {
      assert.equal((await engine.paymentInspect({ ...args, phase })).supported, false);
    }
    const pinned = reviewed(args, await engine.paymentInspect({ ...args, phase: "review" }));
    await assert.rejects(engine.paymentCardFill({ ...args, card: card() }), refused);
    for (const selector of ["h1", ".item-variant"]) {
      await observe(`document.querySelector('${selector}').textContent += ' changed'`);
      assert.equal((await engine.paymentInspect({ ...pinned, phase: "submit" })).supported, false);
      const request = { ...pinned, card: card(), submit: true };
      assert.equal((await engine.paymentCardFill(request)).submitRefused, "order_mismatch");
      assert.deepEqual(request.card, {});
      await observe(`document.querySelector('${selector}').textContent = document.querySelector('${selector}').textContent.replace(' changed', '')`);
    }
    assert.deepEqual(await observe("[inputs, clicks]"), [0, 0]);
  });

  it("checks processor totals independently of the merchant order before writing", async t => {
    const { engine, args, observe } = await fixture(t, `${total}<iframe src="/fields"></iframe>${pay}`);
    await observe(`frames[0].document.body.insertAdjacentHTML('beforeend', '<span id="total">Order total: $12.34</span>')`);
    const pinned = reviewed(args, await engine.paymentInspect({ ...args, phase: "review" }));
    const fill = () => engine.paymentCardFill({ ...pinned, card: card(), submit: true });
    await observe(`frames[0].document.querySelector('#total').textContent = '$12.35'`);
    const mismatch = await fill();
    assert.equal(mismatch.submitRefused, "amount_mismatch");
    assert.equal(mismatch.pageTotal, 1235);
    assert.equal(mismatch.secretTabProtected, false);
    await observe(`frames[0].document.body.insertAdjacentHTML('beforeend', '<span id="order-total">$12.34</span>')`);
    assert.equal((await fill()).submitRefused, "total_unreadable");
    assert.deepEqual(await observe("[frames[0].inputs, clicks]"), [0, 0]);
  });

  it("checks amount, currency, conflicting totals and form destination before any write", async t => {
    const { engine, args, observe } = await fixture(t, `<form>${total}${fields}${pay}</form>`);
    const review = { ...args, phase: "review" };
    const pinned = reviewed(args, await engine.paymentInspect(review));
    const fill = overrides => engine.paymentCardFill({ ...pinned, card: card(), submit: true, ...overrides });
    for (const expectedAmount of [0, 1.5, 50001]) await assert.rejects(fill({ expectedAmount }), refused);
    assert.equal((await fill({ currency: "eur" })).submitRefused, "order_mismatch");
    await observe(`document.querySelector('#total').textContent = '$12.35'`);
    const mismatch = await fill();
    assert.equal(mismatch.submitRefused, "order_mismatch");
    assert.equal(mismatch.pageTotal, null);
    assert.equal(mismatch.secretTabProtected, false);
    await observe(`document.querySelector('#total').textContent = '$12.34'; document.querySelector('button').textContent = 'Pay $12.35'`);
    assert.equal((await fill()).submitRefused, "order_mismatch");
    await observe(`document.querySelector('button').textContent = 'Pay'; document.forms[0].action = 'http://127.0.0.1:1/'`);
    assert.equal((await engine.paymentInspect(review)).supported, false);
    await assert.rejects(fill(), refused);
    assert.deepEqual(await observe("[inputs, clicks]"), [0, 0]);
  });

  describe("marker-free checkout (no checkout, item, total or currency markers)", () => {
    // Shape seen on a large US retailer's single-page checkout: two formless default-submit
    // "Place order" buttons, a split-payment option captioned "Pay with ...", a saved-card
    // CVV outside an Add card sheet, and totals that exist only as visible text.
    const shape = `<header><a href="/">Fixture</a></header>
      <section><div>Fixture Cable</div><div>$23.98</div><div>Qty: 2</div>
        <div><span>Subtotal</span><span>$23.98</span></div><div><span>Estimated tax</span><span>$2.33</span></div>
        <div class="sum">Total: $26.31</div><div><span>Total</span><span class="amt">$26.31</span></div></section>
      <button data-track="a" class="go" aria-busy="false">Place order</button>
      <button type="button" role="button" aria-label="Pay with two cards">Pay with two cards</button>
      <label>Saved card CVV <input id="cvv"></label>
      <div role="dialog"><input id="number"><input id="expirationDate"><input id="cvv"></div>
      <button data-track="a" class="go" aria-busy="false">Place order</button>
      <script>document.querySelectorAll('button').forEach((b,i) => b.addEventListener('click', () => clicks += i + 1))</script>`;
    const claimedOrder = { merchantName: "Fixture", currency: "usd",
      lineItems: [{ name: "Fixture Cable", quantity: 2, unitAmount: 1199 }],
      totals: [{ type: "tax", displayText: "Estimated tax", amount: 233 }] };
    const setup = async t => {
      const f = await fixture(t, shape, { plain: true });
      f.args.expectedAmount = 2631;
      f.review = (extra = {}) => f.engine.paymentInspect({ ...f.args, phase: "review", claimedOrder, ...extra });
      return f;
    };

    it("fills the Add card sheet, clicks one Place order and confirms the receipt", async t => {
      const { engine, args, observe, review } = await setup(t);
      const inspected = await review();
      assert.equal(inspected.supported, true, inspected.refusalCode);
      assert.match(inspected.checkout.checkoutId, /^dom_[a-p]{64}$/);
      assert.deepEqual({ ...inspected.checkout, checkoutId: undefined }, { checkoutId: undefined, origin: args.origin,
        merchantName: "Fixture", amount: 2631, currency: "usd", expressCheckout: false,
        lineItems: [{ name: "Fixture Cable", variant: null, quantity: 2, unitAmount: 1199 }],
        totals: [{ type: "tax", displayText: "Estimated tax", amount: 233 }], delivery: "Shown on the merchant checkout page" });
      const pinned = { ...args, expectedOrder: inspected.checkout };
      assert.deepEqual(await engine.paymentInspect({ ...pinned, phase: "submit" }), inspected);
      const result = await engine.paymentCardFill({ ...pinned, card: card(), submit: true });
      assert.equal(result.submitted, true);
      assert.deepEqual(result.filledFields.toSorted(), ["cvc", "expiry", "number"]);
      assert.deepEqual(await observe(`[inputs, clicks, document.querySelector('label > #cvv').value === '',
        [...document.querySelectorAll('[role=dialog] input')].every(el => !!el.value)]`), [3, 1, true, true]);
      const receipt = () => engine.paymentInspect({ ...args, phase: "receipt", checkoutId: inspected.checkout.checkoutId });
      await observe(`document.querySelectorAll('button,[role=dialog]').forEach(b => b.remove());
        document.querySelector('#app-shell').insertAdjacentHTML('afterbegin', '<h1>Thank you for your order</h1><p id="no">Order placed</p>')`);
      assert.equal((await receipt()).supported, false, "a heading without an order number is not a receipt");
      await observe(`document.querySelector('#no').textContent = 'Order number: BBY01-806512'`);
      assert.equal((await receipt()).receipt?.orderId, "BBY01-806512");
    });

    it("refuses before any write when the page changes after review", async t => {
      const { engine, args, observe, review } = await setup(t);
      const pinned = { ...args, expectedOrder: (await review()).checkout };
      await observe(`document.querySelector('section').insertAdjacentHTML('beforeend', '<div>Gift card applied</div>')`);
      assert.equal((await engine.paymentCardFill({ ...pinned, card: card(), submit: true })).submitRefused, "order_mismatch");
      assert.deepEqual(await observe("[inputs, clicks]"), [0, 0]);
    });

    it("refuses a total that differs from the approved amount", async t => {
      const { review } = await setup(t);
      assert.equal((await review({ expectedAmount: 2632 })).refusalCode, "order_mismatch");
    });

    it("refuses two different total amounts", async t => {
      const { observe, review } = await setup(t);
      await observe(`document.querySelector('.amt').textContent = '$26.32'`);
      assert.equal((await review()).refusalCode, "order_mismatch");
      await observe(`document.querySelector('.amt').textContent = '$26.31'; document.querySelector('.sum').textContent = 'Total: $26.30'`);
      assert.equal((await review()).refusalCode, "order_mismatch");
    });

    it("refuses stated items that do not add up to the page total or are not on the page", async t => {
      const { review } = await setup(t);
      assert.equal((await review({ claimedOrder: { ...claimedOrder, totals: [] } })).refusalCode, "order_mismatch");
      assert.equal((await review({ claimedOrder: { ...claimedOrder,
        lineItems: [{ name: "Other Cable", quantity: 2, unitAmount: 1199 }] } })).refusalCode, "order_mismatch");
      assert.equal((await review({ claimedOrder: undefined })).refusalCode, "order_mismatch");
    });

    it("refuses a subscription in the checkout scope", async t => {
      const { observe, review } = await setup(t);
      await observe(`document.querySelector('section').insertAdjacentHTML('beforeend', '<p>Renews monthly until canceled</p>')`);
      assert.equal((await review()).refusalCode, "order_mismatch");
    });

    it("refuses a different currency shown next to an amount", async t => {
      const { observe, review } = await setup(t);
      await observe(`document.querySelector('section').insertAdjacentHTML('beforeend', '<p>Approx. CA$35.90</p>')`);
      assert.equal((await review()).refusalCode, "order_mismatch");
    });

    it("refuses differently-captioned or non-mirrored submitters", async t => {
      const { observe, review } = await setup(t);
      await observe(`document.querySelectorAll('button')[2].textContent = 'Pay now'`);
      assert.equal((await review()).refusalCode, "multiple_submit_buttons");
      await observe(`document.querySelectorAll('button')[2].textContent = 'Place order'; document.querySelectorAll('button')[2].type = 'button'`);
      assert.equal((await review()).refusalCode, "multiple_submit_buttons");
      assert.deepEqual(await observe("[inputs, clicks]"), [0, 0]);
    });
  });

  it("keeps a partial fill locked if the total changes during input", async t => {
    const { engine, args, observe } = await fixture(t, `<form oninput="document.querySelector('#total').textContent = '$99.99'">
      ${total}${fields}${pay}</form>`);
    const pinned = reviewed(args, await engine.paymentInspect({ ...args, phase: "review" }));
    const result = await engine.paymentCardFill({ ...pinned, card: card(), submit: true });
    assert.equal(result.submitRefused, "order_mismatch");
    assert.equal(result.pageTotal, null);
    assert.equal(result.secretTabProtected, true);
    assert.equal(result.submitted, false);
    assert.deepEqual(await observe("[inputs, clicks]"), [1, 0]);
    await assert.rejects(engine.call("browser_snapshot", args), /payment-locked/);
  });
});
