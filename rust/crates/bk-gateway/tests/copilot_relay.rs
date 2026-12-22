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
    Redirects,
    copilot::{Borrow, CopilotApi, CopilotLending, CopilotRelay, LendError, LendFuture, copilot_api},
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
