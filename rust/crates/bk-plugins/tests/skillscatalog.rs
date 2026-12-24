//! `skills-catalog.mjs` against what Node answers: a marketplace's skill listing previewed with pinned files, and installed, over a
//! network that answers from a table.
#![cfg(unix)]

mod common;

use std::collections::{HashMap, HashSet};
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, js, json};
use bk_plugins::skill_import::SkillFolders;
use bk_plugins::skills_catalog::{Answer, SkillIntegrations, SkillsCatalog, SkillsFetch, blob_id};
use common::{expand_deep, golden, same, shrink};
use tokio::time::Instant;

/// The same place as the generator made, since the catalog folder's place is part of what is read of it.
const ROOT: &str = "/tmp/bk-plugins-golden-skillscat";

#[derive(Default)]
struct Network {
    entries: Mutex<HashMap<String, Value>>,
    calls: Mutex<Vec<String>>,
}

#[async_trait]
impl SkillsFetch for Network {
    async fn get(&self, url: &str, accept: &str, _max: usize, _deadline: Instant) -> Result<Answer> {
        self.calls.lock().unwrap().push(format!("{url} [{}]", if accept == "application/json" { "json" } else { "raw" }));
        let entry = self.entries.lock().unwrap().get(url).cloned();
        let Some(entry) = entry else { return Ok(Answer { status: 404, body: Vec::new() }) };
        if let Some(status) = entry.whole("status") {
            return Ok(Answer { status: status as u16, body: Vec::new() });
        }
        let body = match (entry.get("text"), entry.get("body")) {
            (Some(text), _) => expand_deep(text).as_str().unwrap().to_owned(),
            (None, Some(Value::String(text))) => text.clone(),
            (None, Some(other)) => js::stringify(other),
            (None, None) => String::new(),
        };
        Ok(Answer { status: 200, body: body.into_bytes() })
    }
}

#[derive(Default)]
struct Computer {
    bots: Vec<String>,
    skills: Vec<String>,
    check_fails: Option<String>,
    listings: HashMap<String, Value>,
    events: Vec<String>,
}

struct Fake(Mutex<Computer>);

impl Fake {
    fn state(&self) -> std::sync::MutexGuard<'_, Computer> {
        self.0.lock().unwrap()
    }
    fn log(&self, line: String) {
        self.state().events.push(line);
    }
}

fn list_files(files: &[(String, Vec<u8>)]) -> String {
    files.iter().map(|(path, bytes)| format!("{path}:{}", &blob_id(bytes)[..8])).collect::<Vec<_>>().join(",")
}

fn tree_of(dir: &Path, prefix: &str, out: &mut Vec<String>) {
    let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    for name in names {
        let full = dir.join(&name);
        let info = std::fs::metadata(&full).unwrap();
        if info.is_dir() {
            tree_of(&full, &format!("{prefix}{name}/"), out);
        } else {
            out.push(format!(
                "{prefix}{name}:{}:{}",
                &blob_id(&std::fs::read(&full).unwrap())[..8],
                if info.permissions().mode() & 0o111 != 0 { "x" } else { "-" }
            ));
        }
    }
}

fn last_two(folder: &Path) -> String {
    format!("{}/{}", folder.parent().and_then(Path::file_name).unwrap().to_string_lossy(), folder.file_name().unwrap().to_string_lossy())
}

impl SkillFolders for Fake {
    fn import_skill_folders(
        &self,
        folders: &[PathBuf],
        replace: &[String],
        enable: bool,
        standalone: &HashSet<PathBuf>,
        bots: Option<&Value>,
    ) -> Result<Value> {
        let shown: Vec<String> = folders
            .iter()
            .map(|folder| {
                let mut files = Vec::new();
                tree_of(folder, "", &mut files);
                format!("{}[{}]", last_two(folder), files.join(","))
            })
            .collect();
        let mut alone: Vec<String> = standalone.iter().map(|folder| last_two(folder)).collect();
        alone.sort();
        self.log(format!(
            "import {} replace={} enable={enable} standalone={} bots={}",
            shown.join(" "),
            js::stringify(&json!(replace)),
            alone.join(","),
            js::stringify(bots.unwrap_or(&Value::Null))
        ));
        Ok(json!({ "added": folders.iter().map(|folder| folder.file_name().unwrap().to_string_lossy().into_owned()).collect::<Vec<_>>(), "conflicts": [] }))
    }
}

impl SkillIntegrations for Fake {
    fn state(&self) -> Value {
        json!({ "bots": self.state().bots.iter().map(|id| json!({ "id": id })).collect::<Vec<_>>() })
    }
    fn listing_of(&self, name: &str) -> Option<Value> {
        self.state().listings.get(name).cloned()
    }
    fn remember_listing(&self, name: &str, meta: &Value) {
        self.state().listings.insert(name.to_owned(), meta.clone());
    }
    fn skill_names(&self) -> Vec<String> {
        self.state().skills.clone()
    }
    fn check_bot_catalog_skill(&self, bot_id: &str, files: &[(String, Vec<u8>)], meta: &Value) -> Result<()> {
        self.log(format!("check {bot_id} {} {}", list_files(files), js::stringify(meta)));
        match self.state().check_fails.clone() {
            Some(reason) => Err(Error::new(reason)),
            None => Ok(()),
        }
    }
    fn install_bot_catalog_skill(&self, bot_id: &str, files: &[(String, Vec<u8>)], executable: &HashSet<String>, meta: &Value) -> Result<()> {
        let mut names: Vec<&str> = executable.iter().map(String::as_str).collect();
        names.sort();
        self.log(format!("installBot {bot_id} {} exec={} {}", list_files(files), names.join(","), js::stringify(meta)));
        Ok(())
    }
    fn changed(&self) {
        self.log("changed".into());
    }
}

fn placed(value: &Value) -> Value {
    let mut text = js::stringify(value);
    for root in [format!("/private{ROOT}"), ROOT.to_owned()] {
        text = text.replace(&root, "<root>");
    }
    serde_json::from_str(&text).unwrap()
}

/// Every token is told by the order it first comes in an answer.
fn with_tokens(value: &Value, tokens: &mut Vec<String>) -> Value {
    let uuid = regex::Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap();
    let text = js::stringify(value);
    let replaced = uuid.replace_all(&text, |found: &regex::Captures| {
        let token = found[0].to_owned();
        let at = tokens.iter().position(|known| *known == token).unwrap_or_else(|| {
            tokens.push(token);
            tokens.len() - 1
        });
        format!("#tok{at}")
    });
    serde_json::from_str(&replaced).unwrap()
}

fn expand_args(value: &Value, tokens: &[String]) -> Value {
    match value {
        Value::String(text) if text == "@@token" => Value::from(tokens.last().cloned().unwrap_or_default()),
        Value::String(_) => expand_deep(value),
        Value::Array(list) => Value::Array(list.iter().map(|item| expand_args(item, tokens)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), expand_args(item, tokens))).collect()),
        other => other.clone(),
    }
}

fn lay(files: &Value, exec: &[&str]) {
    for (name, content) in files.as_object().unwrap() {
        let path = Path::new(ROOT).join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, expand_deep(content).as_str().unwrap()).unwrap();
        if exec.contains(&name.as_str()) {
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_skills_catalog_answers_as_node_does() {
    let golden = golden("skillscatalog");
    assert_eq!(golden.text("root"), Some(ROOT));
    let _ = std::fs::remove_dir_all(ROOT);
    std::fs::create_dir_all(ROOT).unwrap();
    let exec: Vec<&str> = golden.list("exec").iter().filter_map(Value::as_str).collect();
    lay(golden.at("files"), &exec);
    for (name, target) in golden.at("links").as_object().unwrap() {
        std::os::unix::fs::symlink(target.as_str().unwrap(), Path::new(ROOT).join(name)).unwrap();
    }
    let network = Arc::new(Network::default());
    let computer = Arc::new(Fake(Mutex::new(Computer { bots: vec!["b1".into(), "b2".into()], skills: vec!["existing-skill".into()], ..Computer::default() })));
    let clock = Arc::new(AtomicI64::new(9_000_000));
    let catalog = {
        let clock = clock.clone();
        SkillsCatalog::with_clock(computer.clone(), network.clone(), Arc::new(move || clock.load(Ordering::SeqCst)))
    };
    let mut tokens: Vec<String> = Vec::new();
    for (index, op) in golden.list("ops").iter().enumerate() {
        network.calls.lock().unwrap().clear();
        computer.state().events.clear();
        let mut record = op.clone();
        match op.text("op").unwrap() {
            "clock" => clock.store(op.whole("at").unwrap(), Ordering::SeqCst),
            "state" => {
                let mut state = computer.state();
                if let Some(bots) = op.get("bots") {
                    state.bots = bots.as_array().unwrap().iter().map(|id| id.as_str().unwrap().to_owned()).collect();
                }
                if let Some(skills) = op.get("skills") {
                    state.skills = skills.as_array().unwrap().iter().map(|name| name.as_str().unwrap().to_owned()).collect();
                }
                if op.has("checkFails") {
                    state.check_fails = op.text("checkFails").map(str::to_owned);
                }
                for (name, meta) in op.at("listings").as_object().into_iter().flatten() {
                    state.listings.insert(name.clone(), meta.clone());
                }
            }
            "file" => lay(op.at("files"), &exec),
            "net" => {
                for (url, entry) in op.at("set").as_object().unwrap() {
                    network.entries.lock().unwrap().insert(url.clone(), entry.clone());
                }
            }
            "call" => {
                let args: Vec<Value> = op.list("args").iter().map(|arg| expand_args(arg, &tokens)).collect();
                let arg = |at: usize| args.get(at).cloned().unwrap_or(Value::Null);
                let result: Result<Value> = match op.text("method").unwrap() {
                    "listingPreview" => catalog.listing_preview(&arg(0)).await,
                    "prepare" => catalog
                        .prepare(arg(0).as_str().unwrap(), args.get(1), &arg(2))
                        .await
                        .map(|plan| json!({ "name": plan.name, "conflicts": plan.conflicts })),
                    "install" => catalog.install(arg(0).as_str().unwrap(), args.get(1), &arg(2)).await,
                    other => panic!("no method {other}"),
                };
                let out = match result {
                    Ok(value) => json!({ "ok": shrink(value) }),
                    Err(error) => json!({ "error": error.message() }),
                };
                record["out"] = with_tokens(&placed(&out), &mut tokens);
            }
            other => panic!("no op {other}"),
        }
        record["calls"] = json!(network.calls.lock().unwrap().clone());
        record["events"] = placed(&json!(computer.state().events.clone()));
        same(&format!("op {index} {} {}", op.text("op").unwrap(), op.text("method").unwrap_or_default()), &record, op);
    }
}
