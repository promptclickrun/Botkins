import { isApprovedSubmitOrigin } from './policy.mjs';

// Runs in the secure-fill world. Only counts leave the document.
async function fillDocument({ origin, href, docToken, contact, address }) {
  const live = () => window === top && location.href === href && globalThis.origin === origin &&
    globalThis.__botkinsDocToken === docToken && document.readyState === 'complete' && !document.prerendering;
  const words = text => text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const hints = el => words(['id', 'name', 'class', 'aria-label', 'data-testid', 'data-fieldtype', 'data-elements-stable-field-name']
    .map(k => el.getAttribute(k)).join(' '));
  const blocked = /\b(?:bill(?:ing)?\w*|payment\w*|pay|card\w*|cc|cvc|cvv|csc|pan|expiry|security code|verification code|iban|bank|password|user ?name|log ?in|sign ?(?:in|up)|register|auth|otp|newsletter|subscribe|marketing|search|coupon|promo|gift|recipient email)\b/;
  const shipping = /\b(?:shipping|ship to|delivery)\b/;
  const checkoutRoot = '[data-checkout-id],#checkout,.checkout,[data-testid="checkout"]';
  const heading = ':scope > :is(legend,h1,h2,h3,h4,[role=heading])';
  function checkoutScope(root) {
    if (root.matches(checkoutRoot) || /\bcheckout\b/.test(hints(root))) return true;
    if ([...root.querySelectorAll('button,input[type=submit]')].some(b =>
      /^(place order|complete order|checkout|pay now|continue to (shipping|payment))$/.test(words(b.innerText || b.value || '')))) return true;
    const checkoutPage = root.closest(checkoutRoot) || /\bcheckouts?\b/.test(words(location.pathname));
    return checkoutPage && (shipping.test(hints(root)) || root.querySelector('[autocomplete~="shipping" i]:is([autocomplete*="address-" i],[autocomplete*="postal-code" i])'));
  }
  // Autofill field names from the HTML standard. Valid names missing from `profileFields` are never filled.
  const autofillNames = new Set(('name honorific-prefix given-name additional-name family-name honorific-suffix nickname username ' +
    'new-password current-password one-time-code organization-title organization street-address address-line1 address-line2 ' +
    'address-line3 address-level4 address-level3 address-level2 address-level1 country country-name postal-code cc-name ' +
    'cc-given-name cc-additional-name cc-family-name cc-number cc-exp cc-exp-month cc-exp-year cc-csc cc-type ' +
    'transaction-currency transaction-amount language bday bday-day bday-month bday-year sex url photo tel tel-country-code ' +
    'tel-national tel-area-code tel-local tel-local-prefix tel-local-suffix tel-extension email impp').split(' '));
  const profileFields = new Map([
    ['name', 'name'], ['given-name', 'first'], ['family-name', 'last'], ['email', 'email'], ['tel', 'phone'],
    ['street-address', 'line1'], ['address-line1', 'line1'], ['address-line2', 'line2'], ['address-level2', 'city'],
    ['address-level1', 'region'], ['postal-code', 'postalCode'], ['country', 'country'], ['country-name', 'country'],
  ]);
  // [section-*] [shipping|billing] [home|work|mobile|fax|pager, contact fields only] field [webauthn], or on/off.
  // Browsers ignore a value that breaks this grammar, so it reads as no autocomplete at all.
  function parseAutocomplete(value) {
    const tokens = (value || '').toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean);
    if (!tokens.length || (tokens.length === 1 && (tokens[0] === 'on' || tokens[0] === 'off'))) return null;
    if (tokens.at(-1) === 'webauthn') tokens.pop();
    const field = tokens.pop();
    if (!autofillNames.has(field)) return null;
    if (/^(?:home|work|mobile|fax|pager)$/.test(tokens.at(-1))) {
      if (!/^(?:tel|tel-.+|email|impp)$/.test(field)) return null;
      tokens.pop();
    }
    const mode = tokens.at(-1) === 'shipping' || tokens.at(-1) === 'billing' ? tokens.pop() : '';
    const section = /^section-./.test(tokens[0] || '') ? tokens.shift().slice(8) : '';
    return tokens.length ? null : { field, mode, section };
  }
  const regionNames = [...new Set([document.documentElement.lang, 'en'].filter(Boolean))].flatMap(lang => {
    try { return [new Intl.DisplayNames([lang], { type: 'region' })]; } catch { return []; }
  });
  const countryName = code => { try { return regionNames[0]?.of(code) || ''; } catch { return ''; } };
  // Spellings an option or suggestion may use for a saved country code or region.
  function spellings(key, value) {
    if (key !== 'country') return new Set([words(value)]);
    const names = regionNames.map(names => { try { return names.of(value); } catch { return ''; } });
    return new Set([value, ...names].filter(Boolean).map(words));
  }
  const optionMatches = (texts, wanted) => texts.some(text => text &&
    (wanted.has(words(text)) || wanted.has(words(text.replace(/\s*\([^()]*\)\s*$/, '')))));
  const isCombobox = el => el.type !== 'select-one' && (el.getAttribute('role') === 'combobox' || !!el.list);
  const keys = new Map([
    ['name', 'name'], ['fullname', 'name'], ['givenname', 'first'], ['firstname', 'first'], ['familyname', 'last'], ['lastname', 'last'],
    ['email', 'email'], ['emailaddress', 'email'], ['tel', 'phone'], ['phone', 'phone'], ['phonenumber', 'phone'],
    ['addressline1', 'line1'], ['address1', 'line1'], ['streetaddress', 'line1'], ['address', 'line1'],
    ['addressline2', 'line2'], ['address2', 'line2'], ['addresslevel2', 'city'], ['city', 'city'],
    ['addresslevel1', 'region'], ['state', 'region'], ['region', 'region'], ['province', 'region'],
    ['postalcode', 'postalCode'], ['postcode', 'postalCode'], ['zip', 'postalCode'], ['zipcode', 'postalCode'],
    ['country', 'country'], ['countryname', 'country'],
  ]);
  function classify(el) {
    const root = el.form || el.closest(checkoutRoot);
    if (!live() || !root || !el.isConnected || el.form !== el.closest('form') || el.readOnly || el.matches(':disabled') ||
        !/^(text|email|tel|select-one|textarea)$/.test(el.type) || el.closest('[hidden],[inert],[aria-hidden="true" i],[aria-disabled="true" i]') ||
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2 || rect.right + scrollX <= 0 || rect.bottom + scrollY <= 0) return;
    const form = el.form;
    if (form && (new URL(form.action).origin !== origin || blocked.test(words(new URL(form.action).pathname)) ||
        form.querySelector('input[type=password],[autocomplete~="username" i]') ||
        [...form.elements].some(node => node.hasAttribute('formaction') && new URL(node.formAction).origin !== origin))) return;
    if (!checkoutScope(root)) return;
    const raw = el.getAttribute('autocomplete') || '';
    const ac = parseAutocomplete(raw);
    if (ac?.mode === 'billing') return;
    const labels = [el.name, el.id, el.getAttribute('aria-label'), el.placeholder, ...Array.from(el.labels || [], l => l.innerText)];
    let context = words([raw, ...labels].join(' '));
    for (let node = el; node && node !== document.body; node = node.parentElement) {
      context += ' ' + hints(node);
      if (node !== el) {
        const titles = [...node.querySelectorAll(heading)].map(title => words(title.innerText));
        if (titles.some(title => blocked.test(title))) return;
        if (titles.length === 1) context += ' ' + titles[0];
      }
      if (node === root) break;
    }
    if (blocked.test(context)) return;
    const ship = ac?.mode === 'shipping' || shipping.test(context);
    const candidates = new Set();
    if (ac) {
      const key = profileFields.get(ac.field);
      if (!key) return;
      candidates.add(key);
    }
    for (const label of labels) {
      const key = keys.get(words(label || '').replaceAll(' ', '').replace(/^(?:shipping|delivery|contact)/, ''));
      if (key) candidates.add(key);
    }
    if (el.type === 'email') candidates.add('email');
    // Card numbers and security codes also use the telephone keypad.
    if (el.type === 'tel' && !candidates.has('phone') && !candidates.has('postalCode')) return;
    if (candidates.size !== 1) return;
    const [key] = candidates;
    const isName = ['first', 'last', 'name'].includes(key);
    const isAddress = key !== 'email' && key !== 'phone' && (!isName || ship);
    if (isAddress && (!ship || !address)) return;
    if (!ship && !/\bcontact\b/.test(context) && (isName || root.querySelector('[autocomplete*="cc-" i],input[type=password]'))) return;
    const source = isAddress ? address : contact;
    const parts = source.name?.split(/\s+/);
    const saved = key === 'first' ? parts?.[0] : key === 'last' ? parts?.slice(1).join(' ') : source[key];
    if (!saved) return;
    const field = { root, key, isAddress, saved };
    if (el.type === 'select-one' || isCombobox(el)) {
      if (!['region', 'country'].includes(key)) return el.type === 'select-one' ? undefined : withText(field, el, saved);
      const wanted = spellings(key, saved);
      if (el.type === 'select-one') {
        const matches = [...el.options].filter(o => !o.matches(':disabled') && o.value && optionMatches([o.value, o.label], wanted));
        if (matches.length !== 1) return;
        return { ...field, value: matches[0].value };
      }
      return { ...field, wanted, value: key === 'country' ? countryName(saved) || saved : saved, combobox: true };
    }
    return withText(field, el, key === 'country' && ac?.field === 'country-name' ? countryName(saved) : saved);
  }
  function withText(field, el, value) {
    if (!value || (el.maxLength >= 0 && value.length > el.maxLength)) return;
    return { ...field, value };
  }

  // Set values the way the browser's own autofill does, so React, Vue and similar
  // controlled inputs keep them: the prototype setter, then input, change and blur.
  const setter = el => Object.getOwnPropertyDescriptor(el.type === 'select-one' ? HTMLSelectElement.prototype :
    el.type === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set;
  const type = (el, value) => {
    setter(el).call(el, value);
    el.dispatchEvent(el.type === 'select-one' ? new Event('input', { bubbles: true, composed: true }) :
      new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: value }));
  };
  const leave = el => {
    if (!el.isConnected || !live()) return;
    el.dispatchEvent(new FocusEvent('blur', { composed: true }));
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true }));
  };
  // Let the page's framework render between fields: Vue and Svelte update on a microtask, React may schedule a task.
  const settle = () => new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(null);
  });
  // A combobox keeps a value only once one of its suggestions is chosen.
  async function choose(el, { value, wanted }) {
    type(el, value);
    await settle();
    if (!el.isConnected || !live()) return false;
    const list = el.list || document.getElementById(el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '');
    const options = list ? [...list.querySelectorAll(el.list ? 'option' : '[role=option]')].filter(o => !o.matches(':disabled') &&
      o.getAttribute('aria-disabled') !== 'true' && (el.list || o.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) : [];
    const hits = options.filter(o => optionMatches([o.innerText, o.label, o.value, o.getAttribute('data-value')], wanted));
    if (hits.length !== 1) {
      type(el, '');
      return false;
    }
    if (el.list) type(el, hits[0].value);
    else {
      for (const name of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        const Init = name.startsWith('pointer') ? PointerEvent : MouseEvent;
        hits[0].dispatchEvent(new Init(name, { bubbles: true, cancelable: true, composed: true, view: window, button: 0 }));
      }
    }
    await settle();
    return el.isConnected && el.value !== '';
  }

  const store = globalThis.__botkinsSecretElements ??= new WeakMap();
  const refs = globalThis.__botkinsSecretRefs ??= [];
  const written = [];
  const tried = new Set();
  // Find fields again after each write: a country change can replace the state control.
  for (let step = 0; step < 32 && live(); step++) {
    const fields = new Map();
    for (const el of document.querySelectorAll('input,textarea,select')) {
      const field = classify(el);
      if (!field) continue;
      const id = `${field.isAddress}:${field.key}`;
      fields.set(id, fields.has(id) ? null : { ...field, el, id });
    }
    const field = [...fields.values()].find(f => f && !tried.has(f.id) && f.el.value === '');
    if (!field) break;
    tried.add(field.id);
    const { el } = field;
    if (!store.has(el)) refs.push(new WeakRef(el));
    store.set(el, { kind: 'secret' });
    if (field.combobox) {
      if (!await choose(el, field)) continue;
      field.value = el.value;
    } else {
      type(el, field.value);
      if (el.isConnected && live()) el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    }
    leave(el);
    written.push(field);
    await settle();
  }
  await settle();
  const retained = written.filter(({ el, value }) => el.isConnected && el.value === value);
  const addressFilled = retained.filter(field => field.isAddress).length;
  return { contactFilled: retained.length - addressFilled, addressFilled };
}

const empty = code => ({ code, filled: 0, contactFilled: 0, addressFilled: 0 });

export async function fillCheckoutProfile(engine, payload, { signal, member, unattended } = {}) {
  const { payments, cdp } = engine;
  const { tabId, origin, contact, address } = payload ?? {};
  const tab = engine.tabsById.get(tabId);
  if (member || unattended || !Number.isSafeInteger(tabId) || !tab || !cdp || cdp.closed || !contact || typeof origin !== 'string' ||
      !isApprovedSubmitOrigin(origin, origin, { allowLocalHttp: engine.allowPrivate })) return empty('unavailable');
  if (signal?.aborted) return empty('stopped');
  if (payments.busy || payments.locked || engine.inFlight) return empty('busy');
  const version = tab.navigationVersion;
  const clean = payments.cleaned.get(tab);
  const current = () => !signal?.aborted && engine.cdp === cdp && engine.tabsById.get(tabId) === tab &&
    engine.tabIdByTarget.get(tab.targetId) === tabId && !tab.pendingDialog && !tab.paymentNavigating &&
    tab.navigationVersion === version && (tab.paymentListedVersion == null || tab.paymentListedVersion === version) &&
    payments.scriptEpoch.get(cdp) === clean?.epoch && (!clean || clean.version === version);
  if (!current()) return empty('checkout_changed');
  payments.busy = true;
  engine.inFlight++;
  try {
    engine._touch();
    engine.checkWorkingStep?.();
    const { docToken, url: href } = await engine._bindTab(tabId, origin, { signal, allowLocalHttp: engine.allowPrivate });
    const { executionContextId, frameId } = await engine._getIsolatedWorld(tab, signal);
    engine.checkWorkingStep?.();
    if (signal?.aborted) return empty('stopped');
    if (!docToken || !current() || frameId !== tab.targetId) return empty('checkout_changed');
    const pick = (source, keys) => Object.fromEntries(keys.map(k => [k, typeof source[k] === 'string' ? source[k].trim() : '']));
    const profile = { origin, href, docToken, contact: pick(contact, ['name', 'email', 'phone']),
      address: address && pick(address, ['name', 'line1', 'line2', 'city', 'region', 'postalCode', 'country']) };
    // Arm before dispatch: cancellation can race a successful write.
    tab.secretLock = { origin, docToken, hasVisibleSecret: true, filledAt: engine.now() };
    const res = await cdp.send('Runtime.callFunctionOn', {
      executionContextId, functionDeclaration: fillDocument.toString(), arguments: [{ value: profile }],
      returnByValue: true, awaitPromise: true, silent: true,
    }, { sessionId: tab.sessionId, signal, timeoutMs: 5000 });
    const { contactFilled, addressFilled } = res.result?.value ?? {};
    if (signal?.aborted) return empty('stopped');
    if (res.exceptionDetails || !current() || ![contactFilled, addressFilled].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 10)) return empty('checkout_changed');
    const filled = contactFilled + addressFilled;
    if (!filled) await engine._refreshSecretLock(tab, signal);
    return { code: filled ? 'filled' : 'no_fields', filled, contactFilled, addressFilled };
  } catch {
    return empty(signal?.aborted ? 'stopped' : 'checkout_changed');
  } finally {
    engine.inFlight--;
    payments.busy = false;
  }
}
