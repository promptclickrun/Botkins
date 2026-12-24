//! The browser as a feature of the host: the calls it answers (asked through the registry as the host asks them), what it does when chats
//! or bots go, and which instruction answers a checkout offer. The rest of the host is a real workspace in a temporary folder.

mod common;

use std::sync::Arc;

use bk_base::{JsonMut, Map, Result, Value, json};
use bk_browser::{
    feature::{Links, install_with},
    working::{Offer, PauseOptions},
};
use bk_core::{Call, Caller, Checkouts, Device, Feature, Headless, Opening, Registry, Workspace};
use bk_state::{Bot, Chat};
use common::{Devices, asks};
use tokio_util::sync::CancellationToken;

struct World {
    ws: Arc<Workspace>,
    registry: Registry,
    browser: Arc<bk_browser::feature::Browser>,
    dir: Arc<Devices>,
    _folder: tempfile::TempDir,
}

fn world() -> World {
    let folder = tempfile::tempdir().expect("a folder");
    let ws = Workspace::open(Opening {
        dir: folder.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        state.add_chat(Chat { id: "chat-1".into(), bot_id: "pip".into(), ..Chat::default() });
    }
    let dir = Devices::new(vec![Devices::browser("ext", "Chrome (Work)", json!({}))]);
    let mut registry = Registry::default();
    let browser = install_with(&ws, &mut registry, Links { directory: dir.clone(), ..Links::default() });
    World { ws, registry, browser, dir, _folder: folder }
}

fn extension() -> Caller {
    Caller { person: "owner".into(), device: Some(Device { id: "ext".into(), kind: "browser".into() }) }
}

impl World {
    async fn ask(&self, caller: Caller, method: &str, args: Vec<Value>) -> Result<Value> {
        let call = Call { ws: self.ws.clone(), method: method.into(), args: args.into(), caller, cancel: CancellationToken::new() };
        self.registry.dispatch(call).unwrap_or_else(|| panic!("{method} is not answered")).await
    }
}

#[tokio::test]
async fn the_calls_the_browser_answers_are_the_five_of_the_javascript_host() {
    let w = world();
    let mut methods: Vec<&str> = w.registry.methods().into_iter().filter(|name| name.contains("rowser") || name.contains("screen")).collect();
    methods.sort_unstable();
    assert_eq!(methods, ["clearNativeBrowserProfile", "link.browser.answer", "link.browser.state", "link.screen.tab", "nativeBrowserStatus"]);
}

#[tokio::test]
async fn the_status_follows_the_setting_and_the_profile_can_be_cleared() {
    let w = world();
    let status = w.ask(Caller::local(), "nativeBrowserStatus", vec![]).await.expect("status");
    assert_eq!(status["enabled"], false);
    assert_eq!(status["running"], false);
    w.ws.write().settings_mut().put("nativeBrowser", true);
    assert_eq!(w.ask(Caller::local(), "nativeBrowserStatus", vec![]).await.expect("status")["enabled"], true);
    w.ask(Caller::local(), "clearNativeBrowserProfile", vec![]).await.expect("cleared");
    assert!(!w.browser.native_browser_busy());
}

#[tokio::test(start_paused = true)]
async fn a_browser_extension_reports_and_answers_through_the_calls_and_only_the_owner_may() {
    let w = world();
    let state = w
        .ask(extension(), "link.browser.state", vec![json!({"enabled": true, "mode": "all", "browser": "Chrome", "profile": "Work", "batchV1": true})])
        .await
        .expect("state");
    assert_eq!(state["browser"], "Chrome");
    assert_eq!(w.browser.paired().tools().len(), 16);
    let member = Caller { person: "member-1".into(), device: Some(Device { id: "ext".into(), kind: "browser".into() }) };
    assert_eq!(w.ask(member, "link.browser.state", vec![json!({})]).await.expect_err("refused").to_string(), "Only the owner can do that.");
    assert_eq!(
        w.ask(Caller::local(), "link.browser.state", vec![json!({})]).await.expect_err("refused").to_string(),
        "Only a browser extension can update browser state."
    );

    let router = w.browser.router().clone();
    let context = bk_browser::router::Context { bot_id: Some("pip".into()), chat_id: Some("chat-1".into()), ..Default::default() };
    let asking = tokio::spawn(async move { router.call("browser_tabs", &json!({}), &context).await });
    let ask = asks(w.browser.paired(), "ext", 1).await.remove(0);
    w.ask(
        extension(),
        "link.browser.answer",
        vec![ask["id"].clone(), json!({"ok": true, "result": {"tabs": [{"id": 42, "url": "https://example.com", "active": true}]}})],
    )
    .await
    .expect("answered");
    assert_eq!(asking.await.expect("joined").expect("tabs")["tabs"][0]["id"], 42);
    assert!(w.ask(extension(), "link.browser.answer", vec![ask["id"].clone(), json!({"ok": true})]).await.is_err(), "an ask is answered once");
    assert!(*w.dir.woke.lock() > 0);
}

#[tokio::test(start_paused = true)]
async fn what_a_chat_pinned_goes_with_the_chat_and_with_the_bot() {
    let w = world();
    w.ask(extension(), "link.browser.state", vec![json!({"enabled": true, "mode": "all"})]).await.expect("state");
    for chat in ["chat-1", "chat-2"] {
        let router = w.browser.router().clone();
        let context = bk_browser::router::Context { bot_id: Some("pip".into()), chat_id: Some(chat.into()), ..Default::default() };
        let asking = tokio::spawn(async move { router.call("browser_snapshot", &json!({}), &context).await });
        let ask = asks(w.browser.paired(), "ext", 1).await.remove(0);
        w.ask(
            extension(),
            "link.browser.answer",
            vec![ask["id"].clone(), json!({"ok": true, "result": {"tabId": 9, "elements": [], "text": "", "url": "https://example.com"}})],
        )
        .await
        .expect("answered");
        asking.await.expect("joined").expect("a page");
    }
    assert_eq!(w.browser.router().pinned_keys().len(), 2);
    let ws = w.ws.clone();
    w.browser.chats_go(&ws, &mut ws.write(), &["chat-1".to_owned()]);
    assert_eq!(w.browser.router().pinned_keys().len(), 1);
    w.browser.bot_goes(&ws, &mut ws.write(), "pip");
    assert!(w.browser.router().pinned_keys().is_empty());
}

#[tokio::test]
async fn a_checkout_offer_is_answered_only_by_the_owners_own_instruction_in_the_chat_it_was_made_in() {
    let w = world();
    let ws = w.ws.clone();
    let options = |extra: Value| -> Map {
        let mut map = json!({"ownerInstruction": true}).as_object().cloned().unwrap_or_default();
        for (key, value) in extra.as_object().into_iter().flatten() {
            map.insert(key.clone(), value.clone());
        }
        map
    };
    let chat = ws.read().chat("chat-1").cloned().expect("chat");
    assert_eq!(w.browser.offer_for(&ws.read(), &chat, &options(json!({}))), None, "nothing is offered");

    // The built-in browser is the scripted pane, with one page.
    w.browser.engine().attach_pane(common::ScriptedPane::new());
    w.browser.engine().ensure_started(None).await.expect("started");
    let tab = w.browser.engine().active_tab().expect("a tab").id;
    w.browser.working().target("native", Some(tab), None, None);
    let offer = Offer { id: "offer-1".into(), tab_id: tab, chat_id: "chat-1".into(), fork_id: None, bot_id: "pip".into(), controlled: false };
    w.browser.working().pause(PauseOptions { checkout: Some(offer), ..PauseOptions::default() }).await.expect("parked");
    assert_eq!(w.browser.offer_for(&ws.read(), &chat, &options(json!({}))).as_deref(), Some("offer-1"));
    assert_eq!(w.browser.offer_for(&ws.read(), &chat, &options(json!({"ownerInstruction": false}))), None, "not the person's instruction");
    for not_the_person in [
        json!({"routineId": "r"}),
        json!({"taskId": "t"}),
        json!({"from": "bot"}),
        json!({"panelId": "p"}),
        json!({"helper": true}),
        json!({"author": {"memberId": "m"}}),
        json!({"also": ["x"]}),
    ] {
        assert_eq!(w.browser.offer_for(&ws.read(), &chat, &options(not_the_person.clone())), None, "{not_the_person}");
    }
    assert_eq!(w.browser.offer_for(&ws.read(), &chat, &options(json!({"ownerInstruction": false, "voiceId": "v"}))).as_deref(), Some("offer-1"), "spoken");
    let mut other = chat.clone();
    other.id = "chat-2".into();
    assert_eq!(w.browser.offer_for(&ws.read(), &other, &options(json!({}))), None, "another chat");
    // The chat goes: its offer is dismissed.
    w.browser.chats_go(&ws, &mut ws.write(), &["chat-1".to_owned()]);
    for _ in 0..50 {
        if w.browser.working().checkout().is_none() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(w.browser.working().checkout().is_none());
}
