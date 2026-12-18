// Serialized with orderProof into the native card world's synchronous final check.
// Match component roles, not a merchant, framework prefix or the caller's cart.
export function nativeOrderSummary({ all, clean, text, integer, distinct, fail }) {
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
    let root = form;
    if (!nodes.every(node => form.contains(node))) {
      root = form.parentElement;
      while (root && root !== document.body && !role(root, /(?:^|[-_])checkout$/)) root = root.parentElement;
      if (!root || root === document.body || all('form', root).length !== 1) fail();
    }
    if (nodes.some(node => !root.contains(node) || container(node) !== summary || node.closest('dialog,[role="dialog"],[aria-modal="true"]') ||
        nodes.some(other => other !== node && node.contains(other)))) fail();
    return root;
  };

  const read = (price, totalLabel) => {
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
      const details = one(item, /(?:^|[-_])(?:product-details|item[-_]+variant)$/, true);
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
      return { name, variant: details ? clean(text(details)) : null, quantity, unitAmount };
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
      totals.push({ type, displayText: label, amount: value });
    }
    if (!delivery || !totals.some(row => row.type === 'subtotal') || !amount || balance !== amount) fail();
    return { amount, lineItems, totals, delivery };
  };
  return { scopeFor, read, footer: footers[0], snapshot: () => JSON.stringify(nodes.map(node => node.innerText)) };
}
