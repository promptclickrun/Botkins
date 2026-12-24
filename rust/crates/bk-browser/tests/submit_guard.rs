//! The submit guard around a card fill: what may reach the card processor, as
//! `desktop/test/native-browser.test.mjs` checks it. The browser is a pair of channels.

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use bk_base::{Json, Value, json};
use bk_browser::{
    cdp::{CdpClient, SendOptions},
    guard::{ArmOptions, GuardOptions, NavigationGuard, SubmitGuard},
    policy::Resolver,
};
use tokio::sync::mpsc;

struct Dns;

#[async_trait]
impl Resolver for Dns {
    async fn lookup(&self, _host: &str) -> Result<Vec<String>, String> {
        Ok(vec!["93.184.216.34".to_owned()])
    }
}

struct Browser {
    cdp: CdpClient,
    said: mpsc::Receiver<String>,
    tells: mpsc::Sender<String>,
}

impl Browser {
    /// The next command of the client, answered as done.
    async fn command(&mut self) -> Value {
        let text = tokio::time::timeout(Duration::from_secs(2), self.said.recv()).await.expect("a command").expect("an open pipe");
        let command: Value = serde_json::from_str(&text).expect("a JSON command");
        self.tells.send(json!({"id": command.at("id"), "sessionId": "S1", "result": {}}).to_string()).await.expect("an open pipe");
        command
    }

    /// What the guard does with a background POST.
    async fn post(&mut self, request: &str, url: &str, body: &str) -> String {
        let params = json!({"requestId": request, "resourceType": "XHR", "request": {"url": url, "method": "POST", "postData": body}});
        self.tells.send(json!({"method": "Fetch.requestPaused", "sessionId": "S1", "params": params}).to_string()).await.expect("an open pipe");
        let command = self.command().await;
        assert_eq!(command.at("params").text("requestId"), Some(request));
        command.text("method").expect("a method").to_owned()
    }
}

#[tokio::test]
async fn card_data_reaches_the_named_processor_api_and_nowhere_else() {
    let (out, said) = mpsc::channel(16);
    let (tells, input) = mpsc::channel(16);
    let cdp = CdpClient::from_frames(out, input);
    let mut browser = Browser { cdp: cdp.clone(), said, tells };
    let installing = tokio::spawn({
        let cdp = cdp.clone();
        async move { NavigationGuard::install(&cdp, "S1", GuardOptions::new(Arc::new(Dns))).await }
    });
    assert_eq!(browser.command().await.text("method"), Some("Fetch.enable"));
    let guard = installing.await.expect("a task").expect("a guard");
    let armed = guard
        .arm_submit_guard(ArmOptions {
            expected_origin: json!("https://js.stripe.com"),
            secrets: vec!["4242424242424242".to_owned()],
            card_fill_only: true,
            processor_origins: vec!["https://api.stripe.com".to_owned()],
            ..ArmOptions::default()
        })
        .expect("an armed guard");

    let card = "card[number]=4242424242424242";
    assert_eq!(browser.post("a", "https://api.stripe.com/v1/payment_methods", card).await, "Fetch.continueRequest");
    assert_eq!(browser.post("b", "https://stats.example.com/beacon", "page=checkout").await, "Fetch.failRequest");
    assert_eq!(armed.blocked(), None);
    for (request, url) in [("c", "https://api.stripe.com.example.com/x"), ("d", "http://api.stripe.com/x")] {
        assert_eq!(browser.post(request, url, "n=4242424242424242").await, "Fetch.failRequest");
    }
    assert!(armed.blocked().is_some());
}

/// A guard on session `S1` that watches the submission of the page `F1` of `https://shop.example`, and the browser it talks to.
async fn watching() -> (Browser, NavigationGuard, SubmitGuard) {
    let (out, said) = mpsc::channel(16);
    let (tells, input) = mpsc::channel(16);
    let cdp = CdpClient::from_frames(out, input);
    let mut browser = Browser { cdp: cdp.clone(), said, tells };
    let installing = tokio::spawn(async move { NavigationGuard::install(&cdp, "S1", GuardOptions::new(Arc::new(Dns))).await });
    browser.command().await;
    let guard = installing.await.expect("a task").expect("a guard");
    let armed = guard
        .arm_submit_guard(ArmOptions {
            expected_origin: json!("https://shop.example"),
            main_frame_id: Some("F1".to_owned()),
            secrets: vec!["4242424242424242".to_owned()],
            card_fill_only: true,
            ..ArmOptions::default()
        })
        .expect("an armed guard");
    (browser, guard, armed)
}

impl Browser {
    /// Tells the client of an event, and gives it time to read it: the answer to a command comes after it.
    async fn tell(&mut self, method: &str, params: Value) {
        self.tells.send(json!({"method": method, "sessionId": "S1", "params": params}).to_string()).await.expect("an open pipe");
        let cdp = self.cdp.clone();
        let (answer, _) = tokio::join!(cdp.send("Runtime.evaluate", json!({}), SendOptions::session("S1")), self.command());
        answer.expect("an answer");
    }

    async fn asks_to_go(&mut self, frame: &str, url: &str, reason: &str) {
        self.tell("Page.frameRequestedNavigation", json!({"frameId": frame, "url": url, "reason": reason, "disposition": "currentTab"})).await;
    }
}

/// Whether it ends soon.
async fn ends(wait: impl Future<Output = ()>) -> bool {
    tokio::time::timeout(Duration::from_millis(100), wait).await.is_ok()
}

#[tokio::test]
async fn a_navigation_the_page_asked_for_is_undecided_until_the_browser_comes_to_it() {
    let (mut browser, _guard, armed) = watching().await;
    assert!(ends(armed.decided()).await, "nothing was sent");
    assert!(!ends(armed.leaves()).await, "the page stays");

    browser.asks_to_go("F1", "https://elsewhere.example/pay", "scriptInitiated").await;
    assert!(!ends(armed.leaves()).await);
    assert!(!ends(armed.decided()).await, "the browser has not come to it");
    assert_eq!(armed.blocked(), None);

    let params = json!({"requestId": "a", "networkId": "L1", "frameId": "F1", "resourceType": "Document", "request": {"url": "https://elsewhere.example/pay", "method": "GET"}});
    browser.tells.send(json!({"method": "Fetch.requestPaused", "sessionId": "S1", "params": params}).to_string()).await.expect("an open pipe");
    assert_eq!(browser.command().await.text("method"), Some("Fetch.failRequest"));
    assert!(ends(armed.decided()).await && ends(armed.leaves()).await);
    assert!(armed.blocked().is_some());
    assert!(!armed.expired());
}

#[tokio::test(start_paused = true)]
async fn a_watch_that_ended_by_itself_is_not_one_that_heard_everything() {
    let (_browser, _guard, armed) = watching().await;
    assert!(!armed.expired());
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert!(armed.expired());
}

#[tokio::test(start_paused = true)]
async fn a_watch_does_not_end_while_something_is_on_its_way_to_another_site() {
    let (mut browser, _guard, armed) = watching().await;
    browser.asks_to_go("F1", "https://elsewhere.example/", "scriptInitiated").await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert!(armed.active(), "the browser has not come to it");
    browser.tell("Page.frameStoppedLoading", json!({"frameId": "F1"})).await;
    tokio::time::sleep(Duration::from_millis(1)).await;
    assert!(armed.expired());

    // But not without an end.
    let (mut browser, _guard, armed) = watching().await;
    browser.asks_to_go("F1", "https://elsewhere.example/", "scriptInitiated").await;
    tokio::time::sleep(Duration::from_secs(13)).await;
    assert!(armed.expired());
}

#[tokio::test]
async fn a_navigation_that_comes_to_nothing_or_is_replaced_is_not_waited_for() {
    let (mut browser, guard, armed) = watching().await;
    // Another program takes it, and the page stays.
    browser.asks_to_go("F1", "mailto:shop@shop.example", "scriptInitiated").await;
    assert!(!ends(armed.decided()).await);
    browser.tell("Page.frameStoppedLoading", json!({"frameId": "F1"})).await;
    assert!(ends(armed.decided()).await);
    // The page changes its mind.
    browser.asks_to_go("F1", "https://elsewhere.example/", "scriptInitiated").await;
    assert!(!ends(armed.decided()).await);
    browser.asks_to_go("F1", "https://shop.example/thanks", "scriptInitiated").await;
    assert!(ends(armed.decided()).await && ends(armed.leaves()).await);
    // And back: the last one counts.
    browser.asks_to_go("F1", "https://elsewhere.example/", "scriptInitiated").await;
    assert!(!ends(armed.decided()).await && !ends(armed.leaves()).await);
    guard.notify_navigation_complete();
    assert!(ends(armed.decided()).await && ends(armed.leaves()).await, "the page went on");
    assert!(!armed.active() && !armed.expired());
    assert_eq!(armed.blocked(), None);
}

#[tokio::test]
async fn only_what_would_be_stopped_is_waited_for() {
    let (mut browser, _guard, armed) = watching().await;
    let sent = |id: &str, kind: &str, url: &str, body: &str| json!({"requestId": id, "frameId": "F1", "type": kind, "request": {"url": url, "method": "POST", "postData": body}});
    // A frame of the bank, a statistic, the check of a cross-origin call, and the shop's own.
    browser.asks_to_go("F2", "https://bank.example/check", "scriptInitiated").await;
    browser.tell("Network.requestWillBeSent", sent("1", "Ping", "https://stats.example/", "page=checkout")).await;
    browser.tell("Network.requestWillBeSent", sent("2", "Preflight", "https://stats.example/", "")).await;
    browser.tell("Network.requestWillBeSent", sent("3", "Fetch", "https://shop.example/order", "n=4242424242424242")).await;
    assert!(ends(armed.decided()).await);
    assert!(!ends(armed.leaves()).await);
    // A form of a frame, and the card.
    browser.asks_to_go("F2", "https://elsewhere.example/", "formSubmissionPost").await;
    assert!(!ends(armed.decided()).await);
    browser.tell("Page.frameDetached", json!({"frameId": "F2"})).await;
    assert!(ends(armed.decided()).await);
    browser.tell("Network.requestWillBeSent", sent("4", "Fetch", "https://elsewhere.example/", "n=4242424242424242")).await;
    assert!(!ends(armed.decided()).await);
    browser.tell("Network.loadingFailed", json!({"requestId": "4"})).await;
    assert!(ends(armed.decided()).await);
}
