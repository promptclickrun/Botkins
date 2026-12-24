//! Parking the checkout tab for the person, ported from the parts of `desktop/test/checkout-handoff.test.mjs` that belong to
//! `checkout-handoff.mjs`: which reasons and turns may offer it, what the offer says, and that it takes nothing from the page. The working tab,
//! Screen and side pane of the rest of that file are not this crate's. The tab is a real one in headless Chrome.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_browser::working::WorkingTab;
use bk_checkout::handoff::{NEXT_STEP, Request, offer_checkout_handoff};
use bk_payments::agent_env::Turn;
use common::*;

struct Setup {
    page: Fixture,
    working: Arc<WorkingTab>,
    host: Arc<Host>,
}

async fn setup() -> Option<Setup> {
    let page = Fixture::new(&format!("<form>{TOTAL}{FIELDS}{PAY}</form>")).await?;
    let working = WorkingTab::new(page.engine.clone());
    Some(Setup { page, working, host: Host::new() })
}

impl Setup {
    async fn offer(&self, turn: &Turn, tab: Option<i64>, code: Option<&str>) -> Option<Value> {
        offer_checkout_handoff(Request { env: self.host.as_ref(), policy: self.host.as_ref(), working: &self.working, turn, tab, code }).await
    }

    fn tab(&self) -> Option<i64> {
        Some(self.page.tab_id as i64)
    }

    fn untouched(&self, label: &str) {
        assert!(!self.working.is_paused(), "{label}: must not pause");
        assert!(self.working.checkout().is_none(), "{label}: must not hold an offer");
        assert!(self.working.target_of().is_none(), "{label}: must not change the working tab");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ordinary_checkout_problems_and_security_refusals_never_park_the_tab() {
    let Some(it) = setup().await else { return };
    let turn = turn("chat-1");
    for code in [
        "saved_card_only",
        "no_card_fields",
        "frame_unavailable",
        "total_unreadable",
        "duplicate_fields",
        "multiple_submit_buttons",
        "no_token_target",
        "no_submit_button",
        "checkout_unverified",
        "invalid_fields",
        "ambiguous_scope",
        "cross_site_action",
        "origin_changed",
        "frame_origin",
        "order_mismatch",
        "amount_mismatch",
        "total_mismatch",
        "order_changed",
        "checkout_changed",
        "something_else",
        "",
    ] {
        assert!(it.offer(&turn, it.tab(), Some(code)).await.is_none(), "{code}");
        it.untouched(code);
    }
    assert!(it.offer(&turn, it.tab(), None).await.is_none());
    it.untouched("no code");
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unsafe_turn_or_tab_is_refused_with_no_side_effect() {
    let Some(it) = setup().await else { return };
    let code = Some("verification_required");
    let good = turn("chat-1");
    for (label, bad) in [
        ("no chat", Turn { chat_id: String::new(), ..good.clone() }),
        ("no bot", Turn { bot_id: String::new(), ..good.clone() }),
        ("no run", Turn { run_id: String::new(), ..good.clone() }),
        ("no task", Turn { task: 0, ..good.clone() }),
    ] {
        assert!(it.offer(&bad, it.tab(), code).await.is_none(), "{label}");
        it.untouched(label);
    }
    for tab in [Some(0), Some(-3), Some(99), None] {
        assert!(it.offer(&good, tab, code).await.is_none(), "{tab:?}");
        it.untouched(&format!("{tab:?}"));
    }
    for (label, flag) in [("not the owner", &it.host.owner), ("can't show the browser", &it.host.can_show), ("side pane off", &it.host.side_pane)] {
        Host::set(flag, false);
        assert!(it.offer(&good, it.tab(), code).await.is_none(), "{label}");
        it.untouched(label);
        Host::set(flag, true);
    }
    Host::set(&it.host.stopped, true);
    assert!(it.offer(&good, it.tab(), code).await.is_none(), "stopped");
    it.untouched("stopped");
    Host::set(&it.host.stopped, false);
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_checkout_that_holds_a_written_card_is_not_parked() {
    let Some(it) = setup().await else { return };
    let args = it.page.args();
    let request = it.page.reviewed(&args, &it.page.review(json!({})).await);
    let filled = it.page.card(&with(&request, json!({"card": made_up_card(), "submit": false}))).await.expect("fills");
    assert_eq!(filled.at("filled"), &json!(true));
    assert!(it.offer(&turn("chat-1"), it.tab(), Some("verification_required")).await.is_none());
    it.untouched("a locked browser");
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_verification_offer_parks_the_exact_tab_says_what_to_do_and_gives_nothing_of_the_page() {
    let Some(it) = setup().await else { return };
    let turn = turn("chat-1");
    let offer = it.offer(&turn, it.tab(), Some("verification_required")).await.expect("an offer");
    let mut keys: Vec<&str> = offer.as_object().expect("an object").keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["browser", "id", "instructions", "kind", "next", "opened", "paused", "reason", "sameTab", "tabId"]);
    assert_eq!(offer.at("kind"), &json!("screen_tab"));
    assert_eq!(offer.at("sameTab"), &json!(true));
    assert_eq!(offer.at("browser"), &json!("native"));
    assert_eq!(offer.at("tabId"), &json!(it.page.tab_id));
    assert_eq!(offer.at("reason"), &json!("verification_required"));
    assert_eq!(offer.at("paused"), &json!(true));
    assert_eq!(offer.at("opened"), &json!(false));
    assert_eq!(offer.at("next"), &json!(NEXT_STEP));
    assert!(offer.text("instructions").is_some_and(|text| text.contains("merchant verification")));
    let id = offer.text("id").expect("an id");
    assert!(id.starts_with("handoff_") && id.len() == "handoff_".len() + 36, "{id}");
    assert!(it.working.is_paused());
    assert_eq!(it.working.target_of(), Some(("native".to_owned(), it.page.tab_id)));
    // Nothing of the page, the merchant or the person's order is in what the model is told.
    let said = json!({"instructions": offer.at("instructions"), "next": offer.at("next"), "reason": offer.at("reason")}).to_string();
    for forbidden in ["http", "127.0.0.1", "Fixture Store", "Mug", "Fixture Lane"] {
        assert!(!said.contains(forbidden), "{forbidden}");
    }
    // The same chat asking again gets the same offer; no other chat gets one.
    let again = it.offer(&turn, it.tab(), Some("verification_required")).await.expect("the same offer");
    assert_eq!(again.at("id"), offer.at("id"));
    assert!(it.offer(&common::turn("chat-2"), it.tab(), Some("verification_required")).await.is_none());
    // Only the offering chat takes it back.
    assert!(!it.working.dismiss_checkout("chat-2", Some("")).await);
    assert!(it.working.is_paused());
    assert!(it.working.dismiss_checkout("chat-1", Some("")).await);
    assert!(!it.working.is_paused());
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bank_check_is_offered_in_its_own_words_and_another_paused_tab_is_not_taken_over() {
    let Some(it) = setup().await else { return };
    let turn = turn("chat-1");
    let offer = it.offer(&turn, it.tab(), Some("3ds_required")).await.expect("an offer");
    assert!(offer.text("instructions").is_some_and(|text| text.contains("bank verification")), "{offer}");
    assert!(it.working.dismiss_checkout("chat-1", Some("")).await);
    // A tab of the same browser that is not the one in the checkout.
    let other = it.page.open(&format!("{}/fields", it.page.origin)).await;
    assert!(it.offer(&turn, Some(other as i64), Some("verification_required")).await.is_some());
    assert!(it.offer(&turn, it.tab(), Some("verification_required")).await.is_none(), "another tab is parked already");
    assert_eq!(it.working.target_of(), Some(("native".to_owned(), other)));
    it.page.close().await;
}
