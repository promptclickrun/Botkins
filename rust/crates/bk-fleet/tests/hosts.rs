//! `RemoteHosts` against the real JavaScript link host: the keys a paired computer is kept by, and the
//! rules each with the failure that would break it: a wrong host key is refused; a call that went out is
//! not sent twice unless it may be; a computer that is off costs only a rare look; a slow computer never
//! holds up another; an answer of one computer never lands under another's ids.

mod common;

use std::sync::Arc;
use std::time::Duration;

use bk_fleet::{Bound, PairInput, remote_live::LiveBound};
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
    let unread = hosts_in(folder.path(), Probe::new(), false).list();
    assert_eq!((unread.len(), &unread[0]["state"]), (1, &json!("locked")), "a wrapped credential is not read without its protection");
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

/// A voice call goes on while the connection to its computer is away for a moment, and ends with the view.
#[tokio::test]
async fn a_voice_call_in_the_unified_view_outlasts_a_short_loss_of_the_connection() {
    let mut host = Host::start().await;
    let folder = tempfile::tempdir().expect("a folder");
    let hosts = hosts_in(folder.path(), Probe::new(), true);
    let id = pair_with(&hosts, &mut host).await;
    hosts.set_unified(true);
    until("online", || state_of(&hosts, &id).as_deref() == Some("online")).await;
    let made = hosts.call_host(&id, "createChat", vec![json!(host.bot)]).await.expect("a chat").into_json();
    let chat = made.as_str().map(str::to_owned).or_else(|| made["id"].as_str().map(str::to_owned)).expect("its id");
    let (call, dialog) = (hosts.bind_call(&id).expect("bound for a call"), hosts.bind_host(&id).expect("bound for a dialog"));
    until("the chat is here", || LiveBound::chat(&*call, &chat).is_some()).await;
    assert_eq!(LiveBound::chat(&*call, &chat).expect("the chat")["botId"], json!(host.bot));
    // The window looks elsewhere, and the call asks for its chat again.
    LiveBound::follow(&*call, &chat);
    hosts.watch(&[]);
    LiveBound::follow(&*call, &chat);
    host.close().await;
    until("the connection is lost", || state_of(&hosts, &id).as_deref() != Some("online")).await;
    assert!(call.still(), "the call goes on");
    assert!(!dialog.still(), "what a person chose in a dialog is not sent later");
    hosts.set_unified(false);
    assert!(!call.still(), "without the view there is no call");
    hosts.stop_all();
    host.finish().await;
}

/// A keychain that answers or doesn't.
#[derive(Default)]
struct Keychain(std::sync::atomic::AtomicBool);

impl Keychain {
    fn answers(&self, yes: bool) {
        self.0.store(yes, std::sync::atomic::Ordering::SeqCst);
    }
}

impl bk_fleet::Protect for Keychain {
    fn wrap(&self, text: &str) -> String {
        if self.0.load(std::sync::atomic::Ordering::SeqCst) { Reverse.wrap(text) } else { String::new() }
    }
    fn unwrap(&self, wrapped: &str) -> Option<String> {
        self.0.load(std::sync::atomic::Ordering::SeqCst).then(|| Reverse.unwrap(wrapped)).flatten()
    }
}

fn hosts_with(folder: &std::path::Path, keychain: Option<&Arc<Keychain>>) -> bk_fleet::RemoteHosts {
    hosts_over(folder, keychain, Probe::new())
}

fn hosts_over(folder: &std::path::Path, keychain: Option<&Arc<Keychain>>, transport: Arc<Probe>) -> bk_fleet::RemoteHosts {
    let mut options = options(transport);
    options.file = Some(folder.join("remote-hosts.json"));
    options.protect = keychain.map(|keychain| keychain.clone() as Arc<dyn bk_fleet::Protect>);
    options.persist_profile_keys = keychain.is_some();
    bk_fleet::RemoteHosts::new(options)
}

/// A file with two paired computers and a join that waits, in use as one view. Nothing listens at their addresses.
fn two_computers(folder: &std::path::Path) -> Value {
    let sealed = |id: &str| {
        let pairing = json!({
            "serverId": id, "serverKey": bk_linkclient::keys::b64u(&[1; 32]), "secretKey": bk_linkclient::keys::b64u(&[2; 32]),
            "publicKey": bk_linkclient::keys::b64u(&[3; 32]), "deviceId": "device", "hosts": ["127.0.0.1:9"], "name": id,
        });
        json!({"wrapped": bk_fleet::Protect::wrap(&Reverse, &pairing.to_string())})
    };
    let saved = json!({
        "current": null, "unified": true, "excludedHosts": ["studio"],
        "hosts": [
            {"name": "Studio", "addedAt": 5, "pairing": sealed("studio")},
            {"name": "Cloud", "addedAt": 6, "team": "Us", "profileBound": true, "pairing": sealed("cloud")},
        ],
        "joins": [{"id": "join", "team": "Them", "createdAt": 7, "attempt": sealed("join")}],
    });
    std::fs::write(folder.join("remote-hosts.json"), saved.to_string()).expect("the file");
    saved
}

fn saved_in(folder: &std::path::Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(folder.join("remote-hosts.json")).expect("the file")).expect("JSON")
}

fn rows(hosts: &bk_fleet::RemoteHosts) -> Vec<(String, String)> {
    let text = |row: &Value, key: &str| row[key].as_str().unwrap_or("").to_owned();
    hosts.list().iter().map(|row| (text(row, "name"), text(row, "state"))).collect()
}

/// What a start without the keychain wrote over the pairings: every paired computer was gone, and still gone at the next start.
#[tokio::test(start_paused = true)]
async fn a_pairing_that_does_not_open_stays_in_the_file_is_shown_as_locked_and_comes_back() {
    let folder = tempfile::tempdir().expect("a folder");
    let before = two_computers(folder.path());
    let keychain = Arc::new(Keychain::default());
    // The keychain first, then a trial run, which has none. Both go back to the one view, which saves.
    for keychain in [Some(&keychain), None] {
        let hosts = hosts_with(folder.path(), keychain);
        assert_eq!(rows(&hosts), [("Studio".into(), "locked".into()), ("Cloud".into(), "locked".into())]);
        assert!(hosts.included_hosts().is_empty(), "nobody is asked for a computer that can't be used");
        hosts.resume().expect("goes on");
        hosts.set_unified(false);
        hosts.set_unified(true);
        let id = hosts.list()[0]["id"].as_str().expect("an id").to_owned();
        let refused = hosts.use_host(Some(&id)).expect_err("it can't be used").to_string();
        assert_eq!(refused, "The keychain can't open the pairing with Studio right now. Botkins keeps the pairing and tries again.");
        assert!(hosts.unified_enabled(), "and nothing else changed");
        let after = saved_in(folder.path());
        for key in ["hosts", "joins", "excludedHosts", "unified"] {
            assert_eq!(after[key], before[key], "{key}");
        }
        hosts.stop_all();
    }
    // The keychain answers a while after the start: the computers are there, in their places.
    let hosts = hosts_with(folder.path(), Some(&keychain));
    let told = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let tells = told.clone();
    let _listening = hosts.on_change(Arc::new(move || {
        tells.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }));
    tokio::time::sleep(Duration::from_secs(20)).await;
    assert_eq!(rows(&hosts)[0].1, "locked");
    keychain.answers(true);
    tokio::time::sleep(Duration::from_secs(40)).await;
    let ids: Vec<Value> = hosts.list().iter().map(|row| row["id"].clone()).collect();
    assert_eq!(ids, [json!("studio"), json!("cloud")]);
    assert!(told.load(std::sync::atomic::Ordering::SeqCst) > 0, "the window hears of it");
    hosts.stop_all();
    // A later start of the app has them as before, without the keychain having been asked to wrap anything again.
    let again = hosts_with(folder.path(), Some(&keychain));
    assert_eq!(again.list().len(), 2);
    again.set_unified(true);
    assert_eq!(saved_in(folder.path())["hosts"], before["hosts"]);
    again.stop_all();
}

/// Someone who sees a computer as locked may pair it again. The earlier pairing came back beside the new one at the next
/// start, and its credential was the one that was used.
#[tokio::test(start_paused = true)]
async fn a_locked_computer_that_is_paired_again_is_there_once_with_its_new_credential() {
    let secret = |entry: &Value| {
        let kept = bk_fleet::Protect::unwrap(&Reverse, entry["pairing"]["wrapped"].as_str().expect("wrapped")).expect("opens");
        serde_json::from_str::<Value>(&kept).expect("JSON")["secretKey"].clone()
    };
    let (earlier, new) = (json!(bk_linkclient::keys::b64u(&[2; 32])), json!(bk_linkclient::keys::b64u(&[8; 32])));
    // When the keychain answers again: before the computer is paired, or after it.
    for (when, before_pairing, while_it_runs, locked_at_the_next_start) in [
        ("at the next start", true, false, false),
        ("a while after the next start", true, false, true),
        ("while the app runs", true, true, false),
        ("while the app runs, and not before", false, true, false),
    ] {
        let folder = tempfile::tempdir().expect("a folder");
        two_computers(folder.path());
        let keychain = Arc::new(Keychain::default());
        let hosts = hosts_with(folder.path(), Some(&keychain));
        keychain.answers(before_pairing);
        let again = json!({
            "serverId": "cloud", "serverKey": bk_linkclient::keys::b64u(&[1; 32]), "secretKey": new,
            "publicKey": bk_linkclient::keys::b64u(&[3; 32]), "deviceId": "another", "hosts": ["127.0.0.1:10"], "name": "Cloud",
        });
        hosts.adopt_pairing(serde_json::from_value(again).expect("a pairing"), &bk_fleet::Adopt::default()).expect("adopted");
        assert_eq!(rows(&hosts).iter().filter(|(_, state)| state == "locked").count(), 2, "{when}: nothing was opened yet");
        keychain.answers(true);
        if while_it_runs {
            tokio::time::sleep(Duration::from_secs(20)).await;
            assert_eq!(hosts.list().len(), 2, "{when}");
        }
        assert_eq!(saved_in(folder.path())["hosts"].as_array().map(Vec::len), Some(if while_it_runs { 2 } else { 3 }), "{when}");
        hosts.stop_all();

        keychain.answers(!locked_at_the_next_start);
        let probe = Probe::new();
        let hosts = hosts_over(folder.path(), Some(&keychain), probe.clone());
        if locked_at_the_next_start {
            keychain.answers(true);
            tokio::time::sleep(Duration::from_secs(20)).await;
        }
        let mut ids: Vec<String> = hosts.list().iter().map(|row| row["id"].as_str().unwrap_or_default().to_owned()).collect();
        ids.sort();
        assert_eq!(ids, ["cloud", "studio"], "{when}");
        hosts.use_host(Some("cloud")).expect("it is used");
        until("the computer is asked", || probe.seen("127.0.0.1:10") > 0).await;
        assert_eq!(probe.seen("127.0.0.1:9"), 0, "{when}: with the new pairing");
        hosts.set_host_included("studio", true).expect("saved");
        let saved = saved_in(folder.path())["hosts"].as_array().cloned().expect("the computers");
        let of = |name: &str| saved.iter().filter(|entry| entry["name"] == name).map(secret).collect::<Vec<_>>();
        assert_eq!((of("Studio"), of("Cloud"), saved.len()), (vec![earlier.clone()], vec![new.clone()], 2), "{when}");
        hosts.stop_all();
    }
}

#[tokio::test]
async fn a_keychain_that_does_not_answer_while_something_is_saved_costs_no_pairing() {
    let folder = tempfile::tempdir().expect("a folder");
    let before = two_computers(folder.path());
    let keychain = Arc::new(Keychain::default());
    keychain.answers(true);
    let hosts = hosts_with(folder.path(), Some(&keychain));
    keychain.answers(false);
    // A computer that is paired now can't be kept without the keychain, and the others stay.
    let new = json!({
        "serverId": "new", "serverKey": bk_linkclient::keys::b64u(&[1; 32]), "secretKey": bk_linkclient::keys::b64u(&[2; 32]),
        "publicKey": bk_linkclient::keys::b64u(&[3; 32]), "deviceId": "device", "hosts": ["127.0.0.1:9"], "name": "New",
    });
    hosts.adopt_pairing(serde_json::from_value(new).expect("a pairing"), &bk_fleet::Adopt::default()).expect("adopted");
    assert_eq!(saved_in(folder.path())["hosts"], before["hosts"]);
    assert!(!std::fs::read_to_string(folder.path().join("remote-hosts.json")).unwrap().contains("secretKey"), "nor is it written as it is");
    // It is kept with the next save that the keychain answers.
    keychain.answers(true);
    hosts.set_host_included("cloud", false).expect("saved");
    assert_eq!(saved_in(folder.path())["hosts"].as_array().map(Vec::len), Some(3));
    hosts.stop_all();
}

#[tokio::test]
async fn a_locked_computer_can_be_unpaired_and_a_damaged_file_is_set_aside() {
    let folder = tempfile::tempdir().expect("a folder");
    let before = two_computers(folder.path());
    let hosts = hosts_with(folder.path(), Some(&Arc::new(Keychain::default())));
    let id = hosts.list()[0]["id"].as_str().expect("an id").to_owned();
    hosts.forget(&id).await.expect("unpaired");
    assert_eq!(saved_in(folder.path())["hosts"], json!([before["hosts"][1]]));
    // Signing out of the profile lets go of what came through it, though none of it is open.
    assert_eq!(hosts.drop_profile_bound(), 1);
    assert_eq!(rows(&hosts), []);
    assert_eq!(saved_in(folder.path())["hosts"], json!([]));
    hosts.stop_all();
    // Half a file: what is in it is kept beside the new one.
    let half = before.to_string()[..200].to_owned();
    std::fs::write(folder.path().join("remote-hosts.json"), &half).expect("written");
    let hosts = hosts_with(folder.path(), None);
    hosts.set_unified(true);
    let kept = std::fs::read_dir(folder.path()).unwrap().flatten().find(|entry| entry.file_name().to_string_lossy().contains("unreadable")).expect("kept");
    assert_eq!(std::fs::read_to_string(kept.path()).unwrap(), half);
    assert_eq!(saved_in(folder.path())["hosts"], json!([]));
    hosts.stop_all();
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
