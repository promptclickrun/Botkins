//! What to tell a person about a checkout that can't go on (`browser/checkout-help.mjs`).

use bk_base::{Value, json};

/// The step that helps with each refusal code the browser gives.
const STEPS: [(&str, &str); 19] = [
    ("duplicate_fields", "More than one card field is active. Close the extra payment form."),
    ("saved_card_only", "Only a saved card security code is shown. Open Add new card to reveal the full card form."),
    ("invalid_fields", "Select a different card payment option to show a usable form."),
    ("multiple_submit_buttons", "Close the second checkout panel so only one payment button remains."),
    ("ambiguous_scope", "Close any extra payment dialogs before continuing."),
    ("no_card_fields", "Select credit or debit card to show the card form."),
    ("no_token_target", "Check whether the merchant offers Link on this checkout. Do not switch payment methods without permission."),
    ("no_submit_button", "Complete the delivery and billing details to enable the payment button."),
    ("checkout_changed", "The checkout changed. Review the updated order before paying."),
    ("order_mismatch", "Review the items and delivery details in the merchant’s order summary."),
    ("amount_mismatch", "The total changed. Review the new amount before paying."),
    ("total_mismatch", "Review the merchant’s final total, including shipping and tax."),
    ("total_unreadable", "Expand the order summary to show the final total and currency."),
    ("cross_site_action", "The form sends payment elsewhere. Return to the merchant’s checkout."),
    ("origin_changed", "The checkout site changed. Reopen checkout from the merchant’s cart."),
    ("frame_origin", "The payment provider could not be verified. Choose another payment method."),
    ("frame_unavailable", "Wait for the hosted card form to load and check that the full form is visible."),
    ("verification_required", "Complete the merchant verification, then tell me when it’s done."),
    ("3ds_required", "Complete the bank verification, then tell me when it’s done."),
];

/// A presentation problem can be corrected before a write. An unknown refusal, a site's denial or a
/// changed order is never permission to try again.
const RECOVERABLE: [&str; 10] = [
    "saved_card_only",
    "no_card_fields",
    "frame_unavailable",
    "invalid_fields",
    "duplicate_fields",
    "multiple_submit_buttons",
    "ambiguous_scope",
    "no_submit_button",
    "total_unreadable",
    "no_token_target",
];

/// `checkoutHelp(code)`.
pub fn checkout_help(code: Option<&str>) -> String {
    code.and_then(|code| STEPS.iter().find(|(name, _)| *name == code))
        .map_or("Open the merchant’s final order summary so Botkins can verify checkout.", |(_, step)| step)
        .to_owned()
}

/// `isCheckoutHandoffReason(code)`: the person must do the step themselves.
pub fn is_handoff_reason(code: Option<&str>) -> bool {
    matches!(code, Some("verification_required" | "3ds_required"))
}

/// What `checkoutRecovery` needs to know of a checkout.
#[derive(Default)]
pub struct Facts<'a> {
    pub native_browser: bool,
    pub acp: bool,
    pub manual: bool,
    pub planned: bool,
    pub dispatched: bool,
    pub applied: bool,
    pub submitted: bool,
    pub secret_tab_protected: bool,
    pub tab_id: Option<i64>,
    pub browser_device_id: &'a str,
}

/// `checkoutRecovery(state, code)`: what the model is told to do about a presentation problem, or
/// nothing when the checkout must not be tried again.
pub fn checkout_recovery(facts: &Facts, code: Option<&str>) -> Option<String> {
    let code = code.filter(|code| RECOVERABLE.contains(code))?;
    if !facts.native_browser || facts.acp || facts.manual || facts.planned || facts.dispatched || facts.applied || facts.submitted || facts.secret_tab_protected
    {
        return None;
    }
    let tab = facts.tab_id.filter(|tab| *tab >= 1)?;
    let message = checkout_help(Some(code));
    let next = format!(
        "Read browser_snapshot on this tab. {message} Use only ordinary page controls, never enter card data or submit. Recheck the order and total. Request review only after a real change. Try another supported route only if authorized and no pending approval, partial fill or possible submission exists."
    );
    let out: Value = json!({"status": "checkout_recovery", "reason": code, "submitted": false, "ordered": false, "browser": facts.browser_device_id, "tabId": tab, "message": message, "next": next});
    Some(bk_base::js::stringify(&out))
}
