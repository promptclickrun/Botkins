//! The paired browser extension: what it reports, the asks that wait for it, the few answers a bot may be told. Ported from
//! `desktop/test/browser-working-tab.test.mjs` and `browser-extension.test.mjs` (the parts that do not need a Link server).

mod common;

use std::{sync::Arc, time::Duration};

use base64::Engine as _;
use bk_browser::extension::{BrowserTools, MAX_TAB_JPEG};
use common::{Devices, asks};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

fn fixture() -> (Arc<BrowserTools>, Arc<Devices>) {
    let devices = ["live", "offline", "paused", "old", "member"]
        .iter()
        .map(|id| {
            let mut device = Devices::browser(id, &format!("Browser {id}"), json!({"enabled": *id != "paused", "tabViewV1": *id != "old"}));
            if *id == "member" {
                device["memberId"] = json!("m");
            }
            device
        })
        .collect();
    let dir = Devices::new(devices);
    dir.offline.lock().push("offline".into());
    let tools = Arc::new(BrowserTools::new(dir.clone()));
    tools.set_state("live", &json!({"enabled": true, "batchV1": true, "tabViewV1": true})).expect("a browser");
    (tools, dir)
}

fn frame() -> Value {
    json!({"action": "frame", "tabId": 7})
}

fn input() -> Value {
    json!({"action": "input", "tabId": 7, "events": [{"type": "text", "text": "private"}]})
}

fn jpeg(size: usize) -> String {
    let mut bytes = vec![255, 216, 255];
    bytes.extend(std::iter::repeat_n(0, size - 5));
    bytes.extend([255, 217]);
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

async fn error_of(tools: &BrowserTools, device: &str, args: Value) -> String {
    tools.working_tab(device, &args, None).await.expect_err("refused").message().to_owned()
}

#[tokio::test(start_paused = true)]
async fn tab_control_needs_a_live_enabled_owner_extension_by_id_and_is_never_a_public_tool() {
    let (tools, _) = fixture();
    let listed: Vec<(String, Option<bool>, Option<bool>)> =
        tools.list_devices().iter().map(|d| (d["id"].as_str().unwrap_or("").to_owned(), d["tabViewV1"].as_bool(), d["batchV1"].as_bool())).collect();
    assert_eq!(listed, vec![("live".into(), Some(true), Some(true)), ("old".into(), None, None)]);
    assert!(!tools.tools().iter().any(|tool| tool["name"] == "screen.tab"));
    let said = tools.call("screen.tab", &frame(), None, None, None).await.expect_err("no such tool");
    assert!(said.message().contains("no browser tool"), "{}", said.message());
    for id in ["", "Browser live", "offline", "paused", "member", "old"] {
        assert!(error_of(&tools, id, frame()).await.contains("Connect"), "{id}");
    }
    for args in [
        Value::Null,
        json!({"action": "navigate", "tabId": 7}),
        json!({"action": "frame", "tabId": 0}),
        json!({"action": "frame", "tabId": 1.1}),
        json!({"action": "frame", "tabId": "7"}),
        json!({"action": "input", "tabId": 7, "events": null}),
        json!({"action": "input", "tabId": 7, "events": vec![Value::Null; 257]}),
    ] {
        assert!(error_of(&tools, "live", args.clone()).await.contains("Invalid"), "{args}");
    }
    assert!(tools.asks_for("live").is_empty());
}

#[tokio::test(start_paused = true)]
async fn input_has_one_stable_sync_id_no_cached_text_and_no_replay_after_settlement() {
    let (tools, _) = fixture();
    let asking = tools.clone();
    let mut with_extra = input();
    with_extra["other"] = json!("discard");
    let pending = tokio::spawn(async move { asking.working_tab("live", &with_extra, None).await });
    let ask = asks(&tools, "live", 1).await.remove(0);
    assert_eq!(ask["tool"], "screen.tab");
    assert_eq!(ask["args"], input());
    assert!(tools.asks_for("old").is_empty());
    let mut version = 0;
    let mut next = || {
        version += 1;
        version
    };
    let first = tools.view("live", &json!({}), &mut next);
    let (first_json, first_v) = first.part("asks").map(|(json, v)| (json.to_owned(), v)).expect("the asks");
    let second = tools.view("live", &json!({}), &mut next);
    assert_eq!(second.part("asks").map(|(json, v)| (json.to_owned(), v)), Some((first_json.clone(), first_v)), "one id across syncs");
    assert_eq!(serde_json::from_str::<Value>(&first_json).expect("JSON"), json!([ask]));
    assert!(tools.answer("old", &ask["id"], &json!({"ok": true})).is_err());
    tools.answer("live", &ask["id"], &json!({"ok": true, "result": {"ok": true, "text": "private"}})).expect("answered");
    assert_eq!(pending.await.expect("joined").expect("answered"), json!({"ok": true}));
    let after = tools.view("live", &json!({}), &mut next);
    assert_eq!(after.part("asks").map(|(json, _)| json.to_owned()).as_deref(), Some("[]"));
    assert!(tools.answer("live", &ask["id"], &json!({"ok": true})).is_err());
    for action in ["release", "back"] {
        let asking = tools.clone();
        let mut args = input();
        args["action"] = json!(action);
        let next = tokio::spawn(async move { asking.working_tab("live", &args, None).await });
        let request = asks(&tools, "live", 1).await.remove(0);
        assert_eq!(request["args"], json!({"action": action, "tabId": 7}));
        tools.answer("live", &request["id"], &json!({"ok": true, "result": {"ok": true, "closed": true, "text": "private"}})).expect("answered");
        let want = if action == "back" { json!({"ok": true, "closed": true}) } else { json!({"ok": true}) };
        assert_eq!(next.await.expect("joined").expect("answered"), want);
    }
}

#[tokio::test(start_paused = true)]
async fn only_bounded_jpeg_envelopes_and_fixed_errors_reach_the_viewer() {
    let (tools, _) = fixture();
    let send = |args: Value, answer: Value| {
        let tools = tools.clone();
        async move {
            let asking = tools.clone();
            let pending = tokio::spawn(async move { asking.working_tab("live", &args, None).await });
            let ask = asks(&tools, "live", 1).await.remove(0);
            tools.answer("live", &ask["id"], &answer).expect("answered");
            pending.await.expect("joined")
        }
    };
    let good = json!({"width": 1280, "height": 800, "jpeg": jpeg(MAX_TAB_JPEG)});
    let mut with_title = good.clone();
    with_title["title"] = json!("private");
    assert_eq!(send(frame(), json!({"ok": true, "result": with_title})).await.expect("a frame"), good);
    let mut bad_ones = vec![
        json!({"width": 0}),
        json!({"height": 0.1}),
        json!({"jpeg": jpeg(MAX_TAB_JPEG + 1)}),
        json!({"jpeg": format!("data:image/jpeg;base64,{}", jpeg(6))}),
        json!({"jpeg": "/9j/!"}),
    ];
    for bad in bad_ones.drain(..) {
        let mut result = good.clone();
        for (key, value) in bad.as_object().into_iter().flatten() {
            result[key] = value.clone();
        }
        let said = send(frame(), json!({"ok": true, "result": result})).await.expect_err("refused");
        assert!(said.message().contains("tab request"), "{}", said.message());
    }
    let said = send(input(), json!({"ok": false, "error": "private"})).await.expect_err("refused");
    assert!(!said.message().contains("private"));
    let said = send(input(), json!({"ok": true, "result": {}})).await.expect_err("refused");
    assert!(said.message().contains("tab request"));
}

#[tokio::test(start_paused = true)]
async fn stopping_losing_the_capability_and_time_clear_pending_input_without_retry() {
    let (tools, _) = fixture();
    let cancel = CancellationToken::new();
    let asking = tools.clone();
    let stop = cancel.clone();
    let pending = tokio::spawn(async move { asking.working_tab("live", &input(), Some(&stop)).await });
    let _ = asks(&tools, "live", 1).await;
    cancel.cancel();
    assert_eq!(pending.await.expect("joined").expect_err("stopped").message(), "Stopped.");
    assert!(tools.asks_for("live").is_empty());
    assert_eq!(tools.working_tab("live", &input(), Some(&cancel)).await.expect_err("stopped").message(), "Stopped.");
    let queue: Vec<_> = (0..24)
        .map(|_| {
            let asking = tools.clone();
            tokio::spawn(async move { asking.working_tab("live", &input(), None).await })
        })
        .collect();
    let _ = asks(&tools, "live", 24).await;
    assert!(error_of(&tools, "live", input()).await.contains("Too many"));
    tokio::time::sleep(Duration::from_millis(8001)).await;
    for pending in queue {
        let said = pending.await.expect("joined").expect_err("timed out");
        assert!(said.message().contains("timed out"), "{}", said.message());
    }
    assert!(tools.asks_for("live").is_empty());
    let asking = tools.clone();
    let last = tokio::spawn(async move { asking.working_tab("live", &input(), None).await });
    let _ = asks(&tools, "live", 1).await;
    tools.set_state("live", &json!({"tabViewV1": "true"})).expect("a browser");
    let said = last.await.expect("joined").expect_err("unavailable");
    assert!(said.message().contains("unavailable"), "{}", said.message());
    assert!(tools.asks_for("live").is_empty());
}

fn extension() -> (Arc<BrowserTools>, Arc<Devices>) {
    let dir = Devices::new(vec![Devices::browser("ext", "Chrome (Work)", json!({}))]);
    let tools = Arc::new(BrowserTools::new(dir.clone()));
    (tools, dir)
}

#[tokio::test(start_paused = true)]
async fn a_browser_reports_state_and_its_tools_come_and_go_with_it() {
    let (tools, dir) = extension();
    assert!(tools.set_state("nobody", &json!({})).is_err());
    tools.set_state("ext", &json!({"enabled": true, "mode": "all", "browser": "Chrome", "profile": "Work", "version": "0.1.0"})).expect("state");
    assert_eq!(tools.tools().len(), 16);
    assert!(tools.tools().iter().all(|tool| tool["source"] == "browser"));
    let listed = tools.call("browser_list", &json!({}), None, None, None).await.expect("listed");
    assert_eq!(listed["browsers"].as_array().map(Vec::len), Some(1));
    assert_eq!(listed["browsers"][0]["name"], "Chrome (Work)");
    assert_eq!(listed["browsers"][0]["profile"], "Work");
    assert!(*dir.woke.lock() > 0, "a waiting browser is woken");
    tools.set_state("ext", &json!({"enabled": false, "mode": "all"})).expect("state");
    assert!(tools.tools().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_tool_call_goes_to_the_extension_and_comes_back_and_a_batch_needs_the_new_extension() {
    let (tools, dir) = extension();
    tools.set_state("ext", &json!({"enabled": true, "mode": "all", "browser": "Chrome", "profile": "Work"})).expect("state");
    let asking = tools.clone();
    let tabs = tokio::spawn(async move { asking.call("browser_tabs", &json!({"browser": "Work"}), Some("alfie"), Some("c1"), None).await });
    let ask = asks(&tools, "ext", 1).await.remove(0);
    assert_eq!(
        (ask["tool"].as_str(), ask["deviceId"].as_str(), ask["botId"].as_str(), ask["chatId"].as_str()),
        (Some("browser_tabs"), Some("ext"), Some("alfie"), Some("c1"))
    );
    assert!(ask["args"].get("browser").is_none(), "the choice of browser stays on the host");
    tools
        .answer(
            "ext",
            &ask["id"],
            &json!({"ok": true, "result": {"mode": "all", "tabs": [{"id": 42, "title": "GitHub", "url": "https://github.com", "active": true}]}}),
        )
        .expect("answered");
    assert_eq!(tabs.await.expect("joined").expect("a result")["tabs"][0]["id"], 42);

    // A picture comes as a file the extension uploaded: the host names the real path and nothing else.
    let asking = tools.clone();
    let shot = tokio::spawn(async move { asking.call("browser_screenshot", &json!({"tabId": 42}), None, None, None).await });
    let ask = asks(&tools, "ext", 1).await.remove(0);
    dir.files.lock().push(("ext".into(), "upload-1".into(), "/data/uploads/tab-42.jpg".into()));
    tools
        .answer("ext", &ask["id"], &json!({"ok": true, "result": {"tabId": 42, "url": "https://github.com", "format": "jpeg", "uploadId": "upload-1"}}))
        .expect("answered");
    let shot = shot.await.expect("joined").expect("a picture");
    assert_eq!(shot["path"], "/data/uploads/tab-42.jpg");
    assert!(shot.get("uploadId").is_none());
    let asking = tools.clone();
    let lost = tokio::spawn(async move { asking.call("browser_screenshot", &json!({"tabId": 42}), None, None, None).await });
    let ask = asks(&tools, "ext", 1).await.remove(0);
    tools.answer("ext", &ask["id"], &json!({"ok": true, "result": {"path": "someone-elses"}})).expect("answered");
    assert_eq!(lost.await.expect("joined").expect_err("refused").message(), "The browser screenshot didn't arrive.");

    let batch = json!({"tabId": 42, "steps": [{"action": "wait", "text": "Ready"}], "verify": [{"selector": "#qty", "value": "2"}]});
    assert_eq!(tools.call("browser_batch", &batch, None, None, None).await.expect_err("old").message(), "Update the extension for local batches.");
    tools.set_state("ext", &json!({"enabled": true, "mode": "all", "batchV1": true})).expect("state");
    assert_eq!(tools.devices()[0]["browser"]["batchV1"], true);
    let asking = tools.clone();
    let args = batch.clone();
    let pending = tokio::spawn(async move { asking.call("browser_batch", &args, None, None, None).await });
    let ask = asks(&tools, "ext", 1).await.remove(0);
    assert_eq!(ask["args"], batch);
    tools.answer("ext", &ask["id"], &json!({"ok": true, "result": {"ok": false, "verified": false, "tabId": 42}})).expect("answered");
    assert_eq!(pending.await.expect("joined").expect("a result")["ok"], false);
}

#[tokio::test(start_paused = true)]
async fn an_extension_that_does_not_answer_ends_the_call_with_the_words_the_bot_reads() {
    let (tools, _) = extension();
    tools.set_state("ext", &json!({"enabled": true})).expect("state");
    let asking = tools.clone();
    let pending = tokio::spawn(async move { asking.call("browser_tabs", &json!({}), None, None, None).await });
    let _ = asks(&tools, "ext", 1).await;
    let said = pending.await.expect("joined").expect_err("timed out");
    assert_eq!(said.message(), "Browser \"Chrome (Work)\" didn't answer in time. Check that Chrome/Edge is open and the Botkins extension is connected.");
    assert!(tools.asks_for("ext").is_empty());
    assert_eq!(tools.call("browser_tabs", &json!("not an object"), None, None, None).await.expect_err("refused").message(), "The arguments must be an object.");
}

#[tokio::test(start_paused = true)]
async fn a_payment_review_tells_the_extension_the_purchase_key_and_nothing_else_in_its_place() {
    let (tools, _) = extension();
    tools.set_state("ext", &json!({"enabled": true, "mode": "all"})).expect("state");
    let key = format!("botkins_{}", "a".repeat(64));
    for (phase, sent, expected) in [
        (json!("review"), key.clone(), Some(key.clone())),
        (json!("review"), "not-a-key".to_owned(), None),
        (json!("review"), format!("botkins_{}", "A".repeat(64)), None),
        (Value::Null, key.clone(), None),
    ] {
        let asking = tools.clone();
        let payload = json!({"tabId": 7, "phase": phase, "credentialType": "card", "idempotencyKey": sent});
        let pending = tokio::spawn(async move { asking.payment_inspect(&json!("ext"), &payload, None).await });
        let ask = asks(&tools, "ext", 1).await.remove(0);
        assert_eq!(ask["args"].get("idempotencyKey").and_then(Value::as_str), expected.as_deref(), "{phase} {sent}");
        tools.answer("ext", &ask["id"], &json!({"ok": true, "result": {"supported": false}})).expect("answered");
        pending.await.expect("joined").expect("an answer");
    }
}

#[tokio::test(start_paused = true)]
async fn secure_fill_sends_the_values_once_returns_only_known_keys_and_leaves_nothing_behind() {
    let (tools, dir) = extension();
    tools.set_state("ext", &json!({"enabled": true, "mode": "all", "browser": "Chrome", "profile": "Direct"})).expect("state");
    let (email, pass) = ("SENTINEL_LINK_EMAIL_a7c31f@example.test", "SENTINEL_LINK_PASS_9d2e4b!");
    let payload = json!({
        "tabId": 70, "origin": "https://portal.example.test", "submit": true,
        "fields": [
            {"key": "LoginModel.Email", "kind": "text", "value": email},
            {"key": "LoginModel.Password", "kind": "password", "value": pass, "bogus": 1},
        ],
    });
    let asking = tools.clone();
    let args = payload.clone();
    let pending = tokio::spawn(async move { asking.secure_fill(&json!("ext"), &args, None).await });
    let ask = asks(&tools, "ext", 1).await.remove(0);
    assert_eq!(ask["tool"], "secure.fill");
    assert_eq!(
        ask["args"]["fields"],
        json!([
            {"key": "LoginModel.Email", "kind": "text", "value": email},
            {"key": "LoginModel.Password", "kind": "password", "value": pass},
        ])
    );
    // The ask a secret travels in is made fresh each time and never kept in a cached view.
    let mut version = 0;
    let mut next = || {
        version += 1;
        version
    };
    let shown = tools.view("ext", &json!({}), &mut next);
    assert!(shown.part("asks").is_some_and(|(json, _)| json.contains(pass)), "the extension is sent the value");
    tools
        .answer(
            "ext",
            &ask["id"],
            &json!({"ok": true, "result": {"filled": ["LoginModel.Email", "LoginModel.Password", "NotAsked"], "missing": [], "submitted": true, "leakedFieldIgnoredByHost": "should-be-stripped"}}),
        )
        .expect("answered");
    let done = pending.await.expect("joined").expect("filled");
    assert_eq!(done, json!({"filled": ["LoginModel.Email", "LoginModel.Password"], "missing": [], "submitted": true}));
    assert!(tools.asks_for("ext").is_empty());
    let after = tools.view("ext", &json!({}), &mut next);
    let kept = after.part("asks").map(|(json, _)| json.to_owned()).unwrap_or_default();
    assert!(!kept.contains(email) && !kept.contains(pass) && kept == "[]", "{kept}");
    assert!(*dir.woke.lock() > 0);

    // An invalid payload and an arbitrary refusal never echo what the extension says.
    assert_eq!(tools.secure_fill(&json!("ext"), &json!({"tabId": 1}), None).await.expect_err("refused").message, "Invalid secure fill payload.");
    let asking = tools.clone();
    let pending = tokio::spawn(async move { asking.secure_fill(&json!("ext"), &payload, None).await });
    let ask = asks(&tools, "ext", 1).await.remove(0);
    tools.answer("ext", &ask["id"], &json!({"ok": false, "code": "ambiguous_field", "error": pass, "fieldKeys": ["a.b", "bad key", "c"]})).expect("answered");
    let refused = pending.await.expect("joined").expect_err("refused");
    assert_eq!(refused.message, "Refused secure fill: multiple matching input fields were found on the page.");
    assert_eq!(refused.secure_code.as_deref(), Some("ambiguous_field"));
    assert_eq!(refused.field_keys, Some(vec!["a.b".to_owned(), "c".to_owned()]));
    assert!(!refused.message.contains(pass));
}

#[tokio::test(start_paused = true)]
async fn the_view_of_a_browser_holds_only_what_the_extension_may_know() {
    let (tools, _) = extension();
    tools.set_state("ext", &json!({"enabled": true})).expect("state");
    let mut version = 0;
    let mut next = || {
        version += 1;
        version
    };
    let meta = json!({"app": "botkins", "version": "0.17.16", "name": "Host", "serverId": "s", "protocol": 1, "capabilities": ["browser-v1", "computer-use-model-v1", "avatar-generation-v2"], "chats": ["private"]});
    let view = tools.view("ext", &meta, &mut next);
    assert_eq!(view.names, vec!["meta".to_owned(), "asks".to_owned()]);
    let shown: Value = serde_json::from_str(view.part("meta").expect("meta").0).expect("JSON");
    assert_eq!(shown["capabilities"], json!(["browser-v1"]));
    assert_eq!(shown["you"], json!({"kind": "browser", "deviceId": "ext"}));
    assert!(shown.get("chats").is_none());
}
