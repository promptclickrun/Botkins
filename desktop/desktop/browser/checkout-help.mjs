const steps = new Map(Object.entries({
  duplicate_fields: 'More than one card field is active. Close the extra payment form.',
  saved_card_only: 'Only a merchant-saved card security code is shown. Verify and finish in this checkout tab, or choose Add new card for a full card form.',
  invalid_fields: 'Select a different card payment option to show a usable form.',
  multiple_submit_buttons: 'Close the second checkout panel so only one payment button remains.',
  ambiguous_scope: 'Close any extra payment dialogs before continuing.',
  no_card_fields: 'Select credit or debit card to show the card form.',
  no_token_target: 'This checkout does not offer Link tokens. Choose card payment instead.',
  no_submit_button: 'Complete the delivery and billing details to enable the payment button.',
  checkout_changed: 'The checkout changed. Review the updated order before paying.',
  order_mismatch: 'Review the items and delivery details in the merchant’s order summary.',
  amount_mismatch: 'The total changed. Review the new amount before paying.',
  total_mismatch: 'Review the merchant’s final total, including shipping and tax.',
  total_unreadable: 'Expand the order summary to show the final total and currency.',
  cross_site_action: 'The form sends payment elsewhere. Return to the merchant’s checkout.',
  origin_changed: 'The checkout site changed. Reopen checkout from the merchant’s cart.',
  frame_origin: 'The payment provider could not be verified. Choose another payment method.',
  frame_unavailable: 'I couldn’t reach the card fields. I’ll leave checkout open for you to finish.',
}));

// Refusals where the owner can safely complete a manual step in the same live checkout tab.
// Security-boundary codes (cross_site_action, origin_changed, frame_origin) and order-term
// drift codes are intentionally excluded.
const handoffSteps = new Map(Object.entries({
  verification_required: 'Complete the merchant verification in the open checkout tab.',
  '3ds_required': 'Complete the bank verification in the open checkout tab.',
  frame_unavailable: 'Finish payment in this checkout tab.',
  saved_card_only: 'Enter your merchant-saved card security code and finish checkout yourself, or switch to Add new card for a full card form.',
  no_card_fields: 'Select credit or debit card to show the card form.',
  invalid_fields: 'Choose a usable payment method or finish entering payment details yourself in this checkout tab.',
  duplicate_fields: 'Close the extra payment form so only one card form is active, or finish checkout yourself.',
  multiple_submit_buttons: 'Close any extra checkout panel or dialog so one order button remains, or place the order yourself.',
  ambiguous_scope: 'Close any extra payment dialogs so one payment area remains, or finish checkout yourself.',
  no_submit_button: 'Finish the missing delivery, billing, or verification step until checkout is ready to submit.',
  no_token_target: 'Choose card payment or finish checkout yourself in this checkout tab.',
  total_unreadable: 'Expand and review the merchant’s final order summary and total yourself.',
  checkout_unverified: 'Review the order and complete the remaining checkout step yourself in this tab.',
  unverified: 'Review the order and complete the remaining checkout step yourself in this tab.',
}));

export function checkoutHelp(code) {
  return steps.get(code) ?? 'Open the merchant’s final order summary so Botkins can verify checkout.';
}

export function isCheckoutHandoffReason(code) {
  return typeof code === 'string' && handoffSteps.has(code);
}

export function checkoutHandoffHelp(code, { opened = true } = {}) {
  const step = handoffSteps.get(code);
  if (!step) return null;
  const openStep = opened
    ? 'Open Screen, choose Show browser, then Take control.'
    : 'Reopen the side pane and choose Screen, then Show browser and Take control.';
  return `This checkout tab is paused. ${openStep} ${step} Choose Hand back when finished.`;
}
