//! The calls about credentials, recipient grants and verification codes, on a host that has none of them: each answers as the JavaScript
//! host does (an empty list, or a refusal in its words), and none of them answers with a value.

mod common;

use bk_base::{Value, json};
use common::World;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_host_without_grants_answers_empty_lists() {
    let world = World::new(false);
    for method in ["link.recipients.grants", "link.recipients.audit", "link.otp.list", "link.credentials.grants", "link.credentials.audit"] {
        assert_eq!(world.local(method, vec![]).await.unwrap_or_else(|error| panic!("{method}: {}", error.shown())), json!([]), "{method}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_host_without_grants_refuses_a_change_in_the_javascripts_words() {
    let world = World::new(false);
    for (method, words) in [
        ("link.recipients.setGrant", "Recipient grants are not available on this host."),
        ("link.recipients.revokeGrant", "Recipient grants are not available on this host."),
        ("link.otp.revoke", "Verification code handles are not available on this host."),
        ("link.credentials.protonPassInstallPlan", "This computer doesn't support Proton Pass setup yet."),
        ("link.credentials.protonPassDisconnect", "This computer doesn't support Proton Pass setup yet."),
    ] {
        let refusal = world.local(method, vec![json!({"id": "x"})]).await.expect_err(method);
        assert_eq!((refusal.shown(), refusal.is_system()), (words, false), "{method}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_credential_call_never_answers_with_a_value() {
    let world = World::new(false);
    let saved = world.local("link.credentials.save", vec![json!({"name": "Mail", "kind": "password", "value": "hunter2-not-real"})]).await;
    // Whatever it answers (a refusal here, as the store has no keychain), the made-up secret is not in it.
    let said = match saved {
        Ok(answer) => answer,
        Err(error) => Value::from(error.shown().to_owned()),
    };
    assert!(!said.to_string().contains("hunter2-not-real"));
    let checked = world.local("link.credentials.check", vec![json!({"name": "Mail"})]).await;
    assert!(!format!("{checked:?}").contains("hunter2-not-real"));
}
