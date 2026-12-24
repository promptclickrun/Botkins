//! What the tests of this crate share: stand-in programs that answer from a list of rules and write
//! down every call, stand-in paired computers, a stand-in native touch helper, and a workspace in a
//! temporary folder with a live turn. No real `simctl`, `adb` or `emulator` is ever run.

#![allow(dead_code)]

use std::{path::Path, sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Result, Value, json};
use bk_core::{Answer, Begin, Headless, Opening, Turn, Use, Workspace};
use bk_simulators::{
    BuiltInPanes, Env, Options, SimulatorTools, Simulators,
    system::{Computers, Http, LoadError, NativeLoader, Output, PeerHost, Process, Programs, Reply, Run, SimHid, SimNative},
};
use bk_state::{Chat, Run as StateRun};
use parking_lot::Mutex;
use tempfile::TempDir;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// The clock every golden scenario runs at.
pub const FIXED_NOW: i64 = 1_768_480_245_123;

/// Everything the stand-ins were asked, in order.
#[derive(Clone, Default)]
pub struct Log(pub Arc<Mutex<Vec<Value>>>);

impl Log {
    pub fn push(&self, entry: Value) {
        self.0.lock().push(entry);
    }

    pub fn len(&self) -> usize {
        self.0.lock().len()
    }

    pub fn since(&self, from: usize) -> Vec<Value> {
        self.0.lock()[from..].to_vec()
    }

    pub fn all(&self) -> Vec<Value> {
        self.0.lock().clone()
    }
}

fn bytes(base64: Option<&Value>) -> Vec<u8> {
    base64.and_then(Value::as_str).map(|text| STANDARD.decode(text).expect("base64 in a rule")).unwrap_or_default()
}

fn strings(value: Option<&Value>) -> Option<Vec<String>> {
    value.and_then(Value::as_array).map(|list| list.iter().map(|item| item.as_str().unwrap_or_default().to_owned()).collect())
}

/// What a stand-in program does for one command (`exec` rules of the golden file).
#[derive(Clone, Debug)]
pub struct Rule {
    cmd: String,
    args: Option<Vec<String>>,
    starts_with: Option<Vec<String>>,
    reply: Value,
    writes_last: Option<Vec<u8>>,
    pad: usize,
    writes_after: Option<(String, Vec<u8>)>,
    stdout: Option<Vec<u8>>,
}

impl Rule {
    pub fn from_json(rule: &Value) -> Self {
        let text = |key: &str| rule.get(key).and_then(Value::as_str).map(str::to_owned);
        Self {
            cmd: text("cmd").expect("a command"),
            args: strings(rule.get("args")),
            starts_with: strings(rule.get("startsWith")),
            reply: rule.get("reply").cloned().unwrap_or_else(|| json!({})),
            writes_last: rule.get("writesLast").map(|_| bytes(rule.get("writesLast"))),
            pad: rule.get("pad").and_then(Value::as_u64).map_or(0, |pad| usize::try_from(pad).expect("a size")),
            writes_after: text("writesAfter").map(|flag| (flag, bytes(rule.get("writesBase64")))),
            stdout: rule.get("stdoutBase64").map(|_| bytes(rule.get("stdoutBase64"))),
        }
    }

    fn matches(&self, name: &str, args: &[String]) -> bool {
        self.cmd == name
            && self.args.as_ref().is_none_or(|wanted| wanted == args)
            && self.starts_with.as_ref().is_none_or(|prefix| prefix.iter().enumerate().all(|(at, value)| args.get(at) == Some(value)))
    }

    fn answer(&self, args: &[String]) -> Output {
        if let Some(body) = &self.writes_last {
            let mut body = body.clone();
            body.resize(body.len() + self.pad, 0);
            std::fs::write(args.last().expect("a path"), body).expect("the stand-in writes its file");
        }
        if let Some((flag, body)) = &self.writes_after {
            let at = args.iter().position(|arg| arg == flag).expect("the flag is there");
            std::fs::write(&args[at + 1], body).expect("the stand-in writes its file");
        }
        let mut out = Output {
            code: self.reply.get("code").and_then(Value::as_i64).map_or(0, |code| i32::try_from(code).expect("an exit code")),
            stdout: self.reply.get("stdout").and_then(Value::as_str).unwrap_or_default().as_bytes().to_vec(),
            stderr: self.reply.get("stderr").and_then(Value::as_str).unwrap_or_default().to_owned(),
            missing: self.reply.get("missing").and_then(Value::as_bool).unwrap_or(false),
            timed_out: false,
        };
        if let Some(stdout) = &self.stdout {
            out.stdout = stdout.clone();
            out.stdout.resize(out.stdout.len() + self.pad, 0);
        }
        out
    }
}

/// Programs that answer from rules, and write down what they were asked.
pub struct Scripted {
    pub rules: Vec<Rule>,
    pub log: Log,
}

impl Scripted {
    pub fn new(rules: &[Value], log: Log) -> Self {
        Self { rules: rules.iter().map(Rule::from_json).collect(), log }
    }
}

#[async_trait]
impl Programs for Scripted {
    async fn run(&self, file: &str, args: &[String], run: &Run) -> Output {
        let name = if Path::new(file).file_name().is_some_and(|name| name == "ffmpeg") { "ffmpeg" } else { file };
        let mut entry = json!({"run": name, "args": args, "timeout": u64::try_from(run.timeout.as_millis()).expect("a time")});
        if !run.env.is_empty() {
            entry["env"] = json!(run.env.iter().any(|(key, _)| key == "PATH"));
        }
        self.log.push(entry);
        match self.rules.iter().find(|rule| rule.matches(name, args)) {
            Some(rule) => rule.answer(args),
            None => Output::not_found(),
        }
    }

    fn spawn_detached(&self, file: &str, args: &[String]) -> Result<()> {
        self.log.push(json!({"spawn": file, "args": args}));
        Ok(())
    }

    async fn filter(&self, _file: &str, _args: &[String], _input: &[u8], _timeout: Duration, _limit: usize) -> Option<Vec<u8>> {
        None
    }

    fn spawn_hub(&self, _file: &str, _args: &[String], _env: &[(String, String)]) -> Result<Arc<dyn Process>> {
        Err(Error::new("no hub in a test"))
    }

    async fn free_port(&self) -> Result<u16> {
        Err(Error::new("no port in a test"))
    }
}

/// A hub that is never there.
pub struct NoNetwork;

#[async_trait]
impl Http for NoNetwork {
    async fn request(&self, _method: &str, _url: &str, _headers: &[(String, String)], _body: Option<Vec<u8>>, _timeout: Duration) -> Result<Reply> {
        Err(Error::new("no network"))
    }
}

/// The owner's other computers, from a description: `{available, hosts, replies}`.
pub struct Peers {
    pub spec: Value,
    pub log: Log,
}

#[async_trait]
impl Computers for Peers {
    fn available(&self) -> bool {
        self.spec.get("available").and_then(Value::as_bool).unwrap_or(false)
    }

    async fn hosts(&self) -> Result<Vec<PeerHost>> {
        self.log.push(json!({"hosts": true}));
        let hosts = self.spec.get("hosts").and_then(Value::as_array).cloned().unwrap_or_default();
        Ok(hosts
            .iter()
            .map(|host| PeerHost {
                server_id: host.get("serverId").and_then(Value::as_str).unwrap_or_default().to_owned(),
                name: host.get("name").and_then(Value::as_str).unwrap_or_default().to_owned(),
            })
            .collect())
    }

    async fn call(&self, server: &str, operation: &str, payload: Value) -> Result<Value> {
        self.log.push(json!({"host": server, "operation": operation, "payload": payload}));
        let action = payload.get("action").and_then(Value::as_str);
        let replies = self.spec.get("replies").and_then(Value::as_array).cloned().unwrap_or_default();
        let Some(rule) = replies.iter().find(|rule| {
            rule.get("host").and_then(Value::as_str) == Some(server)
                && rule.get("operation").and_then(Value::as_str) == Some(operation)
                && rule.get("action").and_then(Value::as_str).is_none_or(|wanted| Some(wanted) == action)
        }) else {
            return Err(Error::new(format!("Unexpected {operation} {} on {server}", action.unwrap_or("undefined"))));
        };
        if let Some(error) = rule.get("error").and_then(Value::as_str) {
            return Err(Error::new(error));
        }
        Ok(rule.get("reply").cloned().unwrap_or(Value::Null))
    }
}

/// The native touch helper, writing down what it is told.
pub struct Native {
    pub log: Log,
}

struct Hid {
    log: Log,
}

#[async_trait]
impl SimHid for Hid {
    async fn set_screen(&self, screen: i64) -> Result<()> {
        self.log.push(json!({"native": "setScreen", "screen": screen}));
        Ok(())
    }

    async fn touch(&self, phase: &str, x: f64, y: f64, width: f64, height: f64, finger: i64) -> Result<()> {
        self.log.push(json!({"native": "touch", "phase": phase, "x": x, "y": y, "w": width, "h": height, "finger": finger}));
        Ok(())
    }

    async fn key(&self, phase: &str, usage: u32) -> Result<()> {
        self.log.push(json!({"native": "key", "phase": phase, "usage": usage}));
        Ok(())
    }

    async fn button(&self, name: &str) -> Result<()> {
        self.log.push(json!({"native": "button", "name": name}));
        Ok(())
    }

    async fn button_hid(&self, page: u32, usage: u32, phase: &str) -> Result<()> {
        self.log.push(json!({"native": "buttonHid", "page": page, "usage": usage, "phase": phase}));
        Ok(())
    }

    async fn orientation(&self, value: i64) -> Result<()> {
        self.log.push(json!({"native": "orientation", "value": value}));
        Ok(())
    }
}

#[async_trait]
impl SimNative for Native {
    fn open(&self, udid: &str) -> Result<Arc<dyn SimHid>> {
        self.log.push(json!({"native": "new", "udid": udid}));
        Ok(Arc::new(Hid { log: self.log.clone() }))
    }

    async fn type_character(&self, udid: &str, character: &str) -> Option<Result<()>> {
        self.log.push(json!({"native": "ax", "udid": udid, "ch": character}));
        Some(Ok(()))
    }
}

/// Loads the stand-in helper, or fails as a helper that cannot be loaded does.
pub struct Loader {
    pub works: bool,
    pub log: Log,
}

#[async_trait]
impl NativeLoader for Loader {
    async fn load(&self, _path: &Path) -> std::result::Result<Arc<dyn SimNative>, LoadError> {
        if self.works { Ok(Arc::new(Native { log: self.log.clone() })) } else { Err(LoadError { code: Some("ERR_DLOPEN_FAILED".into()) }) }
    }
}

/// What a world is made of.
#[derive(Clone, Default)]
pub struct Spec {
    pub platform: String,
    pub settings: Value,
    pub exec: Vec<Value>,
    pub peers: Option<Value>,
    /// `Some(true)`: a helper that loads; `Some(false)`: one that does not.
    pub native: Option<bool>,
    /// An `agent-device` program is installed.
    pub agent_device: bool,
    pub node_name: Option<String>,
    /// Programs of the test's own, instead of the rules.
    pub programs: Option<Arc<dyn Programs>>,
    /// A native helper of the test's own.
    pub loader: Option<Arc<dyn NativeLoader>>,
    /// Paired computers of the test's own.
    pub computers: Option<Arc<dyn Computers>>,
}

/// A workspace in a temporary folder, the simulators in it, and a live turn of bot-1 in chat-1.
pub struct World {
    pub dir: TempDir,
    pub ws: Arc<Workspace>,
    pub sims: Arc<Simulators>,
    pub tools: SimulatorTools,
    pub turn: Arc<Turn>,
    pub log: Log,
    pub peers: Log,
}

impl World {
    pub fn new(spec: &Spec) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let root = dir.path();
        let tools_root = root.join("tools").join("simulators");
        std::fs::create_dir_all(&tools_root).expect("the tools folder");
        std::fs::create_dir_all(root.join("os-tmp")).expect("the temporary folder");
        if spec.native.is_some() || spec.loader.is_some() {
            std::fs::write(root.join("none.node"), "").expect("a file the loader is given");
        }
        if spec.agent_device {
            let bin = tools_root.join("node_modules").join(".bin");
            std::fs::create_dir_all(&bin).expect("the bin folder");
            std::fs::write(bin.join("agent-device"), "").expect("agent-device");
        }
        let ws = Workspace::open(Opening {
            dir: root.join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        {
            let mut state = ws.write();
            if let Some(settings) = spec.settings.as_object() {
                for (key, value) in settings {
                    state.settings_mut()[key.as_str()] = value.clone();
                }
            }
            for (id, bot, title) in [("chat-1", "bot-1", "T"), ("chat-2", "bot-2", "U")] {
                state.add_chat(Chat { id: id.into(), bot_id: bot.into(), title: Some(title.into()), ..Chat::default() });
            }
            state.add_run(StateRun {
                id: "run-1".into(),
                chat_id: "chat-1".into(),
                bot_id: Some("bot-1".into()),
                status: "running".into(),
                time: FIXED_NOW,
                ..StateRun::default()
            });
        }
        let (log, peers) = (Log::default(), Log::default());
        let node_name = spec.node_name.clone();
        let options = Options {
            platform: spec.platform.clone(),
            tools_root,
            bundled_touch: root.join("none.node"),
            env: Env {
                path: Some("/usr/bin:/bin".into()),
                android_home: Some("/bk-no-sdk".into()),
                android_sdk_root: None,
                home: root.join("home"),
                tmp: root.join("os-tmp"),
            },
            programs: spec.programs.clone().unwrap_or_else(|| Arc::new(Scripted::new(&spec.exec, log.clone()))),
            http: Arc::new(NoNetwork),
            native: spec.loader.clone().unwrap_or_else(|| Arc::new(Loader { works: spec.native == Some(true), log: log.clone() })),
            computers: spec.computers.clone().or_else(|| spec.peers.clone().map(|spec| Arc::new(Peers { spec, log: peers.clone() }) as Arc<dyn Computers>)),
            panes: Arc::new(BuiltInPanes),
            node_name: Arc::new(move || node_name.clone()),
        };
        let sims = Simulators::new(&ws, options);
        let turn = Turn::new(&ws, Begin { chat_id: "chat-1".into(), run_id: "run-1".into(), bot_id: "bot-1".into(), ..Begin::default() });
        assert!(ws.active.begin(&mut ws.write(), &turn));
        Self { dir, ws, tools: SimulatorTools::new(sims.clone()), sims, turn, log, peers }
    }

    /// The path of the temporary folder, as the normaliser knows it.
    pub fn root(&self) -> String {
        self.dir.path().to_string_lossy().into_owned()
    }

    /// A turn of this bot in this chat that is not the live one, with this run.
    pub fn other_turn(&self, chat: &str, run: StateRun) -> Arc<Turn> {
        let id = run.id.clone();
        self.ws.write().add_run(run);
        Turn::new(&self.ws, Begin { chat_id: chat.into(), run_id: id, bot_id: "bot-1".into(), ..Begin::default() })
    }

    /// The names of the tools a turn is given.
    pub fn tool_names(&self, turn: &Arc<Turn>) -> Vec<String> {
        bk_core::ToolSource::tools(&self.tools, &self.ws, turn).into_iter().map(|tool| tool.name).collect()
    }

    /// Uses a tool in a turn: what it answered, parsed, or its refusal.
    pub async fn use_tool(&self, turn: &Arc<Turn>, name: &str, args: Value) -> Result<Value> {
        let tools = bk_core::ToolSource::tools(&self.tools, &self.ws, turn);
        let Some(tool) = tools.iter().find(|tool| tool.name == name) else { return Err(Error::new(format!("no tool {name}"))) };
        let used = Use { ws: self.ws.clone(), turn: turn.clone(), call_id: "c".into(), args, cancel: CancellationToken::new() };
        match tool.run(used).await? {
            Answer::Text(text) => Ok(serde_json::from_str(&text).expect("a tool answers JSON")),
            Answer::Json(value) | Answer::Whole(value) => Ok(value),
        }
    }

    /// The side pane of a chat, or null.
    pub fn pane(&self, chat: &str) -> Value {
        self.ws.read().chat(chat).and_then(|chat| chat.extra.get("pane").cloned()).unwrap_or(Value::Null)
    }
}

/// A runtime for a test: one thread, and a clock that only moves when everything waits.
pub fn run<T>(work: impl std::future::Future<Output = T>) -> T {
    bk_base::time::with_now(FIXED_NOW, || {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build().expect("a runtime");
        runtime.block_on(work)
    })
}

/// What a stand-in program answers to a command.
pub type Responder = Box<dyn Fn(&str, &[String]) -> Output + Send + Sync>;

/// Programs that answer from a function, and optionally compress a picture to a fixed one.
pub struct Answering {
    pub answer: Responder,
    pub compressed: Option<Vec<u8>>,
    pub log: Log,
}

#[async_trait]
impl Programs for Answering {
    async fn run(&self, file: &str, args: &[String], _run: &Run) -> Output {
        self.log.push(json!({"run": file, "args": args}));
        (self.answer)(file, args)
    }

    fn spawn_detached(&self, _file: &str, _args: &[String]) -> Result<()> {
        Ok(())
    }

    async fn filter(&self, _file: &str, _args: &[String], _input: &[u8], _timeout: Duration, _limit: usize) -> Option<Vec<u8>> {
        self.compressed.clone()
    }

    fn spawn_hub(&self, _file: &str, _args: &[String], _env: &[(String, String)]) -> Result<Arc<dyn Process>> {
        Err(Error::new("no hub in a test"))
    }

    async fn free_port(&self) -> Result<u16> {
        Err(Error::new("no port in a test"))
    }
}

/// A picture header: a PNG of this size, `len` bytes long.
pub fn png(width: u32, height: u32, len: usize) -> Vec<u8> {
    let mut bytes = vec![0; len];
    bytes[..4].copy_from_slice(&0x8950_4e47_u32.to_be_bytes());
    bytes[16..20].copy_from_slice(&width.to_be_bytes());
    bytes[20..24].copy_from_slice(&height.to_be_bytes());
    bytes
}

/// A small JPEG of this size.
pub fn jpeg(width: u16, height: u16) -> Vec<u8> {
    let mut app0 = vec![0; 18];
    app0[0] = 0xff;
    app0[1] = 0xe0;
    app0[2..4].copy_from_slice(&16_u16.to_be_bytes());
    let mut sof = vec![0; 11];
    sof[0] = 0xff;
    sof[1] = 0xc0;
    sof[2..4].copy_from_slice(&9_u16.to_be_bytes());
    sof[4] = 8;
    sof[5..7].copy_from_slice(&height.to_be_bytes());
    sof[7..9].copy_from_slice(&width.to_be_bytes());
    sof[9] = 3;
    sof[10] = 1;
    [vec![0xff, 0xd8], app0, sof, vec![0xff, 0xd9]].concat()
}

pub type Event = (String, f64, f64, f64, f64, i64);

/// A helper that writes down every touch, can hold the first one back, and can fail a move.
pub struct Probe {
    pub events: Mutex<Vec<Event>>,
    gate: Mutex<Option<oneshot::Receiver<()>>>,
    fail_move: bool,
}

impl Probe {
    pub fn new(gate: Option<oneshot::Receiver<()>>, fail_move: bool) -> Arc<Self> {
        Arc::new(Self { events: Mutex::default(), gate: Mutex::new(gate), fail_move })
    }

    pub fn phases(&self) -> Vec<(String, f64)> {
        self.events.lock().iter().map(|event| (event.0.clone(), event.1)).collect()
    }
}

#[async_trait]
impl SimHid for Probe {
    async fn set_screen(&self, _screen: i64) -> Result<()> {
        Ok(())
    }

    async fn touch(&self, phase: &str, x: f64, y: f64, width: f64, height: f64, finger: i64) -> Result<()> {
        self.events.lock().push((phase.into(), x, y, width, height, finger));
        let gate = self.gate.lock().take();
        if let Some(gate) = gate {
            let _ = gate.await;
        }
        if self.fail_move && phase == "move" { Err(Error::new("HID disconnected")) } else { Ok(()) }
    }

    async fn key(&self, _phase: &str, _usage: u32) -> Result<()> {
        Ok(())
    }

    async fn button(&self, _name: &str) -> Result<()> {
        Ok(())
    }

    async fn button_hid(&self, _page: u32, _usage: u32, _phase: &str) -> Result<()> {
        Ok(())
    }

    async fn orientation(&self, _value: i64) -> Result<()> {
        Ok(())
    }
}

pub struct Helper(pub Arc<Probe>);

#[async_trait]
impl SimNative for Helper {
    fn open(&self, _udid: &str) -> Result<Arc<dyn SimHid>> {
        Ok(self.0.clone())
    }
}

#[async_trait]
impl NativeLoader for Helper {
    async fn load(&self, _path: &Path) -> std::result::Result<Arc<dyn SimNative>, LoadError> {
        Ok(Arc::new(Helper(self.0.clone())))
    }
}
