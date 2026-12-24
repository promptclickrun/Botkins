//! `PriceRefresh` against a made-up price server and a temporary folder (`test/pricing.test.mjs`, "refresh").

use std::{sync::Mutex, time::Duration};

use bk_models::{PriceAnswer, PriceFetch, PriceRefresh, RateTable, pricer};
use serde_json::{Value, json};

/// Answers from a list of canned replies and remembers the `If-None-Match` it was asked with.
struct Server {
    replies: Mutex<Vec<Result<PriceAnswer, String>>>,
    asked: Mutex<Vec<Option<String>>>,
}

impl Server {
    fn new(replies: Vec<Result<PriceAnswer, String>>) -> Self {
        Self { replies: Mutex::new(replies), asked: Mutex::new(Vec::new()) }
    }
}

impl PriceFetch for Server {
    fn fetch(&self, _url: &str, if_none_match: Option<&str>, _timeout: Duration) -> impl Future<Output = Result<PriceAnswer, String>> + Send {
        self.asked.lock().expect("lock").push(if_none_match.map(str::to_owned));
        let reply = self.replies.lock().expect("lock").remove(0);
        async move { reply }
    }
}

fn big() -> Value {
    let mut all = serde_json::Map::new();
    for (at, (key, _)) in RateTable::shipped().iter().enumerate().take(3000) {
        all.insert(format!("{key}-x{at}"), json!({ "mode": "chat", "input_cost_per_token": 0.000005, "output_cost_per_token": 0.000025 }));
    }
    Value::Object(all)
}

fn ok(body: Value, etag: Option<&str>) -> Result<PriceAnswer, String> {
    Ok(PriceAnswer { status: 200, etag: etag.map(str::to_owned), body: Ok(body) })
}

#[tokio::test]
async fn a_fetched_file_replaces_the_snapshot_a_failure_keeps_it_and_an_etag_skips_an_unchanged_file() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let server = Server::new(vec![ok(big(), Some("v1")), Ok(PriceAnswer { status: 304, etag: None, body: Ok(Value::Null) }), Err("offline".into())]);
    let heard = Mutex::new(Vec::<String>::new());
    let log = |line: &str| heard.lock().expect("lock").push(line.to_owned());

    let mut refresh = PriceRefresh::open(dir.path());
    assert_eq!(refresh.source().kind, "shipped");
    refresh.apply(&json!({}));
    assert!(refresh.refresh(&server, 1_000, true, &log).await);
    assert_eq!(refresh.source().kind, "litellm");
    assert_eq!(refresh.source().fetched_at, Some(1_000));
    assert_eq!(pricer().source.as_ref().map(|source| source.kind), Some("litellm"));

    assert!(!refresh.refresh(&server, 2_000, true, &log).await);
    assert_eq!(server.asked.lock().expect("lock").as_slice(), [None, Some("v1".to_owned())]);
    assert_eq!(refresh.source().fetched_at, Some(2_000));

    assert!(!refresh.refresh(&server, 3_000, true, &log).await);
    assert_eq!(heard.lock().expect("lock").as_slice(), ["pricing: couldn't refresh prices (offline); keeping the ones in use"]);

    // A new start reads what was saved: the fetched table and the time of the last answer.
    let again = PriceRefresh::open(dir.path());
    assert_eq!(again.source().kind, "litellm");
    assert_eq!(again.source().fetched_at, Some(2_000));
    assert!(again.pricer(&json!({})).table.len() >= 3000);
    let meta: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("pricing/meta.json")).expect("meta")).expect("json");
    assert_eq!(meta, json!({ "etag": "v1", "fetchedAt": 2_000 }));
}

#[tokio::test]
async fn a_day_old_file_is_not_fetched_again_and_a_broken_one_is_refused() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let server = Server::new(vec![ok(json!({ "a": { "mode": "chat", "input_cost_per_token": 1, "output_cost_per_token": 2 } }), None), ok(big(), None)]);
    let heard = Mutex::new(Vec::<String>::new());
    let log = |line: &str| heard.lock().expect("lock").push(line.to_owned());

    let mut refresh = PriceRefresh::open(dir.path());
    assert!(!refresh.refresh(&server, 5, false, &log).await, "one model is a broken download");
    assert_eq!(heard.lock().expect("lock").as_slice(), ["pricing: couldn't refresh prices (only 1 models); keeping the ones in use"]);
    assert!(!dir.path().join("pricing/prices.json").exists());

    assert!(refresh.refresh(&server, 10, false, &log).await);
    assert!(!refresh.refresh(&server, 10 + 86_399_999, false, &log).await, "fetched less than a day ago");
    assert_eq!(server.asked.lock().expect("lock").len(), 2);
}
