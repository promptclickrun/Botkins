//! A move and its undo between two computers that are each a process of its own, killed at every step in between, then
//! started again. At the end of each there is one whole copy of the bot and one set of its routines is on.
//!
//! The child processes are this test binary, run for the test [`computer`], which does nothing without its variables. A child
//! stops at the step it was told of and waits; this side then kills one of the two, or first holds the database of one so that
//! nothing more can be written there.

mod common;

use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use bk_base::{Error, Json, Result, Value, json};
use bk_bundles::{Bundles, NoHooks};
use bk_core::{Args, BoxFuture, Call, Caller, Registry, Workspace};
use bk_node::{host::NodeHost, ports::Adapters};
use bk_prefs::{feature::Setup, neighbours::Alone};
use bk_teamwork::peers::{Peer, PeerHost, Peers, offline, pin_for};
use common::{PROFILE, add_bot_to, open, tree};
use parking_lot::Mutex;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

const ROOT: &str = "BK_CRASH_DATA";
const ME: &str = "BK_CRASH_ID";
const STEP: &str = "BK_CRASH_STEP";
/// A line of the protocol among what the test runner prints.
const MARK: &str = "@@";
/// Nothing here takes this long unless it hangs.
const PATIENCE: Duration = Duration::from_secs(120);

fn say(value: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "\n{MARK}{value}");
    let _ = out.flush();
}

fn told(value: &Value) -> Result<Value> {
    if value.has("err") {
        let message = value.text("err").unwrap_or_default().to_owned();
        return Err(match value.text("code") {
            Some("") | None => Error::new(message),
            Some(_) => offline(),
        });
    }
    Ok(value.at("ok").clone())
}

fn answer(key: &str, id: &Value, result: Result<Value>) -> Value {
    let mut out = match result {
        Ok(value) => json!({ "ok": value }),
        Err(error) => json!({ "err": error.message(), "code": error.code().unwrap_or_default() }),
    };
    out[key] = id.clone();
    out
}

// ── one computer, in its own process ────────────────────────────────────────────────────────────

fn key_of(id: &str) -> String {
    format!("{id}-key")
}

fn other_of(id: &str) -> &'static str {
    if id == "src" { "tgt" } else { "src" }
}

/// The other computer, reached through the process that runs the test.
#[derive(Default)]
struct Pipe {
    me: String,
    next: AtomicU64,
    asked: Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>,
}

impl Peers for Pipe {
    fn available(&self) -> bool {
        true
    }

    fn self_id(&self) -> String {
        self.me.clone()
    }

    fn hosts(&self, _with_pin: bool) -> BoxFuture<Result<Vec<PeerHost>>> {
        let (me, id) = (self.me.clone(), other_of(&self.me).to_owned());
        let pin = pin_for(PROFILE, (&me, &key_of(&me)), (&id, &key_of(&id)));
        Box::pin(async move { Ok(vec![PeerHost { name: format!("{id} computer"), server_id: id, pin: Some(pin) }]) })
    }

    fn call(&self, _server: &str, operation: &str, payload: Value, _pin: Option<&str>) -> BoxFuture<Result<Value>> {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (tell, heard) = oneshot::channel();
        self.asked.lock().insert(id, tell);
        say(&json!({ "peer": id, "operation": operation, "payload": payload }));
        Box::pin(async move { heard.await.unwrap_or_else(|_| Err(offline())) })
    }
}

struct Computer {
    ws: Arc<Workspace>,
    node: Arc<NodeHost>,
    bundles: Arc<Bundles>,
    me: String,
    data: PathBuf,
    /// How many of the bot there were when the host opened.
    at_open: usize,
}

impl Computer {
    /// Everything a start of the host does that a move needs.
    async fn start(data: PathBuf, me: &str, pipe: Arc<Pipe>) -> Self {
        let ws = open(&data);
        let mut registry = Registry::default();
        let prefs =
            bk_prefs::feature::install(&ws, &mut registry, Setup { neighbours: Arc::new(Alone), native_browser_default: false, link_looks: Value::Null });
        bk_skills::install(&ws, &mut registry, bk_skills::Options { bundled: Vec::new(), ..Default::default() });
        bk_memory::install(&ws, &mut registry);
        bk_tools::feature::install(&ws, &mut registry);
        bk_learning::feature::install(&ws, &mut registry);
        bk_spaces::install(&ws, &mut registry);
        let bundles = bk_bundles::install(&ws, &mut registry, pipe.clone(), Arc::new(NoHooks), prefs);
        let node = NodeHost::install(&ws, &mut registry, pipe, Adapters { conversions: Some(bundles.clone()), ..Default::default() });
        bundles.bind(&node);
        ws.set_registry(registry);
        let features = ws.every_feature();
        {
            let mut state = ws.write();
            features.iter().for_each(|feature| feature.migrate(&mut state));
        }
        bundles.settle().await;
        // From here on a phone can write to a bot, and a routine that is due begins.
        let at_open = ws.read().bots().iter().filter(|bot| bot.name == "Alpha").count();
        features.iter().for_each(|feature| feature.start(&ws));
        Self { ws, node, bundles, me: me.to_owned(), data, at_open }
    }

    async fn call(&self, method: &str, args: Vec<Value>) -> Result<Value> {
        let call = Call { ws: self.ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() };
        match self.ws.registry().dispatch(call) {
            Some(answer) => answer.await,
            None => Err(Error::new(format!("No call {method}"))),
        }
    }

    async fn serve(&self, operation: String, payload: Value) -> Result<Value> {
        if operation == "capabilities" {
            return Ok(self.node.capabilities());
        }
        let (me, other) = (self.me.clone(), other_of(&self.me).to_owned());
        let peer = Peer {
            profile_id: PROFILE.into(),
            server_key: key_of(&other),
            name: format!("{other} computer"),
            server_id: other,
            target_key: key_of(&me),
            target_name: me.clone(),
            target_id: me,
        };
        self.node.answer(peer, operation, payload).await
    }

    fn put(&self, rel: &str, text: &str) {
        let path = self.data.join(rel);
        fs::create_dir_all(path.parent().expect("a parent")).expect("a folder");
        fs::write(path, text).expect("a file");
    }

    fn goal_dir(&self) -> PathBuf {
        bk_spaces::goal_workspaces::goal_dir_path(&self.data, "goal-1").expect("a goal folder")
    }

    /// A bot with what a bot has, on the computer that gives it up; something of the owner's on the one that takes it.
    async fn seed(&self) -> Result<Value> {
        if self.me == "tgt" {
            let owner = bk_memory::files::owner_scope_dir(&self.data);
            fs::create_dir_all(&owner).expect("a folder");
            fs::write(owner.join("kept.md"), "the owner's own\n").expect("a file");
            self.ws.store().flush().await?;
            return Ok(Value::Null);
        }
        self.node.setup(&json!("Laptop"))?;
        add_bot_to(&self.ws, "bot-a", "Alpha");
        add_bot_to(&self.ws, "bot-k", "Keeper");
        {
            let mut state = self.ws.write();
            let chat = state.chat_mut("chat-bot-a").expect("the main chat");
            for (name, enabled) in [("Morning", true), ("Evening", false)] {
                chat.schedules.get_or_insert_with(Vec::new).push(json!({
                    "id": format!("sched-{name}"), "name": name, "prompt": "Run", "cron": "0 9 * * *", "timezone": "UTC",
                    "recurring": true, "routine": true, "enabled": enabled, "nextAt": 4_000_000_000_000i64,
                }));
            }
            *state.key_mut("board") = json!([{ "id": "goal-1", "kind": "goal", "botId": "bot-a", "title": "Ship it", "createdAt": 1 }]);
        }
        self.put("memory/bot-a/MEMORY.md", "- Remembers deploy scripts\n");
        self.put("memory/bot-a/daily/2026-01-02.md", "- A day's note\n");
        self.put("files/bot-a/IDENTITY.md", "I am Alpha.\n");
        let goal = self.goal_dir();
        fs::create_dir_all(goal.join("notes")).expect("a folder");
        fs::create_dir_all(goal.join("files")).expect("a folder");
        fs::write(goal.join("notes/plan.md"), "the plan\n").expect("a file");
        fs::write(goal.join("files/doc.bin"), [7u8; 4096]).expect("a file");
        self.call("setBotToolPolicy", vec![json!("bot-a"), json!("browser"), json!("off")]).await?;
        self.ws.store().flush().await?;
        Ok(Value::Null)
    }

    /// What is here of the bot, and what a move left lying.
    fn dump(&self) -> Value {
        let state = self.ws.read();
        let alphas: Vec<String> = state.bots().iter().filter(|bot| bot.name == "Alpha").map(|bot| bot.id.clone()).collect();
        let mut said = Vec::new();
        let mut on = Vec::new();
        let mut off = Vec::new();
        for chat in state.chats().iter().filter(|chat| alphas.contains(&chat.bot_id)) {
            said.extend(chat.messages.iter().map(|message| json!(message.text)));
            for schedule in chat.schedules.iter().flatten() {
                let list = if schedule.at("enabled") == &Value::Bool(true) { &mut on } else { &mut off };
                list.push(schedule.at("name").clone());
            }
        }
        let goals = state.key("board").as_array().map(|items| items.iter().filter(|item| item.text("kind") == Some("goal")).count()).unwrap_or(0);
        let mut files = serde_json::Map::new();
        // Also where it would be when the bot is not here, so what is left of it shows.
        let known = if alphas.is_empty() { vec!["bot-a".to_owned()] } else { alphas.clone() };
        for id in &known {
            for rel in [format!("memory/{id}/MEMORY.md"), format!("memory/{id}/daily/2026-01-02.md"), format!("files/{id}/IDENTITY.md")] {
                if let Ok(text) = fs::read_to_string(self.data.join(&rel)) {
                    files.insert(rel.replace(id.as_str(), "*"), json!(text));
                }
            }
        }
        let litter: Vec<String> = fs::read_dir(&self.data)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| {
                // The staging folder itself stays, empty, as the JavaScript leaves it.
                (name == "node-convert-staging" && fs::read_dir(self.data.join(name)).is_ok_and(|mut held| held.next().is_some()))
                    || ["node-convert-removing", "node-convert-importing", ".convert-blobs-", ".undo-"].iter().any(|start| name.starts_with(start))
            })
            .collect();
        let owner = tree(&bk_memory::files::owner_scope_dir(&self.data));
        drop(state);
        let jobs = self.node.with(|data| {
            data.jobs
                .iter()
                .map(|job| json!({ "status": job.at("status").clone(), "error": job.at("error").clone(), "snapshotId": job.at("snapshotId").clone() }))
                .collect::<Vec<_>>()
        });
        json!({
            "bots": alphas.len(),
            "atOpen": self.at_open,
            "kept": self.ws.read().bot("bot-k").is_some(),
            "said": said,
            "on": on,
            "off": off,
            "goals": goals,
            "goal": tree(&self.goal_dir()),
            "files": files,
            "litter": litter,
            "owner": owner,
            "jobs": jobs,
        })
    }
}

/// One of the two computers. Does nothing when the test is run by itself.
#[test]
fn computer() {
    let Some(data) = std::env::var_os(ROOT).map(PathBuf::from) else { return };
    let me = std::env::var(ME).expect("an id");
    let wanted = std::env::var(STEP).unwrap_or_default();
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().expect("a runtime");
    let pipe = Arc::new(Pipe { me: me.clone(), ..Pipe::default() });

    let (go, gone) = mpsc::channel::<()>();
    let (work, mut given) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let heard = pipe.clone();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(value) = serde_json::from_str::<Value>(&line.unwrap_or_default()) else { continue };
            if value.has("go") {
                let _ = go.send(());
            } else if let Some(id) = value.at("answer").as_u64() {
                if let Some(tell) = heard.asked.lock().remove(&id) {
                    let _ = tell.send(told(&value));
                }
            } else {
                let _ = work.send(value);
            }
        }
        // The test is over.
        std::process::exit(0);
    });

    let gone = Mutex::new(gone);
    let fired = AtomicBool::new(false);
    bk_convert::crash::on_step(move |name| {
        if name == wanted && !fired.swap(true, Ordering::SeqCst) {
            say(&json!({ "at": name }));
            let _ = gone.lock().recv();
        }
    });

    runtime.block_on(async move {
        let computer = Arc::new(Computer::start(data, &me, pipe).await);
        say(&json!({ "ready": true }));
        while let Some(work) = given.recv().await {
            let computer = computer.clone();
            tokio::spawn(async move {
                if work.has("serve") {
                    let result = computer.serve(work.text("operation").unwrap_or_default().to_owned(), work.at("payload").clone()).await;
                    return say(&answer("served", work.at("serve"), result));
                }
                let result = match work.text("do") {
                    Some("call") => computer.call(work.text("method").unwrap_or_default(), work.list("args").to_vec()).await,
                    Some("seed") => computer.seed().await,
                    Some("write") => {
                        let mut state = computer.ws.write();
                        let chat = state.chat_mut("chat-bot-k").expect("the other bot's chat");
                        chat.messages.push(bk_state::Message::new("user", "Written meanwhile", bk_base::now_ms()));
                        Ok(Value::Null)
                    }
                    Some("idle") => {
                        computer.bundles.idle().await;
                        Ok(Value::Null)
                    }
                    _ => Ok(computer.dump()),
                };
                say(&answer("done", work.at("id"), result));
            });
        }
    });
}

// ── the two of them ─────────────────────────────────────────────────────────────────────────────

struct Process {
    child: Child,
    stdin: ChildStdin,
    /// Which start of this computer it is: what a killed one still had to say is not listened to.
    life: u64,
}

struct Pair {
    dir: tempfile::TempDir,
    running: HashMap<&'static str, Process>,
    lines: mpsc::Receiver<(&'static str, u64, Option<Value>)>,
    tell: mpsc::Sender<(&'static str, u64, Option<Value>)>,
    lives: u64,
    next: u64,
    /// Calls of one computer that the other has not answered yet, by their number at the other.
    relayed: HashMap<u64, (&'static str, u64, &'static str)>,
    finished: HashMap<u64, Result<Value>>,
    /// The computer that stopped at its step.
    stopped: Option<&'static str>,
    name: String,
}

impl Pair {
    fn new(name: String) -> Self {
        let (tell, lines) = mpsc::channel();
        Self {
            dir: tempfile::tempdir().expect("a folder"),
            running: HashMap::new(),
            lines,
            tell,
            lives: 0,
            next: 0,
            relayed: HashMap::new(),
            finished: HashMap::new(),
            stopped: None,
            name,
        }
    }

    fn data(&self, who: &str) -> PathBuf {
        self.dir.path().join(who).join("data")
    }

    fn start(&mut self, who: &'static str, step: &str) {
        let home = self.dir.path().join(who).join("home");
        fs::create_dir_all(&home).expect("a home");
        let mut child = Command::new(std::env::current_exe().expect("this test"))
            .args(["--exact", "computer", "--nocapture", "--test-threads=1"])
            .env(ROOT, self.data(who))
            .env(ME, who)
            .env(STEP, step)
            .env("HOME", home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(fs::File::create(self.dir.path().join(format!("{who}.log"))).map(Stdio::from).expect("a log"))
            .spawn()
            .expect("a child");
        self.lives += 1;
        let (life, tell) = (self.lives, self.tell.clone());
        let out = BufReader::new(child.stdout.take().expect("its output"));
        std::thread::spawn(move || {
            for line in out.lines() {
                let Ok(line) = line else { break };
                if let Some(value) = line.find(MARK).and_then(|at| serde_json::from_str(&line[at + MARK.len()..]).ok()) {
                    let _ = tell.send((who, life, Some(value)));
                }
            }
            let _ = tell.send((who, life, None));
        });
        let stdin = child.stdin.take().expect("its input");
        self.running.insert(who, Process { child, stdin, life });
        self.wait(|pair, from, value| from == who && value.has("ready") && pair.running.contains_key(who));
    }

    fn send(&mut self, who: &str, value: &Value) {
        if let Some(process) = self.running.get_mut(who) {
            let _ = writeln!(process.stdin, "{value}");
        }
    }

    fn kill(&mut self, who: &'static str) {
        let Some(mut process) = self.running.remove(who) else { return };
        let _ = process.child.kill();
        let _ = process.child.wait();
        self.gone(who);
    }

    /// What was waiting for a computer that is gone is told it cannot be reached.
    fn gone(&mut self, who: &str) {
        let waiting: Vec<u64> = self.relayed.iter().filter(|(_, (_, _, to))| *to == who).map(|(seq, _)| *seq).collect();
        for seq in waiting {
            let (from, id, _) = self.relayed.remove(&seq).expect("waiting");
            self.send(from, &answer("answer", &json!(id), Err(offline())));
        }
        self.relayed.retain(|_, (from, _, _)| *from != who);
    }

    /// Handles what one line says. Returns it when it is the computer's own news.
    fn handle(&mut self, who: &'static str, value: &Value) {
        if let Some(id) = value.at("peer").as_u64() {
            let to = other_of(who);
            if !self.running.contains_key(to) {
                return self.send(who, &answer("answer", &json!(id), Err(offline())));
            }
            self.next += 1;
            let seq = self.next;
            self.relayed.insert(seq, (who, id, to));
            self.send(to, &json!({ "serve": seq, "operation": value.at("operation").clone(), "payload": value.at("payload").clone() }));
        } else if let Some(seq) = value.at("served").as_u64() {
            if let Some((from, id, _)) = self.relayed.remove(&seq) {
                let mut back = value.clone();
                back["answer"] = json!(id);
                self.send(from, &back);
            }
        } else if let Some(id) = value.at("done").as_u64() {
            self.finished.insert(id, told(value));
        } else if value.has("at") {
            self.stopped = Some(who);
        }
    }

    /// Goes on listening until `enough` says so.
    fn wait(&mut self, mut enough: impl FnMut(&Self, &str, &Value) -> bool) {
        let until = Instant::now() + PATIENCE;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            let Ok((who, life, value)) = self.lines.recv_timeout(left) else { panic!("{}: nothing happened", self.name) };
            if self.running.get(who).is_none_or(|process| process.life != life) {
                continue;
            }
            let Some(value) = value else {
                let log = fs::read_to_string(self.dir.path().join(format!("{who}.log"))).unwrap_or_default();
                panic!("{}: {who} ended by itself:\n{log}", self.name);
            };
            self.handle(who, &value);
            if enough(self, who, &value) {
                return;
            }
        }
    }

    fn ask(&mut self, who: &str, mut work: Value) -> u64 {
        self.next += 1;
        work["id"] = json!(self.next);
        self.send(who, &work);
        self.next
    }

    fn result(&mut self, id: u64) -> Result<Value> {
        if !self.finished.contains_key(&id) {
            self.wait(|pair, _, _| pair.finished.contains_key(&id));
        }
        self.finished.remove(&id).expect("finished")
    }

    fn run(&mut self, who: &str, work: Value) -> Result<Value> {
        let id = self.ask(who, work);
        self.result(id)
    }

    fn call(&mut self, who: &str, method: &str, args: Vec<Value>) -> Result<Value> {
        self.run(who, json!({ "do": "call", "method": method, "args": args }))
    }

    fn dump(&mut self, who: &str) -> Value {
        self.run(who, json!({ "do": "dump" })).expect("a dump")
    }
}

impl Drop for Pair {
    fn drop(&mut self) {
        for process in self.running.values_mut() {
            let _ = process.child.kill();
            let _ = process.child.wait();
        }
    }
}

/// Which computer is killed at the step, and whether its database takes nothing from then on until it is.
#[derive(Clone, Copy, Debug)]
struct Kill {
    victim: &'static str,
    blocked: bool,
}

/// Holds the database of a computer, as a full disk would: it can be read, and nothing can be written.
fn hold(data: &Path) -> rusqlite::Connection {
    let connection = rusqlite::Connection::open(data.join("workspace.db")).expect("the database");
    connection.busy_timeout(Duration::from_secs(20)).expect("patient");
    connection.execute_batch("BEGIN IMMEDIATE").expect("held");
    connection
}

fn move_input(resume: bool) -> Value {
    json!({ "nodeName": "Laptop", "resume": resume, "botActions": [
        { "botId": "bot-a", "action": "move", "targetHostId": "tgt" },
        { "botId": "bot-k", "action": "keep" },
    ] })
}

fn said() -> Value {
    json!(["Hello Alpha", "Hi from Alpha!"])
}

/// One whole copy of the bot is here.
fn whole(dump: &Value, wanted: &Value) -> bool {
    ["bots", "said", "goals", "goal", "files"].iter().all(|key| dump.at(key) == wanted.at(key))
}

/// No routine is on at both computers.
fn one_set_on(src: &Value, tgt: &Value) -> bool {
    src.list("on").iter().all(|name| !tgt.list("on").contains(name))
}

/// Starts both, seeds them, stops `at` its step when `call` reaches it and does what `kill` says.
fn interrupted(name: String, at: (&'static str, &str), kill: Kill, before: impl FnOnce(&mut Pair), method: &str, args: Vec<Value>) -> (Pair, Value) {
    let mut pair = Pair::new(name);
    let (stepping, step) = at;
    for who in ["src", "tgt"] {
        pair.start(who, if who == stepping { step } else { "" });
    }
    for who in ["tgt", "src"] {
        pair.run(who, json!({ "do": "seed" })).expect("seeded");
    }
    let seeded = pair.dump("src");
    // What is looked for afterwards is all there to begin with.
    assert_eq!((seeded.at("said"), seeded.at("on"), seeded.at("off")), (&said(), &json!(["Morning"]), &json!(["Evening"])), "{seeded}");
    assert_eq!(seeded.at("files").as_object().map(serde_json::Map::len), Some(3), "{seeded}");
    assert_eq!(seeded.at("goal").as_object().map(serde_json::Map::len), Some(2), "{seeded}");
    before(&mut pair);

    let call = pair.ask("src", json!({ "do": "call", "method": method, "args": args }));
    pair.wait(|pair, _, _| pair.stopped.is_some() || pair.finished.contains_key(&call));
    assert!(pair.stopped.is_some(), "{}: the step was never reached: {:?}", pair.name, pair.finished.get(&call));
    let held = kill.blocked.then(|| hold(&pair.data(kill.victim)));
    if kill.blocked {
        // What the call makes of a disk that takes nothing is waited for before the computer goes.
        pair.send(stepping, &json!({ "go": true }));
        let answered = pair.result(call);
        pair.finished.insert(call, answered);
        pair.kill(kill.victim);
    } else {
        pair.kill(kill.victim);
        if kill.victim != stepping {
            pair.send(stepping, &json!({ "go": true }));
        }
    }
    // A call of a computer that lives on ends, well or not, without the other.
    if pair.running.contains_key("src") {
        let _ = pair.result(call);
    }
    drop(held);
    pair.start(kill.victim, "");
    for who in ["tgt", "src"] {
        pair.run(who, json!({ "do": "idle" })).expect("idle");
    }
    (pair, seeded)
}

fn job(dump: &Value) -> &Value {
    dump.list("jobs").last().unwrap_or(&Value::Null)
}

/// A move cut off at one step: nothing is lost in between, and resuming it ends with the bot whole at the destination only.
fn moved(at: (&'static str, &str), kill: Kill) {
    let name = format!("move, {} at {}, {kill:?}", at.0, at.1);
    let (mut pair, seeded) = interrupted(name, at, kill, |_| (), "nodeConvertRun", vec![move_input(false)]);
    let name = pair.name.clone();

    let (mut src, mut tgt) = (pair.dump("src"), pair.dump("tgt"));
    assert!(whole(&src, &seeded) || whole(&tgt, &seeded), "{name}: no whole copy.\nsrc {src}\ntgt {tgt}");
    assert!(one_set_on(&src, &tgt), "{name}: routines on twice.\nsrc {src}\ntgt {tgt}");
    if at.1.starts_with("remove:") && kill.victim == "src" && !kill.blocked {
        assert_eq!(src.at("atOpen"), &json!(0), "{name}: the bot that left can still be written to: {src}");
    }
    if tgt.at("bots") == &json!(0) {
        // An import that did not reach the database is taken back whole, the owner's folder with it.
        assert_eq!((tgt.at("files"), tgt.at("goal")), (&json!({}), &json!({})), "{name}: {tgt}");
        assert_eq!(tgt.at("owner").as_object().map(serde_json::Map::len), Some(1), "{name}: {tgt}");
    }
    if job(&src).text("status") != Some("completed") {
        assert_ne!(job(&src).text("status"), Some("running"), "{name}: nothing runs after a start: {src}");
        let result =
            pair.call("src", "nodeConvertRun", vec![move_input(true)]).unwrap_or_else(|error| panic!("{name}: resume: {}\n{src}\n{tgt}", error.message()));
        assert_eq!(result.at("job").text("status"), Some("completed"), "{name}: {result}");
        (src, tgt) = (pair.dump("src"), pair.dump("tgt"));
    }

    assert_eq!(job(&src).text("status"), Some("completed"), "{name}: {src}");
    assert!(whole(&tgt, &seeded), "{name}: the copy at the destination is not whole.\nwanted {seeded}\ntgt {tgt}");
    assert_eq!(tgt.at("on"), &json!(["Morning"]), "{name}: {tgt}");
    assert_eq!(tgt.at("off"), &json!(["Evening"]), "{name}: {tgt}");
    assert_eq!(src.at("bots"), &json!(0), "{name}: {src}");
    assert_eq!(src.at("goals"), &json!(0), "{name}: {src}");
    assert_eq!(src.at("goal"), &json!({}), "{name}: {src}");
    assert_eq!(src.at("kept"), &json!(true), "{name}: {src}");
    assert!(tgt.at("owner").has("kept.md"), "{name}: the owner's own file is gone: {tgt}");
    assert_eq!(src.at("litter"), &json!([]), "{name}: {src}");
    assert_eq!(tgt.at("litter"), &json!([]), "{name}: {tgt}");
}

/// An undo cut off at one step: the next start or the next Undo ends it, with the bot whole on this computer and one set of
/// its routines on.
fn undone(at: (&'static str, &str), kill: Kill) {
    let name = format!("undo, {} at {}, {kill:?}", at.0, at.1);
    let before = |pair: &mut Pair| {
        let result = pair.call("src", "nodeConvertRun", vec![move_input(false)]).expect("moved");
        assert_eq!(result.at("job").text("status"), Some("completed"), "{result}");
    };
    let (mut pair, seeded) = interrupted(name, at, kill, before, "nodeConvertUndo", vec![Value::Null]);
    let name = pair.name.clone();

    let (mut src, mut tgt) = (pair.dump("src"), pair.dump("tgt"));
    assert!(whole(&src, &seeded) || whole(&tgt, &seeded), "{name}: no whole copy.\nsrc {src}\ntgt {tgt}");
    assert!(one_set_on(&src, &tgt), "{name}: routines on twice.\nsrc {src}\ntgt {tgt}");
    let ours = ["undo:rolled", "undo:swap-name", "undo:swapped", "undo:restored-memory", "undo:restored-disk"].contains(&at.1);
    if ours && kill.victim == "src" && !kill.blocked {
        assert_eq!(src.at("atOpen"), &json!(1), "{name}: what is written before the backup is back would be lost to it: {src}");
    }
    if job(&src).text("status") != Some("undone") || src.list("litter").iter().any(|item| item.as_str().is_some_and(|item| item.starts_with(".undo-"))) {
        // An undo that had already marked its backup has nothing left to ask for.
        match pair.call("src", "nodeConvertUndo", vec![Value::Null]) {
            Ok(result) => assert_eq!(result.at("undone"), &json!(true), "{name}: {result}"),
            Err(error) => assert_eq!(error.message(), "No conversion backup snapshot is available to undo.", "{name}: {src}"),
        }
        (src, tgt) = (pair.dump("src"), pair.dump("tgt"));
    }

    assert_eq!(job(&src).text("status"), Some("undone"), "{name}: {src}");
    assert!(whole(&src, &seeded), "{name}: the bot here is not whole.\nwanted {seeded}\nsrc {src}");
    assert!(one_set_on(&src, &tgt), "{name}: routines on twice.\nsrc {src}\ntgt {tgt}");
    // The destination was reached unless it was the one that could not answer: then the routines are paused here, or stay
    // on there.
    let on = (src.list("on").len(), tgt.list("on").len());
    if kill.victim == "src" {
        assert_eq!(on, (1, 0), "{name}.\nsrc {src}\ntgt {tgt}");
    } else if at.1 == "rollback:durable" {
        // It turned them off and saved that, and its answer was lost: this computer cannot know, so it keeps them paused.
        assert_eq!(on, (0, 0), "{name}.\nsrc {src}\ntgt {tgt}");
    } else {
        assert_eq!(on.0 + on.1, 1, "{name}: one set on.\nsrc {src}\ntgt {tgt}");
    }
    assert_eq!(src.at("kept"), &json!(true), "{name}: {src}");
    assert_eq!(src.at("litter"), &json!([]), "{name}: {src}");
}

/// Runs the cases a few at a time, and says which failed.
fn each<T: Copy + Sync + std::fmt::Debug + std::panic::UnwindSafe + 'static>(cases: Vec<T>, work: fn(T)) {
    let next = AtomicU64::new(0);
    let failed: Mutex<Vec<String>> = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..3 {
            scope.spawn(|| {
                loop {
                    let Some(case) = cases.get(next.fetch_add(1, Ordering::SeqCst) as usize).copied() else { return };
                    if let Err(panic) = std::panic::catch_unwind(move || work(case)) {
                        let message = panic.downcast_ref::<String>().cloned().or_else(|| panic.downcast_ref::<&str>().map(|text| (*text).to_owned()));
                        failed.lock().push(format!("{case:?}: {}", message.unwrap_or_default()));
                    }
                }
            });
        }
    });
    let failed = failed.into_inner();
    assert!(failed.is_empty(), "{} of {} cases failed:\n{}", failed.len(), cases.len(), failed.join("\n\n"));
}

type Case = (&'static str, &'static str, Kill);

/// Each step of a run, with the computer whose step it is.
const RUN_STEPS: [(&str, &str); 22] = [
    ("src", "run:job-saved"),
    ("src", "transfer:before-export"),
    ("src", "transfer:exported"),
    ("src", "transfer:sent"),
    ("tgt", "import:half"),
    ("tgt", "import:memory"),
    ("tgt", "import:durable"),
    ("src", "transfer:committed"),
    ("src", "transfer:receipt"),
    ("src", "run:noted"),
    ("src", "run:before-remove"),
    ("src", "remove:marked"),
    ("src", "remove:state"),
    ("src", "remove:files"),
    ("src", "remove:durable"),
    ("src", "run:removed"),
    ("src", "run:before-activate"),
    ("tgt", "activate:memory"),
    ("tgt", "activate:durable"),
    ("src", "run:activated"),
    ("src", "run:done"),
    ("src", "run:completed"),
];

const UNDO_STEPS: [(&str, &str); 11] = [
    ("src", "undo:staged"),
    ("src", "undo:journaled"),
    ("tgt", "rollback:memory"),
    ("tgt", "rollback:durable"),
    ("src", "undo:rolling"),
    ("src", "undo:rolled"),
    ("src", "undo:swap-name"),
    ("src", "undo:swapped"),
    ("src", "undo:restored-memory"),
    ("src", "undo:restored-disk"),
    ("src", "undo:marked"),
];

fn killed(steps: &[(&'static str, &'static str)]) -> Vec<Case> {
    steps.iter().flat_map(|(who, step)| ["src", "tgt"].map(|victim| (*who, *step, Kill { victim, blocked: false }))).collect()
}

fn blocked(steps: &[(&'static str, &'static str, &'static str)]) -> Vec<Case> {
    steps.iter().map(|(who, step, victim)| (*who, *step, Kill { victim, blocked: true })).collect()
}

#[test]
fn a_move_survives_a_kill_of_either_computer_at_every_step() {
    each(killed(&RUN_STEPS), |(who, step, kill)| moved((who, step), kill));
}

#[test]
fn a_move_survives_a_database_that_takes_nothing() {
    let cases = blocked(&[
        ("src", "run:job-saved", "src"),
        ("src", "transfer:before-export", "tgt"),
        ("tgt", "import:memory", "tgt"),
        ("src", "transfer:receipt", "src"),
        ("src", "run:before-remove", "src"),
        ("src", "remove:marked", "src"),
        ("src", "remove:files", "src"),
        ("src", "run:removed", "tgt"),
        ("tgt", "activate:memory", "tgt"),
        ("src", "run:activated", "src"),
    ]);
    each(cases, |(who, step, kill)| moved((who, step), kill));
}

#[test]
fn an_undo_survives_a_kill_of_either_computer_at_every_step() {
    each(killed(&UNDO_STEPS), |(who, step, kill)| undone((who, step), kill));
}

/// An undo that waits for the other computer goes on by itself after a start. What was written in the meantime is not in the
/// backup, so it waits for the person to say it again.
#[test]
fn an_undo_that_goes_on_by_itself_does_not_replace_what_was_written_meanwhile() {
    let mut pair = Pair::new("written meanwhile".into());
    pair.start("src", "undo:journaled");
    pair.start("tgt", "rollback:durable");
    for who in ["tgt", "src"] {
        pair.run(who, json!({ "do": "seed" })).expect("seeded");
    }
    pair.call("src", "nodeConvertRun", vec![move_input(false)]).expect("moved");
    pair.ask("src", json!({ "do": "call", "method": "nodeConvertUndo", "args": [null] }));
    pair.wait(|pair, _, _| pair.stopped == Some("src"));
    pair.kill("src");
    pair.start("src", "");
    // The other computer was asked again, and takes its time.
    if pair.stopped != Some("tgt") {
        pair.wait(|pair, _, _| pair.stopped == Some("tgt"));
    }
    pair.run("src", json!({ "do": "write" })).expect("written");
    pair.send("tgt", &json!({ "go": true }));
    pair.run("src", json!({ "do": "idle" })).expect("idle");
    let src = pair.dump("src");
    assert_eq!(src.at("bots"), &json!(0), "nothing was replaced: {src}");
    assert!(job(&src).text("error").is_some_and(|error| error.contains("meanwhile")), "{src}");
    let result = pair.call("src", "nodeConvertUndo", vec![Value::Null]).expect("undone");
    assert_eq!(result.at("undone"), &json!(true), "{result}");
    let (src, tgt) = (pair.dump("src"), pair.dump("tgt"));
    assert_eq!((src.at("bots"), src.at("on"), tgt.at("on")), (&json!(1), &json!(["Morning"]), &json!([])), "src {src}\ntgt {tgt}");
}

#[test]
fn an_undo_survives_a_database_that_takes_nothing() {
    let cases = blocked(&[
        ("src", "undo:journaled", "src"),
        ("src", "undo:journaled", "tgt"),
        ("tgt", "rollback:memory", "tgt"),
        ("src", "undo:swapped", "src"),
        ("src", "undo:restored-memory", "src"),
    ]);
    each(cases, |(who, step, kill)| undone((who, step), kill));
}
