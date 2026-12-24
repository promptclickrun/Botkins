//! The Shop client (`shop-client.mjs`): signing in, refreshing, calling and signing out, against a
//! network that answers from a function.

mod common;

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicI64, Ordering},
};

use bk_base::{Json, Value, json};
use bk_core::Vault;
use bk_payments::shop_client::{Registration, ShopClient};
use common::{Fake, Safe, bare, reply};

const EXCHANGE: &str = "https://auth.example.test/shop";
fn session() -> String {
    format!("test-session-{}", "x".repeat(32))
}

struct World {
    vault: Arc<Safe>,
    now: Arc<AtomicI64>,
    tools: Arc<Mutex<Vec<&'static str>>>,
    token: Arc<Mutex<Value>>,
    net: Arc<Fake>,
    client: ShopClient,
}

fn world(extra: impl Fn(&bk_payments::http::Request, &Value) -> Option<bk_payments::http::Reply> + Send + Sync + 'static) -> World {
    let vault = Arc::new(Safe::default());
    let now = Arc::new(AtomicI64::new(1_000_000));
    let tools = Arc::new(Mutex::new(vec!["get_account", "create_checkout", "get_checkout", "complete_checkout", "create_spend_permission"]));
    let token = Arc::new(Mutex::new(
        json!({"access_token": "fixture-access", "expires_in": 600, "token_type": "Bearer", "scope": "openid personal_agent", "capabilities": ["complete_checkout", "create_spend_permission"]}),
    ));
    let (listed, issued) = (tools.clone(), token.clone());
    let net = Fake::new(move |request| {
        let body: Value = serde_json::from_slice(request.body.as_deref().unwrap_or(b"null")).unwrap_or(Value::Null);
        if let Some(made) = extra(request, &body) {
            return Some(Ok(made));
        }
        let url = request.url.as_str();
        Some(Ok(match url {
            u if u == format!("{EXCHANGE}/start") => reply(200, &json!({"session": session()})),
            u if u == format!("{EXCHANGE}/exchange") => {
                let mut token = issued.lock().expect("a lock").clone();
                token["state"] = body.at("state").clone();
                reply(200, &token)
            }
            u if u == format!("{EXCHANGE}/refresh") => reply(200, &issued.lock().expect("a lock").clone()),
            u if u == format!("{EXCHANGE}/revoke") => bare(204),
            "https://mcp.shop.com/" => {
                let result = if body.text("method") == Some("tools/list") {
                    json!({"tools": listed.lock().expect("a lock").iter().map(|name| json!({"name": name})).collect::<Vec<_>>()})
                } else if body.at("params").text("name") == Some("get_account") {
                    json!({"structuredContent": {"spend_permissions": []}})
                } else {
                    json!({"structuredContent": {"status": "ready_for_complete"}})
                };
                reply(200, &json!({"jsonrpc": "2.0", "id": body.at("id").clone(), "result": result}))
            }
            _ => return None,
        }))
    });
    let clock = now.clone();
    let client = ShopClient::new(
        vault.clone(),
        net.clone(),
        Registration::new("registered-test-app", EXCHANGE),
        "1.2.3",
        Arc::new(move || clock.load(Ordering::SeqCst)),
    );
    World { vault, now, tools, token, net, client }
}

fn signed_out() -> Value {
    json!({"connected": false, "canConnect": true, "canPay": false, "canGrant": false})
}

#[tokio::test]
async fn a_registered_app_signs_in_with_s256_and_confirms_the_shopper_before_advertising_tools() {
    let w = world(|_, _| None);
    assert_eq!(w.client.status().await.expect("status").to_value(), signed_out());
    assert!(w.net.asked().is_empty(), "nothing is sent before a person connects");
    let approval = w.client.connect().await.expect("connect");
    let url = url::Url::parse(approval.text("approvalUrl").expect("a url")).expect("a url");
    assert_eq!(format!("{}{}", url.origin().ascii_serialization(), url.path()), "https://accounts.shop.app/oauth/authorize");
    let params: std::collections::BTreeMap<String, String> = url.query_pairs().map(|(key, value)| (key.into_owned(), value.into_owned())).collect();
    assert_eq!(params["client_id"], "registered-test-app");
    assert_eq!(params["redirect_uri"], format!("{EXCHANGE}/callback"));
    assert_eq!(
        (params["response_type"].as_str(), params["scope"].as_str(), params["code_challenge_method"].as_str()),
        ("code", "openid personal_agent", "S256")
    );
    assert_eq!(params["resource"], "https://mcp.shop.com");
    assert_eq!(params["state"].len(), 43);
    assert_eq!(w.net.asked()[0].1, json!(params), "the service is sent the same parameters");
    assert!(w.vault.entries.lock().expect("a lock").is_empty(), "nothing is kept before the shopper is confirmed");
    // The exchange needs the state and the verifier, and only a confirmed account is kept.
    let standing = w.client.status().await.expect("status");
    assert!(standing.connected && standing.can_pay && standing.can_grant);
    let asked = w.net.asked();
    let exchange = asked.iter().find(|(url, _)| url.ends_with("/exchange")).expect("an exchange");
    assert_eq!(exchange.1.text("state"), Some(params["state"].as_str()));
    let challenge = {
        use base64::Engine;
        use sha2::Digest;
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(exchange.1.text("code_verifier").expect("a verifier").as_bytes()))
    };
    assert_eq!(challenge, params["code_challenge"]);
    let kept = w.vault.get("shop-wallet-session").expect("kept");
    let kept: Value = serde_json::from_str(&kept).expect("json");
    assert_eq!((kept.text("clientId"), kept.text("base"), kept.text("session")), (Some("registered-test-app"), Some(EXCHANGE), Some(session().as_str())));
    assert!(!kept.has("access_token") && !kept.has("refresh_token"), "only a service session is kept");
    let rpc: Vec<_> = asked.iter().filter(|(url, _)| url == "https://mcp.shop.com/").collect();
    assert_eq!(rpc[0].1.at("params").text("name"), Some("get_account"));
    assert_eq!(rpc[0].1.at("params").at("_meta").at("io.modelcontextprotocol/clientInfo"), &json!({"name": "Botkins", "version": "1.2.3"}));
    assert!(
        w.net
            .seen
            .lock()
            .expect("a lock")
            .iter()
            .filter(|request| request.url.ends_with("/exchange"))
            .all(|request| request.headers.iter().any(|(name, value)| name == "Authorization" && value == &format!("Bearer {}", session())))
    );
}

#[tokio::test]
async fn a_second_connect_waits_for_the_first_and_an_account_already_connected_is_refused() {
    let w = world(|_, _| None);
    let first = w.client.connect().await.expect("connect");
    assert_eq!(w.client.connect().await.expect("connect again"), first, "the same sign-in is shown");
    assert_eq!(w.net.asked().iter().filter(|(url, _)| url.ends_with("/start")).count(), 1);
    w.client.status().await.expect("status");
    assert_eq!(w.client.connect().await.expect_err("refused").message(), "Disconnect Shop before connecting another account.");
}

#[tokio::test]
async fn a_service_that_is_not_ready_or_a_reply_that_is_not_valid_leaves_nothing_kept() {
    let w = world(|request, _| {
        request
            .url
            .ends_with("/exchange")
            .then(|| reply(200, &json!({"access_token": "t", "expires_in": 600, "token_type": "Bearer", "scope": "personal_agent", "refresh_token": "never"})))
    });
    w.client.connect().await.expect("connect");
    assert_eq!(w.client.status().await.expect_err("refused").message(), "Shop did not return a valid response.");
    assert!(w.vault.entries.lock().expect("a lock").is_empty());
    let pending = world(|request, _| request.url.ends_with("/exchange").then(|| bare(202)));
    pending.client.connect().await.expect("connect");
    assert_eq!(pending.client.status().await.expect("status").to_value(), signed_out(), "approval is still awaited");
    let denied = world(|request, _| request.url.ends_with("/exchange").then(|| bare(410)));
    denied.client.connect().await.expect("connect");
    assert_eq!(denied.client.status().await.expect_err("refused").message(), "Shop sign-in was declined or expired. Connect again to start over.");
}

#[tokio::test]
async fn the_tools_are_checked_before_a_call_and_a_refused_login_is_never_repeated() {
    let w = world(|_, _| None);
    w.client.connect().await.expect("connect");
    w.client.status().await.expect("status");
    let doc = w.client.call("get_checkout", json!({"id": "x"}), None).await.expect("a call");
    assert_eq!(doc.text("status"), Some("ready_for_complete"));
    assert_eq!(
        w.client.call("delete_everything", json!({}), None).await.expect_err("refused").message(),
        "Shop has not enabled that tool for this connection."
    );
    // An expired token is refreshed for the next call, not retried on this one.
    w.now.fetch_add(700_000, Ordering::SeqCst);
    w.client.call("get_checkout", json!({}), None).await.expect("a call after a refresh");
    assert_eq!(w.net.asked().iter().filter(|(url, _)| url.ends_with("/refresh")).count(), 1);
}

#[tokio::test]
async fn a_shop_without_the_wallet_capability_cannot_pay() {
    let w = world(|_, _| None);
    *w.token.lock().expect("a lock") =
        json!({"access_token": "fixture-access", "expires_in": 600, "token_type": "Bearer", "scope": "openid personal_agent", "capabilities": []});
    w.client.connect().await.expect("connect");
    let standing = w.client.status().await.expect("status");
    assert!(standing.connected && !standing.can_pay && !standing.can_grant);
    assert_eq!(
        w.client.call("complete_checkout", json!({}), None).await.expect_err("refused").message(),
        "Shop has not enabled that tool for this connection."
    );
    w.tools.lock().expect("a lock").retain(|name| *name != "complete_checkout");
}

#[tokio::test]
async fn signing_out_forgets_the_session_and_says_when_revocation_is_not_confirmed() {
    let w = world(|_, _| None);
    w.client.connect().await.expect("connect");
    w.client.status().await.expect("status");
    w.client.disconnect().await.expect("disconnect");
    assert!(w.vault.entries.lock().expect("a lock").is_empty());
    assert!(w.net.asked().iter().any(|(url, _)| url.ends_with("/revoke")));
    assert_eq!(w.client.status().await.expect("status").to_value(), signed_out());
    let stuck = world(|request, _| request.url.ends_with("/revoke").then(|| bare(500)));
    stuck.client.connect().await.expect("connect");
    stuck.client.status().await.expect("status");
    let error = stuck.client.disconnect().await.expect_err("not confirmed");
    assert_eq!(error.message(), "Shop was removed from this computer. Check the connection in Shop because revocation was not confirmed.");
    assert!(stuck.vault.entries.lock().expect("a lock").is_empty(), "it is gone from this computer all the same");
}

#[tokio::test]
async fn a_locked_vault_or_a_missing_registration_means_no_sign_in() {
    let locked = Safe { locked: true, ..Safe::default() };
    let net = Fake::new(|_| None);
    let client = ShopClient::new(Arc::new(locked), net.clone(), Registration::new("registered-test-app", EXCHANGE), "1", Arc::new(|| 0));
    assert_eq!(client.status().await.expect("status").to_value(), json!({"connected": false, "canConnect": false, "canPay": false, "canGrant": false}));
    let bare_client = ShopClient::new(Arc::new(Safe::default()), net, None, "1", Arc::new(|| 0));
    assert_eq!(bare_client.connect().await.expect_err("refused").message(), "Shop sign-in is unavailable. Use the built-in browser.");
    for (id, url) in [
        ("5c733ab2-1903-400a-891e-7ba20c09e2a3", EXCHANGE),
        ("ok", "http://auth.example.test/shop"),
        ("ok", "https://mcp.shop.com/x"),
        ("ok", "https://u:p@auth.example.test/x"),
        ("ok", "https://auth.example.test/a b"),
        ("ok", "https://auth.example.test/a?b"),
        ("", EXCHANGE),
    ] {
        assert!(Registration::new(id, url).is_none(), "{id} {url}");
    }
    assert_eq!(Registration::new("ok", "https://auth.example.test/shop//").map(|r| r.base), Some("https://auth.example.test/shop".to_owned()));
}

#[tokio::test]
async fn a_call_that_is_told_to_stop_stops() {
    let w = world(|request, _| (request.url == "https://mcp.shop.com/").then(|| bare(500)));
    w.client.connect().await.expect("connect");
    let _ = w.client.status().await;
    let error = w.client.call("get_checkout", json!({}), Some(std::time::Duration::from_millis(20))).await.expect_err("stopped");
    assert!(!error.message().is_empty());
}
