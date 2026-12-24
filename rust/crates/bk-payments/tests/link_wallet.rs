//! The Link client (`link-wallet.mjs`) against a network that answers from a function.

mod common;

use std::sync::{
    Arc,
    atomic::{AtomicI64, AtomicUsize, Ordering},
};
use std::time::Duration;

use bk_base::{Json, Value, json};
use bk_core::Vault;
use bk_payments::link::{LinkConfig, LinkWallet, NoEvents, PollHooks, PollOptions};
use common::{Fake, Safe, reply};

const AUTH: &str = "http://127.0.0.1:9";
const API: &str = "http://127.0.0.1:8";

struct World {
    dir: tempfile::TempDir,
    vault: Arc<Safe>,
    net: Arc<Fake>,
    now: Arc<AtomicI64>,
    wallet: LinkWallet,
}

fn world(answer: impl Fn(&bk_payments::http::Request, &Value) -> Option<bk_payments::http::Reply> + Send + Sync + 'static) -> World {
    let dir = tempfile::tempdir().expect("a folder");
    let vault = Arc::new(Safe::default());
    let now = Arc::new(AtomicI64::new(1_000_000));
    let net = Fake::new(move |request| {
        let body: Value = serde_json::from_slice(request.body.as_deref().unwrap_or(b"null")).unwrap_or(Value::Null);
        answer(request, &body).map(Ok)
    });
    let clock = now.clone();
    let wallet = LinkWallet::new(LinkConfig {
        dir: dir.path().to_path_buf(),
        vault: vault.clone(),
        http: net.clone(),
        auth_base_url: Some(AUTH.to_owned()),
        api_base_url: Some(API.to_owned()),
        client_id: Some("lwlpk_test".to_owned()),
        client_name: None,
        host_name: "test-machine".to_owned(),
        now: Arc::new(move || clock.load(Ordering::SeqCst)),
        events: Arc::new(NoEvents),
    })
    .expect("a wallet");
    World { dir, vault, net, now, wallet }
}

fn tokens(access: &str, refresh: &str, expires_at: i64) -> String {
    json!({"access_token": access, "refresh_token": refresh, "token_type": "Bearer", "expires_at": expires_at, "scope": "userinfo:read payment_methods.agentic"}).to_string()
}

fn sign_in(world: &World, access: &str, refresh: &str, expires_at: i64) {
    world.vault.put("link-wallet-tokens", &tokens(access, refresh, expires_at), Default::default()).expect("kept");
    std::fs::write(world.dir.path().join("link-wallet.json"), json!({"connected": true, "tokenRef": "vault:link-wallet-tokens"}).to_string()).expect("written");
}

fn form(request: &bk_payments::http::Request) -> Vec<(String, String)> {
    url::form_urlencoded::parse(request.body.as_deref().unwrap_or_default()).into_owned().collect()
}

fn pair(form: &[(String, String)], key: &str) -> Option<String> {
    form.iter().find(|(name, _)| name == key).map(|(_, value)| value.clone())
}

#[tokio::test]
async fn the_device_flow_keeps_tokens_in_the_vault_only() {
    let polls = Arc::new(AtomicUsize::new(0));
    let counted = polls.clone();
    let w = world(move |request, _| match request.url.as_str() {
        "http://127.0.0.1:9/device/code" => Some(reply(
            200,
            &json!({"device_code": "dev-secret", "user_code": "ABCD-1234", "verification_uri": "http://127.0.0.1:9/activate", "expires_in": 600, "interval": 5}),
        )),
        "http://127.0.0.1:9/device/token" => Some(match counted.fetch_add(1, Ordering::SeqCst) {
            0 => reply(400, &json!({"error": "authorization_pending"})),
            1 => reply(400, &json!({"error": "slow_down"})),
            _ => reply(200, &json!({"access_token": "access-secret", "refresh_token": "refresh-secret", "expires_in": 3600})),
        }),
        "http://127.0.0.1:8/userinfo" => Some(reply(200, &json!({"email": "a@example.test", "name": "A"}))),
        _ => None,
    });
    let started = w.wallet.start_connect(None).await.expect("started");
    assert_eq!(started.text("userCode"), Some("ABCD-1234"));
    assert!(!started.to_string().contains("dev-secret"));
    let first = w.wallet.poll_connect(None).await.expect("polled");
    assert_eq!(first.text("status"), Some("pending"));
    assert_eq!(first.at("intervalSec"), &json!(5));
    let slower = w.wallet.poll_connect(None).await.expect("polled");
    assert_eq!(slower.at("intervalSec"), &json!(10));
    let done = w.wallet.poll_connect(None).await.expect("polled");
    assert_eq!(done.text("status"), Some("connected"));
    assert!(w.wallet.is_connected());
    let shown = done.to_string();
    assert!(!shown.contains("access-secret") && !shown.contains("refresh-secret") && !shown.contains("dev-secret"));
    let meta = std::fs::read_to_string(w.dir.path().join("link-wallet.json")).expect("the file");
    assert!(!meta.contains("secret"), "{meta}");
    assert!(w.vault.get("link-wallet-tokens").expect("kept").contains("refresh-secret"));
    #[cfg(unix)]
    assert_eq!(
        std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(w.dir.path().join("link-wallet.json")).expect("a file").permissions()) & 0o777,
        0o600
    );
    let sent = w.net.seen.lock().expect("a lock").iter().find(|r| r.url.ends_with("/device/code")).cloned().expect("asked");
    let body = form(&sent);
    assert_eq!(pair(&body, "connection_label").as_deref(), Some("Botkins on test-machine"));
    assert_eq!(pair(&body, "client_id").as_deref(), Some("lwlpk_test"));
}

#[tokio::test]
async fn a_locked_vault_refuses_and_nothing_is_sent() {
    let w = world(|_, _| None);
    w.wallet.cancel_connect();
    let locked = {
        let dir = tempfile::tempdir().expect("a folder");
        let vault = Arc::new(Safe { locked: true, ..Default::default() });
        let net = Fake::new(|_| None);
        let wallet = LinkWallet::new(LinkConfig {
            dir: dir.path().to_path_buf(),
            vault,
            http: net.clone(),
            auth_base_url: None,
            api_base_url: None,
            client_id: None,
            client_name: None,
            host_name: "h".to_owned(),
            now: Arc::new(|| 1),
            events: Arc::new(NoEvents),
        })
        .expect("a wallet");
        (wallet, net, dir)
    };
    let error = locked.0.start_connect(None).await.expect_err("refused");
    assert_eq!(error.code, "vault_locked");
    assert!(locked.1.seen.lock().expect("a lock").is_empty());
    assert_eq!(locked.0.public_status().at("vaultLocked"), &json!(true));
}

#[tokio::test]
async fn concurrent_refreshes_spend_the_refresh_token_once() {
    let refreshes = Arc::new(AtomicUsize::new(0));
    let counted = refreshes.clone();
    let w = world(move |request, _| match request.url.as_str() {
        "http://127.0.0.1:9/device/token" => {
            let n = counted.fetch_add(1, Ordering::SeqCst);
            Some(reply(200, &json!({"access_token": format!("fresh-{n}"), "refresh_token": "rotated", "expires_in": 3600})))
        }
        _ => None,
    });
    sign_in(&w, "old", "refresh-one", 1_000_000);
    let (a, b, c) = tokio::join!(w.wallet.access_token(None, false), w.wallet.access_token(None, false), w.wallet.access_token(None, false));
    assert_eq!((a.expect("a token"), b.expect("a token"), c.expect("a token")), ("fresh-0".to_owned(), "fresh-0".to_owned(), "fresh-0".to_owned()));
    assert_eq!(refreshes.load(Ordering::SeqCst), 1);
    assert!(w.vault.get("link-wallet-tokens").expect("kept").contains("rotated"));
}

#[tokio::test]
async fn a_revoked_grant_wipes_the_tokens() {
    let w = world(|request, _| (request.url == "http://127.0.0.1:9/device/token").then(|| reply(400, &json!({"error": "invalid_grant"}))));
    sign_in(&w, "old", "refresh-one", 1_000_000);
    let error = w.wallet.access_token(None, false).await.expect_err("refused");
    assert_eq!(error.code, "invalid_grant");
    assert!(w.vault.get("link-wallet-tokens").is_none());
    assert!(!w.wallet.is_connected());
}

#[tokio::test]
async fn a_401_refreshes_once_and_retries_with_the_new_token() {
    let w = world(|request, _| match request.url.as_str() {
        "http://127.0.0.1:9/device/token" => Some(reply(200, &json!({"access_token": "fresh", "expires_in": 3600}))),
        "http://127.0.0.1:8/userinfo" => {
            let auth = request.headers.iter().find(|(name, _)| name.eq_ignore_ascii_case("authorization")).map(|(_, value)| value.clone()).unwrap_or_default();
            Some(if auth == "Bearer fresh" { reply(200, &json!({"email": "a@example.test"})) } else { reply(401, &json!({"error": "invalid_token"})) })
        }
        _ => None,
    });
    sign_in(&w, "stale", "refresh-one", 9_000_000_000);
    w.wallet.get_user_info(None).await.expect("user info");
    let urls: Vec<String> = w.net.seen.lock().expect("a lock").iter().map(|r| r.url.clone()).collect();
    assert_eq!(urls, ["http://127.0.0.1:8/userinfo", "http://127.0.0.1:9/device/token", "http://127.0.0.1:8/userinfo"]);
    assert!(w.vault.get("link-wallet-tokens").expect("kept").contains("refresh-one"));
}

fn card_input() -> Value {
    json!({"credentialType": "card", "test": true, "amount": 2500, "currency": "usd", "merchantName": "Shop", "merchantUrl": "https://shop.example",
        "context": "Test checkout for an order of one printed book, picked up in store, with a total of twenty-five dollars."})
}

fn full() -> Value {
    json!({"id": "lsrq_one", "status": "pending_approval", "amount": 2500, "currency": "usd", "credential_type": "card", "merchant_url": "https://shop.example"})
}

fn spend_world(post: impl Fn(&Value) -> bk_payments::http::Reply + Send + Sync + 'static, read: Arc<std::sync::Mutex<Value>>) -> World {
    let w = world(move |request, body| match (request.method, request.url.as_str()) {
        (_, "http://127.0.0.1:8/userinfo") => Some(reply(200, &json!({"agent_wallet_step_up": {"status": "complete"}}))),
        ("POST", "http://127.0.0.1:8/spend_requests") => Some(post(body)),
        ("GET", url) if url.starts_with("http://127.0.0.1:8/spend_requests/") => Some(reply(200, &read.lock().expect("a lock").clone())),
        _ => None,
    });
    sign_in(&w, "token", "refresh", 9_000_000_000);
    w
}

#[tokio::test]
async fn a_sparse_acknowledgement_needs_an_independent_matching_read() {
    let read = Arc::new(std::sync::Mutex::new(full()));
    let w = spend_world(|_| reply(200, &json!({"id": "lsrq_one"})), read.clone());
    let made = w.wallet.create_spend_request(&card_input(), None).await.expect("created");
    assert_eq!(made.at("request"), &full());
    assert_eq!(made.at("duplicate"), &json!(false));
    for change in [json!({"id": "lsrq_other"}), json!({"amount": 3000}), json!({"currency": null}), json!({"livemode": true})] {
        let mut changed = full();
        for (key, value) in change.as_object().expect("an object") {
            changed[key] = value.clone();
        }
        *read.lock().expect("a lock") = changed;
        let error = w.wallet.create_spend_request(&card_input(), None).await.expect_err("refused");
        assert_eq!(error.code, "spend_request_terms_mismatch");
    }
}

#[tokio::test]
async fn a_duplicate_with_other_terms_is_a_conflict_and_a_matching_one_is_reused() {
    let read = Arc::new(std::sync::Mutex::new(full()));
    let w = spend_world(|_| reply(409, &json!({"error": {"duplicate_spend_request": {"id": "lsrq_one", "test": true}}})), read.clone());
    let error = w.wallet.create_spend_request(&card_input(), None).await.expect_err("refused");
    assert_eq!(error.code, "duplicate_spend_request_conflict");
    assert_eq!(error.status, Some(409));
    let mut matching = full();
    matching["test"] = json!(true);
    *read.lock().expect("a lock") = matching;
    let made = w.wallet.create_spend_request(&card_input(), None).await.expect("reused");
    assert_eq!(made.at("duplicate"), &json!(true));
}

#[tokio::test]
async fn the_request_carries_the_idempotency_key_the_caller_gave() {
    let read = Arc::new(std::sync::Mutex::new(full()));
    let w = spend_world(
        |body| {
            reply(200, &{
                let mut ack = full();
                ack["echo"] = body.at("idempotency_key").clone();
                ack
            })
        },
        read,
    );
    let mut input = card_input();
    input["idempotencyKey"] = json!("key-1");
    w.wallet.create_spend_request(&input, None).await.expect("created");
    let asked = w.net.asked();
    let post = asked.iter().find(|(url, _)| url.ends_with("/spend_requests")).expect("asked");
    assert_eq!(post.1.text("idempotency_key"), Some("key-1"));
    assert_eq!(post.1.at("test"), &json!(true));
    assert_eq!(post.1.text("merchant_url"), Some("https://shop.example"));
}

struct Count(AtomicUsize);
impl PollHooks for Count {
    fn update<'a>(&'a self, _: &'a Value) -> bk_payments::host::Fut<'a, Result<(), bk_payments::link::LinkError>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn polling_stops_when_link_is_done_and_times_out_without_a_second_request() {
    let read = Arc::new(std::sync::Mutex::new(full()));
    let w = spend_world(|_| reply(200, &full()), read.clone());
    let hooks = Count(AtomicUsize::new(0));
    let timed = w
        .wallet
        .poll_spend_request("lsrq_one", &PollOptions { interval: Some(Duration::from_millis(5)), max_attempts: 3, ..Default::default() }, &hooks)
        .await
        .expect("polled");
    assert!(timed.timed_out);
    assert_eq!(hooks.0.load(Ordering::SeqCst), 3);
    let mut approved = full();
    approved["status"] = json!("approved");
    *read.lock().expect("a lock") = approved;
    let done = w
        .wallet
        .poll_spend_request("lsrq_one", &PollOptions { interval: Some(Duration::from_millis(5)), max_attempts: 3, ..Default::default() }, &hooks)
        .await
        .expect("polled");
    assert!(!done.timed_out);
    assert_eq!(done.request.expect("a request").text("status"), Some("approved"));
    assert!(w.net.asked().iter().all(|(url, _)| !url.ends_with("/spend_requests")));
}

#[tokio::test]
async fn a_change_wakes_a_waiting_poll() {
    let read = Arc::new(std::sync::Mutex::new(full()));
    let w = Arc::new(spend_world(|_| reply(200, &full()), read.clone()));
    let waiting = w.clone();
    let task = tokio::spawn(async move {
        waiting
            .wallet
            .poll_spend_request("lsrq_one", &PollOptions { interval: Some(Duration::from_secs(600)), ..Default::default() }, &Count(AtomicUsize::new(0)))
            .await
    });
    for _ in 0..200 {
        let mut approved = full();
        approved["status"] = json!("approved");
        *read.lock().expect("a lock") = approved;
        if w.wallet.notify_spend_request_changed("lsrq_one") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let done = tokio::time::timeout(Duration::from_secs(5), task).await.expect("woken").expect("joined").expect("polled");
    assert_eq!(done.request.expect("a request").text("status"), Some("approved"));
}

#[tokio::test]
async fn disconnect_wipes_even_when_revocation_fails() {
    let w = world(|request, _| (request.url == "http://127.0.0.1:9/device/revoke").then(|| reply(500, &json!({}))));
    sign_in(&w, "token", "refresh-one", 9_000_000_000);
    let out = w.wallet.disconnect().await.expect("disconnected");
    assert_eq!(out.at("revoked"), &json!(false));
    assert!(w.vault.get("link-wallet-tokens").is_none());
    assert!(!w.wallet.is_connected());
    let sent = w.net.seen.lock().expect("a lock").iter().find(|r| r.url.ends_with("/device/revoke")).cloned().expect("asked");
    assert_eq!(pair(&form(&sent), "token").as_deref(), Some("refresh-one"));
}

#[tokio::test]
async fn the_audit_log_keeps_safe_lines_newest_first() {
    let w = world(|_, _| None);
    w.now.store(5_000, Ordering::SeqCst);
    let one = w.wallet.record_audit(&json!({"spendRequestId": "lsrq_one", "merchant": "Shop", "amount": 2500, "currency": "USD", "status": "approved", "cardLast4": "4242", "cardBrand": "visa",
        "note": "paid with lpt_abcdef123456 today", "secret": "never"}));
    assert_eq!(one.text("currency"), Some("usd"));
    assert_eq!(one.at("at"), &json!(5_000));
    assert!(one.get("secret").is_none());
    w.wallet.record_audit(&json!({"spendRequestId": "lsrq_two", "amount": 1.5}));
    let lines = w.wallet.list_audit(None);
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0].text("spendRequestId"), Some("lsrq_two"));
    assert_eq!(lines[0].at("amount"), &json!(0));
    assert_eq!(lines[0].text("merchant"), Some("Unknown merchant"));
    assert_eq!(lines[0].text("currency"), Some("usd"));
    assert_eq!(lines[1].text("note"), Some("paid with [REDACTED_TOKEN] today"));
    assert_eq!(w.wallet.list_audit(Some(1.0)).len(), 1);
    #[cfg(unix)]
    assert_eq!(
        std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(w.dir.path().join("payments-audit.jsonl")).expect("a file").permissions()) & 0o777,
        0o600
    );
}

#[tokio::test]
async fn a_credential_failure_says_nothing_of_links_own_words() {
    let w = world(|request, _| {
        request.url.starts_with("http://127.0.0.1:8/spend_requests/").then(|| reply(403, &json!({"error": {"message": "card 4242424242424242 is not yours"}})))
    });
    sign_in(&w, "token", "refresh", 9_000_000_000);
    let error = w.wallet.retrieve_spend_request("lsrq_one", &["card"], None).await.expect_err("refused");
    assert!(!error.message.contains("4242"), "{}", error.message);
}
