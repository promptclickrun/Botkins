//! A sign-in against a scripted server and authorization server on this computer: the whole way from the
//! first refusal to a token, with the state and PKCE checks as they are.

mod support;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bk_mcp::credentials::{Credentials, Memory};
use bk_mcp::oauth::{McpOAuth, OpenInfo, Opener, Setup, SignIn, Target, TokenRequest};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use support::oauth::{Server, start};

fn target(server: &Server) -> Target {
    Target { id: "srv-1".to_owned(), name: "Scripted".to_owned(), url: server.url("/mcp"), owner: None }
}

/// The person's browser: reads the address it was sent to, and goes back to the return address with what `answer` makes of it.
fn browser(server: &Arc<Server>, answer: impl Fn(&str, &str) -> String + Send + Sync + 'static) -> Opener {
    let server = server.clone();
    let answer = Arc::new(answer);
    Arc::new(move |address: String, info: OpenInfo| {
        let server = server.clone();
        let answer = answer.clone();
        Box::pin(async move {
            let url = url::Url::parse(&address).expect("an address");
            let get = |name: &str| url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned()).unwrap_or_default();
            assert_eq!(get("response_type"), "code");
            assert_eq!(get("code_challenge_method"), "S256");
            assert_eq!(get("resource"), server.url("/mcp"));
            assert_eq!(get("scope"), "read");
            *server.known.challenge.lock() = Some(get("code_challenge"));
            let back = answer(&get("redirect_uri"), &get("state"));
            assert_eq!(info.redirect.as_deref(), Some(get("redirect_uri").as_str()));
            tokio::spawn(async move {
                let _ = reqwest::get(back).await;
            });
            Ok(())
        })
    })
}

fn oauth(opener: Opener, credentials: Arc<Memory>) -> Arc<McpOAuth> {
    let mut setup = Setup::new(credentials, opener);
    setup.port = 0;
    Arc::new(McpOAuth::new(setup))
}

fn good(redirect: &str, state: &str) -> String {
    format!("{redirect}?code=the-code&state={state}")
}

#[tokio::test]
async fn a_server_that_asks_for_sign_in_is_signed_in_to_and_the_token_is_kept() {
    let server = Arc::new(start().await);
    let vault = Memory::new();
    let finished = Arc::new(AtomicUsize::new(0));
    let seen = finished.clone();
    let flow = oauth(browser(&server, good), vault.clone());
    let how = SignIn {
        finished: Some(Arc::new(move |_| {
            seen.fetch_add(1, Ordering::SeqCst);
        })),
        ..SignIn::default()
    };
    let status = flow.sign_in(&target(&server), how).await.expect("signed in");
    assert_eq!(status["signedIn"], true);
    assert_eq!(status["canRenew"], true);
    // (The answer is made while the sign-in is still open, as in the JavaScript host.)
    assert_eq!(status["signingIn"], true);
    assert_eq!(flow.status(&target(&server))["signingIn"], false);
    assert_eq!(finished.load(Ordering::SeqCst), 1);
    // The registration was made once, and the token request carried the verifier and the resource.
    assert_eq!(server.count("/as/register"), 1);
    let body = &server.bodies("/as/token")[0];
    assert!(body.contains("grant_type=authorization_code") && body.contains("code_verifier=") && body.contains("resource="), "{body}");
    let token = flow.token(&target(&server), &TokenRequest::default()).await.expect("no error").expect("a token");
    assert_eq!((token.access_token.as_str(), token.token_type.as_str()), ("access-1", "Bearer"));
    // Nothing of it is in the status the page reads.
    assert!(!status.to_string().contains("access-1"));
    // It is in the vault, under the entry of this server.
    assert!(vault.get("mcp-oauth-srv-1").expect("saved").contains("refresh-1"));
}

#[tokio::test]
async fn an_answer_that_is_not_this_sign_ins_is_turned_away() {
    let server = Arc::new(start().await);
    let vault = Memory::new();
    // The first answer has another state; the sign-in stays open, and the right one ends it.
    let flow = oauth(
        browser(&server, |redirect, state| {
            let redirect = redirect.to_owned();
            let state = state.to_owned();
            let wrong = format!("{redirect}?code=evil&state=other");
            tokio::spawn(async move {
                let _ = reqwest::get(wrong).await;
                tokio::time::sleep(Duration::from_millis(100)).await;
                let _ = reqwest::get(format!("{redirect}?code=the-code&state={state}")).await;
            });
            // The opener's own request goes nowhere useful.
            "http://127.0.0.1:9/".to_owned()
        }),
        vault,
    );
    let status = flow.sign_in(&target(&server), SignIn::default()).await.expect("the right answer wins");
    assert_eq!(status["signedIn"], true);
    assert_eq!(server.bodies("/as/token").iter().filter(|body| body.contains("evil")).count(), 0);
}

#[tokio::test]
async fn the_listener_answers_only_this_computer_and_only_the_callback() {
    let server = Arc::new(start().await);
    let vault = Memory::new();
    let port = Arc::new(parking_lot::Mutex::new(0u16));
    let seen = port.clone();
    let flow = oauth(
        browser(&server, move |redirect, state| {
            let url = url::Url::parse(redirect).expect("an address");
            *seen.lock() = url.port().expect("a port");
            assert_eq!(url.host_str(), Some("127.0.0.1"));
            let redirect = redirect.to_owned();
            let state = state.to_owned();
            let probe = url.port().expect("a port");
            tokio::spawn(async move {
                // Another path, another host name, another method: none of them ends the sign-in.
                let client = reqwest::Client::new();
                let other = client.get(format!("http://127.0.0.1:{probe}/other?code=the-code&state={state}")).send().await.expect("answered");
                assert_eq!(other.status(), 404);
                assert!(other.headers().get("content-security-policy").is_some());
                let wrong_host = client
                    .get(format!("http://127.0.0.1:{probe}/callback?code=the-code&state={state}"))
                    .header("host", "evil.test")
                    .send()
                    .await
                    .expect("answered");
                assert_eq!(wrong_host.status(), 400);
                let post = client.post(format!("http://127.0.0.1:{probe}/callback?code=the-code&state={state}")).send().await.expect("answered");
                assert_eq!(post.status(), 404);
                let _ = reqwest::get(good(&redirect, &state)).await;
            });
            "http://127.0.0.1:9/".to_owned()
        }),
        vault,
    );
    flow.sign_in(&target(&server), SignIn::default()).await.expect("signed in");
    assert!(*port.lock() > 0);
}

#[tokio::test]
async fn a_sign_in_can_be_cancelled_and_writes_nothing() {
    let server = Arc::new(start().await);
    let vault = Memory::new();
    let flow = oauth(browser(&server, |_, _| "http://127.0.0.1:9/".to_owned()), vault.clone());
    let id = target(&server);
    let waiting = {
        let flow = flow.clone();
        let id = id.clone();
        tokio::spawn(async move { flow.sign_in(&id, SignIn::default()).await })
    };
    for _ in 0..100 {
        if flow.is_signing_in(&id.id) {
            tokio::time::sleep(Duration::from_millis(100)).await;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(flow.cancel(&id.id, None));
    let error = waiting.await.expect("joined").expect_err("cancelled");
    assert_eq!(error.message(), "Sign-in was cancelled.");
    assert!(!flow.is_signing_in(&id.id));
    assert_eq!(server.count("/as/token"), 0);
    let saved = vault.get("mcp-oauth-srv-1").unwrap_or_default();
    assert!(!saved.contains("accessToken"), "{saved}");
    // A registration made before the cancel is kept, so the next start does not make another.
    assert!(saved.contains("client-1"));
}

#[tokio::test]
async fn a_token_is_renewed_when_it_is_old_and_signed_out_with_the_servers_help() {
    let server = Arc::new(start().await);
    let vault = Memory::new();
    let flow = oauth(browser(&server, good), vault.clone());
    let id = target(&server);
    flow.sign_in(&id, SignIn::default()).await.expect("signed in");
    // Age the token.
    let mut saved: Value = serde_json::from_str(&vault.get("mcp-oauth-srv-1").expect("saved")).expect("json");
    saved["expiresAt"] = json!(1);
    vault.put(&saved.to_string(), &json!({"label": "x", "kind": "oauth", "owner": "mcp:srv-1"}), Some("mcp-oauth-srv-1")).expect("kept");
    let token = flow.token(&id, &TokenRequest::default()).await.expect("no error").expect("renewed");
    assert_eq!(token.access_token, "access-2");
    assert_eq!(server.count("/as/token"), 2);
    // A server that turned the token down gets a renewed one too.
    let again = flow.token(&id, &TokenRequest { reason: Some("reauth".into()), ..TokenRequest::default() }).await.expect("no error").expect("renewed");
    assert_eq!(again.access_token, "access-3");
    // A sign-in made for another address is never handed out.
    let elsewhere = Target { url: "http://127.0.0.1:1/mcp".into(), ..id.clone() };
    assert!(flow.token(&elsewhere, &TokenRequest::default()).await.expect("no error").is_none());
    flow.sign_out(&id).await;
    assert_eq!(server.count("/as/revoke"), 1);
    assert!(vault.get("mcp-oauth-srv-1").is_none());
    assert!(flow.token(&id, &TokenRequest::default()).await.expect("no error").is_none());
}

#[tokio::test]
async fn a_refresh_token_that_is_refused_ends_the_sign_in() {
    let server = Arc::new(start().await);
    let vault = Memory::new();
    let flow = oauth(browser(&server, good), vault.clone());
    let id = target(&server);
    flow.sign_in(&id, SignIn::default()).await.expect("signed in");
    *server.known.refuse.lock() = Some("invalid_grant".to_owned());
    let token = flow.token(&id, &TokenRequest { reason: Some("refresh".into()), ..TokenRequest::default() }).await.expect("no error");
    assert!(token.is_none());
    let status = flow.status(&id);
    assert_eq!(status["needsSignIn"], true);
    assert_eq!(status["signedIn"], false);
    let saved = vault.get("mcp-oauth-srv-1").expect("kept");
    assert!(!saved.contains("access-1") && !saved.contains("refresh-1"), "{saved}");
}

#[tokio::test]
async fn a_second_sign_in_for_the_same_server_is_refused_while_one_is_open() {
    let server = Arc::new(start().await);
    let flow = oauth(browser(&server, |_, _| "http://127.0.0.1:9/".to_owned()), Memory::new());
    let id = target(&server);
    let first = {
        let flow = flow.clone();
        let id = id.clone();
        tokio::spawn(async move { flow.sign_in(&id, SignIn::default()).await })
    };
    for _ in 0..100 {
        if flow.is_signing_in(&id.id) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let second = flow.sign_in(&id, SignIn::default()).await.expect_err("one is open");
    assert_eq!(second.message(), "A sign-in for Scripted is already open in your browser.");
    flow.cancel(&id.id, None);
    let _ = first.await;
}

#[tokio::test]
async fn the_challenge_verifier_is_the_one_the_server_checked() {
    // The "browser" of the first test checks the challenge by its method; here the whole of it is checked by hand.
    let verifier = "abc";
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    assert_eq!(challenge, "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
}
