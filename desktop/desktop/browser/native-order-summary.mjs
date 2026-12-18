// Serialized with orderProof into the native card world's synchronous final check.
// Match component roles, not a merchant, framework prefix or the caller's cart.
export function nativeOrderSummary({ all, clean, text, integer, distinct, fail, own, visible }) {
  const role = (node, pattern) => [...node.classList].some(token => pattern.test(token));
  const find = (root, pattern) => all('[class]', root).filter(node => role(node, pattern));
  const items = all('[class*="summary-item"]').filter(node => role(node, /(?:^|[-_])summary-item$/));
  const rows = all('[class*="totals-"]').filter(node => role(node, /(?:^|[-_])totals-(?:footer-)?item$/));
  const footers = rows.filter(node => role(node, /(?:^|[-_])totals-footer-item$/));
  if (!items.length && !footers.length) return null;

  const one = (root, pattern, optional = false) => {
    const nodes = find(root, pattern);
    if (nodes.length > 1 || (!optional && !nodes.length)) fail();
    return nodes[0];
  };
  const nodes = [...items, ...rows];
  const container = node => node.closest('aside,[class*="checkout-order-summary__content"]');
  const summary = footers.length && container(footers[0]);
  const shippingSection = row => {
    for (let node = row; node && node !== summary && node.tagName !== 'FORM'; node = node.parentElement) {
      if (role(node, /(?:^|[-_])(?:summary-|totals-)?shipping(?:-block)?$/)) return true;
    }
    return false;
  };
  const scopeFor = (button, form) => {
    // A sidebar may be a sibling of the form. Only a single checkout enclosing
    // both can bind it. Never walk up to the document to collect stray prices.
    if (!form || !form.contains(button) || !items.length || items.length > 50 || rows.length > 21 || footers.length !== 1) fail();
    // Even an inline summary may have separate terms or a second total beside
    // the form. Check the entire enclosing checkout when there is one.
    let root = form.parentElement;
    while (root && root !== document.body && !role(root, /(?:^|[-_])checkout$/)) root = root.parentElement;
    if (!root || root === document.body) root = form;
    if (root !== form && all('form', root).length !== 1) fail();
    if (nodes.some(node => !root.contains(node) || container(node) !== summary || node.closest('dialog,[role="dialog"],[aria-modal="true"]') ||
        nodes.some(other => other !== node && node.contains(other)))) fail();
    return root;
  };

  // A second amount due is evidence even without a dollar sign. A recognized
  // label with an unreadable price is not permission to trust just the footer.
  const otherTotals = (root, price, totalPrefix) => {
    const amounts = [];
    for (const el of all('*', root)) {
      const aria = el.getAttribute('aria-label')?.trim();
      if (aria && totalPrefix.test(aria)) amounts.push(price(aria.replace(totalPrefix, '').trim()));
      if (footers[0]?.contains(el) || items.some(item => item.contains(el))) continue;
      const label = own(el);
      if (!totalPrefix.test(label)) continue;
      const inline = el.innerText.trim().replace(/\s+/g, ' ').replace(totalPrefix, '').trim();
      const value = inline ? el : el.nextElementSibling;
      if (!value || !visible(value)) fail();
      const raw = inline || value.innerText.trim().replace(/\s+/g, ' ');
      const labels = [value, ...all('[aria-label]', value)].filter(node => node.hasAttribute('aria-label'));
      if (!raw && !labels.length) fail();
      if (raw) amounts.push(price(raw));
      for (const node of labels) amounts.push(price(clean(node.getAttribute('aria-label')).replace(totalPrefix, '').trim()));
    }
    return amounts;
  };

  // Only a resolved one-time choice is acceptable when the checkout exposes
  // a billing-plan control. Ordinary single-purchase forms need no such field.
  const checkBilling = root => {
    const cadence = /\b(?:billed|rebills?|reorders?|repeats?|auto[- ]?(?:ship|delivery)|daily|(?:bi[- ]?)?weekly|fortnightly|quarterly|yearly|every\s+(?:[\w-]+\s+){0,3}(?:days?|weeks?|months?|years?)|payment plan)\b|(?:\/|\bper\s+)\s*(?:day|wk|week|mo|month|yr|year)\b/i;
    if (cadence.test(root.innerText.replace(/\s+/g, ' '))) fail();
    const plans = all('select,input[type="radio"],[role="radio"]', root).filter(el =>
      /(?:billing[-_ ]?(?:frequency|cycle|interval|plan)|purchase[-_ ]?(?:type|option)|selling[-_ ]?plan|subscription)/i.test(`${el.name} ${el.id}`));
    if (!plans.length) return;
    const selected = plans.filter(el => el.matches('select,:checked,[aria-checked="true"]'));
    if (selected.length !== 1) fail();
    const [el] = selected;
    const option = el.matches('select') ? el.selectedOptions[0]?.label : el.labels?.[0]?.innerText || el.innerText;
    if (!/^one[- ]time(?: purchase| payment)?$/i.test(clean(option))) fail();
  };

  // Compare the chosen service with the summary, not merely its price. Keep
  // the control identity local so removal or a same-price switch invalidates it.
  const rateSelector = 'input[type="radio"],select,[role="radio"]';
  const isRate = el => {
    const group = el.closest('fieldset,[role="radiogroup"]');
    const hint = `${el.name} ${el.id} ${el.getAttribute('aria-label')} ${group?.querySelector('legend')?.innerText} ${group?.getAttribute('aria-label')}`;
    return /(?:^|[\s_-])(?:shipping|delivery)[-_ ]?(?:methods?|options?|rates?|service)/i.test(hint) || /^(?:shipping|delivery)$/i.test(el.name) ||
      el.closest('[class*="shipping-rate"],[class*="shipping-method"],[class*="delivery-option"],[data-testid="shipping-method"]');
  };
  const rateContainer = el => (el.matches(rateSelector) && isRate(el)) || [...el.querySelectorAll(rateSelector)].some(isRate);
  const selectedRate = (root, delivery, amount, money) => {
    const controls = [...root.querySelectorAll(rateSelector)].filter(isRate);
    if (!controls.length) return null;
    const selected = controls.filter(el => el.matches('select,:checked,[aria-checked="true"]'));
    if (selected.length !== 1 || controls.some(el => el.name !== selected[0].name)) fail();
    const [el] = selected;
    const select = el.matches('select');
    if (el.matches(':disabled,[aria-disabled="true"]') || (select && (el.multiple || el.selectedOptions.length !== 1))) fail();
    const label = select ? el : el.labels?.[0] || el;
    if (!visible(label)) fail();
    const choice = select ? el.selectedOptions[0] : el;
    const description = clean(select ? choice.label : label.innerText || el.getAttribute('aria-label'), 240);
    if (!description.toLowerCase().startsWith(delivery.toLowerCase())) fail();
    const suffix = description.slice(delivery.length).trim().replace(/^:\s*/, '');
    if (suffix && (/^free!?$/i.test(suffix) ? 0 : money(suffix)) !== amount) fail();
    return [controls.indexOf(el), el.name, el.id, select ? el.selectedIndex : null, choice.getAttribute('value'), description];
  };

  const read = (price, totalLabel, root) => {
    checkBilling(root);
    const money = value => {
      if (!/\$|\bUSD\b/i.test(value)) fail();
      return price(value);
    };
    // Extra amounts outside the selected price fields make the row ambiguous.
    const checkPrices = (row, fields) => {
      const dollars = node => (node.innerText.match(/\$|\bUSD\b(?!\s*\$)/gi) || []).length;
      if (dollars(row) !== fields.reduce((n, field) => n + dollars(field), 0)) fail();
    };
    if (summary) checkPrices(summary, nodes);
    // innerText includes opacity-zero descendants. Never read an amount or
    // quantity from an invisible copy or a live editable control.
    for (const row of nodes) {
      if (row.querySelector('input,select,textarea,[contenteditable]') || [...row.querySelectorAll('*')].some(node =>
        node.innerText?.trim() && !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) fail();
    }
    const lineItems = items.map(item => {
      const name = clean(text(one(item, /(?:^|[-_])(?:product|item)[-_]+name$/)));
      // Arbitrary product details can contain gift notes or personalization.
      // Keep them in the isolated pin. Only an explicit variant is order data.
      const variant = one(item, /(?:^|[-_])(?:product|item)[-_]+variant$/, true);
      // A visual badge and its screen-reader equivalent must agree. Do not
      // concatenate adjacent spans (two copies of 2 would become 22).
      const badge = one(item, /(?:^|[-_])quantity$/);
      if (!badge.innerText.trim()) fail();
      const counts = [...badge.childNodes].map(node => node.nodeType === 3 ? node.data : node.innerText)
        .filter(value => value?.trim()).map(value => integer(clean(value).replace(/^(?:qty|quantity)\s*:?\s*/i, '').replace(/\s+items?$/i, '')));
      const quantity = distinct(counts);
      if (!quantity) fail();
      const unit = one(item, /(?:^|[-_])(?:individual-prices|unit-price)$/, true);
      let line = one(item, /(?:^|[-_])(?:total-price|line-total)$/, true);
      if (!unit && !line) line = one(item, /(?:^|[-_])(?:product-price|item[-_]+price)$/, true) ||
        one(item, /(?:^|[-_])(?:formatted-money-amount|product-price__value)$/);
      checkPrices(item, [unit, line].filter(Boolean));
      const units = [];
      if (unit) units.push(money(text(unit)));
      if (line) {
        const raw = text(line).replace(/^total price for (\d+) items?\s*:?\s*/i, (_, n) => {
          if (integer(n) !== quantity) fail();
          return '';
        });
        const value = money(raw);
        if (value % quantity) fail();
        units.push(value / quantity);
      }
      const unitAmount = distinct(units);
      if (!Number.isSafeInteger(unitAmount) || !Number.isSafeInteger(quantity * unitAmount)) fail();
      return { name, variant: variant ? clean(text(variant)) : null, quantity, unitAmount };
    });
    const subtotal = lineItems.reduce((sum, item) => sum + item.quantity * item.unitAmount, 0);
    if (!Number.isSafeInteger(subtotal)) fail();
    const totals = [];
    let amount, delivery;
    let balance = subtotal;
    for (const row of rows) {
      const label = clean(text(one(row, /(?:^|[-_])label$/)), 120);
      const field = one(row, /(?:^|[-_])totals-(?:footer-)?item[-_]+value$/, true) || one(row, /(?:^|[-_])value$/);
      checkPrices(row, [field]);
      const raw = text(field);
      if (row === footers[0]) {
        if (!totalLabel(label)) fail();
        amount = money(raw);
        continue;
      }
      let type;
      if (/^subtotal:?$/i.test(label)) type = 'subtotal';
      else if (/^(?:estimated |sales )?tax(?:es)?:?$/i.test(label)) type = 'tax';
      else if (/^(?:coupon|discount)s?\b/i.test(label)) type = 'discount';
      else if (shippingSection(row) ||
          /\b(?:shipping|delivery|ground|express|day air|flat rate|priority mail):?$/i.test(label)) type = 'shipping';
      else fail();
      if (totals.some(entry => entry.type === type)) fail();
      const value = type === 'shipping' && /^free!?$/i.test(raw) ? 0 :
        type === 'discount' ? -money(raw.replace(/^[-−]\s*/, '')) : money(raw);
      if (type === 'subtotal') {
        if (value !== subtotal) fail();
      } else {
        balance += value;
        if (!Number.isSafeInteger(balance)) fail();
      }
      if (type === 'shipping') {
        const description = one(row, /(?:^|[-_])description$/, true);
        delivery = /^(?:shipping|delivery):?$/i.test(label) && description?.innerText.trim() ? text(description) : label;
        if (value && /^free (?:shipping|delivery)\b/i.test(delivery)) fail();
      }
      // A coupon label can include the private redemption code.
      totals.push({ type, displayText: type === 'discount' ? 'Discount' : label, amount: value });
    }
    if (!delivery || !totals.some(row => row.type === 'subtotal') || !amount || balance !== amount) fail();
    const rate = selectedRate(root, delivery, totals.find(row => row.type === 'shipping').amount, money);
    return { cart: { amount, lineItems, totals, delivery }, rate };
  };
  return { scopeFor, read, otherTotals, rateContainer, footer: footers[0], snapshot: () => JSON.stringify(nodes.map(node => node.innerText)) };
}
