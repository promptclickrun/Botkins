//! GitHub's Copilot runtime as Botkins talks to it, against a stand-in program that speaks the same framed JSON-RPC
//! (the real runtime is never started). Ported in part from desktop/test/fake-copilot.mjs and providers.test.mjs.
#![cfg(unix)]
mod common;

use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

use bk_plans::copilot_runtime::{Launch, Runtime};
use common::world::write_program;
use serde_json::{Value, json};

/// The stand-in's head: `reply <json>` writes one framed message; `$id` and `$body` are those of each request.
const HEAD: &str = r#"#!/bin/bash
reply() { local out="$1"; printf 'Content-Length: %s\r\n\r\n%s' "${#out}" "$out"; }
result() { reply "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$1}"; }
failure() { reply "{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{\"code\":$1,\"message\":\"$2\"}}"; }
read_request() {
  len=0
  while IFS= read -r header; do
    header=${header%$'\r'}
    case "$header" in Content-Length:*) len=${header#Content-Length: };; "") break;; esac
  done || return 1
  IFS= read -r -n "$len" body || return 1
  id=${body#*\"id\":}; id=${id%%[!0-9]*}
}
"#;

fn launch(folder: &std::path::Path, script: &str) -> Launch {
    let file = write_program(folder, "copilot", &format!("{HEAD}{script}"));
    Launch {
        file: file.display().to_string(),
        env: BTreeMap::from([("PATH".to_owned(), "/usr/bin:/bin".to_owned())]),
        use_logged_in_user: true,
        ..Launch::default()
    }
}

const SERVE: &str = r#"
while read_request; do
  case "$body" in
    *'"method":"connect"'*) result '{"protocolVersion":4}';;
    *'"method":"status.get"'*) result '{"version":"1.0.5","protocolVersion":4}';;
    *'"method":"auth.getStatus"'*) result '{"isAuthenticated":true,"login":"octocat","copilotPlan":"individual"}';;
    *'"method":"models.list"'*) result '{"models":[{"id":"gpt-5"},{"id":"claude-4"}]}';;
    *'"method":"account.getQuota"'*) result '{"quotaSnapshots":{"chat":{"isUnlimitedEntitlement":true}}}';;
    *'"method":"account.getCurrentAuth"'*) failure -32601 "nope";;
    *'"method":"session.create"'*) result '{"sessionId":"s1"}';;
    *'"method":"session.delete"'*) result '{}';;
    *) failure -32601 "Unhandled method";;
  esac
done
"#;

#[tokio::test(flavor = "multi_thread")]
async fn the_runtime_shakes_hands_and_answers_what_the_plan_screens_ask() {
    let dir = tempfile::tempdir().expect("a folder");
    let runtime = Runtime::start(&launch(dir.path(), SERVE)).await.expect("started");
    assert_eq!(runtime.status().await.expect("status")["version"], "1.0.5");
    let auth = runtime.auth_status().await.expect("auth");
    assert_eq!((auth["login"].as_str(), auth["copilotPlan"].as_str()), (Some("octocat"), Some("individual")));
    let models = runtime.models().await.expect("models");
    assert_eq!(models.iter().filter_map(|model| model["id"].as_str()).collect::<Vec<_>>(), ["gpt-5", "claude-4"]);
    assert_eq!(runtime.quota().await.expect("quota")["quotaSnapshots"]["chat"]["isUnlimitedEntitlement"], true);
    // A runtime that can't say who is signed in is no sign-in, not an error.
    assert_eq!(runtime.current_auth().await, None);
    // A session carries an account flow and is deleted after it.
    let seen = runtime.with_session(|session| async move { Ok(session) }).await.expect("a session");
    assert_eq!(seen, "s1");
    let unknown = runtime.call("nothing.here", None).await.expect_err("unknown");
    assert_eq!(unknown.code, json!(-32601));
    runtime.stop().await;
    assert!(runtime.is_closed());
    let after = runtime.status().await.expect_err("stopped");
    assert_eq!(after.message, "The Copilot runtime stopped.");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_runtime_older_than_connect_is_asked_with_a_ping_and_a_wrong_protocol_is_refused() {
    let dir = tempfile::tempdir().expect("a folder");
    let older = r#"
while read_request; do
  case "$body" in
    *'"method":"connect"'*) failure -32601 "Unhandled method connect";;
    *'"method":"ping"'*) result '{"protocolVersion":4}';;
  esac
done
"#;
    let runtime = Runtime::start(&launch(dir.path(), older)).await.expect("started through a ping");
    runtime.stop().await;
    let other = tempfile::tempdir().expect("a folder");
    let wrong = r#"
while read_request; do result '{"protocolVersion":3}'; done
"#;
    let error = Runtime::start(&launch(other.path(), wrong)).await.err().expect("refused");
    assert!(error.message.starts_with("SDK protocol version mismatch: this client speaks version 4, but the runtime reports version 3."), "{}", error.message);
    assert!(error.message.ends_with("Please update GitHub Copilot."));
}

/// The packages carry GitHub's runtime without Microsoft's sign-in library, so the runtime is told not to look for it.
#[tokio::test(flavor = "multi_thread")]
async fn the_runtime_is_told_to_do_without_microsofts_sign_in_library() {
    let dir = tempfile::tempdir().expect("a folder");
    let script = r#"
while read_request; do
  case "$body" in
    *'"method":"connect"'*) result '{"protocolVersion":4}';;
    *'"method":"status.get"'*) result "{\"signInOff\":\"$COPILOT_ENTRA_DISABLE_ONEAUTH\"}";;
  esac
done
"#;
    let runtime = Runtime::start(&launch(dir.path(), script)).await.expect("started");
    assert_eq!(runtime.status().await.expect("status")["signInOff"], "1");
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_runtime_that_closes_its_output_but_stays_alive_is_reaped_and_its_calls_fail() {
    let dir = tempfile::tempdir().expect("a folder");
    // After the handshake it closes its output and sleeps: it never answers again, and doesn't leave.
    let script = r#"
read_request; result '{"protocolVersion":4}'
read_request
exec >&-
exec sleep 30
"#;
    let runtime = Runtime::start(&launch(dir.path(), script)).await.expect("started");
    let mut exited = runtime.exited();
    let pending = {
        let runtime = runtime.clone();
        tokio::spawn(async move { runtime.status().await })
    };
    let failed = tokio::time::timeout(Duration::from_secs(5), pending).await.expect("the call ends").expect("joined").expect_err("no answer will come");
    assert_eq!(failed.message, "The Copilot runtime stopped.");
    let started = Instant::now();
    runtime.stop().await;
    assert!(started.elapsed() < Duration::from_secs(5), "stop took {:?}", started.elapsed());
    assert!(*exited.borrow_and_update(), "the program is reaped");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_runtime_that_stops_reading_its_input_but_stays_alive_is_reaped_and_its_calls_fail() {
    let dir = tempfile::tempdir().expect("a folder");
    // After the handshake it reads nothing more, so a large message fills the pipe and the write waits.
    let script = r#"
read_request; result '{"protocolVersion":4}'
exec sleep 30
"#;
    let runtime = Runtime::start(&launch(dir.path(), script)).await.expect("started");
    let pending = {
        let runtime = runtime.clone();
        tokio::spawn(async move { runtime.call("big", Some(json!({"pad": "x".repeat(4_000_000)}))).await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    let started = Instant::now();
    runtime.stop().await;
    assert!(started.elapsed() < Duration::from_secs(6), "stop took {:?}", started.elapsed());
    let failed = tokio::time::timeout(Duration::from_secs(5), pending).await.expect("the call ends").expect("joined").expect_err("stopped");
    assert_eq!(failed.message, "The Copilot runtime stopped.");
    assert!(*runtime.exited().borrow());
    let _: Value = json!(null);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_borrowed_request_gives_its_address_and_the_headers_that_say_who_asks_and_nothing_else() {
    let dir = tempfile::tempdir().expect("a folder");
    // On a send, the stand-in does what the runtime does: it asks Botkins to make a model request for the session, with
    // its sign-in in the headers, and with one header nobody asked for.
    let script = r#"
ASK='{"jsonrpc":"2.0","id":900,"method":"llmInference.httpRequestStart","params":{"requestId":"r1","sessionId":"s1","method":"POST","url":"https://api.githubcopilot.com/chat/completions","transport":"http","headers":{"Authorization":["Bearer made-up-token"],"Copilot-Integration-Id":["vscode-chat"],"X-Unrelated":["no"],"Content-Type":["application/json"]}}}'
while read_request; do
  case "$body" in
    *'"method":"connect"'*) result '{"protocolVersion":4}';;
    *'"method":"llmInference.setProvider"'*) result '{}';;
    *'"method":"session.create"'*) result '{"sessionId":"s1"}';;
    *'"method":"session.send"'*) result '{}'; reply "$ASK";;
    *'"method":"session.delete"'*) result '{}';;
  esac
done
"#;
    let mut start = launch(dir.path(), script);
    start.lend = true;
    let runtime = Runtime::start(&start).await.expect("started");
    let session = runtime.open_session(Some("gpt-5")).await.expect("a session");
    let lent = runtime.borrow(&session, Some("gpt-5")).await.expect("a borrow");
    assert_eq!(lent.url, "https://api.githubcopilot.com/chat/completions");
    assert!(lent.headers.keys().all(|name| bk_plans::copilot_runtime::LENT_HEADERS.contains(&name.as_str())), "{:?}", lent.headers);
    assert_eq!(lent.headers.get("authorization").or_else(|| lent.headers.get("Authorization")).map(String::as_str), Some("Bearer made-up-token"));
    assert!(!lent.headers.keys().any(|name| name.eq_ignore_ascii_case("x-unrelated")));
    runtime.delete_session(&session).await;
    runtime.stop().await;
    // A runtime that doesn't lend refuses to.
    let plain = tempfile::tempdir().expect("a folder");
    let runtime = Runtime::start(&launch(plain.path(), SERVE)).await.expect("started");
    let refused = runtime.borrow("s1", None).await.expect_err("not lending");
    assert_eq!(refused.message, "This Copilot runtime does not lend its requests.");
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_names_github_as_the_runtime_does() {
    let dir = tempfile::tempdir().expect("a folder");
    // One that only knows the older name.
    let script = r#"
while read_request; do
  case "$body" in
    *'"method":"connect"'*) result '{"protocolVersion":4}';;
    *'"kind":"githubDotCom"'*) result '{"flowId":"f1","step":{"kind":"open-url"}}';;
    *'"kind":"gitHub"'*) failure -32603 "Unknown login provider kind: gitHub";;
  esac
done
"#;
    let runtime = Runtime::start(&launch(dir.path(), script)).await.expect("started");
    assert_eq!(runtime.login_begin("s1", "web").await.expect("begun")["flowId"], "f1");
    runtime.stop().await;
}

/// The host's one slot, over a stand-in that lends. In its folder: `account` (who a lent header names), `hold` (a
/// lent request waits while it is there), `die` (the next send ends the program) and `log`.
struct OneSlot {
    folder: std::path::PathBuf,
    held: tokio::sync::Mutex<Option<Runtime>>,
}

impl OneSlot {
    fn new(folder: &std::path::Path) -> std::sync::Arc<Self> {
        std::fs::write(folder.join("account"), "one").expect("an account");
        std::sync::Arc::new(Self { folder: folder.into(), held: Default::default() })
    }

    fn file(&self, name: &str) -> std::path::PathBuf {
        self.folder.join(name)
    }

    fn log(&self) -> Vec<String> {
        std::fs::read_to_string(self.file("log")).unwrap_or_default().lines().map(str::to_owned).collect()
    }
}

struct Borrows(std::sync::Arc<OneSlot>);

impl bk_plans::copilot_runtime::Slot for Borrows {
    fn runtime(&self) -> bk_core::BoxFuture<Result<Runtime, bk_base::Error>> {
        let slot = self.0.clone();
        Box::pin(async move {
            let mut held = slot.held.lock().await;
            if let Some(runtime) = held.as_ref().filter(|runtime| !runtime.is_closed()) {
                return Ok(runtime.clone());
            }
            let script = r#"
here=${0%/*}
echo start >> "$here/log"
while read_request; do
  case "$body" in
    *'"method":"connect"'*) result '{"protocolVersion":4}';;
    *'"method":"llmInference.setProvider"'*) result '{}';;
    *'"method":"session.create"'*) result '{"sessionId":"s1"}';;
    *'"method":"session.send"'*)
      echo send >> "$here/log"
      who=$(cat "$here/account")
      [ -e "$here/die" ] && { rm "$here/die"; exit 1; }
      while [ -e "$here/hold" ]; do sleep 0.02; done
      result '{}'
      echo lend >> "$here/log"
      reply "{\"jsonrpc\":\"2.0\",\"id\":900,\"method\":\"llmInference.httpRequestStart\",\"params\":{\"requestId\":\"r1\",\"sessionId\":\"s1\",\"method\":\"POST\",\"url\":\"https://api.githubcopilot.com/responses\",\"transport\":\"http\",\"headers\":{\"Authorization\":[\"Bearer made-up-$who\"]}}}";;
  esac
done
"#;
            let mut start = launch(&slot.folder, script);
            start.lend = true;
            let runtime = Runtime::start(&start).await.map_err(|error| bk_base::Error::new(error.message))?;
            *held = Some(runtime.clone());
            Ok(runtime)
        })
    }
}

fn who(lent: &bk_plans::copilot_runtime::Borrowed) -> &str {
    lent.headers.get("authorization").map(String::as_str).unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn borrows_go_one_after_the_other_and_their_headers_are_never_shown() {
    let dir = tempfile::tempdir().expect("a folder");
    let slot = OneSlot::new(dir.path());
    let lender = bk_plans::copilot_runtime::Lender::default();
    let asking = Borrows(slot.clone());
    let (first, second) = tokio::join!(lender.borrow(&asking, None), lender.borrow(&asking, None));
    let (first, second) = (first.expect("a borrow"), second.expect("a borrow"));
    assert_eq!((who(&first), who(&second)), ("Bearer made-up-one", "Bearer made-up-one"));
    assert_eq!(slot.log(), ["start", "send", "lend", "send", "lend"]);
    let shown = format!("{first:?}");
    assert!(shown.contains("authorization") && !shown.contains("made-up"), "{shown}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_borrow_that_a_sign_in_runs_across_is_made_again_for_the_new_account() {
    let dir = tempfile::tempdir().expect("a folder");
    let slot = OneSlot::new(dir.path());
    let lender = std::sync::Arc::new(bk_plans::copilot_runtime::Lender::default());
    std::fs::write(slot.file("hold"), "").expect("held");
    let borrowing = {
        let (lender, asking) = (lender.clone(), Borrows(slot.clone()));
        tokio::spawn(async move { lender.borrow(&asking, None).await })
    };
    let until = Instant::now() + Duration::from_secs(10);
    while !slot.log().contains(&"send".to_owned()) && Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    std::fs::write(slot.file("account"), "two").expect("another account");
    lender.forget();
    std::fs::remove_file(slot.file("hold")).expect("let go");
    let lent = borrowing.await.expect("joined").expect("a borrow");
    assert_eq!(who(&lent), "Bearer made-up-two");
    assert_eq!(slot.log(), ["start", "send", "lend", "send", "lend"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_runtime_that_dies_under_a_borrow_is_replaced_and_asked_once_more() {
    let dir = tempfile::tempdir().expect("a folder");
    let slot = OneSlot::new(dir.path());
    let lender = bk_plans::copilot_runtime::Lender::default();
    std::fs::write(slot.file("die"), "").expect("it dies");
    let started = Instant::now();
    let lent = lender.borrow(&Borrows(slot.clone()), None).await.expect("a borrow on the new one");
    assert_eq!(who(&lent), "Bearer made-up-one");
    assert_eq!(slot.log(), ["start", "send", "start", "send", "lend"]);
    assert!(started.elapsed() < Duration::from_secs(20), "the lost borrow fails at once: {:?}", started.elapsed());
}
