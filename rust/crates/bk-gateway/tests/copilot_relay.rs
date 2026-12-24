//! The Copilot relay's caching (`providers/copilot/relay.mjs`): borrowed headers are used for ten minutes, one borrow
//! runs at a time, and GitHub's list of models is kept for half an hour.
mod common;

use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_gateway::{
    Gateway, GatewayOptions, PROMPT_PLACEHOLDER, Redirects, SessionRoute,
    copilot::{Borrow, CopilotApi, CopilotLending, CopilotRelay, LendError, LendFuture, SESSION_HEADER, copilot_api},
    seams::{BoxFuture, Credentials},
};
use common::{Answer, FakeHttp};
use serde_json::json;

const MINUTE: i64 = 60_000;

struct Lender {
    calls: Arc<AtomicUsize>,
    failing: Arc<AtomicUsize>,
    slow: bool,
}

impl Borrow for Lender {
    fn borrow(&self, _model: Option<String>) -> LendFuture<(String, BTreeMap<String, String>)> {
        let number = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        let (failing, slow) = (self.failing.load(Ordering::SeqCst), self.slow);
        Box::pin(async move {
            if slow {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            if failing > 0 {
                return Err(LendError { status: Some(401), message: "not signed in".into() });
            }
            Ok(("https://api.githubcopilot.com/chat/completions".to_owned(), BTreeMap::from([("authorization".to_owned(), format!("Bearer token-{number}"))])))
        })
    }
}

struct Setup {
    relay: Arc<CopilotRelay<Lender>>,
    borrows: Arc<AtomicUsize>,
    failing: Arc<AtomicUsize>,
    clock: Arc<AtomicI64>,
    http: FakeHttp,
}

fn setup(slow: bool, models: Answer) -> Setup {
    let (borrows, failing, clock) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicI64::new(1_000_000)));
    let http = FakeHttp::new(move |_, _| models.clone());
    let at = clock.clone();
    let relay = Arc::new(CopilotRelay::with_clock(
        Lender { calls: borrows.clone(), failing: failing.clone(), slow },
        Arc::new(http.clone()),
        Arc::new(move || at.load(Ordering::SeqCst)),
    ));
    Setup { relay, borrows, failing, clock, http }
}

fn listing() -> Answer {
    Answer::json(
        200,
        &json!({"data": [{"id": "claude-5", "supported_endpoints": ["/v1/messages"]}, {"id": "gpt-6", "supported_endpoints": ["/responses", "/chat/completions"]}, {"id": "old", "supported_endpoints": ["/chat/completions"]}, {"id": ""}, {"name": "x"}]}),
    )
}

#[tokio::test]
async fn borrowed_headers_are_kept_for_ten_minutes() {
    let s = setup(false, listing());
    let first = s.relay.credentials(Some("gpt-6".into()), false).await.expect("lent");
    assert_eq!(first.headers["authorization"], "Bearer token-1");
    assert_eq!(first.at, 1_000_000);
    s.clock.fetch_add(10 * MINUTE - 1, Ordering::SeqCst);
    assert_eq!(s.relay.credentials(None, false).await.expect("lent").headers["authorization"], "Bearer token-1");
    assert_eq!(s.borrows.load(Ordering::SeqCst), 1);
    s.clock.fetch_add(1, Ordering::SeqCst);
    assert_eq!(s.relay.credentials(None, false).await.expect("lent").headers["authorization"], "Bearer token-2", "ten minutes is too old");
}

#[tokio::test]
async fn fresh_and_forget_borrow_again() {
    let s = setup(false, listing());
    s.relay.credentials(None, false).await.expect("lent");
    assert_eq!(s.relay.credentials(None, true).await.expect("lent").headers["authorization"], "Bearer token-2");
    s.relay.forget();
    assert_eq!(s.relay.credentials(None, false).await.expect("lent").headers["authorization"], "Bearer token-3");
    assert_eq!(s.borrows.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn callers_at_the_same_time_share_one_borrow() {
    let s = setup(true, listing());
    let (a, b, c) = tokio::join!(s.relay.credentials(None, false), s.relay.credentials(None, false), s.relay.credentials(None, false));
    assert_eq!([a, b, c].map(|lent| lent.expect("lent").headers["authorization"].clone()), ["Bearer token-1"; 3]);
    assert_eq!(s.borrows.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_failed_borrow_is_not_kept() {
    let s = setup(false, listing());
    s.failing.store(1, Ordering::SeqCst);
    let error = s.relay.credentials(None, false).await.expect_err("refused");
    assert_eq!((error.status, error.message.as_str()), (Some(401), "not signed in"));
    s.failing.store(0, Ordering::SeqCst);
    assert!(s.relay.credentials(None, false).await.is_ok());
    assert_eq!(s.borrows.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn the_model_list_is_kept_for_half_an_hour() {
    let s = setup(false, listing());
    let map = s.relay.endpoints(Some("gpt-6".into())).await;
    assert_eq!(map.len(), 3, "an entry with no id is left out");
    assert_eq!(map["claude-5"], copilot_api("claude-5", &["/v1/messages".to_owned()]));
    assert_eq!(map["gpt-6"], copilot_api("gpt-6", &["/responses".to_owned(), "/chat/completions".to_owned()]));
    assert_eq!(map["old"], CopilotApi::Completions);
    let asked = s.http.requests();
    assert_eq!((asked[0].url.as_str(), asked[0].redirects), ("https://api.githubcopilot.com/models", Redirects::Refuse));
    assert_eq!(asked[0].headers["authorization"], "Bearer token-1");
    s.clock.fetch_add(30 * MINUTE - 1, Ordering::SeqCst);
    s.relay.endpoints(None).await;
    assert_eq!(s.http.requests().len(), 1, "still kept");
    s.clock.fetch_add(1, Ordering::SeqCst);
    s.relay.endpoints(None).await;
    assert_eq!(s.http.requests().len(), 2, "asked again after half an hour");
}

#[tokio::test]
async fn a_list_that_cannot_be_read_is_empty_and_not_kept() {
    let s = setup(false, Answer::json(500, &json!({})));
    assert!(s.relay.endpoints(None).await.is_empty());
    assert!(s.relay.endpoints(None).await.is_empty());
    assert_eq!(s.http.requests().len(), 2, "asked again, not kept");
    let s = setup(false, Answer { status: 200, chunks: vec![b"not json".to_vec()], ..Answer::default() });
    assert!(s.relay.endpoints(None).await.is_empty());
    let s = setup(false, Answer { reject: Some("down".into()), ..Answer::default() });
    assert!(s.relay.endpoints(None).await.is_empty());
    let s = setup(false, listing());
    s.failing.store(1, Ordering::SeqCst);
    assert!(s.relay.endpoints(None).await.is_empty(), "no headers, no list");
}

/// GitHub for an account on the Free plan: it lists its models, chooses `models` in turn for "Auto",
/// and answers a chat.
fn github(models: &'static [&'static str], offered: &'static [&'static str]) -> Setup {
    let mut s = setup(false, listing());
    let clock = s.clock.clone();
    let chosen = Arc::new(AtomicUsize::new(0));
    s.http = FakeHttp::new(move |_, request| {
        if request.url.ends_with("/models") {
            return listing();
        }
        if request.url.ends_with("/models/session") {
            let at = chosen.fetch_add(1, Ordering::SeqCst);
            let until = clock.load(Ordering::SeqCst) / 1000 + 3600;
            return Answer::json(
                200,
                &json!({"available_models": offered, "selected_model": models[at.min(models.len() - 1)], "session_token": format!("made-up-session-{}", at + 1), "expires_at": until}),
            );
        }
        Answer::json(200, &json!({"id": "r", "object": "response", "output": []}))
    });
    let at = s.clock.clone();
    s.relay = Arc::new(CopilotRelay::with_clock(
        Lender { calls: s.borrows.clone(), failing: s.failing.clone(), slow: false },
        Arc::new(s.http.clone()),
        Arc::new(move || at.load(Ordering::SeqCst)),
    ));
    s
}

#[tokio::test]
async fn auto_is_the_model_that_github_chooses_and_is_kept_while_it_is_offered() {
    let s = github(&["gpt-6", "claude-5"], &["gpt-6", "claude-5"]);
    let first = s.relay.auto(false).await.expect("a choice");
    assert_eq!((first.model.as_str(), first.token.as_str()), ("gpt-6", "made-up-session-1"));
    assert!(!format!("{first:?}").contains("made-up-session"), "the token is never shown");
    let asked = &s.http.requests()[0];
    assert_eq!((asked.url.as_str(), asked.method.as_str(), asked.redirects), ("https://api.githubcopilot.com/models/session", "POST", Redirects::Refuse));
    assert_eq!(asked.body, br#"{"auto_mode":{"model_hints":["auto"]}}"#);
    assert_eq!(asked.headers["authorization"], "Bearer token-1");
    assert!(!asked.headers.contains_key(SESSION_HEADER));
    // The API it is spoken to in is the chosen model's.
    assert_eq!(s.relay.endpoints(Some("auto".into())).await["auto"], CopilotApi::Responses);
    assert!(!s.relay.endpoints(Some("gpt-6".into())).await.contains_key("auto"), "only when it is asked for");
    // Used until shortly before it runs out. Then it is renewed, and the model stays.
    s.clock.fetch_add(54 * MINUTE, Ordering::SeqCst);
    assert_eq!(s.relay.auto(false).await.expect("kept"), first);
    s.clock.fetch_add(2 * MINUTE, Ordering::SeqCst);
    let second = s.relay.auto(false).await.expect("renewed");
    assert_eq!((second.model.as_str(), second.token.as_str()), ("gpt-6", "made-up-session-2"));
    let renewal = s.http.requests().into_iter().rfind(|request| request.url.ends_with("/models/session")).expect("a renewal");
    assert_eq!(renewal.headers[SESSION_HEADER], "made-up-session-1");
}

#[tokio::test]
async fn auto_moves_on_when_its_model_is_no_longer_offered() {
    let s = github(&["gpt-6", "claude-5"], &["claude-5"]);
    assert_eq!(s.relay.auto(false).await.expect("a choice").model, "gpt-6");
    s.clock.fetch_add(60 * MINUTE, Ordering::SeqCst);
    assert_eq!(s.relay.auto(false).await.expect("another").model, "claude-5");
    assert_eq!(s.relay.endpoints(Some("auto".into())).await["auto"], CopilotApi::Messages);
}

struct OnlyCopilot(Arc<CopilotRelay<Lender>>);
impl Credentials for OnlyCopilot {
    fn key(&self, _: &str) -> BoxFuture<Option<String>> {
        Box::pin(async { None })
    }
    fn copilot(&self) -> Option<Arc<dyn CopilotLending>> {
        Some(self.0.clone())
    }
}

#[tokio::test]
async fn a_chat_on_auto_goes_to_the_chosen_model_with_its_token() {
    let s = github(&["gpt-6"], &["gpt-6"]);
    let gateway = Gateway::start_with(GatewayOptions::default(), Arc::new(s.http.clone()), None).await.expect("a gateway");
    gateway.set_credentials(Arc::new(OnlyCopilot(s.relay.clone())));
    assert_eq!(gateway.copilot_api("auto").await, Some(CopilotApi::Responses));
    let ask = |path: &str, model: &str| {
        reqwest::Client::new()
            .post(format!("{}/copilot/{path}", gateway.base_url()))
            .header("authorization", format!("Bearer {}", gateway.secret()))
            .json(&json!({"model": model, "input": [{"role": "user", "content": "hi"}]}))
            .send()
    };
    assert_eq!(ask("responses", "auto").await.expect("an answer").status(), 200);
    let sent = s.http.requests().pop().expect("a request");
    assert_eq!(sent.url, "https://api.githubcopilot.com/responses");
    assert_eq!(serde_json::from_slice::<serde_json::Value>(&sent.body).expect("JSON")["model"], "gpt-6");
    assert_eq!(sent.headers[SESSION_HEADER], "made-up-session-1");
    // The harness's own request for a chat: the chat hears which model answers.
    let heard = Arc::new(std::sync::Mutex::new(Vec::new()));
    let hears = heard.clone();
    gateway.timings().set(
        "botkins-0123456789abcdef",
        Arc::new(move |timing| {
            if let bk_gateway::Timing::Answers(model) = timing {
                hears.lock().unwrap().push(model);
            }
        }),
    );
    let route = SessionRoute {
        bridge: Some("botkins-0123456789abcdef".into()),
        prompt: "You are Botkins, the session prompt.".into(),
        routes: BTreeMap::from([("copilot".to_owned(), "/copilot".to_owned())]),
        ..SessionRoute::default()
    };
    gateway.register_session("ses_1", route);
    let as_the_harness = async |model: &str| {
        reqwest::Client::new()
            .post(format!("{}/botkins/c/copilot/responses", gateway.base_url()))
            .header("authorization", format!("Bearer {}", gateway.secret()))
            .header("x-opencode-session-id", "ses_1")
            .json(&json!({"model": model, "stream": true, "instructions": PROMPT_PLACEHOLDER, "input": [{"role": "user", "content": "hi"}]}))
            .send()
            .await
            .expect("an answer")
            .status()
    };
    assert_eq!(as_the_harness("auto").await, 200);
    assert_eq!(as_the_harness("gpt-6").await, 200);
    assert_eq!(*heard.lock().unwrap(), ["gpt-6"]);
    // Another model carries no token.
    assert_eq!(ask("responses", "gpt-6").await.expect("an answer").status(), 200);
    assert!(!s.http.requests().pop().expect("a request").headers.contains_key(SESSION_HEADER));
    // The harness wrote for another API than the chosen model's: said, and not sent.
    let count = s.http.requests().len();
    let refused = ask("v1/messages", "auto").await.expect("an answer");
    assert_eq!(refused.status(), 503);
    assert!(refused.text().await.expect("text").contains("Send the message again."));
    assert_eq!(s.http.requests().len(), count);
    gateway.shutdown().await;
}
