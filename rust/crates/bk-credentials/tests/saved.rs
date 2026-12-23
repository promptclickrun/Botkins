//! Settings › Credentials on this computer, as `desktop/test/savedcredentials.test.mjs` tests it: the
//! page's calls against the real credentials store, with stand-in manager tools (small shell
//! scripts) in a temporary folder. No real password manager, vault or keychain is touched. The JS
//! test of a store that leaks beyond labels needs a stand-in store; here the store is a struct, so
//! what it hides is shown by the golden scenarios instead.

use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
};

use bk_base::{Json, Value, json};
#[cfg(unix)]
use bk_credentials::secret::Secret;
use bk_credentials::{
    credentials::{Credentials, CredentialsOptions},
    proton::install::{Download, Fetch},
    saved::{LOCKED, NOT_READY, SavedCredentials, holds_reference, trial_tool_dirs},
};

const VALUE: &str = "sk-test-VALUE-0123456789";
#[cfg(unix)]
const OP_VALUE: &str = "ghp_STANDIN_VALUE_42";
#[cfg(unix)]
const BW_PASSWORD: &str = "standin-master-pass";

struct NoFetch;

impl Fetch for NoFetch {
    fn get<'a>(&'a self, _url: &'a str) -> Pin<Box<dyn Future<Output = std::io::Result<Download>> + Send + 'a>> {
        Box::pin(async { Err(std::io::Error::other("no network in tests")) })
    }
}

struct Rig {
    dir: tempfile::TempDir,
    store: Arc<Credentials>,
    saved: SavedCredentials,
}

fn open(dir: &Path, tools: &str, now: Option<i64>) -> Arc<Credentials> {
    Credentials::new(CredentialsOptions {
        dir: dir.to_path_buf(),
        wrap: None,
        search_path: Some(trial_tool_dirs(tools)),
        platform: None,
        now: now.map(|now| Arc::new(move || now) as _),
        on_change: None,
        on_proton_finished: None,
        fetcher: Arc::new(NoFetch),
        timer: None,
        installer: None,
    })
}

fn rig(tools: &str, now: Option<i64>) -> Rig {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let store = open(dir.path(), tools, now);
    let kept = store.clone();
    Rig { dir, store, saved: SavedCredentials::new(Box::new(move || Some(kept.clone())), None) }
}

#[cfg(unix)]
/// Stand-in command-line tools in a folder of their own. `$STATE` in a script is a folder it keeps notes in.
struct Tools {
    root: tempfile::TempDir,
}

#[cfg(unix)]
impl Tools {
    fn new(scripts: &[(&str, String)]) -> Self {
        let root = tempfile::tempdir().expect("a temporary folder");
        std::fs::create_dir(root.path().join("bin")).expect("bin");
        std::fs::create_dir(root.path().join("state")).expect("state");
        for (name, body) in scripts {
            let path = root.path().join("bin").join(name);
            std::fs::write(&path, format!("#!/bin/sh\nSTATE=\"{}\"\n{body}", root.path().join("state").display())).expect("script");
            std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o755)).expect("mode");
        }
        Self { root }
    }

    fn dir(&self) -> String {
        self.root.path().join("bin").to_string_lossy().into_owned()
    }

    fn log(&self, name: &str) -> String {
        std::fs::read_to_string(self.root.path().join("state").join(format!("{name}.log"))).unwrap_or_default()
    }
}

#[cfg(unix)]
fn op() -> String {
    format!(
        r#"
echo "$*" >> "$STATE/op.log"
case "$*" in
  "--version") echo 2.30.0 ;;
  "whoami --format json") echo '{{"url":"team.example.com","email":"someone@example.com"}}' ;;
  "vault list --format json") echo '[{{"id":"vault-1","name":"Work"}},{{"id":"vault-2","name":"Home"}}]' ;;
  "item list --vault vault-1 --format json") echo '[{{"id":"item-1","title":"GitHub","additional_information":"octo"}},{{"id":"item-2","title":"Cloud","additional_information":"root"}}]' ;;
  "item get item-1 --vault vault-1 --format json") echo '{{"id":"item-1","title":"GitHub","fields":[{{"id":"username","label":"username","type":"STRING","value":"octo"}},{{"id":"tok1","label":"token","type":"CONCEALED","value":"{OP_VALUE}"}}]}}' ;;
  "read --no-newline op://vault-1/item-1/tok1") printf %s {OP_VALUE} ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
"#
    )
}

#[cfg(unix)]
fn bw() -> String {
    format!(
        r#"
echo "$*" >> "$STATE/bw.log"
case "$*" in
  "--version --nointeraction") echo 2024.9.0 ;;
  "status --nointeraction") if [ -f "$STATE/unlocked" ]; then echo '{{"status":"unlocked","userEmail":"someone@example.com"}}'; else echo '{{"status":"locked","userEmail":"someone@example.com"}}'; fi ;;
  "unlock --passwordenv BW_PASSWORD --raw --nointeraction") [ "$BW_PASSWORD" = "{BW_PASSWORD}" ] || exit 1; touch "$STATE/unlocked"; printf %s session-standin ;;
  "lock --nointeraction") rm -f "$STATE/unlocked" ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
"#
    )
}

/// Every answer of a call, as text: none may hold a value.
fn clean<T: serde::Serialize>(value: T, secrets: &[&str]) -> T {
    let text = serde_json::to_string(&value).expect("json");
    for secret in secrets {
        assert!(!text.contains(secret), "a value came back: {text}");
    }
    value
}

fn message(error: &bk_credentials::tools::Failure) -> &str {
    error.message()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_credential_typed_in_is_saved_listed_checked_changed_and_removed_and_no_value_comes_back() {
    let rig = rig("", None);
    let saved = &rig.saved;
    let id = saved
        .save(&json!({ "name": "Deploy key", "kind": "api-key", "username": "ci", "website": "https://deploy.example.com", "value": VALUE }))
        .expect("saves");
    assert!(id.starts_with("cred-"));
    let list = clean(saved.list().expect("lists"), &[VALUE]);
    assert!(!list.yes("locked"));
    let entries = list.list("entries");
    assert_eq!(entries.len(), 1);
    let entry = &entries[0];
    assert_eq!(
        [entry.text("name"), entry.text("kind"), entry.text("source"), entry.text("username"), entry.text("website")],
        [Some("Deploy key"), Some("api-key"), Some("vault"), Some("ci"), Some("https://deploy.example.com")]
    );
    assert!(entry.get("secret").is_none() && entry.get("value").is_none());
    // The store keeps it encrypted: the file never holds the value as typed.
    assert!(!std::fs::read_to_string(rig.dir.path().join("credentials.json")).expect("file").contains(VALUE));
    assert_eq!(clean(saved.check(&json!(id)).await.expect("checks"), &[VALUE]), json!({ "ok": true }));
    // A change without a value keeps the saved one.
    saved.save(&json!({ "id": id, "name": "Deploy key (CI)", "value": null })).expect("changes");
    assert_eq!(saved.list().expect("lists").list("entries")[0].text("name"), Some("Deploy key (CI)"));
    let resolved =
        open(rig.dir.path(), "", None).resolve("respond", &json!(["req-1", { "action": "answer", "value": { "$credential": id } }])).await.expect("resolves");
    assert_eq!(resolved.args[1].text("value"), Some(VALUE), "the saved value is still the one typed in");
    saved.remove(&json!(id)).expect("removes");
    assert!(saved.list().expect("lists").list("entries").is_empty());
    assert_eq!(saved.check(&json!(id)).await.expect("checks"), json!({ "ok": false, "message": "That credential no longer exists." }));
    assert_eq!(message(&saved.remove(&json!(id)).expect_err("gone")), "That credential no longer exists.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reference_in_an_answer_is_resolved_on_the_computer_and_a_plain_answer_passes_through() {
    let rig = rig("", None);
    let saved = &rig.saved;
    let id = saved.save(&json!({ "name": "API key", "value": VALUE })).expect("saves");
    // A typed answer (or a phone's, already resolved by the link) goes on as it is.
    let plain = json!(["req-1", { "action": "answer", "value": "typed text" }]);
    assert_eq!(saved.respond_args(&plain).await.expect("passes"), plain);
    let answered = saved.respond_args(&json!(["req-1", { "action": "answer", "value": { "$credential": id } }])).await.expect("resolves");
    assert_eq!(answered[0], json!("req-1"));
    assert_eq!(answered[1], json!({ "action": "answer", "value": VALUE }));
    // A form: a reference in a field, next to typed fields.
    let form =
        saved.respond_args(&json!(["req-2", { "action": "accept", "content": { "user": "ci", "token": { "$credential": id } } }])).await.expect("resolves");
    assert_eq!(form[1]["content"], json!({ "user": "ci", "token": VALUE }));
    // Anywhere else it is refused, and nothing is filled in.
    let deep =
        saved.respond_args(&json!(["req-3", { "action": "accept", "content": { "deep": { "token": { "$credential": id } } } }])).await.expect_err("deep");
    assert_eq!(message(&deep), "A credential can't be used there.");
    let gone = saved.respond_args(&json!(["req-4", { "action": "answer", "value": { "$credential": "cred-gone" } }])).await.expect_err("gone");
    assert!(message(&gone).starts_with("That credential can't be read right now"), "{}", message(&gone));
    // Before the link exists: a plain answer still goes, a reference says why it can't.
    let early = SavedCredentials::new(Box::new(|| None), None);
    assert_eq!(early.respond_args(&plain).await.expect("passes"), plain);
    let early_ref = early.respond_args(&json!(["req-5", { "action": "answer", "value": { "$credential": id } }])).await.expect_err("early");
    assert_eq!(message(&early_ref), NOT_READY);
    assert_eq!(message(&early.list().expect_err("early")), NOT_READY);
    assert!(holds_reference(&json!({ "a": [{ "b": { "$credential": "x" } }] })));
    assert!(!holds_reference(&json!({ "a": "$credential" })));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_the_tools_each_manager_is_not_installed_with_how_to_install_it() {
    let rig = rig("", None);
    let managers = rig.saved.managers(&json!(true)).await.expect("managers");
    let states: Vec<(&str, &str)> = managers.iter().map(|m| (m.text("id").unwrap_or(""), m.text("state").unwrap_or(""))).collect();
    assert_eq!(states, [("onepassword", "missing"), ("bitwarden", "missing"), ("protonpass", "missing")]);
    let pattern = regex::Regex::new(r"^Install the .+ command-line tool \((op|bw)\) on your computer\.$").expect("pattern");
    for manager in &managers {
        assert!(manager.at("install").text("url").is_some_and(|url| url.starts_with("https://")));
    }
    for manager in &managers[..2] {
        assert!(pattern.is_match(manager.text("message").unwrap_or("")), "{manager}");
    }
    let mut keys: Vec<&String> = managers[0].as_object().expect("object").keys().collect();
    keys.sort();
    assert_eq!(keys, ["id", "install", "message", "name", "state"]);
    // Unlike the JS test (which swaps in plain drivers), the real store's Proton Pass entry is the guided setup's own.
    assert_eq!(managers[2], json!({ "id": "protonpass", "name": "Proton Pass", "state": "missing", "setup": true, "install": managers[2]["install"] }));
}

// The stand-in is a shell script, and a tool that needs a shell isn't run on Windows.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_password_through_a_stand_in_op_browse_link_check_and_answer() {
    let tools = Tools::new(&[("op", op())]);
    let rig = rig(&tools.dir(), None);
    let saved = &rig.saved;
    let one = clean(saved.managers(&json!(true)).await.expect("managers"), &[OP_VALUE]).remove(0);
    assert_eq!(one.text("state"), Some("ready"));
    assert_eq!(one.text("account"), Some("someone@example.com"));
    assert_eq!(
        clean(saved.vaults(&json!("onepassword")).await.expect("vaults"), &[OP_VALUE]),
        [json!({ "id": "vault-1", "name": "Work" }), json!({ "id": "vault-2", "name": "Home" })]
    );
    assert_eq!(
        clean(saved.items(&json!("onepassword"), &json!("vault-1"), &json!("git")).await.expect("items"), &[OP_VALUE]),
        [json!({ "id": "item-1", "title": "GitHub", "subtitle": "octo" })]
    );
    let item = clean(saved.item(&json!("onepassword"), &json!("vault-1"), &json!("item-1")).await.expect("item"), &[OP_VALUE, "octo"]);
    assert_eq!(item["fields"], json!([{ "id": "username", "label": "username", "secret": false }, { "id": "tok1", "label": "token", "secret": true }]));
    let id = clean(
        saved
            .link(&json!({ "manager": "onepassword", "vaultId": "vault-1", "itemId": "item-1", "fieldId": "tok1", "name": "GitHub token" }))
            .await
            .expect("links"),
        &[OP_VALUE],
    );
    let listed = clean(saved.list().expect("lists"), &[OP_VALUE]);
    let entry = &listed.list("entries")[0];
    assert_eq!(entry.text("id"), Some(id.as_str()));
    assert_eq!(entry.text("source"), Some("onepassword"));
    assert_eq!(entry.text("reference"), Some("Work / GitHub / token"));
    assert!(entry.get("ref").is_none(), "the place inside the manager isn't shown either");
    assert_eq!(clean(saved.check(&json!(id)).await.expect("checks"), &[OP_VALUE]), json!({ "ok": true }));
    let answer = saved.respond_args(&json!(["req-1", { "action": "answer", "value": { "$credential": id } }])).await.expect("resolves");
    assert_eq!(answer[1].text("value"), Some(OP_VALUE));
    // A linked one can be renamed, not given a value here.
    let refused = saved.save(&json!({ "id": id, "name": "GitHub", "value": "other" })).expect_err("linked");
    assert_eq!(message(&refused), "A linked credential is read from its password manager. Change it there.");
    saved.save(&json!({ "id": id, "name": "GitHub" })).expect("renames");
    assert_eq!(saved.list().expect("lists").list("entries")[0].text("name"), Some("GitHub"));
    // A manager's error is its sentence, never the tool's own words.
    assert_eq!(message(&saved.vaults(&json!("nope")).await.expect_err("unknown")), "That password manager isn't supported.");
    assert_eq!(message(&saved.items(&json!("onepassword"), &json!("vault-2"), &Value::Null).await.expect_err("tool error")), "1Password reported an error.");
}

// The stand-in is a shell script, and a tool that needs a shell isn't run on Windows.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_managers_value_is_to_be_hidden_once_it_was_used_and_the_manager_is_asked_for_nothing_more() {
    let tools = Tools::new(&[("op", op())]);
    let rig = rig(&tools.dir(), None);
    let link = json!({ "manager": "onepassword", "vaultId": "vault-1", "itemId": "item-1", "fieldId": "tok1", "name": "GitHub token" });
    let id = rig.saved.link(&link).await.expect("links");
    let hides = || rig.store.secrets_to_hide().values.iter().map(|value| value.expose().to_owned()).collect::<Vec<_>>();
    let asked = tools.log("op");
    assert_eq!((hides(), rig.store.secrets_to_hide().unread), (Vec::new(), false));
    assert_eq!(tools.log("op"), asked, "making the list reads nothing from a manager");
    assert_eq!(rig.store.read(&id).await.expect("reads").expose(), OP_VALUE);
    assert_eq!(hides(), [OP_VALUE]);
    let known = rig.store.secrets_to_hide();
    rig.store.read(&id).await.expect("reads");
    assert!(Arc::ptr_eq(&known, &rig.store.secrets_to_hide()), "the same answer until something changes");
    assert!(!std::fs::read_to_string(rig.dir.path().join("credentials.json")).expect("file").contains(OP_VALUE), "it is kept in memory only");
}

// The stand-in is a shell script, and a tool that needs a shell isn't run on Windows.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bitwarden_through_a_stand_in_bw_locked_unlocked_with_the_master_password_locked_again() {
    let tools = Tools::new(&[("bw", bw())]);
    let rig = rig(&tools.dir(), None);
    let saved = &rig.saved;
    let status = saved.managers(&json!(true)).await.expect("managers").into_iter().find(|m| m.text("id") == Some("bitwarden")).expect("bitwarden");
    assert_eq!(status.text("state"), Some("locked"));
    assert!(status.yes("canUnlock"));
    assert_eq!(status.text("message"), Some("Enter your master password to unlock Bitwarden."));
    let wrong = saved.unlock(&json!("bitwarden"), &Secret::new("wrong")).await.expect_err("wrong");
    assert_eq!(message(&wrong), "Bitwarden didn't unlock. Check the master password.");
    let empty = saved.unlock(&json!("bitwarden"), &Secret::new("")).await.expect_err("empty");
    assert_eq!(message(&empty), "Enter the master password.");
    let ready = clean(saved.unlock(&json!("bitwarden"), &Secret::new(BW_PASSWORD)).await.expect("unlocks"), &[BW_PASSWORD, "session-standin"]);
    assert_eq!(ready.text("state"), Some("ready"));
    // The password went to the tool in its environment only, never on its command line.
    assert!(!tools.log("bw").contains(BW_PASSWORD));
    let after = clean(saved.lock(&json!("bitwarden")).await.expect("locks"), &["session-standin"]);
    assert_eq!(after.text("state"), Some("locked"));
}

#[test]
fn a_store_that_cannot_be_opened_here_is_listed_not_changed() {
    let dir = tempfile::tempdir().expect("a temporary folder");
    // A data key sealed by a keychain this file store doesn't have: the entries are listed, but locked.
    let key = format!("bk1.{}", "A".repeat(80));
    let file = json!({ "version": 1, "key": key, "wrapped": true, "entries": [
        { "id": "cred-lockedlocked", "name": "Hidden", "kind": "api-key", "source": "vault", "secret": "xx", "createdAt": 1, "updatedAt": 2 }
    ] });
    std::fs::write(dir.path().join("credentials.json"), file.to_string()).expect("file");
    let store = open(dir.path(), "", None);
    assert!(store.locked());
    let saved = SavedCredentials::new(Box::new(move || Some(store.clone())), None);
    assert!(saved.list().expect("lists").yes("locked"));
    assert_eq!(message(&saved.save(&json!({ "name": "x", "value": "y" })).expect_err("locked")), LOCKED);
    assert_eq!(message(&saved.remove(&json!("cred-lockedlocked")).expect_err("locked")), LOCKED);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn payment_card_and_id_card_entries_save_multi_field_secrets_encrypted_and_resolve_per_field() {
    // A fixed clock keeps the short test values out of timestamps on disk, in lists and in search results.
    let rig = rig("", Some(1_767_225_600_000));
    let (saved, store) = (&rig.saved, &rig.store);
    let (pan, cvv, pin, dl_number, doc_number) = ("4111222233334444", "842", "5931", "TX-99441122", "AUDIT-887766");

    let pay_id = clean(
        saved
            .save(&json!({
                "name": "Personal Visa", "kind": "payment-card",
                "card": { "cardType": "credit", "cardholderName": "Jane Doe", "expiryMonth": "08", "expiryYear": "2029", "billingZip": "78701" },
                "fields": { "number": "4111 2222 3333 4444", "cvv": cvv, "pin": pin }
            }))
            .expect("saves the card"),
        &[pan, cvv, pin],
    );
    let id_card_id = clean(
        saved
            .save(&json!({
                "name": "Texas Driver's License", "kind": "id-card",
                "idCard": {
                    "idType": "drivers-license", "holderName": "Jane Doe", "issuer": "Texas DPS", "state": "TX", "country": "US",
                    "issueDate": "2022-05-01", "expiryDate": "2030-05-01", "dateOfBirth": "1990-04-12"
                },
                "fields": { "number": dl_number, "documentNumber": doc_number }
            }))
            .expect("saves the id"),
        &[dl_number, doc_number],
    );

    let raw = std::fs::read_to_string(rig.dir.path().join("credentials.json")).expect("file");
    for secret in [pan, cvv, pin, dl_number, doc_number] {
        assert!(!raw.contains(secret), "credentials.json must not contain plaintext {secret}");
    }
    let listed = clean(saved.list().expect("lists"), &[pan, cvv, pin, dl_number, doc_number]);
    let entries = listed.list("entries");
    let pay = entries.iter().find(|e| e.text("id") == Some(pay_id.as_str())).expect("card listed");
    let id = entries.iter().find(|e| e.text("id") == Some(id_card_id.as_str())).expect("id listed");
    assert_eq!(pay.text("kind"), Some("payment-card"));
    assert_eq!(pay.at("card").text("brand"), Some("Visa"));
    assert_eq!(pay.at("card").text("last4"), Some("4444"));
    assert_eq!(pay.at("card").text("cardType"), Some("credit"));
    let has = |entry: &Value, field: &str| entry.list("fields").iter().any(|f| f.as_str() == Some(field));
    assert!(has(pay, "number") && has(pay, "cvv") && has(pay, "expiry"));
    assert_eq!(id.text("kind"), Some("id-card"));
    assert_eq!(id.at("idCard").text("idType"), Some("drivers-license"));
    assert_eq!(id.at("idCard").text("last4"), Some("1122"));
    assert!(has(id, "number") && has(id, "documentNumber") && has(id, "expiryDate"));

    // Per-field references resolve accurately on the computer.
    let answer = saved
        .respond_args(&json!(["req-pay", { "action": "accept", "content": {
            "cardNumber": { "$credential": pay_id, "field": "number" },
            "cvv": { "$credential": pay_id, "field": "cvv" },
            "expiry": { "$credential": pay_id, "field": "expiry" },
            "holder": { "$credential": pay_id, "field": "cardholderName" }
        } }]))
        .await
        .expect("resolves the card");
    assert_eq!(answer[1]["content"], json!({ "cardNumber": pan, "cvv": cvv, "expiry": "08/29", "holder": "Jane Doe" }));
    let answer = saved
        .respond_args(&json!(["req-id", { "action": "accept", "content": {
            "dl": { "$credential": id_card_id, "field": "number" },
            "doc": { "$credential": id_card_id, "field": "documentNumber" },
            "state": { "$credential": id_card_id, "field": "state" },
            "exp": { "$credential": id_card_id, "field": "expiryDate" }
        } }]))
        .await
        .expect("resolves the id");
    assert_eq!(answer[1]["content"], json!({ "dl": dl_number, "doc": doc_number, "state": "TX", "exp": "2030-05-01" }));

    // Updating metadata preserves sealed secrets.
    saved.save(&json!({ "id": pay_id, "name": "Personal Visa (Updated)", "kind": "payment-card", "card": { "billingZip": "78702" } })).expect("updates");
    for (field, expected) in [("number", pan), ("cvv", cvv), ("billingZip", "78702")] {
        assert_eq!(store.read_field(&pay_id, &json!(field)).await.expect("reads").expose(), expected);
    }

    // `find_for_site` filters by kind without leaking secrets.
    let cards = clean(store.find_for_site(&json!({ "kind": "payment-card" })).await, &[pan, cvv, pin]);
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].text("id"), Some(pay_id.as_str()));
    let ids = clean(store.find_for_site(&json!({ "kind": "id-card", "query": "Texas" })).await, &[dl_number, doc_number]);
    assert_eq!(ids.len(), 1);
    assert_eq!(ids[0].text("id"), Some(id_card_id.as_str()));
}

#[test]
fn trial_tool_dirs_keeps_only_absolute_folders() {
    assert!(trial_tool_dirs("").is_empty());
    // Written as this system writes a list of folders.
    let [a, b, between] = if cfg!(windows) { [r"C:\a", r"D:\b", ";"] } else { ["/a", "/b", ":"] };
    assert_eq!(trial_tool_dirs(&[a, "relative", b].join(between)), [PathBuf::from(a), PathBuf::from(b)]);
}
