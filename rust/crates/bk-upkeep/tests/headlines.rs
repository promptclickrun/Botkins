//! The public headline fetcher on scripted answers, against what the JavaScript `fetchHeadlines` returned for the same answers
//! (`tests/generate.mjs`, golden `headlines.json.gz`): titles, addresses, dates, the balance between publishers, redirects and refusals.

use std::{fs, sync::Arc, time::Duration};

use bk_base::{Error, Json, Value, json};
use bk_upkeep::{
    feed::{Fetch, Head, Options, PublicFeed, Response, body_wanted, fetch_headlines},
    passes::Fut,
};
use tokio_util::sync::CancellationToken;

/// The answers of the case, by address. A missing address is a 404, as in the JavaScript.
struct Scripted {
    answers: serde_json::Map<String, Value>,
}

impl Fetch for Scripted {
    fn get<'a>(&'a self, url: &'a str, max_bytes: usize, domains: &'a [String]) -> Fut<'a, bk_base::Result<Response>> {
        Box::pin(async move {
            let head_of = |status: u16| Head { status, location: None, content_type: None, content_length: None, url: None };
            let Some(answer) = self.answers.get(url) else { return Ok(Response { head: head_of(404), body: Vec::new() }) };
            let (head, body) = match answer {
                Value::String(body) => (Head { content_type: Some("application/rss+xml".into()), ..head_of(200) }, body.clone()),
                other => (
                    Head {
                        status: other.number("status").map_or(200, |status| status as u16),
                        location: other.text("location").map(str::to_owned),
                        content_type: other.text("type").filter(|kind| !kind.is_empty()).map(str::to_owned),
                        content_length: other.number("length"),
                        url: other.text("url").map(str::to_owned),
                    },
                    other.text("body").unwrap_or_default().to_owned(),
                ),
            };
            if !(300..400).contains(&head.status) && body_wanted(&head, max_bytes, domains) && body.len() > max_bytes {
                return Err(Error::new("Feed exceeds byte limit."));
            }
            Ok(Response { body: if body_wanted(&head, max_bytes, domains) { body.into_bytes() } else { Vec::new() }, head })
        })
    }
}

fn feeds_of(value: &Value) -> Vec<PublicFeed> {
    // A list entry that is not a feed (a number, a missing field) is skipped by the JavaScript.
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|feed| {
            let domains = feed.get("domains")?.as_array()?;
            Some(PublicFeed {
                publisher: feed.text("publisher")?.to_owned(),
                url: feed.text("url")?.to_owned(),
                domains: domains.iter().filter_map(|domain| domain.as_str().map(str::to_owned)).collect(),
            })
        })
        .collect()
}

#[tokio::test]
async fn headlines_match_the_javascript() {
    // Compressed, because some answers in it are longer than the host reads.
    let path = format!("{}/tests/golden/headlines.json.gz", env!("CARGO_MANIFEST_DIR"));
    let cases: Vec<Value> = serde_json::from_reader(flate2::read::GzDecoder::new(fs::File::open(&path).expect("the golden"))).expect("JSON");
    let now = 1_797_336_000_000_i64;
    let mut bad = Vec::new();
    for case in &cases {
        let args = case.list("a");
        let name = args[0].as_str().unwrap_or_default();
        let options = &args[3];
        let limit = options.get("limit").and_then(Value::as_f64).map_or(100, |limit| limit.trunc() as i64);
        let answers = args[2].as_object().cloned().unwrap_or_default();
        let fetch: Arc<dyn Fetch> = Arc::new(Scripted { answers });
        let got = fetch_headlines(
            fetch,
            Options { now, limit, timeout: Duration::from_secs(8), max_bytes: 1024 * 1024, feeds: feeds_of(&args[1]) },
            &CancellationToken::new(),
        )
        .await;
        let got = got.map(|stories| {
            Value::Array(
                stories
                    .iter()
                    .map(|story| json!({"title": story.title, "url": story.url, "publisher": story.publisher, "publishedAt": story.published_at, "feedUrl": story.feed_url}))
                    .collect(),
            )
        });
        let want = case.get("r").cloned().ok_or_else(|| case.text("err").unwrap_or_default().to_owned());
        match (got, want) {
            (Ok(got), Ok(want)) if got == want => {}
            (Ok(got), Ok(want)) => {
                let (want, got) = (want.as_array().cloned().unwrap_or_default(), got.as_array().cloned().unwrap_or_default());
                let at = (0..want.len().max(got.len())).find(|i| want.get(*i) != got.get(*i)).unwrap_or(0);
                bad.push(format!(
                    "{name}: {} want, {} got; first difference at {at}\n   want {:?}\n   got  {:?}",
                    want.len(),
                    got.len(),
                    want.get(at),
                    got.get(at)
                ));
            }
            (got, want) => bad.push(format!("{name}: want {want:?}, got {got:?}")),
        }
    }
    assert!(bad.is_empty(), "{} of {} differ:\n{}", bad.len(), cases.len(), bad.join("\n"));
    assert!(cases.len() > 30);
}
