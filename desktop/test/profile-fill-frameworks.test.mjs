import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { findChromiumExecutable } from '../desktop/browser/chromium.mjs';
import { NativeBrowserEngine } from '../desktop/browser/native-engine.mjs';

const chromium = { skip: !findChromiumExecutable() };
const contact = { name: 'Test Buyer', email: 'buyer@example.invalid', phone: '5550100' };
const address = { name: 'Test Recipient', line1: '1 Fixture Way', line2: 'Unit B', city: 'Testville', region: 'IL', postalCode: '00001', country: 'US' };
const modules = new URL('../node_modules/', import.meta.url);

// The page's own React 19 and Vue 3 builds, served from node_modules. No live store.
function reactBundle() {
  const files = { scheduler: 'scheduler/cjs/scheduler.production.js', react: 'react/cjs/react.production.js',
    'react-dom': 'react-dom/cjs/react-dom.production.js', 'react-dom/client': 'react-dom/cjs/react-dom-client.production.js' };
  const defs = Object.entries(files).map(([name, file]) =>
    `${JSON.stringify(name)}: function (module, exports, require) {\n${readFileSync(new URL(file, modules), 'utf8')}\n}`);
  return `(() => { const defs = {${defs.join(',\n')}}; const cache = {};
    const require = name => { if (!cache[name]) { cache[name] = { exports: {} }; defs[name](cache[name], cache[name].exports, require); } return cache[name].exports; };
    window.React = require('react'); window.ReactDOMClient = require('react-dom/client'); })();`;
}

async function checkout(t, html) {
  const scripts = { '/react.js': reactBundle(), '/vue.js': readFileSync(new URL('vue/dist/vue.global.prod.js', modules), 'utf8') };
  const server = createServer((req, res) => {
    if (scripts[req.url]) return res.writeHead(200, { 'content-type': 'text/javascript' }).end(scripts[req.url]);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><script>let submits = 0; document.addEventListener('submit', e => { submits++; e.preventDefault() })</script>${html}`);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const engine = new NativeBrowserEngine({ persist: false, displayMode: 'headless', allowPrivate: true });
  t.after(async () => { await engine.close(); server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { tabId } = await engine.call('browser_open', { url: `${origin}/checkout` });
  // Direct fixture reads, not browser_eval.
  const observe = async expression => {
    const reply = await engine.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true },
      { sessionId: engine.tabsById.get(tabId).sessionId });
    assert.ok(!reply.exceptionDetails, reply.exceptionDetails?.exception?.description);
    return reply.result.value;
  };
  const fill = () => engine.paymentProfileFill({ tabId, origin, contact, address });
  return { engine, tabId, observe, fill };
}

// WooCommerce Blocks checkout markup (Blocks 2026): React-controlled inputs, section-* autocomplete
// tokens, a country select that turns the state text box into a select, and "Use same address for
// billing". Like Blocks' Form, each change spreads the values from the last render.
const wooBlocks = `<div id="root"></div><script src="/react.js"></script><script>
  const h = React.createElement;
  const countries = { CA: 'Canada', US: 'United States (US)' };
  const states = { US: { IL: 'Illinois', NY: 'New York' } };
  const field = (form, values, onChange, key, label, autocomplete, type = 'text') => h('div',
    { key, className: 'wc-block-components-text-input wc-block-components-address-form__' + key },
    h('input', { id: form + '-' + key, name: form + '_' + key, type, value: values[key], 'aria-label': label, autoComplete: autocomplete,
      onChange: e => onChange({ ...values, [key]: e.target.value }) }),
    h('label', { htmlFor: form + '-' + key }, label));
  const select = (form, key, label, autocomplete, value, options, onChange) => h('div', { key, className: 'wc-blocks-components-select' },
    h('label', { htmlFor: form + '-' + key }, label),
    h('select', { id: form + '-' + key, name: form + '_' + key, autoComplete: autocomplete, value, onChange: e => onChange(e.target.value) },
      h('option', { value: '', disabled: true }, 'Select a ' + label.toLowerCase()),
      ...Object.entries(options).map(([code, name]) => h('option', { key: code, value: code }, name))));
  const step = (id, title, ...children) => h('fieldset', { id, className: 'wc-block-components-checkout-step' },
    h('legend', { className: 'screen-reader-text' }, title),
    h('div', { className: 'wc-block-components-checkout-step__heading' }, h('h2', { className: 'wc-block-components-title' }, title)),
    h('div', { className: 'wc-block-components-checkout-step__content' }, ...children));
  function Checkout() {
    const [contact, setContact] = React.useState({ email: '' });
    const [shipping, setShipping] = React.useState({ country: '', first_name: '', last_name: '', address_1: '', city: '', state: '', postcode: '', phone: '' });
    const [same, setSame] = React.useState(true);
    window.checkoutState = { contact, shipping, same };
    const ship = (key, label, ...rest) => field('shipping', shipping, setShipping, key, label, ...rest);
    const ac = token => 'section-shipping shipping ' + token;
    const usStates = states[shipping.country];
    return h('div', { className: 'wp-block-woocommerce-checkout wc-block-checkout' },
      h('form', { 'aria-label': 'Checkout', className: 'wc-block-components-form wc-block-checkout__form' },
        step('contact-fields', 'Contact information', h('div', { id: 'contact', className: 'wc-block-components-address-form' },
          field('contact', contact, setContact, 'email', 'Email address', 'email', 'email'))),
        step('shipping-fields', 'Shipping address',
          h('div', { id: 'shipping', className: 'wc-block-components-address-form' },
            select('shipping', 'country', 'Country/Region', ac('country'), shipping.country, countries,
              country => setShipping({ ...shipping, country, state: '' })),
            ship('first_name', 'First name', ac('given-name')), ship('last_name', 'Last name', ac('family-name')),
            ship('address_1', 'Address', ac('address-line1')), ship('city', 'City', ac('address-level2')),
            usStates ? select('shipping', 'state', 'State', ac('address-level1'), shipping.state, usStates, state => setShipping({ ...shipping, state }))
              : ship('state', 'State/County', ac('address-level1')),
            ship('postcode', 'ZIP Code', ac('postal-code')), ship('phone', 'Phone (optional)', ac('tel'), 'tel')),
          h('div', { className: 'wc-block-checkout__use-address-for-billing' }, h('label', null,
            h('input', { type: 'checkbox', checked: same, onChange: e => setSame(e.target.checked) }), 'Use same address for billing'))),
        step('payment-method', 'Payment options', h('label', null, h('input', { type: 'radio', name: 'payment', defaultChecked: true }), 'Card')),
        h('button', { type: 'button' }, 'Place order')));
  }
  ReactDOMClient.createRoot(document.getElementById('root')).render(h(Checkout));
</script>`;

test('fills a WooCommerce Blocks checkout so React keeps every value', chromium, async t => {
  const f = await checkout(t, wooBlocks);
  assert.equal(await f.observe('document.querySelectorAll("input,select").length'), 11);
  assert.deepEqual(await f.fill(), { code: 'filled', filled: 9, contactFilled: 2, addressFilled: 7 });
  // Let React finish any render the fill scheduled before reading its state.
  const state = await f.observe('new Promise(r => setTimeout(r, 50)).then(() => JSON.stringify(window.checkoutState))');
  assert.deepEqual(JSON.parse(state), {
    contact: { email: contact.email },
    shipping: { country: 'US', first_name: 'Test', last_name: 'Recipient', address_1: '1 Fixture Way', city: 'Testville',
      state: 'IL', postcode: '00001', phone: '5550100' },
    same: true,
  });
  assert.equal(await f.observe(`submits === 0 && document.querySelector('#shipping-state').tagName === 'SELECT' &&
    document.querySelector('#shipping-state').value === 'IL'`), true);
  assert.ok(f.engine.getSecretLock(f.tabId)?.hasVisibleSecret);
  await assert.rejects(f.engine.call('browser_eval', { tabId: f.tabId, expression: '1' }));
  assert.doesNotMatch(JSON.stringify(await f.engine.call('browser_snapshot', { tabId: f.tabId })), /buyer@example|Recipient|Fixture Way|Testville|00001|5550100/);
});

// A Vue checkout from another merchant: a country combobox that keeps only a chosen suggestion,
// and autocomplete values that use the rest of the grammar.
const vueCheckout = `<div id="app"><form id="checkout" aria-label="Checkout">
  <fieldset><legend>Contact</legend><input type="email" aria-label="Email" autocomplete="section-ship shipping work email" v-model="email"></fieldset>
  <fieldset><legend>Shipping address</legend>
    <label for="country">Country/Region</label>
    <input id="country" role="combobox" aria-autocomplete="list" aria-controls="countries" autocomplete="section-ship shipping country"
      v-model="countryText" @input="open = true" @blur="commit">
    <ul id="countries" role="listbox" v-show="open && matches.length">
      <li v-for="c in matches" :key="c.code" role="option" :data-value="c.code" @mousedown.prevent="pick(c)">{{ c.name }}</li></ul>
    <input aria-label="Street" autocomplete="section-ship shipping address-line1 webauthn" v-model="line1">
    <input aria-label="Mobile" type="tel" autocomplete="section-ship shipping mobile tel" v-model="phone">
    <input aria-label="ZIP" autocomplete="section-ship shipping postal-code" v-model="zip">
    <input aria-label="Second ZIP" autocomplete="section-ship billing postal-code" v-model="otherZip">
  </fieldset><button type="button">Place order</button></form></div>
  <script src="/vue.js"></script><script>
  const countries = [{ code: 'CA', name: 'Canada' }, { code: 'GB', name: 'United Kingdom' }, { code: 'US', name: 'United States' }];
  Vue.createApp({
    data: () => ({ email: '', countryText: '', country: '', open: false, line1: '', phone: '', zip: '', otherZip: '' }),
    computed: { matches() { const q = this.countryText.trim().toLowerCase(); return q ? countries.filter(c => c.name.toLowerCase().startsWith(q)) : [] } },
    methods: {
      pick(c) { this.country = c.code; this.countryText = c.name; this.open = false },
      commit() { if (countries.find(c => c.code === this.country)?.name !== this.countryText) { this.country = ''; this.countryText = '' } this.open = false },
    },
    mounted() { window.app = this },
  }).mount('#app');
</script>`;

test('chooses a combobox suggestion and reads section, mode, contact type and webauthn tokens', chromium, async t => {
  const f = await checkout(t, vueCheckout);
  assert.deepEqual(await f.fill(), { code: 'filled', filled: 5, contactFilled: 2, addressFilled: 3 });
  const state = await f.observe(`new Promise(r => setTimeout(r, 50)).then(() =>
    JSON.stringify({ email: app.email, country: app.country, countryText: app.countryText, line1: app.line1, phone: app.phone, zip: app.zip, otherZip: app.otherZip }))`);
  assert.deepEqual(JSON.parse(state), { email: contact.email, country: 'US', countryText: 'United States', line1: '1 Fixture Way',
    phone: '5550100', zip: '00001', otherZip: '' });
  assert.equal(await f.observe('submits === 0 && document.querySelector("#countries").style.display === "none"'), true);
});

test('matches a country select that lists names instead of codes', chromium, async t => {
  const f = await checkout(t, `<form id="checkout"><fieldset><legend>Shipping address</legend>
    <select autocomplete="section-a shipping country"><option value="">Country</option><option>Canada</option><option>United States</option></select>
    <input autocomplete="shipping postal-code"></fieldset><button>Place order</button></form>`);
  assert.deepEqual(await f.fill(), { code: 'filled', filled: 2, contactFilled: 0, addressFilled: 2 });
  assert.equal(await f.observe(`submits === 0 && document.querySelector('select').value === 'United States'`), true);
});
