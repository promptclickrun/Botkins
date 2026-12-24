//! The importer on a real workspace, step by step as the JavaScript one went: what each call answered, what the model was asked, which
//! tools were called and what lay in the memory folders after (`tests/golden/scenes.json`).

mod common;

use std::{
    collections::VecDeque,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use base64::Engine as _;
use bk_base::{Error, Json, Map, Value, json::json};
use bk_core::{Ask, BoxFuture, Engine, Headless, Opening, Registry, Reply, Workspace};
use bk_memory::{
    Remembers,
    memory::{Memory, TieredOptions},
};
use bk_memory_import::{Importer, Options, Scan, Sources, connectors::ConnectorTool};
use bk_state::Bot;
use common::zip_limits;
use parking_lot::Mutex;
use regex::Regex;
use std::sync::LazyLock;
use tokio_util::sync::CancellationToken;

const ERASE_KEY: &str = "abababababababababababababababababababababababababababababababab";

/// The model of a scene: it answers what the script says, one answer to a question, and writes down what it was asked.
#[derive(Default)]
struct Script {
    queue: Mutex<VecDeque<Value>>,
    asked: Mutex<Vec<Value>>,
}

impl Engine for Script {
    fn ask(&self, _ws: &Arc<Workspace>, ask: Ask) -> BoxFuture<bk_base::Result<Reply>> {
        let tools: Vec<Value> = ask.tools.iter().map(|tool| Value::from(tool.name.clone())).collect();
        self.asked.lock().push(json!({"prompt": ask.prompt, "instructions": ask.instructions, "tools": tools}));
        let next = self.queue.lock().pop_front();
        Box::pin(async move {
            match next {
                None => Err(Error::new("no scripted answer")),
                Some(next) if next.is_object() && next.truthy("throw") => Err(Error::new(next.text("throw").unwrap_or_default())),
                Some(next) => Ok(Reply { text: next.as_str().unwrap_or_default().to_owned(), usage: Vec::new() }),
            }
        })
    }
}

/// The tools of a scene's mail and calendar, with what they were called with.
struct Tools {
    spec: Value,
    servers: Mutex<Option<Vec<Value>>>,
    calls: Arc<Mutex<Vec<Value>>>,
}

impl Tools {
    fn tool(&self, entry: &Value) -> ConnectorTool {
        let (name, answer, throws) = (entry.text("name").unwrap_or_default().to_owned(), entry.at("answer").clone(), entry.text("throws").map(str::to_owned));
        let calls = self.calls.clone();
        let recorded = name.clone();
        ConnectorTool {
            name,
            server_name: entry.text("serverName").unwrap_or_default().to_owned(),
            family: entry.text("family").map(str::to_owned),
            parameters: entry.at("parameters").clone(),
            call: Arc::new(move |args| {
                calls.lock().push(json!({"name": recorded, "args": args}));
                let (answer, throws) = (answer.clone(), throws.clone());
                Box::pin(async move { throws.map_or(Ok(answer), |message| Err(Error::new(message))) })
            }),
        }
    }
}

impl Sources for Tools {
    fn mac_tools(&self, _bot_id: &str, _scan: &Scan) -> Vec<ConnectorTool> {
        self.spec.list("macTools").iter().map(|entry| self.tool(entry)).collect()
    }

    fn servers(&self) -> Option<Vec<Value>> {
        self.servers.lock().clone()
    }

    fn mcp_tools(
        &self,
        _bot_id: &str,
        _scan: &Scan,
        allow_server: Arc<dyn Fn(&Value) -> bool + Send + Sync>,
    ) -> BoxFuture<bk_base::Result<Vec<ConnectorTool>>> {
        let allowed: Vec<String> =
            self.servers.lock().iter().flatten().filter(|server| allow_server(server)).filter_map(|server| server.text("id").map(str::to_owned)).collect();
        let tools = self
            .spec
            .list("mcpTools")
            .iter()
            .filter(|entry| entry.text("server").is_some_and(|id| allowed.iter().any(|known| known == id)))
            .map(|entry| self.tool(entry))
            .collect();
        Box::pin(async move { Ok(tools) })
    }

    fn policy(&self, _bot_id: &str, _scan: &Scan, tool: &ConnectorTool) -> String {
        self.spec.at("policy").text(&tool.name).unwrap_or("always").to_owned()
    }
}

struct Rig {
    dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    importer: Arc<Importer>,
    memory: Arc<Remembers>,
    model: Arc<Script>,
    tools: Arc<Tools>,
    clock: Arc<AtomicI64>,
    fixtures: Map,
}

fn rig(scene: &Value, fixtures: &Map) -> Rig {
    let spec = scene.at("rig");
    let dir = tempfile::tempdir().expect("a folder");
    for (rel, text) in spec.at("files").as_object().into_iter().flatten() {
        let path = dir.path().join(rel);
        std::fs::create_dir_all(path.parent().expect("a parent")).expect("a folder");
        std::fs::write(path, text.as_str().unwrap_or_default()).expect("a file");
    }
    let owner = dir.path().join("memory").join("@owner");
    std::fs::create_dir_all(&owner).expect("a folder");
    std::fs::write(owner.join(".erase-key"), format!("{ERASE_KEY}\n")).expect("a key");

    let ws = Workspace::open(Opening {
        dir: dir.path().to_path_buf(),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let model = Arc::new(Script::default());
    ws.put_engine(model.clone());
    {
        let mut state = ws.write();
        for (id, name) in [("pip", "Pip"), ("gordie", "Gordie")] {
            state.bots_mut().push(Bot { id: id.into(), name: name.into(), ..Bot::default() });
        }
        // A new workspace of the JavaScript host starts with the automatic model; a Rust one has no settings of its own yet.
        bk_base::JsonMut::put(state.settings_mut(), "model", json!({"model": "auto"}));
        for (key, value) in spec.at("settings").as_object().into_iter().flatten() {
            bk_base::JsonMut::put(state.settings_mut(), key, value.clone());
        }
    }
    let mut registry = Registry::default();
    let memory = bk_memory::install(&ws, &mut registry);

    let clock = Arc::new(AtomicI64::new(1_700_000_000_000));
    let listed = spec.at("servers").is_array() || spec.at("mcpTools").is_array();
    let tools =
        Arc::new(Tools { spec: spec.clone(), servers: Mutex::new(listed.then(|| spec.list("servers").to_vec())), calls: Arc::new(Mutex::new(Vec::new())) });
    let tick = clock.clone();
    let importer = Importer::new(
        &ws,
        memory.clone(),
        common::upkeep(&ws),
        Options { now: Some(Arc::new(move || tick.load(Ordering::SeqCst))), zip: zip_limits(spec.at("zip")), sources: tools.clone(), ..Options::default() },
    );
    Rig { dir, ws, importer, memory, model, tools, clock, fixtures: fixtures.clone() }
}

fn walk(root: &Path, folder: &Path, out: &mut Map) {
    let Ok(read) = std::fs::read_dir(folder) else { return };
    let mut names: Vec<_> = read.filter_map(Result::ok).map(|entry| entry.file_name()).collect();
    names.sort();
    for name in names {
        let path = folder.join(&name);
        let text = name.to_string_lossy();
        if path.is_dir() {
            walk(root, &path, out);
        } else if text.ends_with(".md") || text.ends_with(".jsonl") || text.ends_with(".json") {
            // The answers name a file with `/`, as they were recorded.
            let rel = path.strip_prefix(root).expect("inside").to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/");
            out.insert(rel, Value::from(String::from_utf8_lossy(&std::fs::read(&path).expect("a file")).into_owned()));
        }
    }
}

/// The files of memory and of the staged archives, as text by their paths.
fn tree(dir: &Path) -> Value {
    let mut out = Map::new();
    for root in ["memory", "memory-imports"] {
        walk(&dir.join(root), &dir.join(root), &mut out);
    }
    Value::Object(out)
}

/// What an earlier step answered, by `$rN.path.to.it`.
fn pick(got: &[Value], reference: &str) -> Value {
    let Some((step, path)) = reference.strip_prefix("$r").and_then(|rest| rest.split_once('.')) else { return Value::Null };
    let mut found = got.get(step.parse::<usize>().unwrap_or(usize::MAX)).map_or(&Value::Null, |step| step.at("r"));
    for key in path.split('.') {
        found = match key.parse::<usize>() {
            Ok(at) if found.is_array() => found.as_array().and_then(|list| list.get(at)).unwrap_or(&Value::Null),
            _ => found.at(key),
        };
    }
    found.clone()
}

/// An argument as the call gets it: a reference to an earlier answer, a run of one character written short, or what it says.
fn resolve(got: &[Value], value: &Value) -> Value {
    match value {
        Value::String(text) if text.starts_with("$r") => pick(got, text),
        Value::Array(items) => Value::Array(items.iter().map(|item| resolve(got, item)).collect()),
        Value::Object(map) if map.len() == 1 && map.contains_key("$rep") => {
            let rep = value.list("$rep");
            Value::from(rep.first().and_then(Value::as_str).unwrap_or_default().repeat(rep.get(1).and_then(Value::as_u64).unwrap_or_default() as usize))
        }
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), resolve(got, item))).collect()),
        other => other.clone(),
    }
}

static CLOCK_IN_TEXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(?:17[89]\d|1[89]\d\d|[2-9]\d\d\d)\d{9}\b").expect("a pattern"));

static ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:[a-z]{2,5}_[0-9A-HJKMNP-TV-Z]{26}|imp_[0-9a-f]{20}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b").expect("a pattern")
});

/// The same value with each id by the order it appears in: ids are made at random, and the order they come in is what must agree.
fn normalise(value: &mut Value, seen: &mut Vec<String>) {
    match value {
        Value::String(text) => {
            *text = ID
                .replace_all(text, |found: &regex::Captures| {
                    let id = found[0].to_owned();
                    let at = seen.iter().position(|known| *known == id).unwrap_or_else(|| {
                        seen.push(id);
                        seen.len() - 1
                    });
                    format!("<id{}>", at + 1)
                })
                .into_owned();
            // The clock of the computer, written into a file by the migration of a bot's old memory.
            *text = CLOCK_IN_TEXT.replace_all(text, "<now>").into_owned();
        }
        Value::Number(number) => {
            if number.as_f64().is_some_and(|n| (1.78e12..1e13).contains(&n)) {
                *value = Value::from("<now>");
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|item| normalise(item, seen)),
        Value::Object(map) => map.values_mut().for_each(|item| normalise(item, seen)),
        _ => {}
    }
}

fn bot(args: &[Value]) -> Option<&str> {
    args.first().and_then(Value::as_str)
}

fn fail(error: Error) -> String {
    error.message().to_owned()
}

async fn step(rig: &Rig, op: &str, args: &[Value]) -> Result<Value, String> {
    let importer = &rig.importer;
    match op {
        "answers" => {
            rig.model.queue.lock().extend(args[0].as_array().cloned().unwrap_or_default());
            Ok(Value::Null)
        }
        "prompts" => Ok(Value::Array(std::mem::take(&mut *rig.model.asked.lock()))),
        "calls" => Ok(Value::Array(std::mem::take(&mut *rig.tools.calls.lock()))),
        "clock" => {
            rig.clock.store(args[0].as_i64().unwrap_or_default(), Ordering::SeqCst);
            Ok(Value::Null)
        }
        "tree" => Ok(tree(rig.dir.path())),
        "exists" => Ok(Value::Bool(rig.dir.path().join(args[0].as_str().unwrap_or_default()).exists())),
        "seed" => {
            let mut entry = args[1].clone();
            bk_base::JsonMut::put(&mut entry, "by", Value::from("import"));
            bk_base::JsonMut::put(&mut entry, "source", json!({"type": "import", "importId": "imp_seed1234", "provider": "summary", "reviewed": true}));
            let options = TieredOptions { now: Some(rig.clock.load(Ordering::SeqCst)), ..TieredOptions::default() };
            let saved = rig
                .with_memory(|ws, memory| memory.reading(ws, |live, fx| Memory::new(live, fx).save_tiered(bot(args).unwrap_or_default(), &entry, &options)))?;
            Ok(saved.get("id").cloned().unwrap_or(Value::Null))
        }
        "erase" => {
            let now = Some(rig.clock.load(Ordering::SeqCst));
            let erased = rig.with_memory(|ws, memory| memory.reading(ws, |live, fx| Memory::new(live, fx).erase(&args[0], now)))?;
            Ok(json!({"removedFromMemory": erased.removed_from_memory, "affectedBots": erased.affected_bots}))
        }
        "setServer" => {
            let mut servers = rig.tools.servers.lock();
            if let Some(server) = servers.iter_mut().flatten().find(|server| server.text("id") == args[0].as_str()) {
                for (key, value) in args[1].as_object().into_iter().flatten() {
                    bk_base::JsonMut::put(server, key, value.clone());
                }
            }
            Ok(Value::Null)
        }
        "chunk" => importer.upload_chunk(bot(args), &args[1]).map_err(fail),
        "upload" => {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(rig.fixtures.get(args[2].as_str().unwrap_or_default()).and_then(Value::as_str).unwrap_or_default())
                .expect("base 64");
            let pieces = args[3].at("pieces").as_u64().unwrap_or(1).max(1) as usize;
            let size = bytes.len().div_ceil(pieces);
            let mut done = Vec::new();
            for at in 0..pieces {
                let part = &bytes[(at * size).min(bytes.len())..((at + 1) * size).min(bytes.len())];
                let chunk = json!({
                    "uploadId": args[1],
                    "name": args[3].at("name"),
                    "offset": at * size,
                    "data": base64::engine::general_purpose::STANDARD.encode(part),
                    "last": at == pieces - 1,
                });
                done.push(importer.upload_chunk(bot(args), &chunk).map_err(fail)?);
            }
            Ok(Value::Array(done))
        }
        "parse" => importer.parse(bot(args), &args[1], false).await.map_err(fail),
        "settle" => {
            for _ in 0..200 {
                let state = importer.status(bot(args), &args[1]).map_err(fail)?;
                if state.text("status") != Some("running") {
                    return Ok(state);
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Ok(json!({"status": "still running"}))
        }
        "status" => importer.status(bot(args), &args[1]).map_err(fail),
        "confirm" => importer.confirm(bot(args), &args[1], &args[2]).map_err(fail),
        "cancel" => importer.cancel(bot(args), &args[1]).map_err(fail),
        "connectors" => importer.connectors_status(bot(args)).await.map_err(fail),
        other => Err(format!("no such step: {other}")),
    }
}

impl Rig {
    /// Does something with the workspace and the memory the host gives it.
    fn with_memory<R>(&self, work: impl FnOnce(&Workspace, &Remembers) -> Result<R, String>) -> Result<R, String> {
        work(&self.ws, &self.memory)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_importer_answers_a_script_of_calls_as_the_javascript_one_did() {
    let path = format!("{}/tests/golden/scenes.json", env!("CARGO_MANIFEST_DIR"));
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(&path).expect("a golden file")).expect("JSON");
    let fixtures = golden.at("fixtures").as_object().cloned().unwrap_or_default();
    let (mut bad, mut steps) = (Vec::new(), 0);
    for scene in golden.list("scenes") {
        let rig = rig(scene, &fixtures);
        let mut got: Vec<Value> = Vec::new();
        for want in scene.list("out") {
            let op = want.text("op").unwrap_or_default();
            let args: Vec<Value> = want.list("a").iter().map(|arg| resolve(&got, arg)).collect();
            let mut record = Map::new();
            record.insert("op".into(), op.into());
            match step(&rig, op, &args).await {
                Ok(value) => record.insert("r".into(), value),
                Err(error) => record.insert("err".into(), error.into()),
            };
            got.push(Value::Object(record));
        }
        let (mut want, mut have) = (scene.list("out").to_vec(), got);
        let (mut seen_want, mut seen_have) = (Vec::new(), Vec::new());
        for (want, have) in want.iter_mut().zip(have.iter_mut()) {
            // Arguments are only what the script gave; what is compared is what came back.
            if let Some(map) = want.as_object_mut() {
                map.remove("a");
            }
            normalise(want, &mut seen_want);
            normalise(have, &mut seen_have);
            steps += 1;
            if want.text("err") != have.text("err") || (want.get("err").is_none() && want.at("r") != have.at("r")) {
                bad.push(format!(
                    "{} — {}\n  want {}\n  have {}",
                    scene.text("name").unwrap_or_default(),
                    want.text("op").unwrap_or_default(),
                    brief(want),
                    brief(have)
                ));
            }
        }
        rig.importer.close().await;
    }
    assert!(bad.is_empty(), "{} of {steps} steps differ:\n{}", bad.len(), bad.join("\n"));
}

fn brief(step: &Value) -> String {
    let mut shown = step.clone();
    if let Some(map) = shown.as_object_mut() {
        map.remove("a");
    }
    let text = shown.to_string();
    if text.len() > 1500 { format!("{}…", text.chars().take(1500).collect::<String>()) } else { text }
}
