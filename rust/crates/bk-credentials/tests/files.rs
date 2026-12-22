//! Files must open in both directions: what the JavaScript wrote (`tests/golden/files`, made by
//! `tests/generate.mjs` with made-up secrets) opens in Rust, and what Rust writes opens in the
//! JavaScript (`tests/readback.mjs`, run when Node is there; a note is printed when it is not).

mod common;

use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    process::Command,
    sync::{Arc, atomic::AtomicI64},
};

use bk_base::{Json, Value, json};
use bk_credentials::{
    credentials::{Credentials, CredentialsOptions},
    grants::{CredentialGrants, GrantsOptions},
    keystore::{KeyStore, Sealer, key_from},
    proton::install::{Download, Fetch},
    recipients::RecipientGrants,
    secret::Key,
    vault::Vault,
};
use common::golden;

struct NoFetch;

impl Fetch for NoFetch {
    fn get<'a>(&'a self, _url: &'a str) -> Pin<Box<dyn Future<Output = std::io::Result<Download>> + Send + 'a>> {
        Box::pin(async { Err(std::io::Error::other("no network in tests")) })
    }
}

fn copy_all(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).expect("makes the folder");
    for entry in std::fs::read_dir(from).expect("reads the fixture folder") {
        let entry = entry.expect("an entry");
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_all(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).expect("copies");
        }
    }
}

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/files")
}

fn host_key() -> Key {
    Key::new([5; 32])
}

fn sealer() -> Arc<dyn KeyStore> {
    Arc::new(Sealer::new(host_key()))
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(|item| item.as_str().map(str::to_owned)).collect()
}

fn read_vault(vault: &Vault, refs: &[String]) -> Value {
    let secrets: Vec<Value> = refs.iter().map(|reference| vault.get(reference).map_or(Value::Null, |secret| secret.expose().into())).collect();
    let list: Vec<Value> = vault
        .list()
        .into_iter()
        .map(|entry| json!({ "id": entry.at("id"), "label": entry.at("label"), "kind": entry.at("kind"), "owner": entry.at("owner") }))
        .collect();
    json!({ "secrets": secrets, "list": list })
}

fn open_credentials(dir: &Path, wrapped: bool, now: i64) -> Arc<Credentials> {
    Credentials::new(CredentialsOptions {
        dir: dir.to_path_buf(),
        wrap: wrapped.then(sealer),
        search_path: Some(Vec::new()),
        platform: None,
        now: Some(Arc::new(move || now)),
        on_change: None,
        on_proton_finished: None,
        fetcher: Arc::new(NoFetch),
        timer: None,
        installer: None,
    })
}

async fn read_credentials(credentials: &Credentials, ids: &[String], reads: &Value, now: i64) -> Value {
    let mut out = Vec::new();
    for read in reads.as_array().into_iter().flatten() {
        let id = &ids[usize::try_from(read[0].as_u64().unwrap_or_default()).unwrap_or_default()];
        let field = &read[1];
        let answer = match field.as_str() {
            Some("totp") => credentials.read_totp(id, Some(now)).await.map(|totp| totp.code),
            Some(_) => credentials.read_field(id, field).await.map(|secret| secret.expose().to_owned()),
            None => credentials.read(id).await.map(|secret| secret.expose().to_owned()),
        };
        out.push(match answer {
            Ok(value) => json!({ "value": value }),
            Err(error) => json!({ "error": error.message() }),
        });
    }
    json!({ "list": credentials.list(), "reads": out })
}

fn open_grants(dir: &Path, now: i64) -> CredentialGrants {
    let clock = Arc::new(AtomicI64::new(now));
    let now = Arc::new(move || clock.load(std::sync::atomic::Ordering::SeqCst));
    CredentialGrants::new(GrantsOptions { dir: Some(dir.to_path_buf()), now, ..GrantsOptions::default() })
}

fn read_grants(grants: &mut CredentialGrants) -> Value {
    json!({ "grants": grants.list_grants(&json!({})).expect("lists"), "audit": grants.list_audit(&json!({ "limit": 1000 })) })
}

fn open_recipients(dir: &Path, now: i64) -> RecipientGrants {
    RecipientGrants::new(Some(dir), Some(Arc::new(move || now)), None)
}

fn read_recipients(grants: &RecipientGrants) -> Value {
    json!({
        "grants": grants.list(&json!({})).iter().map(|grant| grant.to_value()).collect::<Vec<_>>(),
        "audit": grants.audit(&json!({ "limit": 1000 })).iter().map(|entry| entry.to_value()).collect::<Vec<_>>(),
    })
}

/// Everything Rust opens from a folder laid out as the fixtures are.
async fn read_all(folder: &Path, expect: &Value, reads: &Value, now: i64) -> Value {
    let plain = Vault::new(folder.join("vault-plain"), None).expect("opens");
    let wrapped = Vault::new(folder.join("vault-wrapped"), Some(sealer())).expect("opens");
    let credentials_plain = open_credentials(&folder.join("credentials-plain"), false, now);
    let credentials_wrapped = open_credentials(&folder.join("credentials-wrapped"), true, now);
    let mut grants = open_grants(&folder.join("grants"), now);
    let recipients = open_recipients(&folder.join("recipients"), now);
    let key = key_from(std::fs::read(folder.join("host/host.key")).expect("reads the key").as_slice());
    let opened: Vec<Value> =
        strings(expect.at("hostWrapped")).iter().map(|text| sealer().unwrap(text).map_or(Value::Null, |secret| secret.expose().into())).collect();
    json!({
        "vaultPlain": read_vault(&plain, &strings(expect.at("vaultPlain"))),
        "vaultWrapped": read_vault(&wrapped, &strings(expect.at("vaultWrapped"))),
        "credentialsPlain": read_credentials(&credentials_plain, &strings(expect.at("credentialsPlain")), reads, now).await,
        "credentialsWrapped": read_credentials(&credentials_wrapped, &strings(expect.at("credentialsWrapped")), reads, now).await,
        "grants": read_grants(&mut grants),
        "recipients": read_recipients(&recipients),
        "hostKey": json!({ "key": key.map(|key| key.bytes().iter().map(|byte| format!("{byte:02x}")).collect::<String>()), "opens": opened }),
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_the_javascript_wrote_open_in_rust() {
    let file = golden("files");
    let root = tempfile::tempdir().expect("a temporary folder");
    copy_all(&fixtures(), root.path());
    let expect = file.at("expected");
    let got = read_all(root.path(), expect, file.at("fixture").at("reads"), file.at("fixture").at("now").as_i64().unwrap_or_default()).await;
    let want = file.at("answers");
    for part in ["vaultPlain", "vaultWrapped", "credentialsPlain", "credentialsWrapped", "grants", "recipients", "hostKey"] {
        assert_eq!(got.at(part), want.at(part), "{part}");
    }
}

/// Makes the fixtures' folders with Rust, from the same inputs the JavaScript used.
async fn write_all(folder: &Path, fixture: &Value) -> Value {
    let now = fixture.at("now").as_i64().unwrap_or_default();
    let mut expect = serde_json::Map::new();
    for (name, key, store) in [("vault-plain", "vaultPlain", None), ("vault-wrapped", "vaultWrapped", Some(sealer()))] {
        let mut vault = Vault::new(folder.join(name), store).expect("opens");
        let refs: Vec<String> = fixture
            .at("vault")
            .as_array()
            .into_iter()
            .flatten()
            .map(|entry| vault.put(entry.text("secret").unwrap_or_default(), entry.at("meta"), None).expect("puts"))
            .collect();
        expect.insert(key.into(), refs.into());
    }
    for (name, key, wrapped) in [("credentials-plain", "credentialsPlain", false), ("credentials-wrapped", "credentialsWrapped", true)] {
        let credentials = open_credentials(&folder.join(name), wrapped, now);
        let ids: Vec<String> = fixture.at("saved").as_array().into_iter().flatten().map(|input| credentials.save(input).expect("saves")).collect();
        expect.insert(key.into(), ids.into());
    }
    let mut grants = open_grants(&folder.join("grants"), now);
    let grant = fixture.at("grant");
    let with = |extra: Value| {
        let mut out = grant.clone();
        for (key, value) in extra.as_object().into_iter().flatten() {
            out[key.as_str()] = value.clone();
        }
        out
    };
    grants.set_grant(&with(json!({ "level": "always" }))).expect("sets");
    grants.set_grant(&with(json!({ "operation": "https_form", "level": "deny" }))).expect("sets");
    grants.set_grant(&with(json!({ "destination": "https://t.example.com", "level": "today", "expiresAt": now + 86_400_000 }))).expect("sets");
    grants
        .record_audit(&json!({ "botId": "bot-1", "botName": "Helper", "credentialId": "cred-1", "destination": "api.example.com", "operation": "bearer_get", "outcome": "allowed", "grantLevel": "always", "reason": "used" }), None)
        .expect("records");
    let mut recipients = open_recipients(&folder.join("recipients"), now);
    let recipient = fixture.at("recipient");
    let made = recipients.set(recipient).expect("sets");
    recipients
        .set(&json!({ "botId": "bot-1", "botName": "Helper", "channel": "imessage", "connector": "imessage", "recipient": "+1 555 123 4567", "account": "" }))
        .expect("sets");
    recipients.mark_used(&made.id, &json!({})).expect("marks");
    let mut denied = recipient.clone();
    denied["outcome"] = "denied".into();
    denied["reason"] = "no".into();
    recipients.record_audit(&denied).expect("records");
    std::fs::create_dir_all(folder.join("host")).expect("makes the folder");
    let text = {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.encode(host_key().bytes()) + "\n"
    };
    std::fs::write(folder.join("host/host.key"), text).expect("writes the key");
    let wrapped: Vec<String> = ["", "hello", "ünï 😀", &"x".repeat(300)].iter().map(|text| sealer().wrap(text).expect("wraps")).collect();
    expect.insert("hostWrapped".into(), wrapped.into());
    let expect = Value::Object(expect);
    std::fs::write(folder.join("expect.json"), serde_json::to_string(&expect).expect("serializes")).expect("writes");
    expect
}

fn node() -> Option<PathBuf> {
    let on_path = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).map(|folder| folder.join("node")).collect::<Vec<_>>();
    std::iter::once(PathBuf::from("/opt/homebrew/opt/node@24/bin/node"))
        .chain(on_path)
        .find(|node| Command::new(node).arg("--version").output().is_ok_and(|out| out.status.success()))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_rust_wrote_open_in_the_javascript() {
    let Some(node) = node() else {
        eprintln!("note: Node isn't installed, so the files Rust writes weren't opened with the JavaScript.");
        return;
    };
    let file = golden("files");
    let fixture = file.at("fixture");
    let root = tempfile::tempdir().expect("a temporary folder");
    let expect = write_all(root.path(), fixture).await;
    let now = fixture.at("now").as_i64().unwrap_or_default();
    let ours = read_all(root.path(), &expect, fixture.at("reads"), now).await;
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/readback.mjs");
    let output = Command::new(node).arg(script).arg(root.path()).output().expect("runs node");
    assert!(output.status.success(), "the JavaScript couldn't open the files: {}", String::from_utf8_lossy(&output.stderr));
    let theirs: Value = serde_json::from_slice(&output.stdout).expect("JSON from the JavaScript");
    for part in ["vaultPlain", "vaultWrapped", "credentialsPlain", "credentialsWrapped", "grants", "recipients", "hostKey"] {
        assert_eq!(theirs.at(part), ours.at(part), "{part}");
    }
    // The secrets really are what was put in.
    assert_eq!(ours.at("vaultPlain").at("secrets")[0], "vault-secret-one-made-up");
    assert_eq!(ours.at("credentialsPlain").at("reads")[0].at("value"), "sk-made-up-0001");
}
