//! Filling the saved contact and shipping details into a checkout page (`fillCheckoutProfile` of
//! `desktop/desktop/browser/profile-fill.mjs`).
//!
//! The page-side half is [`crate::scripts::FILL_DOCUMENT`], run in the isolated world; only counts and known field roles leave the document. This half checks that the
//! tab is still the one the person approved, and arms the secret lock before the script runs so that a cancellation cannot race a write.

use std::sync::Arc;

use bk_base::{Json, Value, js, json, json::json as obj, now_ms};
use bk_browser::{
    cdp::SendOptions,
    engine::{NativeBrowserEngine, SecretLock},
    policy::is_approved_submit_origin,
    router::Context,
    secure::FillOptions,
};
use tokio_util::sync::CancellationToken;

use crate::{
    payments::NativePayments,
    scripts::{FILL_DOCUMENT, SECURE_FILL},
};

fn empty(code: &str) -> Value {
    obj!({"code": code, "filled": 0, "contactFilled": 0, "addressFilled": 0})
}

/// `pick(source, keys)`: each key's text, trimmed, or nothing.
fn pick(source: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter().map(|key| ((*key).to_owned(), Value::String(source.text(key).map(|text| js::trim(text).to_owned()).unwrap_or_default()))).collect(),
    )
}

fn count(value: &Value) -> Option<i64> {
    js::integer(value).filter(|number| (0..=10).contains(number))
}

/// `fillCheckoutProfile(engine, payload, { signal, member, unattended })`: the counts of what was filled, or a code that says why nothing was.
pub async fn fill_checkout_profile(engine: &Arc<NativeBrowserEngine>, payments: &NativePayments, payload: &Value, context: &Context) -> Value {
    let cancel = context.cancel.as_ref();
    let stopped = || cancel.is_some_and(CancellationToken::is_cancelled);
    let allow_private = engine.options().allow_private;
    let tab_id = js::integer(payload.at("tabId")).filter(|id| *id > 0 && *id <= 9_007_199_254_740_991);
    let tab = tab_id.and_then(|id| engine.tab(id as u64));
    let cdp = engine.cdp().ok();
    let origin = payload.text("origin");
    let (Some(tab), Some(cdp), Some(origin), Some(tab_id)) = (tab, cdp, origin, tab_id) else { return empty("unavailable") };
    let contact = payload.at("contact");
    if context.member
        || context.unattended
        || cdp.is_closed()
        || !json::truthy(contact)
        || !is_approved_submit_origin(&Value::from(origin), &Value::from(origin), allow_private)
    {
        return empty("unavailable");
    }
    if stopped() {
        return empty("stopped");
    }
    if payments.is_busy() || payments.is_locked() || engine.in_flight() > 0 {
        return empty("busy");
    }
    let version = tab.navigation_version();
    let current = || {
        !stopped()
            && engine.cdp().is_ok_and(|now| now.same(&cdp))
            && engine.tab(tab_id as u64).is_some_and(|held| Arc::ptr_eq(&held, &tab))
            && engine.tab_by_target(&tab.target_id).is_some_and(|held| held.id == tab.id)
            && tab.pending_dialog().is_none()
            && !tab.with(|state| state.payment_navigating)
            && tab.navigation_version() == version
            && tab.with(|state| state.payment_listed_version).is_none_or(|listed| listed == version)
            && payments.is_clean(&cdp, &tab)
    };
    if !current() {
        return empty("checkout_changed");
    }
    let Some(admission) = payments.admit(engine) else { return empty("busy") };
    let done = work(engine, &tab, &cdp, origin, payload, contact, allow_private, cancel, &current).await;
    drop(admission);
    done.unwrap_or_else(|| empty(if stopped() { "stopped" } else { "checkout_changed" }))
}

/// The part of the fill that may fail in a way that is not told: the caller says `checkout_changed` (or `stopped`).
#[allow(clippy::too_many_arguments)]
async fn work(
    engine: &Arc<NativeBrowserEngine>,
    tab: &Arc<bk_browser::engine::Tab>,
    cdp: &bk_browser::cdp::CdpClient,
    origin: &str,
    payload: &Value,
    contact: &Value,
    allow_private: bool,
    cancel: Option<&CancellationToken>,
    current: &(dyn Fn() -> bool + Sync),
) -> Option<Value> {
    let stopped = || cancel.is_some_and(CancellationToken::is_cancelled);
    engine.check_working_step(tab.id).ok()?;
    let bound = engine.bind_tab(&Value::from(tab.id), &Value::from(origin), allow_private, FillOptions { script: SECURE_FILL, cancel }).await.ok()?;
    let (context, frame_id) = engine.get_isolated_world(tab, cancel).await.ok()?;
    engine.check_working_step(tab.id).ok()?;
    if stopped() {
        return Some(empty("stopped"));
    }
    let doc_token = bound.filled("docToken").map(str::to_owned);
    let href = bound.text("url").unwrap_or("").to_owned();
    let Some(doc_token) = doc_token.filter(|_| current() && frame_id == tab.target_id) else { return Some(empty("checkout_changed")) };
    let address = payload.at("address");
    let profile = obj!({
        "origin": origin,
        "href": href,
        "docToken": doc_token,
        "fields": payload.at("fields"),
        "contact": pick(contact, &["name", "email", "phone"]),
        "address": if json::truthy(address) { pick(address, &["name", "line1", "line2", "city", "region", "postalCode", "country"]) } else { address.clone() },
    });
    // Arm before dispatch: cancellation can race a successful write.
    let serial = engine.new_lock_serial();
    tab.with(|state| {
        state.secret_lock =
            Some(SecretLock { origin: origin.to_owned(), doc_token: Some(doc_token.clone()), has_visible_secret: true, filled_at: now_ms(), serial })
    });
    let answer = cdp
        .send(
            "Runtime.callFunctionOn",
            obj!({"executionContextId": context, "functionDeclaration": FILL_DOCUMENT, "arguments": [{"value": profile}], "returnByValue": true, "awaitPromise": true, "silent": true}),
            SendOptions::session(&tab.session_id).stoppable_by(cancel).millis(5000),
        )
        .await
        .ok()?;
    let counts = answer.at("result").at("value");
    if stopped() {
        return Some(empty("stopped"));
    }
    let (contact_filled, address_filled) = (count(counts.at("contactFilled")), count(counts.at("addressFilled")));
    let (Some(contact_filled), Some(address_filled)) = (contact_filled, address_filled) else { return Some(empty("checkout_changed")) };
    if json::truthy(answer.at("exceptionDetails")) || !current() {
        return Some(empty("checkout_changed"));
    }
    let filled = contact_filled + address_filled;
    if filled == 0 {
        engine.refresh_secret_lock(tab, cancel).await;
    }
    let mut result =
        obj!({"code": if filled > 0 { "filled" } else { "no_fields" }, "filled": filled, "contactFilled": contact_filled, "addressFilled": address_filled});
    if !counts.list("missingFields").is_empty() {
        result["missingFields"] = counts.at("missingFields").clone();
    }
    Some(result)
}
