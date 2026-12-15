import { isApprovedSubmitOrigin } from './policy.mjs';

// Runs in the secure-fill world. Only counts leave the document.
function fillDocument({ origin, href, docToken, contact, address }) {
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
    const ac = el.getAttribute('autocomplete')?.toLowerCase().trim() || '';
    const labels = [el.name, el.id, el.getAttribute('aria-label'), el.placeholder, ...Array.from(el.labels || [], l => l.innerText)];
    let context = words([ac, ...labels].join(' '));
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
    const ship = shipping.test(context);
    const candidates = new Set();
    if (ac && ac !== 'on' && ac !== 'off') {
      const key = keys.get(ac.split(/\s+/).at(-1).replaceAll('-', ''));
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
    const value = key === 'first' ? parts?.[0] : key === 'last' ? parts?.slice(1).join(' ') : source[key];
    if (!value || (el.maxLength >= 0 && value.length > el.maxLength)) return;
    if (el.type === 'select-one') {
      if (!['region', 'country'].includes(key)) return;
      const matches = [...el.options].filter(o => !o.matches(':disabled') && o.value &&
        [o.value, o.label].some(s => s.trim().toLowerCase() === value.toLowerCase()));
      if (matches.length !== 1) return;
      return { root, key, isAddress, value: matches[0].value };
    }
    return { root, key, isAddress, value };
  }

  const fields = new Map();
  for (const el of document.querySelectorAll('input,textarea,select')) {
    const field = classify(el);
    if (!field) continue;
    const id = `${field.isAddress}:${field.key}`;
    fields.set(id, fields.has(id) ? null : { ...field, el });
  }
  const store = globalThis.__botkinsSecretElements ??= new WeakMap();
  const refs = globalThis.__botkinsSecretRefs ??= [];
  const written = [];
  for (const field of fields.values()) {
    if (!field) continue;
    const { el, key, isAddress, root, value } = field;
    const now = classify(el);
    if (!now || now.root !== root || now.key !== key || now.isAddress !== isAddress || now.value !== value || el.value !== '') continue;
    if (!store.has(el)) refs.push(new WeakRef(el));
    store.set(el, { kind: 'secret' });
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    if (el.isConnected && live()) el.dispatchEvent(new Event('change', { bubbles: true }));
    written.push(field);
  }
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
      executionContextId, functionDeclaration: fillDocument.toString(), arguments: [{ value: profile }], returnByValue: true, silent: true,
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
