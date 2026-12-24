//! The working tab: one page the person may watch and take over while bots work, run against a scripted DevTools peer.
//! Ported from `desktop/test/working-tab.test.mjs`.

mod common;

use std::sync::Arc;

use bk_browser::{
    engine::{EngineOptions, NativeBrowserEngine},
    working::WorkingTab,
};
use common::ScriptedPane;
use serde_json::{Value, json};
use tokio::sync::oneshot;

/// A working tab on the scripted pane, pointed at the pane's one tab.
async fn setup() -> (Arc<ScriptedPane>, Arc<NativeBrowserEngine>, Arc<WorkingTab>, u64) {
    let pane = ScriptedPane::new();
    let engine = NativeBrowserEngine::new(EngineOptions::default());
    engine.attach_pane(pane.clone());
    engine.ensure_started(None).await.expect("started on the pane");
    let tab_id = engine.active_tab().expect("a tab").id;
    let working = WorkingTab::new(engine.clone());
    working.target("native", Some(tab_id), None, None);
    (pane, engine, working, tab_id)
}

fn said(error: bk_base::Error) -> String {
    error.message().to_owned()
}

fn matches(text: &str, any: &[&str]) -> bool {
    let low = text.to_lowercase();
    any.iter().any(|word| low.contains(word))
}

#[tokio::test]
async fn take_drains_the_active_step_cancels_queued_work_and_fences_both_tool_families() {
    let (_pane, engine, working, tab_id) = setup().await;
    let epoch = working.epoch();
    working.request("show", "viewer", &json!({})).await.expect("shown");
    let (started_to, started) = oneshot::channel::<()>();
    let (finish, finished) = oneshot::channel::<()>();
    let (lane, name) = (working.clone(), "browser_click");
    let step = tokio::spawn(async move {
        lane.run(
            name,
            move |_check| async move {
                let _ = started_to.send(());
                let _ = finished.await;
                Ok(json!("old"))
            },
            None,
            false,
        )
        .await
    });
    started.await.expect("the step began");
    let queued = {
        let lane = working.clone();
        tokio::spawn(async move { lane.run("computer_act", |_| async { panic!("queued click ran") }, None, false).await })
    };
    tokio::task::yield_now().await;
    let (granted_to, mut granted) = oneshot::channel::<Value>();
    let take = {
        let lane = working.clone();
        tokio::spawn(async move {
            let value = lane.request("take", "viewer", &json!({})).await;
            let _ = granted_to.send(value.clone().unwrap_or(Value::Null));
            value
        })
    };
    assert!(matches(&said(queued.await.expect("joined").expect_err("paused")), &["paused"]));
    assert!(matches(&said(working.run("browser_snapshot", |_| async { Ok(json!(1)) }, None, false).await.expect_err("paused")), &["paused"]));
    assert!(granted.try_recv().is_err(), "nothing is granted while a step runs");
    let _ = finish.send(());
    assert!(matches(&said(step.await.expect("joined").expect_err("paused")), &["paused"]));
    let lease = take.await.expect("joined").expect("granted")["lease"].as_str().expect("a lease").to_owned();
    assert!(working.request("input", "someone else", &json!({"events": [], "lease": lease})).await.is_err());
    assert!(matches(&said(working.request("back", "viewer", &json!({"lease": lease})).await.expect_err("asks to confirm")), &["finish", "confirm"]));
    working.request("back", "viewer", &json!({"lease": lease, "confirmed": true})).await.expect("handed back");
    assert_eq!(engine.tab(tab_id).expect("the tab").with(|state| state.ref_map.len()), 0);
    assert!(working.request("input", "viewer", &json!({"events": [], "lease": lease})).await.is_err());
    // A page changed by a person must be read again before a bot acts.
    assert!(matches(&said(working.run("browser_click", |_| async { Ok(json!(1)) }, None, false).await.expect_err("stale")), &["fresh"]));
    let failing = working.run("browser_snapshot", |_| async { Err(bk_base::Error::new("read failed")) }, None, false).await.expect_err("failed");
    assert_eq!(failing.message(), "read failed");
    assert!(matches(&said(working.run("browser_click", |_| async { Ok(json!(1)) }, None, false).await.expect_err("stale")), &["fresh"]));
    working.run("browser_snapshot", |_| async { Ok(json!({"tabId": tab_id})) }, None, false).await.expect("read");
    assert!(matches(&said(working.run("browser_click", |_| async { Ok(json!(1)) }, Some(epoch), false).await.expect_err("changed")), &["changed"]));
    assert_eq!(working.run("browser_click", |_| async { Ok(json!(42)) }, None, false).await.expect("ran"), json!(42));
    assert!(matches(&said(working.run("computer_act", |_| async { Ok(json!(1)) }, None, false).await.expect_err("stale")), &["fresh"]));
    working.run("computer_observe", |_| async { Ok(json!({})) }, None, false).await.expect("observed");
    assert_eq!(working.run("computer_act", |_| async { Ok(json!(2)) }, None, false).await.expect("ran"), json!(2));
}

#[tokio::test]
async fn only_a_requested_tab_is_captured_with_input_checks_and_the_private_lock() {
    let (pane, engine, working, tab_id) = setup().await;
    let before = pane.asked().len();
    assert_eq!(pane.count("Page.captureScreenshot"), 0, "nothing is captured until a viewer asks");
    let first = working.request("show", "viewer", &json!({})).await.expect("shown");
    assert!(first["frame"]["jpeg"].is_string());
    assert!(pane.asked().len() > before);
    let seq = first["frame"]["seq"].clone();
    let again = working.request("frame", "viewer", &json!({"after": seq})).await.expect("frame");
    assert!(again["frame"].get("jpeg").is_none(), "the same picture is not sent twice");
    let lease = working.request("take", "viewer", &json!({})).await.expect("taken")["lease"].as_str().expect("a lease").to_owned();
    let click = json!({"type": "click", "x": 0.5, "y": 0.25});
    assert!(working.request("input", "viewer", &json!({"lease": lease, "events": [click, {"type": "eval"}]})).await.is_err());
    assert!(!pane.asked().iter().any(|(method, _)| method.starts_with("Input.")), "one wrong event stops all of them");
    working.request("input", "viewer", &json!({"lease": lease, "events": [click]})).await.expect("clicked");
    let press = pane.asked().into_iter().find(|(_, params)| params["type"] == "mousePressed").expect("a press");
    assert_eq!((press.1["x"].as_f64(), press.1["y"].as_f64()), (Some(400.0), Some(150.0)));
    engine.tab(tab_id).expect("the tab").with(|state| {
        state.secret_lock =
            Some(bk_browser::engine::SecretLock { origin: "https://shop.test".into(), doc_token: None, has_visible_secret: true, filled_at: 1, serial: 1 })
    });
    let refused = working.request("frame", "viewer", &json!({})).await.expect_err("private");
    assert!(matches(refused.message(), &["private", "secret"]), "{}", refused.message());
    engine.tab(tab_id).expect("the tab").with(|state| state.secret_lock = None);
    engine.drop_tab(tab_id);
    let gone = working.request("frame", "viewer", &json!({})).await.expect_err("closed");
    assert!(matches(gone.message(), &["closed", "available", "changed", "stopped"]), "{}", gone.message());
}
