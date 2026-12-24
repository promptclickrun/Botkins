//! The submit guard around a card fill: what may reach the card processor, as
//! `desktop/test/native-browser.test.mjs` checks it. The browser is a pair of channels.

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use bk_base::{Json, Value, json};
use bk_browser::{
    cdp::CdpClient,
    guard::{ArmOptions, GuardOptions, NavigationGuard},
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
    let mut browser = Browser { said, tells };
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
