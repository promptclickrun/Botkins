//! `Credentials` against what the JavaScript did with the same steps (`tests/scenario-credentials.mjs`).
//! Each scenario is a list of steps with the answer of each; the password managers' tools are small
//! scripts in a temporary folder, and no real credential is read.

mod common;

use std::{
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use bk_base::{Json, Value, json};
use bk_credentials::{
    credentials::{Credentials, CredentialsOptions},
    keystore::{KeyStore, Sealer},
    proton::install::{Download, Fetch},
    secret::{Key, Secret},
    tools::Failure,
};
use common::{Ids, cases, credential_id, golden};

/// Nothing is ever downloaded in these runs.
struct NoFetch;

impl Fetch for NoFetch {
    fn get<'a>(&'a self, _url: &'a str) -> Pin<Box<dyn Future<Output = std::io::Result<Download>> + Send + 'a>> {
        Box::pin(async { Err(std::io::Error::other("no network in tests")) })
    }
}

fn secret_of(value: &Value) -> Secret {
    Secret::new(value.as_str().unwrap_or_default())
}

async fn step(credentials: &Credentials, step: &Value, dir: &std::path::Path, tools: &std::path::Path, clock: &AtomicI64) -> Result<Value, Failure> {
    let text = |key: &str| step.text(key).unwrap_or_default().to_owned();
    Ok(match step.text("op").unwrap_or_default() {
        "save" => credentials.save(step.at("input"))?.into(),
        "list" => Value::Array(credentials.list()),
        "find" => credentials.find(&text("id"))?,
        "remove" => credentials.remove(&text("id")).map(|()| Value::Null)?,
        "read" => credentials.read(&text("id")).await?.expose().into(),
        "readField" => credentials.read_field(&text("id"), step.at("field")).await?.expose().into(),
        "readTotp" => {
            let totp = credentials.read_totp(&text("id"), step.at("now").as_i64()).await?;
            json!({ "code": totp.code, "period": totp.period, "remainingSeconds": totp.remaining_seconds })
        }
        "check" => credentials.check(&text("id")).await,
        "findForSite" => Value::Array(credentials.find_for_site(step.at("input")).await),
        "workflowChoices" => credentials.workflow_choices(step.at("input")).await,
        "resolve" => {
            let resolved = credentials.resolve(&text("method"), step.at("args")).await?;
            json!({ "args": resolved.args, "secrets": resolved.secrets.iter().map(|secret| secret.expose().to_owned()).collect::<Vec<_>>() })
        }
        "managers" => Value::Array(credentials.managers(step.yes("refresh")).await),
        "unlock" => credentials.unlock(&text("manager"), &secret_of(step.at("secret").at("password"))).await?,
        "lock" => credentials.lock(&text("manager")).await?,
        "vaults" => Value::Array(credentials.vaults(&text("manager")).await?),
        "items" => Value::Array(credentials.items(&text("manager"), step.at("vaultId"), step.at("query")).await?),
        "item" => credentials.item(&text("manager"), step.at("vaultId"), step.at("itemId")).await?,
        "link" => credentials.link(step.at("input")).await?.into(),
        "copyFromManager" => credentials.copy_from_manager(step.at("input")).await?.into(),
        "locked" => credentials.locked().into(),
        "writable" => credentials.writable().map(|()| Value::Null)?,
        "tool" => {
            write_tool(tools, &text("name"), &text("script"));
            Value::Null
        }
        "removeTool" => {
            let _ = std::fs::remove_file(tools.join(text("name")));
            Value::Null
        }
        "clock" => {
            clock.store(step.at("now").as_i64().unwrap_or_default(), Ordering::SeqCst);
            Value::Null
        }
        "file" => {
            std::fs::write(dir.join(text("name")), text("text")).expect("writes");
            Value::Null
        }
        "fileHas" => std::fs::read_to_string(dir.join(text("name"))).expect("reads").contains(&text("text")).into(),
        other => panic!("unknown step {other}"),
    })
}

fn write_tool(tools: &std::path::Path, name: &str, script: &str) {
    let file = tools.join(name);
    std::fs::write(&file, script).expect("writes the tool");
    #[cfg(unix)]
    std::fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o755)).expect("makes it runnable");
}

fn open(dir: &std::path::Path, tools: &std::path::Path, wrap: bool, platform: Option<&str>, clock: &Arc<AtomicI64>) -> Arc<Credentials> {
    let wrap: Option<Arc<dyn KeyStore>> = wrap.then(|| Arc::new(Sealer::new(Key::new([5; 32]))) as Arc<dyn KeyStore>);
    let clock = clock.clone();
    Credentials::new(CredentialsOptions {
        dir: dir.to_path_buf(),
        wrap,
        search_path: Some(vec![tools.to_path_buf()]),
        // The answers were recorded on a Mac, so a case that names no system is one.
        platform: Some(platform.unwrap_or("darwin").to_owned()),
        now: Some(Arc::new(move || clock.load(Ordering::SeqCst))),
        on_change: None,
        on_proton_finished: None,
        fetcher: Arc::new(NoFetch),
        timer: None,
        installer: None,
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenarios_match_the_javascript() {
    let file = golden("credentials");
    for scenario in cases(&file, "scenarios") {
        let name = scenario.text("name").unwrap_or_default();
        // Its stand-ins for the password managers are shell scripts, and a tool that needs a shell isn't run on Windows.
        if cfg!(windows) && scenario.at("tools").as_object().is_some_and(|tools| !tools.is_empty()) {
            continue;
        }
        let root = tempfile::tempdir().expect("a temporary folder");
        let dir: PathBuf = root.path().join("data");
        let tools: PathBuf = root.path().join("tools");
        std::fs::create_dir_all(&tools).expect("tools folder");
        let clock = Arc::new(AtomicI64::new(1_700_000_000_000));
        let wrap = scenario.yes("wrap");
        let platform = scenario.text("platform");
        let mut credentials = open(&dir, &tools, wrap, platform, &clock);
        for (name, script) in scenario.at("tools").as_object().into_iter().flatten() {
            write_tool(&tools, name, script.as_str().unwrap_or_default());
        }
        let mut ids = Ids::new(credential_id);
        let steps = scenario.at("steps").as_array().expect("steps");
        let results = scenario.at("results").as_array().expect("results");
        for (index, (raw, want)) in steps.iter().zip(results).enumerate() {
            let this = ids.real(raw);
            if this.text("op") == Some("reopen") {
                credentials = open(&dir, &tools, wrap, platform, &clock);
                continue;
            }
            let got = match step(&credentials, &this, &dir, &tools, &clock).await {
                Ok(value) => json!({ "value": ids.out(&value) }),
                Err(error) => json!({ "error": ids.out(&Value::from(error.message())) }),
            };
            let want = if want.at("error").is_null() { json!({ "value": want.at("value").clone() }) } else { json!({ "error": want.at("error").clone() }) };
            assert_eq!(got, want, "scenario {name:?}, step {index}: {raw}");
        }
    }
}
