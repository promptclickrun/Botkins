//! A field of the workspace that takes long to make keeps nobody waiting who writes.
//!
//! They talk over the control socket, which Windows has none of.

#![cfg(unix)]

mod common;

use std::{
    io,
    path::Path,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use bk_base::{Map, Value, json, now_ms};
use bk_core::Workspace;
use bk_state::{Bot, Chat, Doc, Message, Run, Step, Store};
use bk_teamwork::{Hub, port::Ports};
use common::Harness;

/// Holds the maker of a field where it is until the test lets it go on.
struct Gate {
    armed: AtomicBool,
    reached: (mpsc::Sender<()>, Mutex<mpsc::Receiver<()>>),
    open: (mpsc::Sender<()>, Mutex<mpsc::Receiver<()>>),
}

impl Gate {
    fn new() -> Arc<Self> {
        let pair = || {
            let (send, receive) = mpsc::channel();
            (send, Mutex::new(receive))
        };
        Arc::new(Self { armed: AtomicBool::new(false), reached: pair(), open: pair() })
    }

    /// The first who comes after it was armed waits here.
    fn pass(&self) {
        if self.armed.swap(false, Ordering::SeqCst) {
            self.reached.0.send(()).unwrap();
            let _ = self.open.1.lock().unwrap().recv_timeout(Duration::from_secs(10));
        }
    }

    /// Writes in another chat while the maker is held here, and lets it go on only after that write is done, or after three
    /// seconds in which it wasn't. It stays held long enough for the log to call it slow.
    fn write_meanwhile(&self, ws: &Arc<Workspace>) {
        self.reached.1.lock().unwrap().recv_timeout(Duration::from_secs(10)).expect("the field is being made");
        let (ws, (send, wrote)) = (ws.clone(), mpsc::channel());
        thread::spawn(move || {
            let began = Instant::now();
            ws.write().chat_mut("other").unwrap().messages.push(Message::new("user", "hello", now_ms()));
            let _ = send.send(began.elapsed());
        });
        let wrote = wrote.recv_timeout(Duration::from_secs(3));
        thread::sleep(Duration::from_millis(300));
        self.open.0.send(()).unwrap();
        let took = wrote.expect("the write waited until the field was made");
        eprintln!("the write in another chat took {took:?} while the field was being made");
        assert!(took < Duration::from_millis(250), "the write took {took:?}");
    }
}

/// What the host's log was told, in the whole test program.
#[derive(Clone, Default)]
struct Told(Arc<Mutex<Vec<u8>>>);

impl io::Write for Told {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Told {
    fn listen() -> Self {
        static TOLD: OnceLock<Told> = OnceLock::new();
        TOLD.get_or_init(|| {
            let told = Told::default();
            let writer = told.clone();
            tracing_subscriber::fmt().with_ansi(false).with_writer(move || writer.clone()).init();
            told
        })
        .clone()
    }

    /// The line that says this field was slow to make.
    fn slow(&self, field: &str) -> String {
        let said = String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned();
        let wanted = format!("[slow] {field} took ");
        said.lines().find(|line| line.contains(&wanted)).unwrap_or_else(|| panic!("nothing about {field} in: {said}")).to_owned()
    }
}

fn chat(id: &str) -> Chat {
    Chat { id: id.into(), bot_id: "ada".into(), title: Some(id.into()), ..Chat::default() }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_slow_field_holds_up_nobody_who_writes() {
    let told = Told::listen();
    let gate = Gate::new();
    let maker = gate.clone();
    let host = Arc::new(
        Harness::with(
            |registry| {
                registry.show("childWork", &["runs", "chats"], move |_, _| {
                    assert!(!Store::is_held());
                    maker.pass();
                    json!([{"id": "w2", "chatId": "work", "status": "done", "state": "review"}, {"id": "w1", "chatId": "other", "status": "running"}])
                });
            },
            |terminal| terminal,
        )
        .await,
    );
    host.ws.write().add_chat(chat("work"));
    host.ws.write().add_chat(chat("other"));

    gate.armed.store(true, Ordering::SeqCst);
    let listing = {
        let host = host.clone();
        tokio::spawn(async move { host.call("workers.list", vec![]).await })
    };
    gate.write_meanwhile(&host.ws);

    let listed = listing.await.unwrap().unwrap();
    assert_eq!(listed, json!([{"id": "w2", "chatId": "work", "status": "review"}, {"id": "w1", "chatId": "other", "status": "running"}]));
    let line = told.slow("childWork");
    assert!(line.contains("bk-control/src/chatmore.rs:") && line.ends_with("with the state free"), "{line}");
}

/// What changes with every word of a turn is made with the state held, as the window and the Link make it.
#[tokio::test]
async fn what_is_made_of_running_turns_is_made_beside_them() {
    let host = Harness::with(
        |registry| {
            registry.show(
                "queued",
                &["queues", "pendingMessages", "live", "chats"],
                |_, _| json!({"other": [{"id": "q", "text": if Store::is_held() { "held" } else { "free" }}]}),
            );
        },
        |terminal| terminal,
    )
    .await;
    host.ws.write().add_chat(chat("other"));
    assert_eq!(host.call("chats.queue", vec![json!("other")]).await.unwrap()[0]["text"], json!("held"));
    // A field that no feature shows is none.
    assert_eq!(host.call("workers.list", vec![]).await.unwrap(), json!([]));
}

const TURNS: usize = 12;
const STEPS: usize = 600;

/// Finished turns of today, each with a helper whose steps are on disk, and a chat beside them.
async fn saved(dir: &Path, now: i64) {
    let store = Store::open(&dir.join("data"), bk_state::Options::default()).unwrap();
    store.write().bots_mut().push(Bot::from_map(Map::from_iter([("id".into(), "ada".into()), ("name".into(), "Ada".into())])));
    store.write().add_chat(chat("work"));
    store.write().add_chat(chat("other"));
    for at in 0..TURNS {
        let time = now - (TURNS - at) as i64 * 60_000;
        let helper = format!("h{at}");
        let mut run = Run { id: format!("r{at}"), chat_id: "work".into(), time, finished: Some(time + 1000), status: "Done".into(), ..Run::default() };
        run.extra.insert(
            "agents".into(),
            json!([{"id": helper, "name": "Helper", "status": "Done", "started": time, "finished": time + 1000, "result": "hunter2"}]),
        );
        for step in 0..STEPS {
            let mut step = Step { id: format!("s{step}"), label: Some(format!("Step {step} hunter2")), status: Some("Done".into()), ..Step::default() };
            step.extra.insert("agentId".into(), helper.clone().into());
            run.steps.push(step);
        }
        store.write().add_run(run);
    }
    store.stop().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_first_list_of_workers_holds_up_nobody_who_writes() {
    let told = Told::listen();
    let dir = tempfile::tempdir().unwrap();
    let now = now_ms();
    saved(dir.path(), now).await;
    let gate = Gate::new();
    let ports = |gate: Arc<Gate>| Ports {
        scrub: Arc::new(move |text: &str| {
            gate.pass();
            text.replace("hunter2", "[hidden]")
        }),
        ..Ports::default()
    };
    let maker = gate.clone();
    let host = Arc::new(Harness::over(dir, |ws, registry| Hub::new(ports(maker)).install(ws, registry), |terminal| terminal, |options| options).await);
    #[cfg(debug_assertions)]
    let before = (host.ws.store().step_page_reads(), host.ws.store().step_page_reads_held());

    gate.armed.store(true, Ordering::SeqCst);
    let listing = {
        let host = host.clone();
        tokio::spawn(async move { host.call("workers.list", vec![]).await })
    };
    gate.write_meanwhile(&host.ws);
    let listed = listing.await.unwrap().unwrap();
    told.slow("childWork");

    #[cfg(debug_assertions)]
    {
        let (read, held) = (host.ws.store().step_page_reads(), host.ws.store().step_page_reads_held());
        assert!(read > before.0, "the steps were on disk");
        assert_eq!(held, before.1, "pages of steps were read while everyone waited");
    }
    let rows = listed.as_array().unwrap();
    let ids: Vec<&str> = rows.iter().map(|row| row["id"].as_str().unwrap()).collect();
    assert_eq!(ids, (0..TURNS).rev().map(|at| format!("h{at}")).collect::<Vec<_>>());
    assert!(!listed.to_string().contains("hunter2"), "a secret is in the list");
    assert_eq!((&rows[0]["steps"], &rows[0]["latest"]["label"]), (&json!(STEPS), &json!(format!("Step {} [hidden]", STEPS - 1))));
    // Made with the state held by a host that kept nothing, the list is the same one.
    let again = Hub::new(ports(Gate::new())).child_work_list(&host.ws, &host.ws.read(), now_ms());
    assert_eq!(listed, Value::Array(again));
    // One worker is found in the same list.
    assert_eq!(host.call("workers.show", vec![json!("h3")]).await.unwrap()["result"], json!("[hidden]"));
}
