//! The browser's part of what the payment machine asks of the host (`WithBrowser`, `ShopHost`, `BrowserBridge`): the browsers and tabs it
//! lists, the review and the fill it asks of the page, and what a failure tells it. The card and the token it hands over are made up.

mod common;

use std::{sync::Arc, time::Duration};

use bk_base::{Json, json};
use bk_browser::{router::BrowserRouter, working::WorkingTab};
use bk_checkout::{
    checkout::wipe,
    env::{BrowserBridge, ShopHost, WithBrowser},
    native::install,
};
use bk_core::Vault;
use bk_payments::{
    agent_env::{Env, Fail},
    host::Host as PaymentsHost,
};
use common::*;
use tokio_util::sync::CancellationToken;

struct NoVault;
impl Vault for NoVault {}

struct Plain;
impl PaymentsHost for Plain {
    fn dir(&self) -> std::path::PathBuf {
        std::path::PathBuf::new()
    }
    fn vault(&self) -> Arc<dyn Vault> {
        Arc::new(NoVault)
    }
}

struct Browser {
    page: Fixture,
    router: Arc<BrowserRouter>,
    working: Arc<WorkingTab>,
    env: Arc<WithBrowser>,
}

async fn browser(html: &str) -> Option<Browser> {
    let page = Fixture::new(html).await?;
    let router = Arc::new(BrowserRouter::new(Arc::new(|| None), Some(page.engine.clone()), Arc::new(|| true)));
    install(&page.engine, &router, None);
    let working = WorkingTab::new(page.engine.clone());
    router.guard(working.clone());
    let host = Host::new();
    let env = WithBrowser::new(host.clone(), router.clone(), working.clone(), host);
    Some(Browser { page, router, working, env })
}

fn page_html() -> String {
    format!("<form>{TOTAL}{FIELDS}{PAY}</form>")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_built_in_browser_and_its_tabs_are_listed_and_a_review_and_a_fill_are_asked_of_the_page() {
    let Some(it) = browser(&page_html()).await else { return };
    let devices = it.env.devices();
    assert!(devices.iter().any(|device| device.native && device.id == "native" && device.connected && device.enabled), "{devices:?}");
    let tabs = it.env.tabs("native").await.expect("the tabs");
    assert!(tabs.iter().any(|tab| tab.id == it.page.tab_id as i64 && tab.url.starts_with(&it.page.origin)), "{tabs:?}");
    assert!(it.env.can_inspect());

    let cancel = CancellationToken::new();
    let args = it.page.args();
    let review = it.env.inspect("native", with(&args, json!({"phase": "review"})), None, &cancel, Some(Duration::from_secs(20))).await.expect("a review");
    assert_eq!(review.at("supported"), &json!(true), "{review}");
    let request = it.page.reviewed(&args, &review);
    let card = it.env.fill_card("native", with(&request, json!({"card": made_up_card(), "submit": false})), None, &cancel).await.expect("the card is written");
    assert_eq!(card.at("filled"), &json!(true));
    assert!(!card.to_string().contains("0000000000000000"), "{card}");
    assert_eq!(it.page.observe("[inputs, clicks]").await, json!([3, 0]));

    // The page is protected now: a second fill is a failure that says so, with the code and without the card.
    let failed: Fail = it.env.fill_card("native", with(&request, json!({"card": made_up_card()})), None, &cancel).await.expect_err("used once");
    assert!(failed.secret_tab_protected, "{failed:?}");
    assert!(failed.code.is_some() && failed.secure_code.is_none(), "{failed:?}");
    assert!(!failed.message.contains("0000000000000000") && !format!("{failed:?}").contains("000000"), "{failed:?}");
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_token_fill_failure_names_its_code_and_a_deadline_stops_the_call() {
    let Some(it) = browser(&page_html()).await else { return };
    let cancel = CancellationToken::new();
    let args = with(&it.page.args(), json!({"credentialType": "link_pay_token"}));
    let failed = it
        .env
        .fill_token("native", with(&args, json!({"token": "fixture-only", "merchantAccountId": "acct_fixture"})), None, &cancel)
        .await
        .expect_err("nothing was approved");
    assert!(failed.code.is_some() && !failed.message.contains("fixture-only"), "{failed:?}");
    assert!(!failed.secret_tab_protected);

    let late = it.env.inspect("native", with(&it.page.args(), json!({"phase": "review"})), None, &cancel, Some(Duration::from_millis(1))).await;
    match late {
        Err(failed) => {
            assert!(failed.message.contains("didn't answer in time"), "{failed:?}");
            assert!(cancel.is_cancelled(), "the call that was waited for is told to stop");
        }
        Ok(answer) => assert_eq!(answer.at("supported"), &json!(true), "{answer}"),
    }
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_profile_is_filled_through_the_router_and_a_token_is_not_asked_of_an_extension() {
    let html = r#"<form id="checkout"><fieldset><legend>Contact</legend><input autocomplete="email"></fieldset></form>"#;
    let Some(it) = browser(html).await else { return };
    let cancel = CancellationToken::new();
    let params =
        json!({"tabId": it.page.tab_id, "origin": it.page.origin, "contact": {"name": "Test Buyer", "email": "buyer@example.invalid", "phone": "5550100"}});
    let filled = it.env.fill_profile(params, &cancel, Duration::from_secs(20)).expect("this browser can").await.expect("it answers");
    assert_eq!(filled.at("code"), &json!("filled"), "{filled}");
    // An extension that is not there answers as the JavaScript host does, in words and without a code of the page's.
    let failed = it.env.fill_card("ext-1", json!({"card": made_up_card()}), None, &cancel).await.expect_err("no such browser");
    assert!(failed.code.is_none() && !failed.message.contains("0000000000000000"), "{failed:?}");
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_working_tab_offers_a_handoff_and_gives_it_back() {
    let Some(it) = browser(&page_html()).await else { return };
    assert!(!it.env.tab_paused());
    assert!(it.env.handoff_offer().is_none());
    let turn = turn("chat-1");
    assert!(it.env.offer_handoff(&turn, Some(it.page.tab_id as i64), Some("saved_card_only")).await.is_none());
    let offer = it.env.offer_handoff(&turn, Some(it.page.tab_id as i64), Some("3ds_required")).await.expect("an offer");
    assert!(it.env.tab_paused());
    let (id, bot, chat, _fork) = it.env.handoff_offer().expect("it is held");
    assert_eq!((id.as_str(), bot.as_str(), chat.as_str()), (offer.text("id").expect("an id"), "bot-1", "chat-1"));
    assert!(it.working.checkout().is_some());
    assert!(it.env.release_handoff(&id).await);
    assert!(!it.env.tab_paused());
    assert!(!it.env.release_handoff(&id).await, "an offer is given back once");
    it.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_shop_checkout_of_a_tab_goes_through_the_router_and_a_bad_one_says_why() {
    let Some(it) = browser(&page_html()).await else { return };
    let shop = ShopHost::new(Arc::new(Plain), it.router.clone());
    // The fixture page is no Shop checkout (no WebMCP tools): the answer is the Shop refusal, in its words, with its code.
    let error = shop
        .shop_checkout(&json!(it.page.tab_id), &it.page.origin, "get_checkout", None, Some(Duration::from_secs(20)))
        .await
        .expect_err("no Shop checkout here");
    assert!(error.code().is_some(), "{}", error.message());
    let error =
        shop.shop_checkout(&json!(it.page.tab_id), "https://evil.example", "get_checkout", None, Some(Duration::from_secs(20))).await.expect_err("not Shopify");
    assert_eq!(error.code(), Some("unverified_origin"));
    it.page.close().await;
}

#[test]
fn what_a_secret_was_made_of_is_wiped_from_the_payload_that_carried_it() {
    let mut payload = json!({"card": {"number": "0000000000000000", "expMonth": 3, "cvc": "000"}, "token": "fixture-only", "list": ["a", {"deep": "b"}], "n": 1, "flag": true});
    wipe(&mut payload);
    let said = payload.to_string();
    for gone in ["0000000000000000", "000\"", "fixture-only", "\"a\"", "\"b\""] {
        assert!(!said.contains(gone), "{gone} is still in {said}");
    }
    assert_eq!(payload.at("n"), &json!(1));
    assert_eq!(payload.at("flag"), &json!(true));
    assert_eq!(payload.at("card").at("expMonth"), &json!(3));
}

#[tokio::test]
async fn the_bridge_holds_no_offer_when_the_working_tab_holds_none() {
    let dir = tempfile::tempdir().expect("a folder");
    let engine = engine(dir.path()).await;
    let working = WorkingTab::new(engine);
    struct Nowhere;
    impl bk_payments::feature::Bridge for Nowhere {
        fn turn_of(&self, _: &Arc<bk_core::Workspace>, _: &Arc<bk_core::Turn>) -> bk_payments::agent_env::Turn {
            bk_payments::agent_env::Turn::default()
        }
        fn member(&self, _: &Arc<bk_core::Workspace>, _: &Arc<bk_core::Turn>) -> bool {
            false
        }
        fn owner_only(&self, _: &bk_state::State, _: &bk_state::Chat) -> bool {
            true
        }
        fn offer(&self) -> Option<(String, String, String, String)> {
            Some(("inner".into(), String::new(), String::new(), String::new()))
        }
        fn dismiss(&self, _: &Arc<bk_core::Workspace>, _: &str) {}
    }
    let bridge = BrowserBridge::new(Arc::new(Nowhere), working);
    use bk_payments::feature::Bridge as _;
    assert!(bridge.offer().is_none(), "the offer is the working tab's, not the host's");
}
