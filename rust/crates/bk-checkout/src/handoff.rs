//! Parking the checkout tab for the person when the merchant or the bank asks them to verify (`desktop/desktop/browser/checkout-handoff.mjs`,
//! with `checkoutHandoffHelp` of `checkout-help.mjs`).
//!
//! Only a positive verification signal reserves the native tab. Showing the Screen or taking control is the person's choice, never a recovery
//! step. The offer grants no input and no payment authority; a new instruction in the chat or a cancellation takes it back.

use std::sync::Arc;

use bk_base::{Value, json::json};
use bk_browser::working::{Offer, PauseOptions, WorkingTab};
use bk_payments::{
    agent_env::{Env, Turn},
    help::{checkout_help, is_handoff_reason},
};

/// What the model is told to do with the offer (`NEXT_STEP`).
pub const NEXT_STEP: &str = "Stop automation on this checkout tab. Do not retry payment or submit. For an abandoned offer, use payment_cancel with handoff.id as the handle. Take a fresh browser_snapshot of this tab after release.";

/// `checkoutHandoffHelp(code)`: what the person is asked to do, or nothing when the code is not one a person must act on.
pub fn checkout_handoff_help(code: Option<&str>) -> Option<String> {
    is_handoff_reason(code).then(|| checkout_help(code))
}

/// What only the workspace can say about a turn that the payments' own [`Env`] does not.
pub trait Policy: Send + Sync {
    /// Whether the person's tool policy lets the bot show the side pane in this turn (`side_pane_show` is `always` or `deferred`). A host
    /// without a policy allows it.
    fn side_pane_allowed(&self, _turn: &Turn) -> bool {
        true
    }
}

/// What a handoff is made from: the turn that failed, the tab and the code.
pub struct Request<'a> {
    pub env: &'a dyn Env,
    pub policy: &'a dyn Policy,
    pub working: &'a Arc<WorkingTab>,
    pub turn: &'a Turn,
    pub tab: Option<i64>,
    pub code: Option<&'a str>,
}

/// `offerCheckoutHandoff(ws, state, reason)`: reserves the tab for the person, or gives nothing. The caller has already refused a payment that
/// was dispatched, planned or protected.
pub async fn offer_checkout_handoff(request: Request<'_>) -> Option<Value> {
    let Request { env, policy, working, turn, tab, code } = request;
    if !is_handoff_reason(code) {
        return None;
    }
    let tab_id = tab.filter(|tab| *tab >= 1 && *tab <= 9_007_199_254_740_991)? as u64;
    if turn.chat_id.is_empty() || turn.bot_id.is_empty() || turn.run_id.is_empty() || turn.task == 0 {
        return None;
    }
    if !env.owner_turn(turn) || env.turn_stopped(turn) || !env.can_show_browser() || !policy.side_pane_allowed(turn) {
        return None;
    }
    if !working.native_tab_ready(tab_id) {
        return None;
    }
    let fork = Some(env.active_fork(&turn.chat_id).unwrap_or_default());
    let existing = working.checkout();
    if working.is_paused() {
        let matches = existing.as_ref().is_some_and(|offer| {
            offer.chat_id == turn.chat_id && offer.bot_id == turn.bot_id && offer.fork_id == fork && !offer.controlled && !working.releasing()
        });
        if !matches {
            return None;
        }
    }
    let offer = existing.clone().unwrap_or_else(|| Offer {
        id: format!("handoff_{}", bk_base::uuid()),
        tab_id,
        chat_id: turn.chat_id.clone(),
        fork_id: fork.clone(),
        bot_id: turn.bot_id.clone(),
        controlled: false,
    });
    let offered = reserve(env, working, turn, tab_id, &offer, code).await;
    if offered.is_none() && existing.is_none() {
        working.release_checkout(&offer.id).await;
    }
    offered
}

async fn reserve(env: &dyn Env, working: &Arc<WorkingTab>, turn: &Turn, tab_id: u64, offer: &Offer, code: Option<&str>) -> Option<Value> {
    working.target("native", Some(tab_id), None, None);
    if working.target_of() != Some(("native".to_owned(), tab_id)) {
        return None;
    }
    working.check_source().ok()?;
    let paused = working.pause(PauseOptions { browser: Some("native".into()), tab_id: Some(tab_id), checkout: Some(offer.clone()) }).await.ok()?;
    if paused.get("tabId").and_then(Value::as_u64) != Some(tab_id) {
        return None;
    }
    if working.releasing() || working.checkout().as_ref() != Some(offer) {
        return None;
    }
    if !env.owner_turn(turn) || !env.can_show_browser() {
        return None;
    }
    working.check_source().ok()?;
    let instructions = checkout_handoff_help(code)?;
    Some(json!({
        "id": offer.id,
        "kind": "screen_tab",
        "sameTab": true,
        "browser": "native",
        "tabId": tab_id,
        "reason": code,
        "paused": true,
        "opened": false,
        "instructions": instructions,
        "next": NEXT_STEP,
    }))
}
