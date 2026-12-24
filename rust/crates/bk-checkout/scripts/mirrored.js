function mirrored(buttons) {
  const [first] = buttons;
  const caption = el => el.innerText.trim().replace(/\s+/g, ' ');
  // A <button> without a type attribute is a default submitter (el.type === 'submit').
  // Script-driven checkouts repeat the same type=button outside any form (a
  // sidebar and a footer copy). Mixed types and reset never count.
  if (!buttons.every(el => el.tagName === 'BUTTON' && el.type === first.type &&
    (first.type === 'submit' || (first.type === 'button' && !first.form)) &&
    (first.form || (el.matches(':not([type]),[type="submit" i],[type="button" i]') && !el.hasAttribute('form') && !el.closest('form'))) &&
    el.form === first.form && caption(el) === caption(first) &&
    !el.matches('[onclick],:disabled,[aria-disabled="true"],[name],[formnovalidate]') &&
    ['formaction','formmethod','formtarget','formenctype','value'].every(a => el.getAttribute(a) === first.getAttribute(a)))) return null;
  if (first.form) return first.form;
  // Never widen to the whole page to pull in a disconnected sheet or total.
  for (let node = first.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    if (buttons.every(el => node.contains(el))) return node;
  }
  return null;
}