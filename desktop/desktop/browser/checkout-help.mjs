const steps = new Map(Object.entries({
  duplicate_fields: 'More than one card field is active. Close the extra payment form.',
  saved_card_only: 'Choose Add new card to show the full card form.',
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
  scripted_browser: 'Open the merchant’s checkout again so Botkins can verify it in a clean tab.',
}));

export function checkoutHelp(code) {
  return steps.get(code) ?? 'Open the merchant’s final order summary so Botkins can verify checkout.';
}
