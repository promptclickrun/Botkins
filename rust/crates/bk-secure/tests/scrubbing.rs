//! What is hidden from everything that is kept or shown (`desktop/desktop/workspace.mjs`:
//! `vaultSecrets`, `scrubOutput`): the vault's secrets in each form they take, once, and again
//! when the vault changes. The logins the person saved are hidden as `desktop/test/saved-login-output.test.mjs`
//! has it.

mod common;

use std::{future::Future, path::Path, pin::Pin, sync::Arc};

use bk_base::{Json, Value, json};
use bk_credentials::{
    credentials::{Credentials, CredentialsOptions},
    proton::install::{Download, Fetch},
    vault::Vault,
};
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

struct NoFetch;

impl Fetch for NoFetch {
    fn get<'a>(&'a self, _url: &'a str) -> Pin<Box<dyn Future<Output = std::io::Result<Download>> + Send + 'a>> {
        Box::pin(async { Err(std::io::Error::other("no network in tests")) })
    }
}

fn open(dir: &Path) -> Arc<Credentials> {
    Credentials::new(CredentialsOptions {
        dir: dir.to_path_buf(),
        wrap: None,
        search_path: Some(Vec::new()),
        platform: None,
        now: None,
        on_change: None,
        on_proton_finished: None,
        fetcher: Arc::new(NoFetch),
        timer: None,
        installer: None,
    })
}

/// A scrub beside a store of logins, with another of the vault's secrets.
fn with_logins() -> (Arc<Scrubbing>, Arc<Credentials>, tempfile::TempDir) {
    let (_vault, scrubbing, dir) = scrubbing();
    let logins = open(&dir.path().join("link"));
    let held = logins.clone();
    scrubbing.with_saved(Arc::new(move || Some(held.clone())));
    (scrubbing, logins, dir)
}

#[tokio::test]
async fn each_kind_of_saved_login_is_hidden_as_printed_in_json_and_encoded() {
    let (scrubbing, logins, _dir) = with_logins();
    let seed = "JBSWY3DPEHPK3PXPJBSWY3DP";
    let password = "made\"Up-Pass-19";
    let save = |entry: Value| logins.save(&entry).expect("saved");
    save(json!({"name": "Site", "kind": "login", "value": password, "totpSecret": format!("otpauth://totp/Example?secret={seed}")}));
    save(json!({"name": "Key", "kind": "api-key", "value": "Bearer made-up-key-5521\n"}));
    save(json!({"name": "Card", "kind": "payment-card", "fields": {"number": "4242424242424242", "cvv": "907"}}));
    save(json!({"name": "Licence", "kind": "id-card", "fields": {"number": "K1234567", "documentNumber": "DOC-99812"}}));
    let forms = [
        password.to_owned(),
        json!({"p": password}).to_string(),
        "made%22Up-Pass-19".to_owned(),
        "bWFkZSJVcC1QYXNzLTE5".to_owned(),
        seed.to_owned(),
        "made-up-key-5521".to_owned(),
        "4242424242424242".to_owned(),
        "4242 4242 4242 4242".to_owned(),
        "4242-4242-4242-4242".to_owned(),
        "K1234567".to_owned(),
        "DOC-99812".to_owned(),
    ];
    for text in forms {
        let out = scrubbing.scrub_output(&format!("before {text} after"));
        assert!(out.starts_with("before ") && out.ends_with(" after") && out.contains("•••") && !out.contains(&text), "{out}");
    }
    // A CVV is three digits: hiding it would blank out ordinary numbers.
    assert_eq!(scrubbing.scrub_output("907 files"), "907 files");
}

#[tokio::test]
async fn a_login_saved_changed_or_removed_takes_effect_on_the_next_output() {
    let (scrubbing, logins, _dir) = with_logins();
    assert_eq!(scrubbing.scrub_output("first-Value-1"), "first-Value-1");
    let id = logins.save(&json!({"name": "Site", "kind": "login", "value": "first-Value-1"})).expect("saved");
    assert_eq!(scrubbing.scrub_output("first-Value-1"), "•••");
    assert!(Arc::ptr_eq(&scrubbing.active_secrets(), &scrubbing.active_secrets()), "nothing is opened again until something changes");
    logins.save(&json!({"id": id, "name": "Site", "kind": "login", "value": "second-Value-2"})).expect("saved");
    assert_eq!(scrubbing.scrub_output("second-Value-2"), "•••");
    logins.remove(&id).expect("removed");
    assert_eq!(scrubbing.scrub_output("second-Value-2"), "second-Value-2");
}

#[tokio::test]
async fn a_saved_value_that_ordinary_text_holds_too_is_left_alone() {
    let (scrubbing, logins, _dir) = with_logins();
    for value in ["abc1!", "sunshine", "Password", "ADMIN", "development", "1234567", "--------"] {
        logins.save(&json!({"name": value, "kind": "login", "value": value})).expect("saved");
    }
    let text = "sunshine Password ADMIN development 1234567 -------- abc1!";
    assert_eq!(scrubbing.scrub_output(text), text);
    logins.save(&json!({"name": "Mixed", "kind": "login", "value": "sunshine7"})).expect("saved");
    assert_eq!(scrubbing.scrub_output("sunshine7 and sunshine"), "••• and sunshine");
}

#[tokio::test]
async fn a_locked_or_damaged_store_never_stops_output_and_what_is_known_is_hidden() {
    let dir = tempfile::tempdir().expect("a folder");
    let link = dir.path().join("link");
    let good = open(&link);
    good.save(&json!({"name": "One", "kind": "login", "value": "made-up-One-1"})).expect("saved");
    good.save(&json!({"name": "Two", "kind": "login", "value": "made-up-Two-2"})).expect("saved");
    let file = link.join("credentials.json");
    let body: Value = serde_json::from_str(&std::fs::read_to_string(&file).expect("the file")).expect("json");
    let check = |text: String, one: &str| {
        std::fs::write(&file, text).expect("written");
        let logins = open(&link);
        assert!(logins.secrets_to_hide().unread);
        let vault = Vault::new(dir.path().join("vault"), None).expect("a vault");
        let scrubbing = Scrubbing::new(Arc::new(Mutex::new(vault)), Box::new(|| vec!["made-up-tool-key-88".to_owned()]));
        scrubbing.with_saved(Arc::new(move || Some(logins.clone())));
        for _ in 0..3 {
            assert_eq!(scrubbing.scrub_output("made-up-One-1 made-up-tool-key-88 ok"), format!("{one} ••• ok"));
        }
    };
    // One entry that can't be opened: the others are still hidden. The list has the newest first.
    let one = body.list("entries").iter().position(|entry| entry.text("name") == Some("One")).expect("the entry");
    let mut damaged = body.clone();
    damaged["entries"][1 - one]["secret"] = body["entries"][one]["secret"].clone();
    check(damaged.to_string(), "•••");
    // A keychain that doesn't answer, then a file that isn't a store.
    let mut locked = body.clone();
    locked["wrapped"] = json!(true);
    check(locked.to_string(), "made-up-One-1");
    check("not a vault".to_owned(), "made-up-One-1");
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
