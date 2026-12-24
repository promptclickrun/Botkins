//! The client against the real JavaScript link host (`desktop/desktop/link/server.mjs` with the demo
//! backend), started by Node in a temporary folder on a free 127.0.0.1 port: pair, sync, follow, send,
//! change something and get only the change, lose the connection and come back.

mod common;

use std::sync::Arc;

use bk_linkclient::client::LinkState;
use bk_linkclient::enroll::pair;
use bk_linkclient::http::HttpFetch;
use bk_linkclient::keys::PairDevice;
use bk_linkclient::pairing::PairTarget;
use serde_json::{Value, json};

use common::{Host, Seen, client, until};

fn device() -> PairDevice {
    PairDevice { name: "Rust test".into(), platform: "test".into(), ..Default::default() }
}

async fn pair_with(host: &mut Host) -> bk_linkclient::keys::Pairing {
    let code = host.pairing_code().await;
    let http = HttpFetch::new().expect("a transport");
    let target = PairTarget { hosts: vec![host.address()], code, ..Default::default() };
    pair(&http, &target, &device()).await.expect("pairing works")
}

#[tokio::test]
async fn pairs_follows_and_gets_only_the_change() {
    let mut host = Host::start().await;
    let pairing = pair_with(&mut host).await;
    assert_eq!(pairing.hosts.first(), Some(&host.address()), "the address that worked comes first");
    assert!(!pairing.device_id.is_empty());

    let seen = Arc::new(Seen::default());
    let link = client(pairing, seen.options());
    link.start(false);
    until("the first sync", || seen.last_state() == Some(LinkState::Online) && seen.count() > 0).await;
    let first = seen.batches.lock()[0].clone();
    let first_names = first.names();
    assert!(first_names.iter().any(|name| name == "bots"), "a whole snapshot comes first: {first_names:?}");
    assert!(first_names.iter().any(|name| name == "chats"), "{first_names:?}");
    assert!(first.info.is_some_and(|info| !info.versions.is_empty() && !info.resumed));
    let checkpoint = link.checkpoint().expect("a checkpoint after a live sync");
    assert!(!checkpoint.epoch.is_empty() && checkpoint.versions.contains_key("chats"));

    // A change on the computer comes as that change only.
    let before = seen.count();
    let chat = host.change("createChat", json!([host.bot])).await;
    let chat = chat.as_str().expect("a chat id").to_owned();
    until("the new chat", || seen.since(before).iter().any(|batch| batch.parts.contains_key("chats"))).await;
    let changed: Vec<Vec<String>> = seen.since(before).iter().map(|batch| batch.names()).collect();
    for names in &changed {
        assert!(!names.iter().any(|name| name == "bots"), "only the change comes, not the whole state: {changed:?}");
    }
    let rows = seen.since(before).iter().rev().find_map(|batch| batch.parts.get("chats").cloned()).expect("chats");
    assert!(rows.as_array().expect("rows").iter().any(|row| row["id"] == json!(chat)));

    let before = seen.count();
    host.change("renameChat", json!([chat, "Renamed by a test"])).await;
    until("the new title", || {
        seen.since(before).iter().any(|batch| batch.parts.get("chats").is_some_and(|rows| rows.to_string().contains("Renamed by a test")))
    })
    .await;
    for batch in seen.since(before) {
        assert!(!batch.names().iter().any(|name| name == "bots"), "{:?}", batch.names());
    }

    // Watching a chat brings its page; sending a message brings the reply as it is written.
    let before = seen.count();
    link.watch(std::slice::from_ref(&chat), None, None);
    until("the chat page", || seen.since(before).iter().any(|batch| batch.parts.contains_key(&format!("chat:{chat}")))).await;
    let before = seen.count();
    link.call("send", vec![json!(chat), json!("Hello from the Rust client"), json!({})]).await.expect("send works");
    until("the reply", || {
        seen.since(before)
            .iter()
            .any(|batch| batch.parts.get(&format!("chat:{chat}")).is_some_and(|page| page.to_string().contains("Hello from the Rust client")))
    })
    .await;
    until("the run", || {
        seen.since(before).iter().any(|batch| batch.parts.keys().any(|name| name == &format!("run:{chat}") || name == &format!("text:{chat}")))
    })
    .await;
    until("the run to end", || seen.since(before).iter().rev().find_map(|batch| batch.parts.get(&format!("run:{chat}"))).is_some_and(Value::is_null)).await;

    // The computer goes away and comes back: the client goes offline, then is back in step.
    host.ask(json!({"cmd": "close"})).await;
    until("offline", || seen.last_state() == Some(LinkState::Offline)).await;
    host.ask(json!({"cmd": "open"})).await;
    until("online again", || seen.last_state() == Some(LinkState::Online)).await;
    let before = seen.count();
    host.change("renameChat", json!([chat, "Back again"])).await;
    until("the change after the return", || {
        seen.since(before).iter().any(|batch| batch.parts.get("chats").is_some_and(|rows| rows.to_string().contains("Back again")))
    })
    .await;
    for batch in seen.since(before) {
        assert!(!batch.names().iter().any(|name| name == "bots"), "after the return only changes come: {:?}", batch.names());
    }
    link.stop();
    host.finish().await;
}

#[tokio::test]
async fn a_wrong_host_key_is_refused() {
    let mut host = Host::start().await;
    let code = host.pairing_code().await;
    let http = HttpFetch::new().expect("a transport");
    let stranger = bk_linkclient::keys::b64u(&[7u8; 32]);
    let target = PairTarget { hosts: vec![host.address()], code, server_key: Some(stranger), ..Default::default() };
    let error = pair(&http, &target, &device()).await.expect_err("a computer with another key is refused");
    assert_eq!(error.code, bk_linkclient::ErrorCode::NotFound);
    assert_eq!(error.message, "A different computer answered at that address.");
    // The code was not spent on it: the right key still pairs.
    let target = PairTarget { hosts: vec![host.address()], code: host.pairing_code().await, ..Default::default() };
    pair(&http, &target, &device()).await.expect("the real computer pairs");
    host.finish().await;
}

#[tokio::test]
async fn a_wrong_code_is_told_so() {
    let mut host = Host::start().await;
    let _ = host.pairing_code().await;
    let http = HttpFetch::new().expect("a transport");
    let target = PairTarget { hosts: vec![host.address()], code: "AAAAAAAAAAAA".into(), ..Default::default() };
    let error = pair(&http, &target, &device()).await.expect_err("a wrong code");
    assert_eq!(error.code, bk_linkclient::ErrorCode::Code);
    host.finish().await;
}
