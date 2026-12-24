//! Who may hold the browser: one payment, fill or Shop operation at a time, never together with an ordinary browser call, and a hold that is
//! given back when the task that took it is aborted. A card that was being written stays protected, and nothing is written or clicked again.

mod common;

use std::sync::{Arc, Barrier};

use bk_base::{Value, json};
use bk_browser::router::Context;
use bk_checkout::{payments::Action, shop::run_shop_checkout};
use common::*;

const SHOP_PAGE: &str = include_str!("shop_page.html");

/// A Shop checkout whose tools answer late, so that a call can be caught in the middle.
fn slow_shop(delay_ms: u64) -> String {
    let state = json!({
        "ucp": {"version": "2026-08-25", "status": "success"}, "id": "gid://shopify/Checkout/1", "status": "ready_for_complete", "currency": "USD",
        "line_items": [], "totals": [{"type": "total", "display_text": "Total", "amount": 100}]
    });
    let extra = format!(
        "const held = document.modelContext; const run = held.executeTool.bind(held); held.executeTool = async (...rest) => {{ await new Promise(done => setTimeout(done, {delay_ms})); return run(...rest); }};"
    );
    SHOP_PAGE.replace("__MODE__", "\"single\"").replace("__STATE__", &state.to_string()).replace("__EXTRA__", &extra)
}

fn shop_call(page: &Fixture) -> Value {
    json!({"tabId": page.tab_id, "origin": page.origin, "operation": "get_checkout", "args": {}})
}

#[test]
fn of_racing_payments_and_calls_only_one_side_ever_holds_the_browser() {
    let dir = tempfile::tempdir().expect("a folder");
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
    let engine = runtime.block_on(engine(dir.path()));
    let payments = bk_checkout::payments::NativePayments::new(&engine, None);
    engine.set_payments(payments.clone());
    for round in 0..300 {
        let barrier = Arc::new(Barrier::new(6));
        let attempts: Vec<_> = (0..6)
            .map(|index| {
                let (engine, payments, barrier) = (engine.clone(), payments.clone(), barrier.clone());
                std::thread::spawn(move || {
                    let payment = index % 3 == 0;
                    barrier.wait();
                    // Each side holds what it got until every attempt is made, so that two that passed would be there together.
                    let held: (Option<bk_checkout::payments::Admission<'_>>, Option<bk_browser::engine::CallGuard<'_>>) = if payment {
                        (payments.admit(&engine), None)
                    } else {
                        (None, engine.admit(|| bk_browser::engine::Payments::assert_available(payments.as_ref())).ok())
                    };
                    let took = (payment, held.0.is_some() || held.1.is_some());
                    barrier.wait();
                    took
                })
            })
            .collect();
        let took: Vec<(bool, bool)> = attempts.into_iter().map(|attempt| attempt.join().expect("a thread")).collect();
        let payments_in = took.iter().filter(|(payment, entered)| *payment && *entered).count();
        let calls_in = took.iter().filter(|(payment, entered)| !*payment && *entered).count();
        assert!(payments_in <= 1, "round {round}: {payments_in} payments entered together");
        assert!(payments_in == 0 || calls_in == 0, "round {round}: a payment and {calls_in} calls entered together");
        assert_eq!(engine.in_flight(), 0, "round {round}: a call was left counted");
        assert!(!payments.is_busy(), "round {round}: busy was left on");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn several_shop_operations_started_together_enter_one_at_a_time_and_leave_nothing_behind() {
    let page_html = slow_shop(600);
    let Some(page) = Fixture::serving(move |_| Some(("text/html", page_html.clone())), "/checkouts/cn/fixture", None).await else { return };
    let runs: Vec<_> = (0..4)
        .map(|_| {
            let (engine, payments, call) = (page.engine.clone(), page.payments.clone(), shop_call(&page));
            tokio::spawn(async move { run_shop_checkout(&engine, &payments, &call, &Context::default()).await })
        })
        .collect();
    let mut entered = 0;
    for run in runs {
        match run.await.expect("a task") {
            Ok(_) => entered += 1,
            Err(error) => assert_eq!(error.code.as_deref(), Some("busy"), "{error:?}"),
        }
    }
    assert_eq!(entered, 1, "only one of the callers entered");
    assert_eq!(page.observe("__counts.get").await, json!(1));
    assert_eq!((page.engine.in_flight(), page.payments.is_busy()), (0, false));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_shop_operation_that_is_aborted_in_the_middle_gives_the_browser_back() {
    let page_html = slow_shop(3000);
    let Some(page) = Fixture::serving(move |_| Some(("text/html", page_html.clone())), "/checkouts/cn/fixture", None).await else { return };
    let (engine, payments, call) = (page.engine.clone(), page.payments.clone(), shop_call(&page));
    let task = tokio::spawn(async move { run_shop_checkout(&engine, &payments, &call, &Context::default()).await });
    while !page.payments.is_busy() {
        pause(5).await;
    }
    assert_eq!(page.engine.in_flight(), 1);
    task.abort();
    assert!(task.await.expect_err("aborted").is_cancelled());
    assert_eq!((page.engine.in_flight(), page.payments.is_busy()), (0, false), "the hold was given back");
    // The browser is usable again.
    page.call("browser_tabs", json!({})).await.expect("an ordinary call goes through");
    page.close().await;
}

const SLOW_FIELDS: &str = r#"<input autocomplete="cc-number" oninput="const t = Date.now(); while (Date.now() - t < 2500);"><input autocomplete="cc-exp"><input autocomplete="cc-csc">"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_card_fill_that_is_aborted_in_the_middle_leaves_the_page_protected_and_nothing_is_replayed() {
    let Some(page) = Fixture::new(&format!("<form>{TOTAL}{SLOW_FIELDS}{PAY}</form>")).await else { return };
    let args = page.args();
    let request = with(&page.reviewed(&args, &page.review(json!({})).await), json!({"card": made_up_card(), "submit": true}));
    let (payments, again) = (page.payments.clone(), request.clone());
    let task = tokio::spawn(async move { payments.run(Action::Card, &again, &Context::default()).await });
    // The first write is under way once the card is protected; the page is busy with it.
    while !page.payments.is_locked() {
        pause(5).await;
    }
    task.abort();
    assert!(task.await.expect_err("aborted").is_cancelled());
    assert_eq!((page.engine.in_flight(), page.payments.is_busy()), (0, false), "the hold was given back");
    assert!(page.payments.is_locked(), "a partly filled page stays protected");

    // The same approval is refused, and an ordinary call is refused, while the page finishes what it was told.
    let error = page.card(&request).await.expect_err("the approval is not used again");
    assert!(refused(&error) && !error.message().contains("0000"), "{}", error.message());
    let blocked = page.call("browser_snapshot", json!({"tabId": page.tab_id})).await.expect_err("protected");
    assert!(blocked.message().contains("payment-locked"), "{}", blocked.message());
    pause(3000).await;
    // After the page is free: only the one call that was already under way wrote (its three fields, in one step), nothing was written again, and
    // nothing was clicked.
    let seen = page.observe("[inputs, clicks]").await;
    assert!(seen.at_index(0) <= 3 && seen.at_index(1) == 0, "{seen}");
    let error = page.card(&request).await.expect_err("still refused");
    assert!(refused(&error));
    assert_eq!(page.observe("[inputs, clicks]").await, seen, "nothing was replayed");
    assert!(page.payments.is_locked());
    page.close().await;
}

trait AtIndex {
    fn at_index(&self, index: usize) -> u64;
}

impl AtIndex for Value {
    fn at_index(&self, index: usize) -> u64 {
        self.get(index).and_then(Value::as_u64).unwrap_or(u64::MAX)
    }
}
