//! The workspace as the host starts it, in a process of its own, with stand-ins for the harness and
//! for the process at the edge. Each is a real connection on the hub's socket. The stand-in edge
//! listens nowhere, and the workspace gets a home of its own, so nothing of the person's is read.

use std::{
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use async_trait::async_trait;
use bk_host::workspace_role::{CALL, METHODS, SHOW};
use bk_ipc::{BoxFuture, Handler, Incoming, Peer, RpcError, reply};
use bk_linkclient::{
    client::{LinkClient, LinkOptions},
    enroll::pair,
    error::Failure,
    keys::PairDevice,
    pairing::PairTarget,
    wire::{Fetch, Request, Response, split_url},
};
use bk_proto::{
    ctl,
    edge::{self, Answer, Listen, Listening, Webhook, ask, call},
    role::{HOST_STOPPING, Role},
    session::{Told, call as session, tell},
};
use bk_rt::Paths;
use parking_lot::Mutex;
use serde_json::{Value, json, value::RawValue};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

const BOOT: &str = "a-made-up-secret-of-this-start";

/// The host's program. A workspace fetches market lists and the like as it starts, and tests use no
/// network: on macOS it runs where only this computer can be reached.
fn program() -> Command {
    let host = env!("CARGO_BIN_EXE_botkins-host");
    if !cfg!(target_os = "macos") {
        return Command::new(host);
    }
    let here_only = r#"(version 1)(allow default)(deny network-outbound (remote ip))(allow network-outbound (remote ip "localhost:*"))"#;
    let mut command = Command::new("/usr/bin/sandbox-exec");
    command.args(["-p", here_only, host]);
    command
}

/// A folder whose paths stay short: a socket's path may be no longer than about a hundred bytes. A pipe on Windows is not a path.
fn short_folder() -> tempfile::TempDir {
    let mut builder = tempfile::Builder::new();
    builder.prefix("bk");
    #[cfg(unix)]
    return builder.tempdir_in("/tmp").unwrap();
    #[cfg(windows)]
    return builder.tempdir().unwrap();
}

/// The workspace process, ended with the test.
struct Host {
    root: tempfile::TempDir,
    child: Child,
}

impl Host {
    fn start() -> Self {
        // A socket's path may be no longer than about a hundred bytes.
        let root = short_folder();
        let mut command = program();
        command.arg("--root").arg(root.path()).args(["role", "workspace", "--key-source", "file", "--incomplete", "--trial"]);
        command.env_clear().env("HOME", root.path()).env("PATH", "/usr/bin:/bin").env("BOTKINS_BOOT", BOOT).env("DO_NOT_TRACK", "1");
        // What Windows itself needs, and a home of the test's own there too.
        #[cfg(windows)]
        command
            .env("USERPROFILE", root.path())
            .envs(std::env::vars_os().filter(|(key, _)| ["SystemRoot", "TEMP", "TMP"].iter().any(|name| key.eq_ignore_ascii_case(name))));
        // Nothing of the person's is started. The proxy is a dead end where the network can't be shut.
        for tool in ["CLAUDE", "CODEX", "COPILOT", "OPENCODE"] {
            command.env(format!("BOTKINS_{tool}_BINARY"), "/usr/bin/false");
        }
        for proxy in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] {
            command.env(proxy, "http://127.0.0.1:9");
        }
        let child = command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        Self { root, child }
    }

    fn socket(&self) -> std::path::PathBuf {
        bk_rt::hub::address(&Paths::new(self.root.path()), BOOT)
    }

    /// Connects a stand-in, waiting for the workspace to answer on its socket.
    async fn join(&self, role: Role) -> (Peer, Standin) {
        let standin = Standin::default();
        let taken = bk_rt::hub::connect_with_patience(&self.socket(), role, BOOT, standin.clone(), Duration::from_secs(60)).await;
        (taken.expect("the workspace takes it").0, standin)
    }

    /// The code of the refusal that a connection gets.
    async fn refusal(&self, role: Role, boot: &str) -> Option<String> {
        let Err(refused) = bk_rt::hub::connect(&self.socket(), role, boot, Standin::default()).await else { return None };
        refused.code
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// What a stand-in was asked and told, and when its turns may end.
#[derive(Clone)]
struct Standin {
    heard: Arc<Mutex<Vec<(String, Value)>>>,
    answers: Arc<Semaphore>,
}

impl Default for Standin {
    fn default() -> Self {
        Self { heard: Arc::default(), answers: Arc::new(Semaphore::new(0)) }
    }
}

impl Standin {
    fn all(&self, name: &str) -> Vec<Value> {
        self.heard.lock().iter().filter(|(heard, _)| heard == name).map(|(_, given)| given.clone()).collect()
    }

    fn keep(&self, asked: &Incoming) {
        self.heard.lock().push((asked.method.clone(), asked.parse().unwrap_or_default()));
    }

    /// Waits until it was asked or told this for the `count`th time.
    async fn hears(&self, name: &str, count: usize) -> Value {
        until(&format!("{name} number {count}"), async || self.all(name).len() >= count).await;
        self.all(name)[count - 1].clone()
    }

    /// The turns of chats that it was asked to run.
    fn turns(&self) -> Vec<Value> {
        self.all(session::SEND).into_iter().filter(|sent| !is_on_the_side(sent)).collect()
    }

    async fn turn(&self, count: usize) -> Value {
        until(&format!("turn number {count}"), async || self.turns().len() >= count).await;
        self.turns()[count - 1].clone()
    }
}

/// The workspace also asks on the side, such as for the title of a chat. That is answered at once.
fn is_on_the_side(sent: &Value) -> bool {
    sent["sessionId"].as_str().is_some_and(|id| id.starts_with("summary-"))
}

impl Handler for Standin {
    fn request(&self, asked: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        let me = self.clone();
        me.keep(&asked);
        Box::pin(async move {
            match asked.method.as_str() {
                session::OPEN => reply(&json!({"resumed": false, "harness": "botkins", "model": {}})),
                session::SEND if asked.parse().is_ok_and(|sent| is_on_the_side(&sent)) => reply(&json!({"text": "A title"})),
                session::SEND => {
                    tokio::select! {
                        permit = me.answers.acquire() => permit.unwrap().forget(),
                        () = cancel.cancelled() => return Err(RpcError::cancelled()),
                    }
                    reply(&json!({"text": ""}))
                }
                // As if something else held the usual port, and another one was taken.
                call::LISTEN => reply(&Listening { port: 4101 }),
                call::HELLO => reply(&true),
                _ => reply(&Value::Null),
            }
        })
    }

    fn event(&self, asked: Incoming) -> BoxFuture<()> {
        self.keep(&asked);
        Box::pin(async {})
    }
}

/// Waits until something is so, a limited time.
async fn until(what: &str, mut fits: impl AsyncFnMut() -> bool) {
    let begun = Instant::now();
    while !fits().await {
        assert!(begun.elapsed() < Duration::from_secs(30), "{what}: not in time");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// A command line of the person's.
struct Cli(Peer);

impl Cli {
    async fn call(&self, method: &str, args: Value) -> Value {
        self.0.request(CALL, &json!({"method": method, "args": args})).await.unwrap_or_else(|error| panic!("{method}: {error}"))
    }

    async fn status(&self) -> Value {
        self.0.request(ctl::STATUS, &json!({})).await.expect("the status")
    }

    /// The texts of a chat as it stands.
    async fn said(&self, chat: &str) -> Vec<String> {
        let shown: Value = self.0.request(SHOW, &json!({"names": ["chats"], "chat": chat})).await.expect("the chat");
        shown["messages"].as_array().unwrap().iter().filter_map(|message| message["text"].as_str().map(str::to_owned)).collect()
    }
}

/// Says a whole reply to a turn, as a harness does, and ends it.
async fn answer(peer: &Peer, harness: &Standin, turn: &Value, text: &str) {
    let told = Told {
        session_id: turn["sessionId"].as_str().expect("the session").into(),
        turn: turn["turn"].as_str().expect("the turn").into(),
        kind: "assistant.message".into(),
        data: json!({"messageId": "1", "content": text}),
        ..Told::default()
    };
    peer.event(tell::EVENT, &told).await.expect("the event goes");
    harness.answers.add_permits(1);
}

/// Waits until the harness was told everything a session needs.
async fn is_told(harness: &Standin) {
    for what in [session::SECRETS, session::SETTINGS, session::KEYS] {
        harness.hears(what, 1).await;
    }
}

#[tokio::test]
async fn the_harness_is_told_everything_each_time_it_comes_and_a_turn_it_dies_in_ends() {
    let mut host = Host::start();
    let (peer, first) = host.join(Role::Harness).await;
    is_told(&first).await;
    let cli = Cli(host.join(Role::Cli).await.0);
    until("the workspace counts it", async || cli.status().await["harness"] == true).await;

    let bot = cli.call("addBot", json!([{"name": "Tester", "role": "Helps with tests", "instructions": "Be brief."}])).await;
    let chat = cli.call("createChat", json!([bot])).await;
    let chat = chat.as_str().expect("the chat's id").to_owned();

    // A turn: what is sent comes to the harness, and what the harness says is in the chat.
    cli.call("send", json!([chat, "Hello there"])).await;
    let sent = first.turn(1).await;
    assert!(sent["message"]["prompt"].as_str().unwrap().contains("Hello there"), "{sent}");
    answer(&peer, &first, &sent, "Done as asked.").await;
    until("the answer is in the chat", async || cli.said(&chat).await.iter().any(|text| text == "Done as asked.")).await;
    until("the turn is over", async || cli.status().await["working"] == 0).await;

    // The harness dies in the next one. The turn waits for another, which is told everything before it
    // is asked to run that turn again.
    cli.call("send", json!([chat, "And again"])).await;
    let lost = first.turn(2).await;
    peer.close();
    until("it is gone", async || cli.status().await["harness"] == false).await;
    assert_eq!(cli.status().await["working"], 1);

    let (peer, second) = host.join(Role::Harness).await;
    let again = second.turn(1).await;
    assert_eq!(again["turn"], lost["turn"], "{again}");
    let asked: Vec<String> = second.heard.lock().iter().map(|(name, _)| name.clone()).collect();
    let first_of = |name: &str| asked.iter().position(|heard| heard == name).unwrap_or_else(|| panic!("no {name} in {asked:?}"));
    for told in [session::SECRETS, session::SETTINGS, session::KEYS] {
        assert!(first_of(told) < first_of(session::OPEN), "{asked:?}");
    }
    until("the workspace counts the new one", async || cli.status().await["harness"] == true).await;
    answer(&peer, &second, &again, "Here after all.").await;
    until("the answer is in the chat", async || cli.said(&chat).await.iter().any(|text| text == "Here after all.")).await;
    until("that turn is over", async || cli.status().await["working"] == 0).await;
    assert_eq!(first.turns().len(), 2, "nothing more came the way of the one that is gone");

    let _: bool = cli.0.request(ctl::SHUTDOWN, &json!({})).await.unwrap();
    second.hears(HOST_STOPPING, 1).await;
    until("the workspace ends", async || host.child.try_wait().unwrap().is_some()).await;
    assert!(host.child.wait().unwrap().success());
}

#[tokio::test]
async fn the_edge_is_told_where_to_listen_each_time_it_comes_and_only_who_belongs_is_taken() {
    let host = Host::start();
    let (first, heard) = host.join(Role::Link).await;
    heard.hears(call::HELLO, 1).await;

    // Who has another secret, or a role that nobody serves, gets nothing.
    assert_eq!(host.refusal(Role::Link, "another-secret").await.as_deref(), Some("FORBIDDEN"));
    assert_eq!(host.refusal(Role::Shell, BOOT).await.as_deref(), Some("UNKNOWN_ROLE"));

    // Another service's call of a hook that nobody made.
    let hook = Webhook { route: "nothing".into(), method: "POST".into(), headers: Default::default() };
    let (answer, body): (Answer, _) = first.request_bytes(ask::WEBHOOK, &hook, vec![0, 159, 146, 150].into()).await.unwrap();
    assert_eq!((answer.status, answer.json), (404, true));
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"error": "Webhook route not found."}));

    // Phone access is turned on: the edge is asked to listen. This one only says that it does.
    assert!(heard.all(call::LISTEN).is_empty(), "off until the person turns it on");
    let cli = Cli(host.join(Role::Cli).await.0);
    cli.call("setPhoneLink", json!([true])).await;
    let asked = heard.hears(call::LISTEN, 1).await;
    let asked: Listen = serde_json::from_value(asked).unwrap();
    assert!(asked.announce.is_none() && asked.port != 4101, "a trial isn't announced: {asked:?}");

    // The process at the edge is started again. The new one is asked for the port the old one took.
    first.close();
    let (_second, again) = host.join(Role::Link).await;
    again.hears(call::HELLO, 1).await;
    assert_eq!(again.hears(call::LISTEN, 1).await["port"], 4101);

    // And when the workspace ends, it is told first.
    let _: bool = cli.0.request(ctl::SHUTDOWN, &json!({})).await.unwrap();
    again.hears(HOST_STOPPING, 1).await;
}

/// The way of a phone through the stand-in at the edge: each request goes to the workspace as the real
/// process passes it on, one answer each and no stream.
struct Through {
    edge: Peer,
    heard: Standin,
    calls: AtomicU64,
}

#[async_trait]
impl Fetch for Through {
    async fn send(&self, request: Request) -> Result<Response, Failure> {
        let Some((_, route)) = split_url(&request.url) else { return Err(Failure::transport("no such address")) };
        if route == "hello" {
            let mut hello = self.heard.all(call::HELLO).pop().unwrap_or_default()["hello"].take();
            hello["pairing"] = true.into();
            return Ok(Response::new(200, hello.to_string().into_bytes()));
        }
        let asked = edge::Request {
            call: self.calls.fetch_add(1, Ordering::Relaxed) + 1,
            route: route.into(),
            session: request.header("x-botkins-session").unwrap_or_default().into(),
            from: "10.0.0.7".into(),
            via: edge::Via::Http,
            follow: false,
            pressure: 0.0,
        };
        let asking = self.edge.request_bytes::<_, Answer>(ask::SERVE, &asked, request.body.into());
        let answered = tokio::select! {
            answered = asking => answered,
            () = request.cancel.cancelled() => return Err(Failure::Cancelled),
        };
        let (answer, bytes) = answered.map_err(|error| Failure::transport(error.message))?;
        Ok(Response::new(answer.status, bytes.to_vec()))
    }
}

/// Every field that is shown, as the command line asks for them: each is made while the state is held
/// to read, so one that asks for the state again fails here.
async fn shown_whole(cli: &Cli) -> Value {
    let listed: Value = cli.0.request(METHODS, &json!({})).await.expect("the methods");
    let shown: Value = cli.0.request(SHOW, &json!({"names": []})).await.expect("every field is made");
    let fields = listed["shown"].as_array().expect("the fields");
    assert!(fields.len() > 20, "{fields:?}");
    for field in fields {
        assert!(shown.get(field.as_str().expect("a name")).is_some(), "{field} is not shown");
    }
    shown
}

#[tokio::test]
async fn every_field_is_made_for_the_window_and_for_a_phone_on_the_workspace_as_the_host_puts_it_together() {
    let host = Host::start();
    let (edge, heard) = host.join(Role::Link).await;
    heard.hears(call::HELLO, 1).await;
    let cli = Cli(host.join(Role::Cli).await.0);
    shown_whole(&cli).await;

    // A phone, paired through the edge, that follows the empty workspace: it is sent its parts, those
    // of the Link among them.
    cli.call("setPhoneLink", json!([true])).await;
    heard.hears(call::LISTEN, 1).await;
    let code = cli.call("startPhonePairing", json!([])).await["pairing"]["code"].as_str().expect("a code").to_owned();
    let through = Arc::new(Through { edge, heard, calls: AtomicU64::new(0) });
    let target = PairTarget { hosts: vec!["127.0.0.1:4101".into()], code, ..Default::default() };
    let device = PairDevice { name: "Test phone".into(), platform: "test".into(), ..Default::default() };
    let pairing = pair(through.as_ref(), &target, &device).await.expect("pairing works");
    let told: Arc<Mutex<serde_json::Map<String, Value>>> = Arc::default();
    let parts = told.clone();
    let options = LinkOptions::new(
        through,
        Arc::new(move |changed, _| {
            let changed = serde_json::to_value(changed).expect("the parts");
            parts.lock().extend(changed.as_object().cloned().unwrap_or_default());
            Ok(())
        }),
        Arc::new(|_| {}),
    );
    let phone = LinkClient::new(pairing, options).expect("a client");
    phone.start(false);
    until("the parts of an empty workspace", async || ["meta", "team", "bots", "chats"].iter().all(|part| told.lock().contains_key(*part))).await;

    // With a bot, a chat, a project and a routine.
    let bot = cli.call("addBot", json!([{"name": "Tester", "role": "Helps with tests", "instructions": "Be brief."}])).await;
    let chat = cli.call("createChat", json!([bot])).await;
    cli.call("createProject", json!([{"name": "Garden"}])).await;
    cli.call("createRoutine", json!([{"botId": bot, "name": "Morning", "prompt": "Say hello.", "cadence": {"kind": "daily", "time": "09:00"}}])).await;
    let shown = shown_whole(&cli).await;
    assert_eq!(shown["projects"][0]["name"], "Garden");
    phone.watch(&[chat.as_str().expect("the chat's id").to_owned()], None, None);
    until("the phone is told of them", async || {
        let all = Value::Object(told.lock().clone()).to_string();
        ["Tester", "Garden", "Morning"].iter().all(|name| all.contains(name))
    })
    .await;
    phone.stop();
}
