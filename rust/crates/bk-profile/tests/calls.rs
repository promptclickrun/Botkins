//! The calls of the window and the command line about the profile, and what the host does around other calls
//! (`main.mjs`, `terminal/serve.mjs` and `terminal/control-profile.mjs`), on a real host of the profile.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_core::{Args, Call, Caller, Registry};
use bk_credentials::keystore::KeyStore;
use bk_profile::{CONTROL_CALLS, Wiring, control_call, install};
use common::*;
use tokio_util::sync::CancellationToken;

const WINDOW_CALLS: [&str; 16] = [
    "profileStatus",
    "profileStart",
    "profileOpen",
    "profileFinish",
    "profileRefresh",
    "profileHome",
    "profileUpdate",
    "profileDisconnect",
    "profileReconnect",
    "profileDeleteAccount",
    "profileOptOut",
    "profileSignOut",
    "profileApprove",
    "profileRevoke",
    "profileConnect",
    "profileMarkMigrationPrompted",
];

async fn host() -> (Pair, Registry) {
    let pair = Pair::new().await;
    let mut registry = Registry::default();
    let wiring = Wiring { profile: pair.a.profile.clone(), link: pair.a.link.clone(), node_enabled: Arc::new(|| false), paired: Arc::new(|| 0) };
    install(&pair.a.ws, &mut registry, wiring);
    (pair, registry)
}

fn call(pair: &Pair, method: &str, args: Vec<Value>) -> Call {
    Call { ws: pair.a.ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_window_calls_are_registered_and_show_no_secret() {
    let (pair, registry) = host().await;
    for name in WINDOW_CALLS {
        assert!(registry.has(name), "{name} is not registered");
    }
    let status = registry.dispatch(call(&pair, "profileStatus", vec![])).expect("a handler").await.expect("a status");
    assert_eq!(status.at("signedIn"), &json!(true));
    let shown = serde_json::to_string(&status).expect("json");
    assert!(!shown.contains("token-a"), "{shown}");
    assert!(!shown.contains("verifier"), "{shown}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_node_is_left_before_it_is_disconnected() {
    let pair = Pair::new().await;
    let mut registry = Registry::default();
    let wiring = Wiring { profile: pair.a.profile.clone(), link: pair.a.link.clone(), node_enabled: Arc::new(|| false), paired: Arc::new(|| 0) };
    let hooks = install(&pair.a.ws, &mut registry, wiring);
    assert!(pair.service.rows.lock().iter().any(|(_, row)| row.text("serverId") == Some(pair.a.id.as_str())));
    assert!(pair.a.link.profile_binding(&json!({"kind": "owner"})).is_some());

    // Other calls change nothing.
    hooks.before_call("nodeSetup").await;
    assert!(pair.a.link.profile_binding(&json!({"kind": "owner"})).is_some());

    hooks.before_call("nodeDisconnect").await;
    assert!(pair.a.profile.local_disconnected());
    assert!(pair.a.link.profile_binding(&json!({"kind": "owner"})).is_none());
    assert!(!pair.service.rows.lock().iter().any(|(_, row)| row.text("serverId") == Some(pair.a.id.as_str())));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_phone_link_setting_is_remembered() {
    let pair = Pair::new().await;
    let mut registry = Registry::default();
    let wiring = Wiring { profile: pair.a.profile.clone(), link: pair.a.link.clone(), node_enabled: Arc::new(|| false), paired: Arc::new(|| 0) };
    let hooks = install(&pair.a.ws, &mut registry, wiring);
    hooks.after_call("setPhoneLink", &[json!(false)], &Value::Null).expect("noted");
    let file: Value = serde_json::from_str(&std::fs::read_to_string(pair.a.dir.path().join("profile.json")).expect("a file")).expect("json");
    let kept = file.text("protected").expect("a protected file");
    let kept: Value = serde_json::from_str(Keys.unwrap(kept).expect("opened").expose()).expect("json");
    assert_eq!(kept.at("localLinkDisabled"), &json!(true));
    // Calls that mean nothing to the profile are let through.
    hooks.after_call("sendMessage", &[], &Value::Null).expect("nothing");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_command_line_asks_for_what_it_needs() {
    let pair = Pair::new().await;
    let profile = &pair.a.profile;
    assert_eq!(CONTROL_CALLS.len(), 15);
    assert!(control_call(profile, "profile.nothing", vec![]).is_none());
    assert!(control_call(profile, "bots.list", vec![]).is_none());
    for name in CONTROL_CALLS {
        assert!(control_call(profile, name, vec![json!({})]).is_some(), "{name}");
    }
    let refused = |name: &'static str, args: Vec<Value>| {
        let answer = control_call(profile, name, args).expect("a call");
        async move { answer.await.expect_err("refused") }
    };
    let error = refused("profile.update", vec![json!("   ")]).await;
    assert_eq!((error.code(), error.message()), (Some("BAD_ARGUMENT"), "Give your profile name."));
    let error = refused("profile.approve", vec![json!("device-1")]).await;
    assert_eq!((error.code(), error.message()), (Some("BAD_ARGUMENT"), "Give the short code from the device's profile page through standard input."));
    let error = refused("profile.approve", vec![json!(""), json!("123 456")]).await;
    assert_eq!((error.code(), error.message()), (Some("BAD_ARGUMENT"), "Give the device id."));
    let error = refused("profile.revoke", vec![]).await;
    assert_eq!((error.code(), error.message()), (Some("BAD_ARGUMENT"), "Give the device id."));
    let error = refused("profile.connect", vec![json!("")]).await;
    assert_eq!((error.code(), error.message()), (Some("BAD_ARGUMENT"), "Give the computer id."));
    let error = refused("profile.deleteAccount", vec![]).await;
    assert_eq!((error.code(), error.message()), (Some("BAD_ARGUMENT"), "Give the signed-in profile email through standard input."));

    let status = control_call(profile, "profile.status", vec![json!({"existing": true})]).expect("a call").await.expect("a status");
    assert_eq!(status.at("signedIn"), &json!(true));
    assert!(!serde_json::to_string(&status).expect("json").contains("token-a"));
}
