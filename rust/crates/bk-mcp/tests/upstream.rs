//! The Upstream (one server's connection) against the scripted program.

mod support;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use bk_mcp::client::{Drop as Dropped, Kind, Program, Target};
use bk_mcp::names::Fault;
use bk_mcp::upstream::{Made, Upstream, always_alive};
use serde_json::json;

/// The example program that plays the server. Cargo puts it in `examples` beside its other results, some folders above
/// this test: how many depends on its version.
fn example() -> PathBuf {
    let here = std::env::current_exe().expect("the test's own path");
    let name = format!("examples/scripted_server{}", std::env::consts::EXE_SUFFIX);
    here.ancestors().map(|folder| folder.join(&name)).find(|path| path.exists()).expect("build the example first: cargo test -p bk-mcp builds it")
}

fn made(mode: &str, many: usize) -> Made {
    Made {
        id: "one".into(),
        name: "Scripted".into(),
        key: "key".into(),
        target: Target::Stdio(Program {
            command: example().to_string_lossy().into_owned(),
            args: vec![mode.to_owned(), many.to_string()],
            ..Program::default()
        }),
        version: "1.0.0".into(),
        auth: None,
        search: None,
    }
}

#[tokio::test]
async fn it_opens_once_for_callers_that_come_together_and_shares_one_list() {
    let up = Upstream::new(made("legacy", 250));
    let alive = always_alive();
    let (a, b) = tokio::join!(up.tools(&alive), up.tools(&alive));
    let (a, b) = (a.expect("a list"), b.expect("a list"));
    assert_eq!(a.len(), 254);
    assert!(Arc::ptr_eq(&a, &b), "one pass for both");
    assert!(up.list().is_some());
    up.close().await;
    assert!(up.closed());
    assert!(up.open(&alive).await.is_err(), "closed for good");
}

#[tokio::test]
async fn a_call_gives_the_servers_answer() {
    let up = Upstream::new(made("modern", 0));
    let result = up.call("echo", &json!({"text": "hello"}), &always_alive(), None, None).await.expect("an answer");
    assert_eq!(result["content"][0]["text"], "hello");
    up.close().await;
}

#[tokio::test]
async fn a_program_that_dies_under_a_call_is_let_go_of_and_the_next_call_starts_a_new_one() {
    let up = Upstream::new(made("legacy", 0));
    let alive = always_alive();
    let first = up.open(&alive).await.expect("opens");
    let Err(Fault::Client(error)) = up.call("die", &json!({}), &alive, None, None).await else { panic!("a client failure") };
    assert_eq!(error.kind, Kind::Closed);
    assert_eq!(error.drop, Some(Dropped::Uncertain));
    tokio::time::timeout(Duration::from_secs(5), async {
        while up.link().is_some() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("let go of");
    let again = up.call("echo", &json!({"text": "back"}), &alive, None, None).await.expect("a fresh connection");
    assert_eq!(again["content"][0]["text"], "back");
    assert!(!Arc::ptr_eq(&first, &up.link().expect("open")));
    up.close().await;
}

#[tokio::test]
async fn a_slow_call_is_ended_at_its_own_clock() {
    let up = Upstream::with_limits(made("legacy", 0), 300, 400);
    let started = std::time::Instant::now();
    let error = up.call("slow", &json!({"ms": 5000}), &always_alive(), None, None).await.expect_err("too slow");
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(
        error.to_string().contains("ran past")
            || error.to_string().to_lowercase().contains("timed out")
            || matches!(error, Fault::Client(ref e) if e.kind == Kind::Timeout)
    );
    up.close().await;
}

#[tokio::test]
async fn an_idle_close_leaves_the_upstream_cold_but_usable_and_an_idle_one_sends_nothing() {
    let up = Upstream::new(made("legacy", 0));
    let alive = always_alive();
    let link = up.open(&alive).await.expect("opens");
    up.disconnect(&link, true).await;
    assert!(up.link().is_none());
    assert!(!up.closed());
    let result = up.call("echo", &json!({"text": "warm"}), &alive, None, None).await.expect("connects again");
    assert_eq!(result["content"][0]["text"], "warm");
    up.close().await;
}

#[tokio::test]
async fn closing_while_it_opens_stops_the_attempt() {
    let mut slow = made("legacy", 0);
    slow.target = Target::Stdio(Program { command: "sleep".into(), args: vec!["30".into()], ..Program::default() });
    let up = Upstream::new(slow);
    let alive = always_alive();
    let opening = {
        let up = up.clone();
        tokio::spawn(async move { up.open(&alive).await })
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    tokio::time::timeout(Duration::from_secs(8), up.close()).await.expect("closes in time");
    let outcome = tokio::time::timeout(Duration::from_secs(5), opening).await.expect("ends").expect("joined");
    assert!(outcome.is_err());
}
