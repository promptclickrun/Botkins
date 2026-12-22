//! `RemoteHosts` against the real JavaScript link host: the keys a paired computer is kept by, and the
//! rules each with the failure that would break it: a wrong host key is refused; a call that went out is
//! not sent twice unless it may be; a computer that is off costs only a rare look; a slow computer never
//! holds up another; an answer of one computer never lands under another's ids.

mod common;

use std::sync::Arc;
use std::time::Duration;

use bk_fleet::{Bound, PairInput};
use common::*;
use serde_json::{Value, json};

#[tokio::test]
async fn the_keys_of_a_paired_computer_are_kept_wrapped_in_the_same_file_and_shape() {
    let mut host = Host::start().await;
    let folder = tempfile::tempdir().expect("a folder");
    let hosts = hosts_in(folder.path(), Probe::new(), true);
    let id = pair_with(&hosts, &mut host).await;
    let file = folder.path().join("remote-hosts.json");
    let text = std::fs::read_to_string(&file).expect("the file is written");
    // `JSON.stringify(…, null, 2)`, and the keys in the JS's order.
    assert!(text.starts_with("{\n  \"current\": null,\n  \"unified\": false,\n  \"hosts\": [\n    {\n      \"name\": "), "{text}");
    let saved: Value = serde_json::from_str(&text).expect("JSON");
    assert_eq!(saved["joins"], json!([]));
    let entry = &saved["hosts"][0];
    assert_eq!(entry.as_object().unwrap().keys().collect::<Vec<_>>(), ["name", "addedAt", "pairing"]);
    assert!(entry["addedAt"].as_u64().is_some());
    // The pairing is there only as `wrapped`, and the secret key is not in the file in the clear.
    assert_eq!(entry["pairing"].as_object().unwrap().keys().collect::<Vec<_>>(), ["wrapped"]);
    let opened = Reverse.unwrap_text(entry["pairing"]["wrapped"].as_str().unwrap());
    let pairing: Value = serde_json::from_str(&opened).expect("the pairing is JSON");
    assert_eq!(pairing["serverId"], json!(id));
    let secret = pairing["secretKey"].as_str().expect("a secret key");
    assert!(!text.contains(secret), "the secret key is not written in the clear");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    }
    // Opened again, the computer is still paired; and a program that has no protection reads none of it.
    let again = hosts_in(folder.path(), Probe::new(), true);
    assert_eq!(again.list().len(), 1);
    assert_eq!(again.list()[0]["id"], json!(id));
    assert_eq!(hosts_in(folder.path(), Probe::new(), false).list().len(), 0, "a wrapped credential is not read without its protection");
    // Kept as it is in a trial run's own folder, and then not read by a program that wraps.
    let trial = tempfile::tempdir().expect("a folder");
    let plain = hosts_in(trial.path(), Probe::new(), false);
    let mut other = Host::start().await;
    pair_with(&plain, &mut other).await;
    let kept: Value = serde_json::from_str(&std::fs::read_to_string(trial.path().join("remote-hosts.json")).unwrap()).unwrap();
    assert_eq!(kept["hosts"][0]["pairing"].as_object().unwrap().keys().collect::<Vec<_>>(), ["plain"]);
    assert_eq!(hosts_in(trial.path(), Probe::new(), true).list().len(), 0);
    host.finish().await;
    other.finish().await;
}

#[tokio::test]
async fn a_computer_with_a_wrong_host_key_is_refused() {
    let mut host = Host::start().await;
    let code = host.pairing_code().await;
    let folder = tempfile::tempdir().expect("a folder");
    let hosts = hosts_in(folder.path(), Probe::new(), true);
    let wrong = bk_linkclient::keys::b64u(&[7u8; 32]);
    let link = format!("botkins://pair?v=1&h={}&c={code}&k={wrong}", host.address());
    let error = hosts.pair(&PairInput { link: Some(link), ..Default::default() }).await.expect_err("the key is not the computer's");
    assert!(!error.message().is_empty());
    assert!(hosts.list().is_empty(), "nothing was stored");
    let saved = std::fs::read_to_string(folder.path().join("remote-hosts.json")).unwrap_or_default();
    assert!(!saved.contains("sealed:"), "no credential was kept");
    host.finish().await;
}

#[tokio::test]
async fn a_call_that_went_out_is_not_sent_twice_unless_it_may_be() {
    let mut host = Host::start().await;
    let folder = tempfile::tempdir().expect("a folder");
    let fetch = Probe::new();
    let hosts = hosts_in(folder.path(), fetch.clone(), true);
    let id = pair_with(&hosts, &mut host).await;
    hosts.use_host(Some(&id)).expect("the computer is used");
    until("online", || state_of(&hosts, &id).as_deref() == Some("online")).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let before = fetch.calls.load(std::sync::atomic::Ordering::SeqCst);
    *fetch.lose_next_answer.lock() = true;
    let error = hosts.call("createChat", vec![json!(host.bot)]).await.expect_err("the answer was lost");
    // The answer never came, so the action may or may not have gone through: it says the computer cannot be reached, and does not go again.
    assert!(error.message().ends_with("can't be reached right now."), "{}", error.message());
    assert_eq!(fetch.calls.load(std::sync::atomic::Ordering::SeqCst) - before, 1, "an action is never sent again");
    let before = fetch.calls.load(std::sync::atomic::Ordering::SeqCst);
    *fetch.lose_next_answer.lock() = true;
    let news =
        hosts.call("link.sync", vec![json!({"epoch": "", "have": {}, "watch": [], "wait": 0, "templateVersion": 2})]).await.expect("a repeated read works");
    assert!(news.into_json().get("epoch").is_some());
    assert!(fetch.calls.load(std::sync::atomic::Ordering::SeqCst) - before >= 2, "a read is sent again");
    hosts.stop_all();
    host.finish().await;
}

#[tokio::test]
async fn a_computer_that_is_off_costs_only_a_rare_look_and_a_slow_one_holds_up_no_other() {
    let mut on = Host::start().await;
    let mut off = Host::start().await;
    let mut slow = Host::start().await;
    let folder = tempfile::tempdir().expect("a folder");
    let fetch = Probe::new();
    let hosts = hosts_in(folder.path(), fetch.clone(), true);
    let (on_id, off_id, slow_id) = (pair_with(&hosts, &mut on).await, pair_with(&hosts, &mut off).await, pair_with(&hosts, &mut slow).await);
    off.close().await;
    fetch.delay(&slow.address(), Duration::from_secs(60));
    let (off_before, slow_before) = (fetch.seen(&off.address()), fetch.seen(&slow.address()));
    hosts.set_unified(true);
    // The computer that is on is followed at once, though two others are off and slow.
    let started = std::time::Instant::now();
    until("the computer that is on", || state_of(&hosts, &on_id).as_deref() == Some("online")).await;
    assert!(started.elapsed() < Duration::from_secs(15), "the others did not hold it up");
    let answer = tokio::time::timeout(
        Duration::from_secs(10),
        hosts.call_host(&on_id, "link.sync", vec![json!({"epoch": "", "have": {}, "watch": [], "wait": 0, "templateVersion": 2})]),
    )
    .await
    .expect("a call to it is answered")
    .expect("an answer");
    assert!(answer.into_json().get("epoch").is_some());
    // Over the next while, the computer that is off is looked for a few times only (the waits grow), and the slow one is not asked again and again.
    tokio::time::sleep(Duration::from_secs(4)).await;
    let looks = fetch.seen(&off.address()) - off_before;
    assert!((1..=10).contains(&looks), "the off computer was looked for {looks} times");
    assert!(fetch.seen(&slow.address()) - slow_before <= 6, "the slow computer was asked {} times", fetch.seen(&slow.address()) - slow_before);
    assert_ne!(state_of(&hosts, &off_id).as_deref(), Some("online"));
    assert_ne!(state_of(&hosts, &slow_id).as_deref(), Some("online"));
    hosts.stop_all();
    on.finish().await;
    off.finish().await;
    slow.finish().await;
}

#[tokio::test]
async fn an_answer_of_one_computer_never_lands_under_another_computers_ids() {
    let mut first = Host::start().await;
    let mut second = Host::start().await;
    let folder = tempfile::tempdir().expect("a folder");
    let hosts = hosts_in(folder.path(), Probe::new(), true);
    let (a, b) = (pair_with(&hosts, &mut first).await, pair_with(&hosts, &mut second).await);
    hosts.set_unified(true);
    until("both online", || state_of(&hosts, &a).as_deref() == Some("online") && state_of(&hosts, &b).as_deref() == Some("online")).await;
    // Both demo computers have the same bots and ids, so an answer under the wrong computer could not be told by its bots: one chat is made on the first only.
    let chat_ids = |wanted: &str| -> Vec<String> {
        let entries = hosts.unified_entries(&json!({}));
        let entry = entries.iter().find(|(meta, _)| meta["id"] == json!(wanted));
        entry
            .and_then(|(_, snapshot)| snapshot["chats"].as_array())
            .map(|chats| chats.iter().filter_map(|chat| chat["id"].as_str().map(str::to_owned)).collect())
            .unwrap_or_default()
    };
    until("both have chats", || !chat_ids(&a).is_empty() && !chat_ids(&b).is_empty()).await;
    let (before_a, before_b) = (chat_ids(&a), chat_ids(&b));
    let made = hosts.call_host(&a, "createChat", vec![json!(first.bot)]).await.expect("a chat is made on the first").into_json();
    let made = made.as_str().map(str::to_owned).or_else(|| made["id"].as_str().map(str::to_owned)).expect("the new chat's id");
    until("the new chat is on the first", || chat_ids(&a).contains(&made)).await;
    assert!(!before_a.contains(&made));
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(chat_ids(&b), before_b, "the second computer's chats did not change");
    assert!(!chat_ids(&b).contains(&made), "the first computer's chat is not under the second");
    // A call held for one computer is refused once the window has moved to the other: it reaches neither.
    hosts.set_unified(false);
    hosts.use_host(Some(&a)).expect("the first is used");
    until("the first is online", || state_of(&hosts, &a).as_deref() == Some("online")).await;
    let held = hosts.bind().expect("bound to the first");
    assert!(held.still());
    hosts.use_host(Some(&b)).expect("the second is used");
    assert!(!held.still());
    let error = Bound::call(&*held, "createChat", vec![json!(first.bot)]).await.expect_err("it is refused");
    assert!(error.message().starts_with("You switched computers, so nothing was sent to "), "{}", error.message());
    hosts.stop_all();
    first.finish().await;
    second.finish().await;
}

#[allow(dead_code)]
fn _arc(_: Arc<()>) {}

trait UnwrapText {
    fn unwrap_text(&self, wrapped: &str) -> String;
}

impl UnwrapText for Reverse {
    fn unwrap_text(&self, wrapped: &str) -> String {
        bk_fleet::Protect::unwrap(self, wrapped).expect("the wrapping is ours")
    }
}
