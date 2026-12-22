//! What is hidden from everything that is kept or shown (`desktop/desktop/workspace.mjs`:
//! `vaultSecrets`, `scrubOutput`): the vault's secrets in each form they take, once, and again
//! when the vault changes.

mod common;

use std::sync::Arc;

use bk_base::json;
use bk_credentials::vault::Vault;
use bk_secure::inputs::{RECENT_TTL_MS, SecureInputs};
use bk_secure::scrub::Scrubbing;
use parking_lot::Mutex;

const PLAIN: &str = "plain-vault-value-5d41aa";
const BEARER: &str = "bearer-vault-token-9e07c1";
const ACCESS: &str = "record-access-token-31bb87";
const REGISTERED: &str = "registered-client-secret-62f0d4";

fn scrubbing() -> (Arc<Mutex<Vault>>, Arc<Scrubbing>, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("a folder");
    let vault = Arc::new(Mutex::new(Vault::new(dir.path().join("vault"), None).expect("a vault")));
    (vault.clone(), Scrubbing::new(vault, Box::new(|| vec!["gateway-own-secret-77aa90".to_owned(), "tiny".to_owned()])), dir)
}

#[test]
fn the_vaults_values_are_hidden_in_each_form_they_take() {
    let (vault, scrubbing, _dir) = scrubbing();
    {
        let mut vault = vault.lock();
        vault.put(PLAIN, &json!({"kind": "key"}), Some("plain")).expect("saved");
        vault.put(&format!("Bearer {BEARER}"), &json!({"kind": "key"}), Some("bearer")).expect("saved");
        vault
            .put(
                &json!({"accessToken": ACCESS, "registration": {"client_secret": REGISTERED}, "name": "shown-name-value"}).to_string(),
                &json!({"kind": "oauth"}),
                Some("record"),
            )
            .expect("saved");
        vault.put("abc", &json!({"kind": "key"}), Some("short")).expect("saved");
    }
    let text = format!("a {PLAIN} b {BEARER} c {ACCESS} d {REGISTERED} e shown-name-value f abc g gateway-own-secret-77aa90 h tiny");
    let out = scrubbing.scrub_output(&text);
    assert_eq!(out, "a ••• b ••• c ••• d ••• e shown-name-value f abc g ••• h tiny", "values of six characters or more, and nothing else: {out}");
    assert_eq!(scrubbing.scrub_output(""), "");
    let whole = scrubbing.scrub_output(&format!("Bearer {BEARER}"));
    assert!(!whole.contains(BEARER) && !whole.contains("Bearer bearer"), "{whole}");
    let json_form = scrubbing.scrub_output(&format!("{{\"v\":\"{PLAIN}\"}}"));
    assert_eq!(json_form, "{\"v\":\"•••\"}");
}

#[test]
fn the_set_follows_the_vault_when_it_changes() {
    let (vault, scrubbing, _dir) = scrubbing();
    vault.lock().put(PLAIN, &json!({"kind": "key"}), Some("plain")).expect("saved");
    let first = scrubbing.output_scrubber();
    assert_eq!(first.scrub(&format!("x {PLAIN}")), "x •••");
    let same = scrubbing.output_scrubber();
    assert_eq!(first.key, same.key, "the same secrets make the same key, so rows made with it can be reused");
    vault.lock().put("second-vault-value-81c3e9", &json!({"kind": "key"}), Some("second")).expect("saved");
    let later = scrubbing.output_scrubber();
    assert_ne!(first.key, later.key);
    assert_eq!(later.scrub("second-vault-value-81c3e9"), "•••");
    vault.lock().remove(&Vault::reference("plain")).expect("removed");
    assert_eq!(scrubbing.scrub_output(&format!("x {PLAIN}")), format!("x {PLAIN}"), "a removed value is no longer a secret to hide");
}

#[tokio::test(start_paused = true)]
async fn a_value_just_used_is_hidden_with_the_vaults_and_forgotten_in_time() {
    let (_vault, scrubbing, _dir) = scrubbing();
    let inputs = Arc::new(SecureInputs::new());
    scrubbing.with_inputs(inputs.clone());
    inputs.remember_secrets(&["just-used-page-value"], RECENT_TTL_MS);
    assert_eq!(scrubbing.scrub_output("a just-used-page-value b"), "a ••• b");
    assert_eq!(scrubbing.output_scrubber().scrub("a just-used-page-value b"), "a ••• b");
    inputs.cancel(None);
    assert_eq!(scrubbing.scrub_output("a just-used-page-value b"), "a just-used-page-value b");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_workspace_scrub_knows_saved_values() {
    // The store itself scrubs only what a tool was given or answered (bk-state); this checks the scrubber it is handed.
    let host = common::installed();
    host.vault.lock().put(PLAIN, &json!({"kind": "key"}), Some("plain")).expect("saved");
    assert_eq!(host.ws.scrub(&format!("again {PLAIN}")), "again •••");
    assert!(!files(host.dir.path()).contains(PLAIN), "no file holds the value in the clear");
}

fn files(dir: &std::path::Path) -> String {
    let mut out = String::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.push_str(&files(&path));
        } else if path.file_name().is_some_and(|name| name != "vault")
            && let Ok(bytes) = std::fs::read(&path)
        {
            out.push_str(&String::from_utf8_lossy(&bytes));
        }
    }
    out
}
