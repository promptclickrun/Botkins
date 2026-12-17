const steps = new Map(Object.entries({
  duplicate_fields: 'More than one card field is active. Close the extra payment form.',
  saved_card_only: 'Only a saved card security code is shown. Open Add new card to reveal the full card form.',
  invalid_fields: 'Select a different card payment option to show a usable form.',
  multiple_submit_buttons: 'Close the second checkout panel so only one payment button remains.',
  ambiguous_scope: 'Close any extra payment dialogs before continuing.',
  no_card_fields: 'Select credit or debit card to show the card form.',
  no_token_target: 'Check whether the merchant offers Link on this checkout. Do not switch payment methods without permission.',
  no_submit_button: 'Complete the delivery and billing details to enable the payment button.',
  checkout_changed: 'The checkout changed. Review the updated order before paying.',
  order_mismatch: 'Review the items and delivery details in the merchant’s order summary.',
  amount_mismatch: 'The total changed. Review the new amount before paying.',
  total_mismatch: 'Review the merchant’s final total, including shipping and tax.',
  total_unreadable: 'Expand the order summary to show the final total and currency.',
  cross_site_action: 'The form sends payment elsewhere. Return to the merchant’s checkout.',
  origin_changed: 'The checkout site changed. Reopen checkout from the merchant’s cart.',
  frame_origin: 'The payment provider could not be verified. Choose another payment method.',
  frame_unavailable: 'Wait for the hosted card form to load and check that the full form is visible.',
  verification_required: 'Complete the merchant verification, then tell me when it’s done.',
  '3ds_required': 'Complete the bank verification, then tell me when it’s done.',
}));

// A presentation problem can be corrected before a write. Never treat an
// unknown refusal, site denial or changed order as permission to try again.
const recoverable = new Set(['saved_card_only', 'no_card_fields', 'frame_unavailable', 'invalid_fields', 'duplicate_fields',
  'multiple_submit_buttons', 'ambiguous_scope', 'no_submit_button', 'total_unreadable', 'no_token_target']);

export function checkoutRecovery(state, code) {
  if (!recoverable.has(code) || state.browserDeviceId !== 'native' || state.acp || state.manual || state.plannedCheck || state.dispatched || state.applied ||
      state.submitted || state.secretTabProtected || !Number.isSafeInteger(state.tabId) || state.tabId < 1) return null;
  const message = checkoutHelp(code);
  return JSON.stringify({ status: 'checkout_recovery', reason: code, submitted: false, ordered: false,
    browser: state.browserDeviceId, tabId: state.tabId, message,
    next: `Read browser_snapshot on this tab. ${message} Use only ordinary page controls, never enter card data or submit. ` +
      'Recheck the order and total. Request review only after a real change. Try another supported route only if authorized and no pending approval, partial fill or possible submission exists.' });
}

export function checkoutHelp(code) {
  return steps.get(code) ?? 'Open the merchant’s final order summary so Botkins can verify checkout.';
}

export function isCheckoutHandoffReason(code) {
  return code === 'verification_required' || code === '3ds_required';
}

export function checkoutHandoffHelp(code) {
  return isCheckoutHandoffReason(code) ? checkoutHelp(code) : null;
}
