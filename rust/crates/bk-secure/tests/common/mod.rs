//! What the golden tests share: reading a golden file (`tests/generate.mjs` wrote it from the
//! JavaScript) and comparing what Rust answers with a case.
#![allow(dead_code)]

use std::path::PathBuf;

use bk_base::{Json, Value};

/// The golden file `name`.
pub fn golden(name: &str) -> Value {
    let file = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    let text =
        std::fs::read_to_string(&file).unwrap_or_else(|error| panic!("{}: {error}. Run `node tests/generate.mjs` in the crate's folder.", file.display()));
    expand(serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", file.display())))
}

/// A long run of one character is written `@long:<count>:<character>` in a golden file.
pub fn expand(value: Value) -> Value {
    match value {
        Value::String(text) => match text.strip_prefix("@long:").and_then(|rest| rest.split_once(':')) {
            Some((count, character)) if count.parse::<usize>().is_ok() => Value::String(character.repeat(count.parse().unwrap_or(0))),
            _ => Value::String(text),
        },
        Value::Array(items) => Value::Array(items.into_iter().map(expand).collect()),
        Value::Object(map) => Value::Object(map.into_iter().map(|(key, item)| (key, expand(item))).collect()),
        other => other,
    }
}

/// The cases of a list in a golden file.
pub fn cases<'a>(file: &'a Value, list: &str) -> &'a [Value] {
    file.at(list).as_array().unwrap_or_else(|| panic!("no list named {list}")).as_slice()
}

/// JSON with every whole number written as an integer, so 5 and 5.0 are the same.
pub fn norm(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9.0e15 => Value::from(float as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(norm).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), norm(item))).collect()),
        other => other.clone(),
    }
}

/// What a case expects: its value, or the words of its refusal.
pub fn expected(case: &Value) -> Result<Value, String> {
    match case.at("error").as_str() {
        Some(error) => Err(error.to_owned()),
        None => Ok(case.at("value").clone()),
    }
}

/// Compares an answer (a value, or the words of a refusal) with a case, field order included.
#[track_caller]
pub fn check(case: &Value, got: Result<Value, String>) {
    let got = got.map(|value| norm(&value));
    let want = expected(case).map(|value| norm(&value));
    let text = |side: &Result<Value, String>| match side {
        Ok(value) => format!("ok {}", serde_json::to_string(value).unwrap_or_default()),
        Err(error) => format!("error {error}"),
    };
    assert_eq!(text(&got), text(&want), "case {}", serde_json::to_string(case).unwrap_or_default());
}

/// A refusal as the words a person reads.
pub fn words<T>(result: bk_base::Result<T>) -> Result<T, String> {
    result.map_err(|error| error.message().to_owned())
}

/// `Some(text)` only for a JSON string, as JavaScript's `typeof x === "string"`.
pub fn text(value: &Value) -> Option<&str> {
    value.as_str()
}

use std::sync::Arc;

use bk_core::{Begin, Headless, Opening, Turn, Workspace};
use tokio_util::sync::CancellationToken;

/// A workspace in a temporary folder.
pub fn workspace(dir: &Path) -> Arc<Workspace> {
    let opening = Opening { dir: dir.into(), version: "1.2.3".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    Workspace::open(opening).expect("a workspace")
}

/// A turn of a bot in a chat, not in the workspace's state.
pub fn turn(ws: &Arc<Workspace>, chat: &str, bot: &str) -> Arc<Turn> {
    Turn::new(ws, Begin { chat_id: chat.into(), run_id: "r1".into(), bot_id: bot.into(), ..Begin::default() })
}

use std::path::Path;

use std::sync::Mutex as StdMutex;

use bk_core::Registry;
use bk_credentials::grants::{CredentialGrants, GrantsOptions};
use bk_credentials::recipients::RecipientGrants;
use bk_credentials::vault::Vault;
use bk_secure::scrub::Scrubbing;
use bk_secure::tools::Seams;
use bk_secure::{Options, Secure, install};

/// A workspace with the secure inputs installed, in a temporary folder.
pub struct Installed {
    pub ws: Arc<Workspace>,
    pub secure: Arc<Secure>,
    pub registry: Registry,
    pub vault: Arc<parking_lot::Mutex<Vault>>,
    pub dir: tempfile::TempDir,
}

/// Opens a workspace whose store hides what the secure inputs hide, with one chat of the bot `pip`.
pub fn installed() -> Installed {
    let dir = tempfile::tempdir().expect("a folder");
    let vault = Arc::new(parking_lot::Mutex::new(Vault::new(dir.path().join("vault"), None).expect("a vault")));
    let scrubbing = Scrubbing::new(vault.clone(), Box::new(Vec::new));
    let opening = Opening {
        dir: dir.path().join("data"),
        version: "1.2.3".into(),
        host: Arc::new(Headless::default()),
        scrub: Some(scrubbing.store_scrub()),
        closing: CancellationToken::new(),
    };
    std::fs::create_dir_all(&opening.dir).expect("a folder");
    let ws = Workspace::open(opening).expect("a workspace");
    ws.write().add_chat(bk_state::Chat { id: "chat".into(), bot_id: "pip".into(), ..bk_state::Chat::default() });
    let grants = Arc::new(StdMutex::new(CredentialGrants::new(GrantsOptions { dir: Some(dir.path().join("grants")), ..GrantsOptions::default() })));
    let recipients = Arc::new(StdMutex::new(RecipientGrants::new(Some(&dir.path().join("recipients")), None, None)));
    let mut registry = Registry::default();
    let secure = install(
        &ws,
        &mut registry,
        Options {
            vault: vault.clone(),
            credentials: Arc::new(|| None),
            grants,
            recipient_grants: recipients,
            scrubbing,
            seams: Seams::default(),
            accounts: None,
            settings: Box::new(|| bk_base::json!({})),
            allow_local_http: true,
            trusted_exec_dirs: None,
            page_unavailable: None,
            otp_issuers: None,
            inputs: None,
        },
    );
    Installed { ws, secure, registry, vault, dir }
}
