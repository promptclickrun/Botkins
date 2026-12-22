function orderAction(el, currency) {
  const label = (el.tagName === 'INPUT' ? el.value : el.innerText || '').trim().replace(/\s+/g, ' ');
  const action = label.match(/^(?:pay(?: now)?|confirm (?:&|and) pay|place order|complete order|subscribe|checkout|submit payment)(?: (.+))?$/i);
  if (!action || !action[1]) return !!action;
  const price = action[1].match(/^([A-Z]{3}|(?:US|CA|AU)?\$|€|£|¥)?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*([A-Z]{3})?$/i);
  return !!price && [price[1], price[2]].every(code => !code || !/^[a-z]{3}$/i.test(code) || code.toLowerCase() === currency.toLowerCase());
}