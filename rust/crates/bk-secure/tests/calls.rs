//! The calls the apps make to the secure inputs, under the names `runtime.mjs` gives them, and what
//! they show of a secret (nothing).

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_core::{Args, Call, Caller};
use bk_credentials::secret::Secret;
use bk_secure::inputs::NewOtp;
use tokio_util::sync::CancellationToken;

const NAMES: [&str; 33] = [
    "credentials",
    "resetVault",
    "removeCredential",
    "savedCredentials",
    "saveSavedCredential",
    "removeSavedCredential",
    "checkSavedCredential",
    "passwordManagers",
    "protonPassInstallPlan",
    "protonPassInstall",
    "protonPassSignInStart",
    "protonPassSignInRead",
    "protonPassSignInInput",
    "protonPassSignInCancel",
    "protonPassDisconnect",
    "unlockPasswordManager",
    "lockPasswordManager",
    "passwordManagerVaults",
    "passwordManagerItems",
    "passwordManagerItem",
    "linkPasswordManagerField",
    "copyPasswordManagerField",
    "credentialGrants",
    "setCredentialGrant",
    "revokeCredentialGrant",
    "credentialAudit",
    "recipientGrants",
    "setRecipientGrant",
    "revokeRecipientGrant",
    "recipientAudit",
    "otpHandles",
    "revokeOtpHandle",
    "respond",
];

async fn call(host: &common::Installed, method: &str, args: Vec<Value>, caller: Caller) -> bk_base::Result<Value> {
    let call = Call { ws: host.ws.clone(), method: Arc::from(method), args: Args(args), caller, cancel: CancellationToken::new() };
    host.registry.dispatch(call).unwrap_or_else(|| panic!("no call named {method}")).await
}

#[test]
fn every_call_of_this_area_is_registered_under_its_javascript_name() {
    let host = common::installed();
    for name in NAMES {
        assert!(host.registry.has(name), "{name} is not registered");
    }
    assert_eq!(host.registry.methods().iter().filter(|method| NAMES.contains(method)).count(), 33);
}

#[tokio::test]
async fn the_vault_is_listed_without_any_value() {
    let host = common::installed();
    const VALUE: &str = "vault-canary-value-48c0e2aa";
    host.vault.lock().put(VALUE, &json!({"kind": "key", "name": "Example key", "owner": "server-1"}), Some("api-key")).expect("saved");
    let listed = call(&host, "credentials", vec![], Caller::local()).await.expect("listed");
    let text = listed.to_string();
    assert!(!text.contains(VALUE), "{text}");
    assert!(text.contains("api-key") && text.contains("server-1"), "{text}");
    // The wallet's own entries are managed elsewhere.
    host.vault.lock().put("wallet-secret-1234", &json!({"kind": "key"}), Some("wallet-profile")).expect("saved");
    assert!(!call(&host, "credentials", vec![], Caller::local()).await.expect("listed").to_string().contains("wallet-profile"));
    let refused = call(&host, "removeCredential", vec![json!("wallet-profile")], Caller::local()).await.expect_err("managed elsewhere");
    assert_eq!(refused.message(), "Manage Wallet details in Wallet settings.");
    let gone = call(&host, "removeCredential", vec![json!("missing")], Caller::local()).await.expect_err("gone");
    assert_eq!(gone.message(), "This credential no longer exists.");
    call(&host, "removeCredential", vec![json!("api-key")], Caller::local()).await.expect("removed");
    assert!(!call(&host, "credentials", vec![], Caller::local()).await.expect("listed").to_string().contains("api-key"));
    let reset = call(&host, "resetVault", vec![], Caller::local()).await.expect_err("nothing to reset");
    assert_eq!(reset.message(), "The vault doesn't need resetting.");
}

#[tokio::test]
async fn one_time_codes_are_listed_without_digits_and_revoked_by_handle() {
    let host = common::installed();
    let handle = host.secure.inputs.keep_otp(NewOtp {
        code: Secret::new("482913"),
        origin: "https://example.org".into(),
        source: "mail".into(),
        sender: "Example".into(),
        bot_id: "pip".into(),
        bot_name: "Pip".into(),
        chat_id: "chat".into(),
        received_at: 1,
        payment_handle: None,
        tab_id: None,
        browser_device_id: None,
    });
    let listed = call(&host, "otpHandles", vec![], Caller::local()).await.expect("listed");
    assert_eq!(listed.as_array().map(Vec::len), Some(1));
    assert!(!listed.to_string().contains("482913"), "{listed}");
    assert_eq!(call(&host, "revokeOtpHandle", vec![json!(handle)], Caller::local()).await.expect("revoked"), json!(true));
    assert_eq!(call(&host, "revokeOtpHandle", vec![json!(handle)], Caller::local()).await.expect("again"), json!(false));
    assert_eq!(call(&host, "otpHandles", vec![], Caller::local()).await.expect("listed"), json!([]));
}

#[tokio::test]
async fn standing_permissions_to_send_are_set_listed_audited_and_revoked() {
    let host = common::installed();
    let made = call(
        &host,
        "setRecipientGrant",
        vec![json!({"botId": "pip", "botName": "Pip", "channel": "email", "connector": "gmail", "recipient": "bob@example.com"})],
        Caller::local(),
    )
    .await;
    let grant = made.expect("a grant");
    let id = grant.text("id").expect("an id").to_owned();
    let listed = call(&host, "recipientGrants", vec![json!({})], Caller::local()).await.expect("listed");
    assert_eq!(listed.as_array().map(Vec::len), Some(1), "{listed}");
    assert_eq!(call(&host, "revokeRecipientGrant", vec![json!(id)], Caller::local()).await.expect("revoked"), json!(true));
    assert_eq!(call(&host, "recipientGrants", vec![json!({})], Caller::local()).await.expect("listed"), json!([]));
    assert!(call(&host, "recipientAudit", vec![json!({})], Caller::local()).await.expect("audit").is_array());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_to_a_secure_card_comes_from_the_person_the_call_names_only_at_this_computer() {
    let host = common::installed();
    let turn = common::turn(&host.ws, "chat", "pip");
    assert!(host.ws.active.begin(&mut host.ws.write(), &turn));
    let tools = {
        use bk_core::ToolSource;
        bk_secure::tools::SecureTools::new(host.secure.hub.clone()).tools(&host.ws, &turn)
    };
    let ask = |ws: Arc<bk_core::Workspace>, turn: Arc<bk_core::Turn>| {
        let tool = tools.iter().find(|tool| tool.name == "request_secure_input").expect("the tool").run(bk_core::Use {
            ws,
            turn,
            call_id: "c".into(),
            args: json!({"title": "Key", "operation": "bearer_get", "url": "https://example.org/x", "fields": [{"key": "token", "label": "Token", "kind": "secret"}]}),
            cancel: CancellationToken::new(),
        });
        tokio::spawn(tool)
    };
    let pending = ask(host.ws.clone(), turn.clone());
    let card = loop {
        if let Some(card) = host.ws.asks.views().into_iter().next() {
            break card;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    };
    let id = card.text("id").expect("an id").to_owned();
    let answer = json!({"action": "accept", "content": {"token": "respond-canary-token-0001"}});
    let unknown = call(&host, "respond", vec![json!("no-such-card"), answer.clone()], Caller::local()).await;
    assert!(unknown.is_err(), "a card that is not there cannot be answered");
    assert_eq!(host.ws.asks.views().len(), 1, "the card is still open");
    call(&host, "respond", vec![json!(id), answer], Caller::local()).await.expect("answered");
    let said = pending.await.expect("joined").expect("handles");
    let text = match said {
        bk_core::Answer::Text(text) => text,
        bk_core::Answer::Json(value) | bk_core::Answer::Whole(value) => value.to_string(),
    };
    assert!(!text.contains("respond-canary-token-0001"), "{text}");
}
