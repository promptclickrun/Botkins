import assert from 'node:assert/strict';
import http from 'node:http';
import { it } from 'node:test';
import { findChromiumExecutable } from '../desktop/browser/chromium.mjs';
import { NativeBrowserEngine } from '../desktop/browser/native-engine.mjs';
import { BrowserRouter } from '../desktop/browser/router.mjs';

const executable = findChromiumExecutable();
const contact = { name: 'Test Buyer', email: 'buyer@example.invalid', phone: '5550100' };
const address = { name: 'Test Recipient', line1: '1 Fixture Way', line2: 'Unit B', city: 'Testville', region: 'IL', postalCode: '00001', country: 'US' };

async function fixture(t, html) {
  const engine = new NativeBrowserEngine({ executable, persist: false, displayMode: 'headless', allowPrivate: true });
  const bridge = new BrowserRouter({ nativeEngine: engine, nativeEnabled: true });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><script>let submits = 0; document.addEventListener('submit', e => { submits++; e.preventDefault() })</script>${html}`);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await engine.close();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { id: tabId } = await engine.call('browser_open', { url: `${origin}/checkout` });
  const fill = (args, options) => bridge.paymentProfileFill('native', { tabId, origin, contact, address, ...args }, options);
  const observe = async expression => {
    const res = await engine.cdp.send('Runtime.evaluate', { expression, returnByValue: true }, { sessionId: engine.tabsById.get(tabId).sessionId });
    assert.ok(!res.exceptionDetails);
    return res.result.value;
  };
  return { engine, fill, observe, tabId };
}

it('fills only empty checkout contact and shipping controls and protects the result', { skip: !executable }, async t => {
  const { engine, fill, observe, tabId } = await fixture(t, `
    <form id="checkout"><fieldset><legend>Contact</legend><input autocomplete="email"><input type="tel" value="existing"></fieldset>
      <fieldset><legend>Shipping address</legend><input autocomplete="shipping name"><input autocomplete="address-line1">
        <input name="city"><select autocomplete="shipping address-level1"><option></option><option value="IL">Illinois</option></select>
        <input autocomplete="shipping postal-code"><input autocomplete="shipping country" readonly></fieldset>
      <fieldset><legend>Billing</legend><input autocomplete="email"><input autocomplete="billing postal-code"></fieldset>
      <fieldset><legend>Payment</legend><input autocomplete="name"><input autocomplete="cc-number"></fieldset>
      <button>Place order</button></form>
    <form><input autocomplete="email"><input type="password"></form><form id="newsletter"><input type="email"></form>`);
  assert.deepEqual(await fill(), { code: 'filled', filled: 6, contactFilled: 1, addressFilled: 5 });
  assert.equal(await observe(`submits === 0 && [...document.querySelectorAll('input,select')].every((e,i) =>
    e.value === (['buyer@example.invalid','existing','Test Recipient','1 Fixture Way','Testville','IL','00001'][i] ?? ''))`), true);
  assert.equal((await fill()).filled, 0);
  await assert.rejects(engine.call('browser_eval', { tabId, expression: '1' }));
  assert.ok(engine.getSecretLock(tabId)?.hasVisibleSecret);
  const snapshot = await engine.call('browser_snapshot', { tabId });
  assert.doesNotMatch(JSON.stringify(snapshot), /buyer@example|Test Recipient|Fixture Way|Testville|00001/);
});

it('keeps owner data off extensions and unavailable native engines', async () => {
  let called = false;
  const target = { paymentProfileFill() { called = true; } };
  const bridge = new BrowserRouter({ extension: target, nativeEngine: target, nativeEnabled: true });
  for (const id of ['builtin', 'extension', undefined]) await assert.rejects(bridge.paymentProfileFill(id, { contact }), /native/);
  for (const options of [{ member: true }, { unattended: true }]) await assert.rejects(bridge.paymentProfileFill('native', { contact }, options), /owner/);
  await assert.rejects(new BrowserRouter({ nativeEngine: target }).paymentProfileFill('native', { contact }), /turned off/);
  assert.equal(called, false);
});

it('fills contact without an address, excluding unrelated forms and reclassified controls', { skip: !executable }, async t => {
  const { fill, observe } = await fixture(t, `
    <form id="checkout"><fieldset><legend>Contact information</legend>
      <input autocomplete="given-name"><input autocomplete="family-name">
      <input type="email" oninput="document.getElementById('phone').autocomplete='billing tel'"><input id="phone" type="tel">
    </fieldset><input autocomplete="shipping address-line1"></form>
    <form><input autocomplete="shipping name"><input type="email"></form>
    <form class="checkout" action="https://other.invalid"><input autocomplete="given-name"></form>
    <form class="checkout"><h2>Sign in</h2><input type="email"></form>`);
  assert.deepEqual(await fill({ address: null }), { code: 'filled', filled: 3, contactFilled: 3, addressFilled: 0 });
  assert.equal(await observe(`submits === 0 && [...document.querySelectorAll('input')].every((e,i) =>
    e.value === (['Test','Buyer','buyer@example.invalid'][i] ?? ''))`), true);
});

it('requires scoped checkout evidence and unambiguous fields', { skip: !executable }, async t => {
  const { fill, observe } = await fixture(t, `<form><input autocomplete="shipping name"></form>
    <form id="checkout"><input autocomplete="email"><input type="email"><input autocomplete="shipping city" hidden>
      <input name="billingPostalCode" autocomplete="shipping postal-code"><input name="cardholderName" autocomplete="shipping name">
      <input name="number" type="tel"><input autocomplete="shipping address-line1" style="opacity:0">
      <fieldset><legend>Payment</legend><input autocomplete="shipping address-line2"></fieldset></form>`);
  assert.equal((await fill()).code, 'no_fields');
  assert.equal(await observe(`submits === 0 && [...document.querySelectorAll('input')].every(el => !el.value)`), true);
});

it('keeps a failed dispatch private and releases the busy guard', { skip: !executable }, async t => {
  const { engine, fill, observe } = await fixture(t, `<form id="checkout"><input autocomplete="email">
    <input autocomplete="shipping tel" aria-label="Security code"></form>`);
  const send = engine.cdp.send.bind(engine.cdp);
  engine.cdp.send = (method, args, options) => {
    if (args?.arguments?.[0]?.value?.contact) throw new Error(JSON.stringify(args));
    return send(method, args, options);
  };
  assert.deepEqual(await fill(), { code: 'checkout_changed', filled: 0, contactFilled: 0, addressFilled: 0 });
  engine.cdp.send = send;
  assert.equal((await fill()).filled, 1);
  assert.equal(await observe(`document.querySelector('[aria-label]').value === ''`), true);
});

it('rejects an origin change, cancellation and scripted pages without echoing private details', { skip: !executable }, async t => {
  const { engine, tabId, fill, observe } = await fixture(t, '<form id="checkout"><input type="email"></form>');
  const refused = { code: 'checkout_changed', filled: 0, contactFilled: 0, addressFilled: 0 };
  assert.deepEqual(await fill({ origin: 'https://other.invalid' }), refused);
  assert.deepEqual(await fill({}, { signal: AbortSignal.abort(new Error(contact.email)) }), { ...refused, code: 'stopped' });
  await engine.call('browser_eval', { tabId, expression: '1' });
  assert.deepEqual(await fill(), refused);
  assert.equal(await observe(`document.querySelector('input').value === ''`), true);
});
