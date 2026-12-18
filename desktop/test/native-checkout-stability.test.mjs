import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findChromiumExecutable } from '../desktop/browser/chromium.mjs';
import { NativeBrowserEngine } from '../desktop/browser/native-engine.mjs';

const chromium = { skip: !findChromiumExecutable() };

// Synthetic Blocks-style form. Supply explicit order markers to isolate browser
// cleanup and destination binding from the separate unmarked-summary parser.
async function checkout(t, { wallet = false, hydrate = '' } = {}) {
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
    res.end(`<!doctype html><form class="wc-block-checkout" method="post" data-checkout-id="fixture"
      data-one-time="true" data-merchant-name="Fixture" data-currency="USD">
      <fieldset><legend>Contact</legend><input autocomplete="email" type="email"></fieldset>
      <fieldset><legend>Shipping</legend><input autocomplete="section-shipping shipping given-name"></fieldset>
      <label><input type="radio" name="payment" checked>Card</label>
      <iframe id="card" src="${processor}/fields"></iframe><iframe id="help" src="/help"></iframe>
      <div class="wc-block-components-order-summary">
        <div data-line-item data-has-variants="false" data-quantity="1" data-unit-amount="1200"><span class="item-name">Notebook</span> × 1 $12.00</div>
        <div data-testid="subtotal">Subtotal $12.00</div><div class="delivery-summary">Ground</div>
        <div class="shipping-total">Shipping $3.00</div><div id="order-total">Total $15.00</div>
      </div><button type="button">Place order</button></form>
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
