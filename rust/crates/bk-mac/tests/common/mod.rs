//! What the tests share: reading a golden file (`tests/generate.mjs` wrote it from the
//! JavaScript) and comparing what Rust answers with a case.
#![allow(dead_code)]

use std::path::PathBuf;

use bk_base::{Json, Value};

/// The golden file `name`.
pub fn golden(name: &str) -> Value {
    let file = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    let text =
        std::fs::read_to_string(&file).unwrap_or_else(|error| panic!("{}: {error}. Run `node tests/generate.mjs` in the crate's folder.", file.display()));
    let mut whole: Value = serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", file.display()));
    // What repeats is kept once in "@refs", and each place says "@ref:<n>".
    let refs: Vec<Value> = whole
        .as_object_mut()
        .and_then(|map| map.remove("@refs"))
        .and_then(|refs| if let Value::Array(list) = refs { Some(list) } else { None })
        .unwrap_or_default();
    expand(unref(whole, &refs))
}

fn unref(value: Value, refs: &[Value]) -> Value {
    match value {
        Value::String(text) => match text.strip_prefix("@ref:").and_then(|n| n.parse::<usize>().ok()).and_then(|n| refs.get(n)) {
            Some(found) => found.clone(),
            None => Value::String(text),
        },
        Value::Array(items) => Value::Array(items.into_iter().map(|item| unref(item, refs)).collect()),
        Value::Object(map) => Value::Object(map.into_iter().map(|(key, item)| (key, unref(item, refs))).collect()),
        other => other,
    }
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

use std::path::Path;
use std::sync::Arc;

use bk_core::{Begin, Headless, Opening, Turn, Workspace};
use tokio_util::sync::CancellationToken;

/// A workspace in a temporary folder, on a host with no window.
pub fn workspace(dir: &Path) -> Arc<Workspace> {
    workspace_on(dir, Arc::new(Headless::default()))
}

/// A workspace in a temporary folder, on this host.
pub fn workspace_on(dir: &Path, host: Arc<dyn bk_core::Host>) -> Arc<Workspace> {
    let opening = Opening { dir: dir.into(), version: "1.2.3".into(), host, scrub: None, closing: CancellationToken::new() };
    Workspace::open(opening).expect("a workspace")
}

/// A host that only remembers which pages it was asked to open.
#[derive(Default)]
pub struct RecHost {
    pub opened: Arc<parking_lot::Mutex<Vec<String>>>,
}

impl bk_core::Host for RecHost {
    fn open_external(&self, url: &str) -> BoxFuture<bk_base::Result<()>> {
        self.opened.lock().push(url.to_owned());
        Box::pin(async { Ok(()) })
    }
}

/// A turn of a bot in a chat.
pub fn turn(ws: &Arc<Workspace>, chat: &str, bot: &str) -> Arc<Turn> {
    Turn::new(ws, Begin { chat_id: chat.into(), run_id: "r1".into(), bot_id: bot.into(), ..Begin::default() })
}

use std::{collections::VecDeque, time::Duration};

use bk_base::{JsonMut, js, json};
use bk_core::BoxFuture;
use bk_mac::{
    imsg::{self, StatusCache},
    launch::{Launcher, Run},
    mac::{self, Detect, MacTools},
    scripts,
};

/// A stand-in for every program a tool starts: it records what it was asked and answers from a list.
#[derive(Default)]
pub struct Rec {
    pub calls: parking_lot::Mutex<Vec<(String, Vec<String>, Duration)>>,
    runs: parking_lot::Mutex<VecDeque<Run>>,
}

impl Rec {
    pub fn with(runs: &[Value]) -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self { calls: Default::default(), runs: parking_lot::Mutex::new(runs.iter().map(run_of).collect()) })
    }

    /// What was asked, as the JavaScript's stand-in wrote it.
    pub fn asked(&self) -> Vec<Value> {
        self.calls.lock().iter().map(|(file, args, timeout)| call_value(file, args, *timeout)).collect()
    }
}

impl Launcher for Rec {
    fn launch(&self, file: &str, args: &[String], timeout: Duration) -> BoxFuture<Run> {
        self.calls.lock().push((file.to_owned(), args.to_vec(), timeout));
        let run = self.runs.lock().pop_front().unwrap_or_default();
        Box::pin(async move { run })
    }
}

/// A run a case lists.
pub fn run_of(spec: &Value) -> Run {
    let stdout = match spec.get("stdoutJson") {
        Some(value) => js::stringify(value),
        None => spec.text("stdout").unwrap_or("").to_owned(),
    };
    Run {
        code: spec.at("code").as_i64().unwrap_or(0),
        stdout,
        stderr: spec.text("stderr").unwrap_or("").to_owned(),
        missing: spec.yes("missing"),
        timed_out: spec.yes("timedOut"),
        too_big: spec.yes("tooBig"),
    }
}

/// The name of an AppleScript text, by the export it equals.
pub fn script_name(text: &str) -> &'static str {
    [
        ("MAIL_MAILBOXES", scripts::MAIL_MAILBOXES),
        ("MAIL_SEARCH", scripts::MAIL_SEARCH),
        ("MAIL_READ", scripts::MAIL_READ),
        ("MAIL_MARK", scripts::MAIL_MARK),
        ("MAIL_SEND", scripts::MAIL_SEND),
        ("AUTOMATION_PROBE", scripts::AUTOMATION_PROBE),
    ]
    .into_iter()
    .find(|(_, script)| *script == text)
    .map_or("?", |(name, _)| name)
}

fn call_value(file: &str, args: &[String], timeout: Duration) -> Value {
    let ms = timeout.as_millis() as u64;
    if file == "/usr/bin/osascript" {
        assert_eq!(args.iter().take(3).map(String::as_str).collect::<Vec<_>>(), ["-l", "JavaScript", "-e"], "osascript is run as -l JavaScript -e");
        let mut call = json!({"osascript": script_name(args.get(3).map_or("", String::as_str)), "payload": args.get(4).map(|text| payload_of(text))});
        if ms != 60_000 {
            call.put("timeout", ms);
        }
        call
    } else {
        assert_eq!(file, "/fake/imsg");
        let mut call = json!({"imsg": args});
        if ms != 30_000 {
            call.put("timeout", ms);
        }
        call
    }
}

/// The one JSON argument of a script, parsed. It must be the compact text `JSON.stringify` makes.
fn payload_of(text: &str) -> Value {
    let parsed: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    assert_eq!(js::stringify(&parsed), text, "the argument of a script is not compact JSON");
    parsed
}

/// What a case says about the computer: its levels, its imsg and the permissions macOS gave.
pub struct Fixed {
    pub full_disk: bool,
    pub automation: std::collections::HashMap<String, Option<bool>>,
    pub seen: parking_lot::Mutex<Vec<Value>>,
}

impl Detect for Fixed {
    fn full_disk(&self) -> bool {
        self.seen.lock().push(json!(["fullDisk"]));
        self.full_disk
    }

    fn automation(&self, app: &str, launch: bool) -> BoxFuture<bool> {
        self.seen.lock().push(json!(["automation", app, launch]));
        let answer = self.automation.get(app).copied().flatten().unwrap_or(false);
        Box::pin(async move { answer })
    }
}

/// The mac tools of a case on a stand-in computer.
pub struct Rig {
    pub opened: std::sync::Arc<parking_lot::Mutex<Vec<String>>>,
    pub ws: std::sync::Arc<Workspace>,
    pub mac: std::sync::Arc<MacTools>,
    pub rec: std::sync::Arc<Rec>,
    pub fixed: std::sync::Arc<Fixed>,
    pub dir: tempfile::TempDir,
}

pub const LEVELS: &str = r#"{"imessage":"interact","mail":"interact"}"#;

/// Makes the stand-in computer a case describes: `levels`, `platform`, `status` (a key of `statuses`
/// or imsg's own output), `find`, `runs`.
pub fn rig(case: &Value, statuses: &Value) -> Rig {
    let dir = tempfile::tempdir().expect("a folder");
    let host = RecHost::default();
    let opened = host.opened.clone();
    let ws = workspace_on(dir.path(), std::sync::Arc::new(host));
    let levels = case.get("levels").cloned().unwrap_or_else(|| serde_json::from_str(LEVELS).unwrap_or(Value::Null));
    ws.write().settings_mut().put("macTools", levels);
    let rec = Rec::with(&case.at("runs").as_array().cloned().unwrap_or_default());
    let key = case.text("status").unwrap_or("sip-on");
    let output = statuses.text(key).unwrap_or(key).to_owned();
    let detect = case.at("detect");
    let automation = ["Messages", "Mail"].into_iter().map(|app| (app.to_owned(), detect.at("automation").at(app).as_bool())).collect();
    let fixed = std::sync::Arc::new(Fixed { full_disk: detect.yes("fullDisk"), automation, seen: Default::default() });
    let mut options = mac::Options::new(case.text("platform").unwrap_or("darwin"));
    options.launcher = rec.clone();
    let found = case.get("find").is_none_or(|find| find == &Value::Bool(true));
    options.find_imsg = std::sync::Arc::new(move || found.then(|| "/fake/imsg".to_owned()));
    options.detect = Some(fixed.clone());
    options.imsg_status = Some(StatusCache::fixed(imsg::parse_status(&output)));
    options.now = std::sync::Arc::new(|| 1_800_000_000_000);
    Rig { mac: MacTools::new(options), opened, ws, rec, fixed, dir }
}

/// Calls the method of the JavaScript's name.
pub async fn dispatch(rig: &Rig, method: &str, args: &Value) -> bk_base::Result<Value> {
    let (mac, ws) = (&rig.mac, &*rig.ws);
    match method {
        "chats" => mac.chats(ws, args).await,
        "history" => mac.history(ws, args).await,
        "search" => mac.search(ws, args).await,
        "send" => mac.send(ws, args).await,
        "capabilities" => mac.capabilities(ws).await,
        "tapback" => mac.tapback(ws, args).await,
        "sendRich" => mac.send_rich(ws, args).await,
        "poll" => mac.poll(ws, args).await,
        "edit" => mac.edit(ws, args).await,
        "unsend" => mac.unsend(ws, args).await,
        "markRead" => mac.mark_read(ws, args).await,
        "mailboxes" => mac.mailboxes(ws).await,
        "mailSearch" => mac.mail_search(ws, args).await,
        "mailRead" => mac.mail_read(ws, args).await,
        "mailSend" => mac.mail_send(ws, args).await,
        "mailMarkRead" => mac.mail_mark_read(ws, args).await,
        other => panic!("a method this test does not know: {other}"),
    }
}

/// An answer too long to keep is kept as the hash and the length of its JSON text.
pub fn digest_matches(want: &Value, got: &Value) -> bool {
    use sha2::{Digest, Sha256};
    let text = js::stringify(got);
    let hex: String = Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    want.text("@digest") == Some(hex.as_str()) && want.at("length").as_u64() == Some(js::len(&text) as u64)
}

use bk_core::{Registry, Tool, ToolSource, Use};
use bk_mac::{
    feature::{self, Mac, Options as FeatureOptions},
    seams::{Around, ScopedTool},
};

/// What the tools ask of the host around them, answered from a case.
#[derive(Default)]
pub struct Stub {
    /// The reason the scope refuses a tool, when it does.
    pub refuse: parking_lot::Mutex<Option<String>>,
    /// A decision made before the tool ran, used once.
    pub prior: parking_lot::Mutex<Option<Value>>,
    pub scoped: parking_lot::Mutex<Vec<String>>,
}

impl Around for Stub {
    fn scope(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, tool: &ScopedTool) -> Result<(), String> {
        self.scoped.lock().push(format!("{}:{}:{}", tool.name, tool.family, tool.read_only));
        match self.refuse.lock().clone() {
            Some(reason) => Err(reason),
            None => Ok(()),
        }
    }

    fn take_send_decision(&self, _turn: &Arc<Turn>, _tool: &str, _args: &Value) -> Option<bk_core::SendConsent> {
        self.prior.lock().take().map(|decision| bk_core::SendConsent { decision, current: Arc::new(|| true) })
    }
}

/// A recipients gate that answers from a list and remembers what it was asked.
pub struct Gate {
    pub answers: parking_lot::Mutex<VecDeque<Value>>,
    pub asked: parking_lot::Mutex<Vec<Value>>,
}

impl bk_core::Recipients for Gate {
    fn decide(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, request: &Value) -> Option<BoxFuture<bk_base::Result<Value>>> {
        self.asked.lock().push(request.clone());
        let answer = self.answers.lock().pop_front()?;
        Some(Box::pin(async move { Ok(answer) }))
    }
}

/// The tools of a bot's turn on a stand-in computer, with the real workspace around them.
pub struct World {
    pub ws: Arc<Workspace>,
    pub turn: Arc<Turn>,
    pub rec: Arc<Rec>,
    pub mac: Arc<Mac>,
    pub registry: Registry,
    pub around: Arc<Stub>,
    pub opened: Arc<parking_lot::Mutex<Vec<String>>>,
    pub released: Arc<std::sync::atomic::AtomicUsize>,
    pub dir: tempfile::TempDir,
}

/// A workspace with iMessage and Mail installed, one chat of the bot `pip` and its turn.
pub fn world(levels: &str, platform: &str, runs: &[Value], status: &str) -> World {
    world_with(levels, platform, runs, status, |_, _, _| ())
}

/// The same, with the options, the chat and the run changed before the turn begins.
pub fn world_with(
    levels: &str,
    platform: &str,
    runs: &[Value],
    status: &str,
    shape: impl FnOnce(&mut FeatureOptions, &mut bk_state::Chat, &mut bk_state::Run),
) -> World {
    let dir = tempfile::tempdir().expect("a folder");
    let host = RecHost::default();
    let opened = host.opened.clone();
    let ws = workspace_on(dir.path(), Arc::new(host));
    ws.write().settings_mut().put("macTools", serde_json::from_str::<Value>(levels).unwrap_or(Value::Null));
    let mut chat = bk_state::Chat { id: "chat".into(), bot_id: "pip".into(), ..bk_state::Chat::default() };
    let mut run = bk_state::Run { id: "r1".into(), chat_id: "chat".into(), bot_id: Some("pip".into()), ..bk_state::Run::default() };
    let rec = Rec::with(runs);
    let around = Arc::new(Stub::default());
    let mut options = FeatureOptions::new(&ws);
    options.mac = mac::Options::new(platform);
    options.mac.launcher = rec.clone();
    options.mac.find_imsg = Arc::new(|| Some("/fake/imsg".to_owned()));
    options.mac.detect = Some(Arc::new(Fixed { full_disk: true, automation: Default::default(), seen: Default::default() }));
    options.mac.imsg_status = Some(StatusCache::fixed(imsg::parse_status(status)));
    options.mac.now = Arc::new(|| 1_800_000_000_000);
    let kept = around.clone();
    options.around = Arc::new(move || kept.clone());
    let released = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = released.clone();
    options.released = Arc::new(move || {
        counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    });
    shape(&mut options, &mut chat, &mut run);
    ws.write().add_chat(chat);
    let mut registry = Registry::default();
    let mac = feature::install(&ws, &mut registry, options);
    let turn = Turn::new(&ws, Begin { chat_id: "chat".into(), run_id: "r1".into(), bot_id: "pip".into(), own_run: Some(run), ..Begin::default() });
    {
        let mut state = ws.write();
        assert!(ws.active.begin(&mut state, &turn));
    }
    World { ws, turn, rec, mac, registry, around, opened, released, dir }
}

impl World {
    /// The tools of the two sources, by name.
    pub fn tools(&self) -> Vec<Tool> {
        self.registry.tool_sources().iter().flat_map(|source: &Arc<dyn ToolSource>| source.tools(&self.ws, &self.turn)).collect()
    }

    pub fn tool(&self, name: &str) -> Tool {
        self.tools().into_iter().find(|tool| tool.name == name).unwrap_or_else(|| panic!("no tool named {name}"))
    }

    /// Uses a tool as the model would, answering its text or the words of its refusal.
    pub async fn call(&self, name: &str, args: Value) -> Result<String, String> {
        self.call_in(&self.tools(), name, args).await
    }

    /// Uses a tool of a list made earlier, as a turn does: the list keeps its own count of changes.
    pub async fn call_in(&self, list: &[Tool], name: &str, args: Value) -> Result<String, String> {
        let tool = list.iter().find(|tool| tool.name == name).cloned().unwrap_or_else(|| panic!("no tool named {name}"));
        let used = Use { ws: self.ws.clone(), turn: self.turn.clone(), call_id: "call".into(), args, cancel: tokio_util::sync::CancellationToken::new() };
        match tool.run(used).await {
            Ok(bk_core::Answer::Text(text)) => Ok(text),
            Ok(other) => panic!("an answer that is not text: {other:?}"),
            Err(error) => Err(error.message().to_owned()),
        }
    }
}
