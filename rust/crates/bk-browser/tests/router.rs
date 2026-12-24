//! The router: paired extensions first, the built-in browser on request or as a fallback, and who may use what. Ported from the
//! `BrowserRouter` part of `desktop/test/native-browser.test.mjs` and the "agent recovery" test of `page-readiness.test.mjs`. The built-in
//! browser here is the scripted DevTools peer.

mod common;

use std::sync::Arc;

use async_trait::async_trait;
use bk_base::Error;
use bk_browser::{
    engine::{EngineOptions, NativeBrowserEngine},
    router::{Access, BrowserRouter, Context, Extension},
    secure::{FillOptions, SecureError},
};
use common::ScriptedPane;
use parking_lot::Mutex;
use serde_json::{Value, json};

/// How the stub answers a call.
type Answer = Arc<dyn Fn(&str, &Value) -> Result<Value, Error> + Send + Sync>;

/// A paired browser that answers from a script and keeps what it was asked.
struct Stub {
    devices: Mutex<Vec<Value>>,
    calls: Mutex<Vec<(String, Value)>>,
    answer: Mutex<Option<Answer>>,
}

impl Stub {
    fn new(devices: Vec<Value>) -> Arc<Self> {
        Arc::new(Self { devices: Mutex::new(devices), calls: Mutex::new(Vec::new()), answer: Mutex::new(None) })
    }
    fn chrome() -> Arc<Self> {
        Self::new(vec![json!({"id": "ext-1", "name": "Chrome", "kind": "extension", "batchV1": true})])
    }
    fn names(&self) -> Vec<String> {
        self.calls.lock().iter().map(|(name, _)| name.clone()).collect()
    }
}

#[async_trait]
impl Extension for Stub {
    fn devices(&self) -> Vec<Value> {
        self.devices.lock().clone()
    }
    async fn call(&self, name: &str, args: Value, _context: &Context) -> Result<Value, Error> {
        self.calls.lock().push((name.to_owned(), args.clone()));
        if let Some(answer) = self.answer.lock().clone() {
            return answer(name, &args);
        }
        let tab = args.get("tabId").cloned().unwrap_or(json!(42));
        match name {
            "browser_tabs" => Ok(json!({"tabs": [{"id": 42, "active": true, "url": "https://example.com"}]})),
            "browser_batch" => {
                Ok(json!({"tabId": args["tabId"], "ok": true, "completedSteps": args["steps"].as_array().map_or(0, Vec::len), "verified": true}))
            }
            "browser_click" if args["ref"] == "bad" => Err(Error::new("not found")),
            _ => Ok(json!({"ok": true, "via": "extension", "name": name, "input": args, "tabId": tab})),
        }
    }
    async fn secure_fill(&self, device_id: &Value, payload: &Value, _context: &Context) -> Result<Value, SecureError> {
        Ok(json!({"ok": true, "deviceId": device_id, "args": payload}))
    }
}

/// A router over the stub and (when asked) the built-in browser on the scripted pane.
async fn router(stub: &Arc<Stub>, native: bool) -> (BrowserRouter, Arc<ScriptedPane>) {
    let pane = ScriptedPane::new();
    let engine = NativeBrowserEngine::new(EngineOptions::default());
    engine.attach_pane(pane.clone());
    let held = stub.clone();
    let source: Arc<dyn Fn() -> Option<Arc<dyn Extension>> + Send + Sync> = Arc::new(move || Some(held.clone() as Arc<dyn Extension>));
    (BrowserRouter::new(source, Some(engine), Arc::new(move || native)), pane)
}

fn chat(bot: &str, chat: &str) -> Context {
    Context { bot_id: Some(bot.into()), chat_id: Some(chat.into()), ..Context::default() }
}

async fn error_of(router: &BrowserRouter, name: &str, args: Value, context: &Context) -> String {
    router.call(name, &args, context).await.expect_err("refused").message().to_owned()
}

#[tokio::test]
async fn browser_list_says_which_browser_is_the_default_and_what_each_can_do() {
    let stub = Stub::chrome();
    let (both, _) = router(&stub, true).await;
    let listed = both.call("browser_list", &json!({}), &Context::default()).await.expect("listed");
    let browsers = listed["browsers"].as_array().expect("a list");
    assert_eq!(browsers.len(), 2);
    let ext = browsers.iter().find(|b| b["kind"] == "extension").expect("the extension");
    let native = browsers.iter().find(|b| b["kind"] == "native").expect("the built-in browser");
    assert_eq!((&ext["default"], &ext["supportsCredentialFill"]), (&json!(true), &json!(true)));
    assert_eq!((&native["default"], &native["supportsCredentialFill"]), (&json!(false), &json!(true)));
    assert_eq!(ext["persistent"], true);
    let (alone, _) = router(&Stub::new(Vec::new()), true).await;
    let listed = alone.call("browser_list", &json!({}), &Context::default()).await.expect("listed");
    assert_eq!(listed["browsers"].as_array().map(Vec::len), Some(1));
    assert_eq!((&listed["browsers"][0]["kind"], &listed["browsers"][0]["default"]), (&json!("native"), &json!(true)));
}

#[tokio::test]
async fn a_snapshot_asked_with_an_open_is_a_second_call_to_the_extension() {
    let stub = Stub::chrome();
    let (router, _) = router(&stub, false).await;
    let opened =
        router.call("browser_open", &json!({"url": "https://example.com", "snapshot": true, "maxChars": 2000}), &Context::default()).await.expect("opened");
    assert_eq!(opened["via"], "extension");
    assert_eq!(opened["snapshot"]["name"], "browser_snapshot");
    assert_eq!(stub.names(), vec!["browser_open", "browser_snapshot"]);
    let calls = stub.calls.lock().clone();
    assert!(calls[0].1.get("snapshot").is_none());
    assert_eq!(calls[1].1["maxChars"], 2000);
}

#[tokio::test]
async fn the_paired_extension_is_the_default_and_the_built_in_browser_is_asked_for_by_name_or_is_the_fallback() {
    let stub = Stub::chrome();
    let (router, _) = router(&stub, true).await;
    let first = router.call("browser_open", &json!({"url": "https://example.com"}), &Context::default()).await.expect("opened");
    assert_eq!(first["via"], "extension");
    let native = router.call("browser_tabs", &json!({"browser": "native"}), &Context::default()).await.expect("tabs");
    assert_eq!(native["kind"], "native");
    assert_eq!(stub.calls.lock().len(), 1, "the built-in browser was not asked of the extension");

    let (without, _) = router_without_extension().await;
    assert!(!without.tools(false, false).is_empty());
    assert_eq!(without.call("browser_tabs", &json!({}), &Context::default()).await.expect("tabs")["kind"], "native");
}

async fn router_without_extension() -> (BrowserRouter, Arc<ScriptedPane>) {
    router(&Stub::new(Vec::new()), true).await
}

#[tokio::test]
async fn the_built_in_browser_is_for_an_interactive_owner_and_payments_stay_apart() {
    let (router, _) = router_without_extension().await;
    let devices = router.devices(false, false);
    assert_eq!(devices.len(), 1);
    assert_eq!((&devices[0]["id"], &devices[0]["kind"], &devices[0]["supportsCredentialFill"]), (&json!("native"), &json!("native"), &json!(true)));
    assert!(router.devices(true, false).is_empty());
    assert!(router.devices(false, true).is_empty());

    let payload = json!({"tabId": 1, "origin": "https://example.com"});
    let said = |access: Access| {
        let router = &router;
        let payload = &payload;
        async move { router.secure_fill(&json!("native"), payload, access, &Context::default(), FillOptions::default()).await.expect_err("refused").message }
    };
    assert_eq!(said(Access { unattended: true, ..Access::default() }).await, "The built-in browser is only available in interactive owner chats.");
    assert_eq!(said(Access { member: true, ..Access::default() }).await, "Browser tools are restricted to the host owner.");
    // A checkout that was not given cannot quietly use a paired tab.
    for failed in [
        router.payment_inspect(&json!("native"), &payload, &Context::default()).await.expect_err("refused").message,
        router.payment_lpt_fill(&json!("native"), &payload, &Context::default()).await.expect_err("refused").message,
        router.payment_card_fill(&json!("native"), &payload, &Context::default()).await.expect_err("refused").message,
    ] {
        assert!(failed.contains("Chromium extension"), "{failed}");
    }
}

#[tokio::test]
async fn members_get_nothing_and_an_unattended_turn_gets_no_eval_cdp_or_built_in_browser() {
    let stub = Stub::chrome();
    let (router, _) = router(&stub, true).await;
    assert!(router.tools(false, true).is_empty());
    let member = Context { member: true, ..Context::default() };
    assert!(error_of(&router, "browser_open", json!({"url": "https://example.com"}), &member).await.contains("restricted to the host owner"));
    let names: Vec<String> = router.tools(true, false).iter().filter_map(|tool| tool["name"].as_str().map(str::to_owned)).collect();
    assert!(!names.iter().any(|name| name == "browser_eval" || name == "browser_cdp"));
    let unattended = Context { unattended: true, ..Context::default() };
    let only = "only available in interactive owner chats";
    assert!(error_of(&router, "browser_open", json!({"browser": "native", "url": "https://example.com"}), &unattended).await.contains(only));
    assert!(error_of(&router, "browser_eval", json!({"expression": "1"}), &unattended).await.contains(only));
    assert!(stub.calls.lock().is_empty());
}

#[tokio::test]
async fn a_batch_over_an_extension_runs_one_step_at_a_time_and_stops_at_the_first_failure() {
    let stub = Stub::new(vec![json!({"id": "ext-1", "name": "Chrome", "kind": "extension"})]);
    let (router, _) = router(&stub, false).await;
    let out = router
        .call(
            "browser_batch",
            &json!({"steps": [{"action": "type", "ref": "e1", "text": "hi"}, {"action": "click", "ref": "bad"}, {"action": "click", "ref": "e3"}]}),
            &Context::default(),
        )
        .await
        .expect("a result");
    assert_eq!(out["ok"], false);
    assert_eq!(out["completedSteps"], 1);
    assert_eq!(out["results"].as_array().map(Vec::len), Some(2));
    assert_eq!(stub.names(), vec!["browser_tabs", "browser_type", "browser_tabs", "browser_click"]);
    assert_eq!(stub.calls.lock()[3].1["tabId"], 42);
    let said =
        error_of(&router, "browser_batch", json!({"steps": [{"action": "click", "ref": "e1"}], "verify": [{"text": "Done"}]}), &Context::default()).await;
    assert!(said.contains("Update the extension"), "{said}");
    assert_eq!(stub.calls.lock().len(), 4, "a check the old extension can't make is refused before any write");
}

#[tokio::test]
async fn a_chat_keeps_its_browser_and_tab_and_never_falls_back_when_it_goes() {
    let stub = Stub::new(vec![json!({"id": "old"}), json!({"id": "new", "batchV1": true})]);
    let (router, _) = router(&stub, false).await;
    let here = chat("a", "c");
    router.call("browser_open", &json!({"browser": "new", "url": "https://example.com"}), &here).await.expect("opened");
    router.call("browser_batch", &json!({"steps": [{"action": "wait", "ms": 10}], "verify": [{"text": "Done"}]}), &here).await.expect("batch");
    assert_eq!(stub.calls.lock().len(), 2);
    let second = stub.calls.lock()[1].clone();
    assert_eq!((second.0.as_str(), &second.1["browser"], &second.1["tabId"]), ("browser_batch", &json!("new"), &json!(42)));
    router.call("browser_snapshot", &json!({}), &chat("a", "other")).await.expect("snapshot");
    let third = stub.calls.lock()[2].clone();
    assert_eq!(third.1["browser"], "old");
    assert!(third.1.get("tabId").is_none());
    stub.devices.lock().pop();
    assert!(error_of(&router, "browser_click", json!({"ref": "e1"}), &here).await.contains("offline"));
    assert_eq!(stub.calls.lock().len(), 3);
    router.forget_pins(|key| !key.contains("\"c\""));
    router.call("browser_snapshot", &json!({}), &here).await.expect("a chat without a pin takes the browser that is left");
    assert_eq!(stub.calls.lock().len(), 4);
}

#[tokio::test]
async fn a_failed_wait_or_unverified_reply_is_refused_and_snapshot_changes_stay_with_the_tab() {
    let stub = Stub::new(vec![json!({"id": "new", "batchV1": true})]);
    let (router, _) = router(&stub, false).await;
    let elements = Arc::new(Mutex::new(vec![json!({"ref": "e1", "name": "A"}), json!({"ref": "e2", "name": "B"})]));
    let shown = elements.clone();
    *stub.answer.lock() = Some(Arc::new(move |name, args| {
        let tab = args.get("tabId").cloned().unwrap_or(json!(4));
        if name == "browser_snapshot" {
            Ok(json!({"tabId": tab, "elements": shown.lock().clone(), "text": "constant", "url": "https://example.com"}))
        } else {
            Ok(json!({"tabId": tab, "matched": false, "ok": true, "completedSteps": 1}))
        }
    }));
    assert!(error_of(&router, "browser_wait", json!({"text": "Ready"}), &Context::default()).await.contains("did not match"));
    assert!(
        error_of(&router, "browser_batch", json!({"steps": [{"action": "wait", "ms": 10}], "verify": [{"text": "Ready"}]}), &Context::default())
            .await
            .contains("Unconfirmed")
    );
    let context = Context { chat_id: Some("test".into()), ..Context::default() };
    router.call("browser_snapshot", &json!({}), &context).await.expect("snapshot");
    let changed = vec![json!({"ref": "e1", "name": "A"}), json!({"ref": "e3", "name": "C"})];
    *elements.lock() = changed.clone();
    let delta = router.call("browser_snapshot", &json!({"delta": true}), &context).await.expect("delta");
    assert_eq!(delta["removedRefs"], json!(["e2"]));
    assert_eq!(delta["elements"], json!([changed[1]]));
    assert_eq!(delta["text"], "");
    let other_tab = router.call("browser_snapshot", &json!({"tabId": 7, "delta": true}), &context).await.expect("snapshot");
    assert!(other_tab.get("delta").is_none());
}
