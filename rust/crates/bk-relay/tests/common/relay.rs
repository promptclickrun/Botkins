//! A relay link under test: a fake relay that opens sockets the test controls, handlers that answer as a script says, and a clock the test
//! moves. It plays the scenarios the JavaScript generator wrote (tests/gen/relay.mjs) and writes down what each step did, in the same words.

#![allow(dead_code)]

use std::collections::{HashMap, VecDeque};
use std::future::pending;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bk_base::{Json, Value, js, json};
use bk_relay::relay::wire::{hex, request_frame, unhex};
use bk_relay::relay::{Call, Dial, Event, Hooks, Incoming, Message, Options, Out, RelayHost, Reply, Route, Serve, Served, SocketId, Wire};
use bk_team::relay_key::RelayKey;
use regex::Regex;
use ring::signature::{Ed25519KeyPair, KeyPair};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::sync::oneshot;

/// The time every scenario starts at, in milliseconds.
pub const NOW: i64 = 1_795_200_000_000;
/// The group of the two seats.
pub const GROUP: &str = "GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG";
/// The phone's socket on the relay.
pub const CONN: &str = "0102030405060708";
/// Where requests come from.
pub const FROM: &str = "a1a2a3a4a5a6a7a8";

/// The key every scenario uses (a seed of sevens, a made-up one).
pub fn key() -> RelayKey {
    let seed = [7u8; 32];
    let pair = Ed25519KeyPair::from_seed_unchecked(&seed).expect("a seed");
    RelayKey { public_key: URL_SAFE_NO_PAD.encode(pair.public_key().as_ref()), private_key: URL_SAFE_NO_PAD.encode(seed) }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One fake socket.
struct Fake {
    id: SocketId,
    events: UnboundedSender<(SocketId, Event)>,
    out: Option<UnboundedReceiver<Out>>,
    buffered: Arc<AtomicUsize>,
    dead: bool,
}

/// What the fake relay and the handlers share with the test.
#[derive(Default)]
struct Stage {
    fail_dials: Vec<usize>,
    proof: Option<Value>,
    attempts: usize,
    sockets: HashMap<usize, Fake>,
    dials: Vec<Value>,
    hooks: Vec<String>,
    served: Vec<String>,
    signals: Vec<String>,
    slow: VecDeque<oneshot::Sender<Reply>>,
}

type Shared = Arc<Mutex<Stage>>;

struct Relay(Shared);

impl Dial for Relay {
    fn dial(&self, socket: SocketId, url: &str, protocols: &[String], events: UnboundedSender<(SocketId, Event)>) -> Result<Wire, String> {
        let mut stage = lock(&self.0);
        stage.attempts += 1;
        let attempt = stage.attempts;
        if stage.fail_dials.contains(&attempt) {
            return Err("dial failed".to_owned());
        }
        let (out, rx) = unbounded_channel();
        let buffered = Arc::new(AtomicUsize::new(0));
        stage.sockets.insert(attempt, Fake { id: socket, events, out: Some(rx), buffered: buffered.clone(), dead: false });
        stage.dials.push(json!({"socket": attempt, "url": url, "protocols": protocols}));
        Ok(Wire { out, buffered, counted: false, incoming: Arc::new(Incoming::default()), heartbeat: false })
    }
}

struct Log(Shared);

impl Hooks for Log {
    fn changed(&self, connected: bool) {
        lock(&self.0).hooks.push(format!("changed {connected}"));
    }
    fn gone(&self, conn: &str) {
        lock(&self.0).hooks.push(format!("gone {conn}"));
    }
    fn taken(&self) {
        lock(&self.0).hooks.push("taken".to_owned());
    }
    fn github_delivery(&self, frame: &Value) {
        lock(&self.0).hooks.push(format!("github-delivery {}", js::stringify(frame)));
    }
    fn github_installations(&self, info: &Value) {
        lock(&self.0).hooks.push(format!("github-installations {}", js::stringify(info)));
    }
    fn log(&self, line: &str) {
        lock(&self.0).hooks.push(format!("log {line}"));
    }
    fn has_github_proof(&self) -> bool {
        lock(&self.0).proof.is_some()
    }
    fn github_proof(&self, repos: Vec<String>) -> Option<std::pin::Pin<Box<dyn std::future::Future<Output = Option<Value>> + Send>>> {
        let proof = lock(&self.0).proof.clone()?;
        lock(&self.0).hooks.push(format!("proof {}", repos.join(",")));
        Some(Box::pin(async move { Some(proof) }))
    }
}

struct Script(Shared);

impl Serve for Script {
    fn serve(&self, call: Call) -> Served {
        let stage = self.0.clone();
        let route = call.route.name();
        let session = call.session.clone();
        lock(&stage).served.push(format!("{route} {session} {} {} {}", call.from, call.conn, hex(&call.body)));
        {
            let (conn, session, gone, stage) = (call.conn.clone(), session.clone(), call.gone.clone(), stage.clone());
            tokio::spawn(async move {
                gone.cancelled().await;
                lock(&stage).signals.push(format!("gone {session} {conn}"));
            });
        }
        Box::pin(async move {
            let reply = |status: u16, body: Vec<u8>, priority: Option<&str>| Ok(Reply { status, body, priority: priority.map(str::to_owned) });
            match session.as_str() {
                "ok" => reply(200, format!("ok:{route}:{}", String::from_utf8_lossy(&call.body)).into_bytes(), None),
                "fail" => Err("boom".to_owned()),
                "hang" => pending().await,
                "big" => reply(200, vec![1; 7 * 1024 * 1024 + 1000], None),
                "bulk" => reply(200, vec![2; 100 * 1024], None),
                "screen" => reply(200, b"screen".to_vec(), Some("screen")),
                "slow" => {
                    let (give, wait) = oneshot::channel();
                    lock(&stage).slow.push_back(give);
                    wait.await.map_err(|_| "dropped".to_owned())
                }
                other => {
                    if let Some(code) = other.strip_prefix("status:") {
                        return reply(code.parse().unwrap_or(0), b"x".to_vec(), None);
                    }
                    if let Some(count) = other.strip_prefix("stream:") {
                        for index in 0..count.parse::<usize>().unwrap_or(0) {
                            if let Err(error) = call.push.send(format!("part{index}").into_bytes()) {
                                lock(&stage).hooks.push(format!("push {error}"));
                            }
                        }
                        return reply(200, b"streamed".to_vec(), None);
                    }
                    reply(404, Vec::new(), None)
                }
            }
        })
    }
}

/// Lets every task that can run, run.
pub async fn settle() {
    for _ in 0..16 {
        tokio::task::yield_now().await;
    }
}

fn normalize(line: &str) -> String {
    thread_local! {
        static PATTERNS: [(Regex, &'static str); 4] = [
            (Regex::new(r#""requestId":"[^"]*""#).expect("a pattern"), r#""requestId":"ID""#),
            (Regex::new(r#""sig":"[^"]*""#).expect("a pattern"), r#""sig":"SIG""#),
            (Regex::new(r#""time":\d+"#).expect("a pattern"), r#""time":T"#),
            (Regex::new(r#""exp":\d+"#).expect("a pattern"), r#""exp":T"#),
        ];
    }
    PATTERNS.with(|patterns| patterns.iter().fold(line.to_owned(), |text, (pattern, with)| pattern.replace_all(&text, *with).into_owned()))
}

/// A link and the world around it.
pub struct Rig {
    host: Arc<RelayHost>,
    stage: Shared,
    notes: Vec<Value>,
    wire: Vec<(usize, Vec<String>)>,
    results: Arc<Mutex<Vec<Value>>>,
    dead_ever: Vec<usize>,
    pings: Vec<usize>,
    now: i64,
}

impl Rig {
    /// A link for a scenario's `setup`.
    pub fn new(setup: &Value) -> Self {
        let stage: Shared = Arc::new(Mutex::new(Stage::default()));
        lock(&stage).fail_dials = setup.list("failDials").iter().filter_map(|n| n.as_u64()).map(|n| n as usize).collect();
        lock(&stage).proof = setup.get("proof").cloned();
        let random = setup.number("random").unwrap_or(0.5);
        let mut options = Options::new(setup.text("url").unwrap_or("https://relay.example.com"), key());
        options.group = Some(GROUP.to_owned());
        options.fallback_v2 = setup.get("fallbackV2") != Some(&Value::Bool(false));
        options.dial = Arc::new(Relay(stage.clone()));
        options.random = Arc::new(move || random);
        options.clock_base_ms = Some(NOW);
        let host = Arc::new(RelayHost::new(options, Arc::new(Script(stage.clone())), Arc::new(Log(stage.clone()))));
        Self { host, stage, notes: Vec::new(), wire: Vec::new(), results: Arc::default(), dead_ever: Vec::new(), pings: Vec::new(), now: NOW }
    }

    fn take_wire(&mut self) {
        let mut stage = lock(&self.stage);
        let mut ids: Vec<usize> = stage.sockets.keys().copied().collect();
        ids.sort_unstable();
        for id in ids {
            let Some(fake) = stage.sockets.get_mut(&id) else { continue };
            let Some(rx) = fake.out.as_mut() else { continue };
            let mut lines = Vec::new();
            while let Ok(order) = rx.try_recv() {
                match order {
                    Out::Send(Message::Text(text), _) => {
                        if text == "ping" {
                            self.pings.push(id);
                        }
                        lines.push(format!("text:{text}"));
                    }
                    Out::Send(Message::Binary(bytes), _) => lines.push(format!("bin:{}", hex(&bytes))),
                    Out::Close(code) => lines.push(format!("close:{}", code.map_or_else(String::new, |code| code.to_string()))),
                    Out::Heartbeat { .. } | Out::Probe => {}
                }
            }
            if !lines.is_empty() {
                match self.wire.iter_mut().find(|(socket, _)| *socket == id) {
                    Some((_, all)) => all.extend(lines),
                    None => self.wire.push((id, lines)),
                }
            }
        }
    }

    fn event(&self, socket: usize, event: Event) {
        let stage = lock(&self.stage);
        if let Some(fake) = stage.sockets.get(&socket) {
            let _ = fake.events.send((fake.id, event));
        }
    }

    async fn advance(&mut self, ms: i64, live: bool) {
        let end = self.now + ms;
        self.pings.clear();
        loop {
            let Some(due) = self.host.with(|core| core.next_due()).await.flatten() else { break };
            if due > end {
                break;
            }
            self.move_to(due).await;
            self.take_wire();
            for socket in std::mem::take(&mut self.pings) {
                let alive = live && !lock(&self.stage).sockets.get(&socket).is_none_or(|fake| fake.dead);
                if alive {
                    self.event(socket, Event::Message(Message::Text("pong".to_owned())));
                    settle().await;
                    self.take_wire();
                }
            }
        }
        self.move_to(end).await;
    }

    async fn move_to(&mut self, time: i64) {
        if time > self.now {
            tokio::time::advance(Duration::from_millis((time - self.now) as u64)).await;
            self.now = time;
        }
        settle().await;
    }

    /// Plays one step and answers what it did.
    pub async fn step(&mut self, step: &Value) -> Value {
        {
            let mut stage = lock(&self.stage);
            stage.dials.clear();
            stage.hooks.clear();
            stage.served.clear();
            stage.signals.clear();
        }
        lock(&self.results).clear();
        self.wire.clear();
        let socket = step.number("s").map_or(1, |s| s as usize);
        if step.has("s") && !lock(&self.stage).sockets.contains_key(&socket) {
            return json!({"skipped": true});
        }
        let id = step.number("id").unwrap_or(0.0) as u32;
        let conn = step.text("conn").unwrap_or(CONN).to_owned();
        let from = step.text("from").unwrap_or(FROM).to_owned();
        match step.text("op").unwrap_or_default() {
            "start" => self.host.start(),
            "stop" => self.host.stop(),
            "advance" => self.advance(step.number("ms").unwrap_or(0.0) as i64, step.yes("live")).await,
            "open" => self.event(socket, Event::Open),
            "close" => self.event(socket, Event::Close(step.number("code").unwrap_or(1006.0) as u16)),
            "req" => {
                let route = match step.text("route").unwrap_or("rpc") {
                    "hello" => Route::Hello,
                    "pair" => Route::Pair,
                    "session" => Route::Session,
                    "join" => Route::Join,
                    "profile" => Route::Profile,
                    _ => Route::Rpc,
                };
                let frame = request_frame(
                    unhex(&conn).and_then(|b| b.try_into().ok()).expect("conn"),
                    unhex(&from).and_then(|b| b.try_into().ok()).expect("from"),
                    id,
                    route,
                    step.text("session").unwrap_or("ok"),
                    &unhex(step.text("body").unwrap_or("")).expect("hex"),
                );
                self.event(socket, Event::Message(Message::Binary(frame)));
            }
            "leave" | "ack" => {
                let mut frame = unhex(&conn).expect("conn");
                frame.extend(unhex(&from).expect("from"));
                if step.text("op") == Some("leave") {
                    frame.push(4);
                } else {
                    frame.push(6);
                    frame.extend(id.to_be_bytes());
                }
                self.event(socket, Event::Message(Message::Binary(frame)));
            }
            "text" => self.event(socket, Event::Message(Message::Text(step.text("text").unwrap_or_default().to_owned()))),
            "raw" => {
                let bytes = match step.number("size") {
                    Some(size) if size > 0.0 => vec![0; size as usize],
                    _ => unhex(step.text("hex").unwrap_or("")).expect("hex"),
                };
                self.event(socket, Event::Message(Message::Binary(bytes)));
            }
            "buffered" => {
                if let Some(fake) = lock(&self.stage).sockets.get(&socket) {
                    fake.buffered.store(step.number("bytes").unwrap_or(0.0) as usize, Ordering::Relaxed);
                }
            }
            "dead" => {
                // The receiver goes, so the next write fails, as a socket that is gone refuses it.
                if let Some(fake) = lock(&self.stage).sockets.get_mut(&socket) {
                    fake.dead = true;
                    fake.out = None;
                    self.dead_ever.push(socket);
                }
            }
            "release" => {
                let waiting = lock(&self.stage).slow.pop_front();
                if let Some(give) = waiting {
                    let priority = step.text("priority").map(str::to_owned);
                    let _ = give.send(Reply {
                        status: step.number("status").unwrap_or(200.0) as u16,
                        body: unhex(step.text("body").unwrap_or("")).expect("hex"),
                        priority,
                    });
                }
            }
            "gh" => self.github(step),
            "gh-set" => self.github_set(step),
            "gh-reply" => {
                let kind = step.text("type").unwrap_or_default();
                let request = self.notes.iter().rev().find(|note| note.text("type") == Some(kind)).and_then(|note| note.text("requestId").map(str::to_owned));
                let mut reply = json!({});
                if let Some(request) = request {
                    reply["requestId"] = Value::String(request);
                }
                if let Some(extra) = step.at("reply").as_object() {
                    for (name, value) in extra {
                        reply[name.as_str()] = value.clone();
                    }
                }
                self.event(socket, Event::Message(Message::Text(js::stringify(&reply))));
            }
            other => panic!("unknown step {other}"),
        }
        settle().await;
        self.take_wire();
        for (_, lines) in &self.wire {
            for line in lines {
                if let Some(text) = line.strip_prefix("text:{")
                    && let Ok(note) = serde_json::from_str::<Value>(&format!("{{{text}"))
                {
                    self.notes.push(note);
                }
            }
        }
        self.record().await
    }

    fn github(&mut self, step: &Value) {
        let label = step.text("label").unwrap_or_default().to_owned();
        let args = step.list("args").to_vec();
        let name = step.text("fn").unwrap_or_default().to_owned();
        let host = self.host.clone();
        let results = self.results.clone();
        tokio::spawn(async move {
            let text = args.first().and_then(Value::as_str).unwrap_or_default().to_owned();
            let answer: Result<Value, String> = match name.as_str() {
                "getGithubInstallationToken" => Ok(host.get_github_installation_token(&text, args.get(1).cloned()).await.map_or(Value::Null, Value::String)),
                "claimGithubDelivery" => Ok(host.claim_github_delivery(&text).await),
                "listGithubInstallations" => host.list_github_installations().await.map_err(|error| error.to_string()),
                "unbindGithubInstallation" => host.unbind_github_installation(args.first().unwrap_or(&Value::Null)).await.map_err(|error| error.to_string()),
                "hasLiveGithubBinding" => Ok(Value::Bool(host.with(|core| core.has_live_github_binding()).await.unwrap_or(false))),
                "createGithubInstallUrl" => host.create_github_install_url(None).await.map_err(|error| error.to_string()),
                other => panic!("unknown call {other}"),
            };
            lock(&results).push(match answer {
                Ok(value) => json!({"label": label, "value": value}),
                Err(error) => json!({"label": label, "error": error}),
            });
        });
    }

    fn github_set(&mut self, step: &Value) {
        let args = step.list("args");
        match step.text("fn").unwrap_or_default() {
            "setGithubRepos" => self.host.set_github_repos(args.first().and_then(Value::as_array).cloned().unwrap_or_default()),
            "setGithubInstallations" => self.host.set_github_installations(args.first().and_then(Value::as_array).cloned().unwrap_or_default()),
            "setGithubAllowUserTokenProof" => self.host.set_github_allow_user_token_proof(args.first().is_some_and(|on| on.as_bool() == Some(true))),
            other => panic!("unknown call {other}"),
        }
    }

    async fn record(&mut self) -> Value {
        let (dials, hooks, served, mut signals) = {
            let stage = lock(&self.stage);
            (stage.dials.clone(), stage.hooks.clone(), stage.served.clone(), stage.signals.clone())
        };
        signals.sort();
        let mut wire = json!({});
        self.wire.sort_by_key(|(socket, _)| *socket);
        for (socket, lines) in &self.wire {
            let lines: Vec<String> = lines.iter().map(|line| if line.starts_with("text:{") { normalize(line) } else { line.clone() }).collect();
            wire[socket.to_string()] = json!(lines);
        }
        let pressure = self.host.pressure().await;
        let pressure = pressure.map_or(
            Value::Null,
            |p| json!({"level": p.level, "bufferedBytes": p.buffered_bytes, "queuedBytes": p.queued_bytes, "rttMs": p.rtt_ms, "congested": p.congested}),
        );
        let results = lock(&self.results).clone();
        json!({
            "dials": dials,
            "wire": wire,
            "hooks": hooks.iter().map(|line| normalize(line)).collect::<Vec<_>>(),
            "served": served,
            "signals": signals,
            "results": results,
            "connected": self.host.connected(),
            "taken": self.host.taken(),
            "pressure": pressure,
        })
    }

    /// The sockets the scenario made dead.
    pub fn dead(&self) -> &[usize] {
        &self.dead_ever
    }

    /// Stops the link.
    pub fn stop(&self) {
        self.host.stop();
    }
}
