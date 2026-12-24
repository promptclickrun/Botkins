//! The live loop with a stand-in display and a stand-in channel, command by command. Ported from desktop/test/computer-stream.test.mjs.

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Result, Value, json};
use bk_computer::{Abort, stream::LIVE_SYSTEM};
use bk_computer::{
    Signal,
    display::{Capture, LiveDisplay, Validate},
    stream::{
        Command, Deltas, LineRequest, Lines, LiveChannel, LiveFrame, Opening, StreamOutcome, StreamRun, computer_command, incremental_computer_channel,
        run_computer_stream,
    },
};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio::sync::{Notify, mpsc};

fn click(frame: u64) -> Value {
    json!({"action": "click", "x": 0.2, "y": 0.7, "reason": "Open the requested document", "frame": frame})
}

fn done(frame: u64) -> Value {
    json!({"action": "done", "frame": frame, "reason": "Document open"})
}

#[derive(Clone, Copy, PartialEq)]
enum Sends {
    /// Posts the input and the screen shows something else afterwards.
    Moves,
    /// Posts the input and nothing changes.
    Plain,
    /// Posts the input and says it could not be verified.
    Fails,
    /// Posts the input and, a moment later, the connection fails.
    Breaks,
}

type OnCommand = Arc<dyn Fn(Value, Value) -> BoxFuture<()> + Send + Sync>;
type OnSteer = Arc<dyn Fn(String) + Send + Sync>;
type OnError = Arc<dyn Fn(Error) + Send + Sync>;

struct Sim {
    view: Mutex<String>,
    captured: AtomicUsize,
    frames: Mutex<Vec<u64>>,
    writes: Mutex<Vec<Vec<Value>>>,
    results: Mutex<Vec<(Value, Value)>>,
    closed: AtomicUsize,
    texts: Mutex<Vec<String>>,
    command: Mutex<Option<OnCommand>>,
    error: Mutex<Option<OnError>>,
    steer: Mutex<Option<OnSteer>>,
    ready: Notify,
    sent: Notify,
    steered: Notify,
    framed: Notify,
    frame_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    sends: Mutex<Sends>,
}

impl Sim {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            view: Mutex::new("first".into()),
            captured: AtomicUsize::new(0),
            frames: Mutex::default(),
            writes: Mutex::default(),
            results: Mutex::default(),
            closed: AtomicUsize::new(0),
            texts: Mutex::default(),
            command: Mutex::default(),
            error: Mutex::default(),
            steer: Mutex::default(),
            ready: Notify::new(),
            sent: Notify::new(),
            steered: Notify::new(),
            framed: Notify::new(),
            frame_hook: Mutex::default(),
            sends: Mutex::new(Sends::Moves),
        })
    }

    fn writes(&self) -> usize {
        self.writes.lock().len()
    }

    fn set_view(&self, view: &str) {
        *self.view.lock() = view.to_owned();
    }

    fn captured(&self) -> usize {
        self.captured.load(Ordering::SeqCst)
    }

    fn closed(&self) -> usize {
        self.closed.load(Ordering::SeqCst)
    }

    fn result(&self, index: usize) -> Value {
        self.results.lock()[index].1.clone()
    }

    /// Hands a command to the session, once the session can take it.
    async fn command(&self, id: impl Into<Value>, command: Value) {
        let id = id.into();
        let handler = loop {
            if let Some(handler) = self.command.lock().clone() {
                break handler;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        };
        handler(id, command).await;
    }

    fn fail(&self, message: &str) {
        let handler = self.error.lock().clone().expect("the channel is open");
        handler(Error::new(message));
    }

    fn steer(&self, text: &str) {
        let handler = self.steer.lock().clone().expect("the session listens");
        handler(text.to_owned());
    }
}

struct Screen(Arc<Sim>);

impl LiveDisplay for Screen {
    fn id(&self) -> String {
        "main".into()
    }
    fn width(&self) -> f64 {
        100.0
    }
    fn height(&self) -> f64 {
        200.0
    }
    fn capture(&self, _: Option<Signal>) -> BoxFuture<Result<Capture>> {
        let sim = self.0.clone();
        Box::pin(async move {
            sim.captured.fetch_add(1, Ordering::SeqCst);
            Ok(Capture { jpeg: sim.view.lock().clone().into_bytes(), width: 100.0, height: 200.0 })
        })
    }
    fn send(&self, events: Vec<Value>, _: Option<Signal>, _: Option<Validate>) -> BoxFuture<Result<()>> {
        let sim = self.0.clone();
        Box::pin(async move {
            sim.writes.lock().push(events);
            let mode = *sim.sends.lock();
            let answer = match mode {
                Sends::Moves => {
                    sim.set_view("second");
                    Ok(())
                }
                Sends::Plain => Ok(()),
                Sends::Fails => Err(Error::new("unverified")),
                Sends::Breaks => {
                    tokio::task::yield_now().await;
                    sim.fail("private-payload");
                    Ok(())
                }
            };
            sim.sent.notify_one();
            answer
        })
    }
    fn close(&self) -> BoxFuture<()> {
        self.0.closed.fetch_add(1, Ordering::SeqCst);
        Box::pin(async {})
    }
}

struct Channel(Arc<Sim>);

impl LiveChannel for Channel {
    fn frame(&self, frame: Arc<LiveFrame>) -> BoxFuture<Result<()>> {
        let sim = self.0.clone();
        Box::pin(async move {
            sim.frames.lock().push(frame.id);
            sim.framed.notify_one();
            let hook = sim.frame_hook.lock().clone();
            if let Some(hook) = hook {
                hook();
            }
            Ok(())
        })
    }
    fn steer(&self, text: String) -> BoxFuture<Result<()>> {
        let sim = self.0.clone();
        Box::pin(async move {
            sim.texts.lock().push(text);
            sim.steered.notify_one();
            Ok(())
        })
    }
    fn result(&self, id: Value, value: Value) -> BoxFuture<Result<()>> {
        let sim = self.0.clone();
        Box::pin(async move {
            sim.results.lock().push((id, value));
            Ok(())
        })
    }
    fn close(&self) -> BoxFuture<()> {
        self.0.closed.fetch_add(1, Ordering::SeqCst);
        Box::pin(async {})
    }
}

type Task = tokio::task::JoinHandle<Result<StreamOutcome>>;

struct Running {
    abort: Abort,
    task: Task,
}

impl Running {
    async fn finish(self) -> StreamOutcome {
        tokio::time::timeout(Duration::from_secs(5), self.task).await.expect("the session ends").expect("the task").expect("an outcome")
    }
}

/// Opens a session; `open` gives the channel instead of the plain one.
fn run(sim: &Arc<Sim>, tweak: impl FnOnce(&mut StreamRun), open: Option<MakeChannel>) -> Running {
    let abort = Abort::new();
    let mut config = StreamRun::new(Arc::new(Screen(sim.clone())), "Open the document".into(), abort.signal());
    config.interval = 4;
    config.idle_interval = 12;
    config.timeout = Some(2000);
    config.approve = Arc::new(|_, _| Box::pin(async { Ok(true) }));
    config.judge = Arc::new(|_, _| Box::pin(async { Ok(true) }));
    let hold = sim.clone();
    config.subscribe = Some(Box::new(move |callback| {
        *hold.steer.lock() = Some(callback);
        hold.ready.notify_one();
        Box::new(|| {})
    }));
    let hold = sim.clone();
    config.open = Box::new(move |opening| {
        *hold.command.lock() = Some(opening.on_command.clone());
        *hold.error.lock() = Some(opening.on_error.clone());
        let channel = match open {
            Some(make) => make(opening),
            None => Arc::new(Channel(hold)),
        };
        Box::pin(async move { Ok(channel) })
    });
    tweak(&mut config);
    Running { abort, task: tokio::spawn(run_computer_stream(config)) }
}

fn approver(f: impl Fn() -> bool + Send + Sync + 'static) -> Approve {
    Arc::new(move |_, _| {
        let answer = f();
        Box::pin(async move { Ok(answer) })
    })
}

/// A model that answers in lines: `script` runs for each request and sends what the model says, piece by piece.
type Script = Arc<dyn Fn(usize, LineRequest, mpsc::UnboundedSender<Result<String>>) -> BoxFuture<()> + Send + Sync>;
type MakeChannel = Arc<dyn Fn(Opening) -> Arc<dyn LiveChannel> + Send + Sync>;
type Approve = Arc<dyn Fn(Command, Signal) -> BoxFuture<Result<bool>> + Send + Sync>;

struct Scripted(mpsc::UnboundedReceiver<Result<String>>);

impl Deltas for Scripted {
    fn next(&mut self) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Option<String>>> + Send + '_>> {
        Box::pin(async move {
            match self.0.recv().await {
                Some(Ok(text)) => Ok(Some(text)),
                Some(Err(error)) => Err(error),
                None => Ok(None),
            }
        })
    }
}

fn incremental(script: Script) -> MakeChannel {
    let count = Arc::new(AtomicUsize::new(0));
    Arc::new(move |opening| {
        let (script, count) = (script.clone(), count.clone());
        let lines: Lines = Arc::new(move |request| {
            let (send, receive) = mpsc::unbounded_channel();
            let (script, number) = (script.clone(), count.fetch_add(1, Ordering::SeqCst) + 1);
            tokio::spawn(async move { script(number, request, send).await });
            Box::new(Scripted(receive))
        });
        Arc::new(incremental_computer_channel(lines, LIVE_SYSTEM, &opening))
    })
}

fn frame_of(request: &LineRequest) -> u64 {
    serde_json::from_str::<Value>(&request.prompt).expect("JSON").at("frame").as_u64().expect("a frame")
}

async fn until(what: &str, mut ready: impl FnMut() -> bool) {
    for _ in 0..2000 {
        if ready() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    panic!("never: {what}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn observations_continue_while_waiting_for_commands_and_only_changed_frames_are_published() {
    let sim = Sim::new();
    let running = run(&sim, |_| {}, None);
    sim.ready.notified().await;
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(sim.captured() > 1);
    assert_eq!(*sim.frames.lock(), vec![1]);
    sim.set_view("third");
    until("a changed frame", || sim.frames.lock().len() == 2).await;
    sim.command("old", click(1)).await;
    assert_eq!(sim.result(0).text("status"), Some("stale"));
    assert_eq!(sim.writes(), 0);
    sim.command("new", click(2)).await;
    assert_eq!(sim.result(1).at("changed"), &Value::Bool(true));
    sim.command("ok", done(3)).await;
    let outcome = running.finish().await;
    assert_eq!((outcome.status, outcome.actions), ("completed", 1));
    assert_eq!(sim.closed(), 2);
    let count = sim.captured();
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(sim.captured(), count, "nothing is captured once the session is over");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_first_complete_command_runs_before_the_model_finishes_and_a_stale_continuation_cannot_click() {
    let sim = Sim::new();
    let written = Arc::new(Notify::new());
    let seen = sim.clone();
    let wrote = written.clone();
    let continued = Arc::new(AtomicUsize::new(0));
    let tail = continued.clone();
    let script: Script = Arc::new(move |number, request, send| {
        let (sim, written, tail) = (seen.clone(), wrote.clone(), tail.clone());
        Box::pin(async move {
            assert_eq!(request.images.len(), 1);
            let id = frame_of(&request);
            if number == 1 {
                let line = click(id).to_string();
                send.send(Ok(line[..14].to_owned())).expect("open");
                tokio::time::sleep(Duration::from_millis(30)).await;
                assert_eq!(sim.writes(), 0, "half a line is not a command");
                send.send(Ok(format!("{}\n", &line[14..]))).expect("open");
                written.notified().await;
                until("the stale request is stopped", || request.signal.is_aborted()).await;
                tail.store(1, Ordering::SeqCst);
                let _ = send.send(Ok(format!("{line}\n")));
            } else {
                let _ = send.send(Ok(format!("{}\n", done(id))));
            }
        })
    });
    let hold = sim.clone();
    let open = incremental(script);
    let running = run(&sim, |_| {}, Some(open));
    let _ = hold;
    // The write finishes: the script may go on with its stale line.
    let sent = sim.clone();
    let release = written.clone();
    tokio::spawn(async move {
        sent.sent.notified().await;
        release.notify_one();
    });
    let outcome = running.finish().await;
    assert_eq!(outcome.status, "completed");
    assert_eq!(sim.writes(), 1);
    assert_eq!(continued.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn screen_changes_during_permission_review_invalidate_the_original_action() {
    let sim = Sim::new();
    let moved = sim.clone();
    let running = run(
        &sim,
        |config| {
            config.approve = approver(move || {
                moved.set_view("unrelated window");
                true
            })
        },
        None,
    );
    sim.ready.notified().await;
    sim.command("old", click(1)).await;
    assert_eq!(sim.result(0).text("status"), Some("stale"));
    assert_eq!(sim.writes(), 0);
    let mut pause = done(2);
    pause["action"] = "pause".into();
    sim.command("stop", pause).await;
    assert_eq!(running.finish().await.status, "paused");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn steering_interrupts_a_pending_permission_clears_previous_commands_and_reads_the_corrected_screen() {
    let sim = Sim::new();
    let entered = Arc::new(Notify::new());
    let told = entered.clone();
    let running = run(
        &sim,
        |config| {
            config.approve = Arc::new(move |_, signal| {
                let told = told.clone();
                Box::pin(async move {
                    told.notify_one();
                    signal.stopped().await;
                    Err(Error::new("aborted"))
                })
            })
        },
        None,
    );
    sim.ready.notified().await;
    let pending = {
        let sim = sim.clone();
        tokio::spawn(async move { sim.command(1, click(1)).await })
    };
    entered.notified().await;
    sim.steer("Use the other document");
    until("the correction reaches the model", || sim.texts.lock().iter().any(|text| text.contains("other document"))).await;
    pending.await.expect("the command ends");
    assert_eq!(sim.writes(), 0);
    let last = *sim.frames.lock().last().expect("a frame");
    sim.command(2, done(last)).await;
    assert_eq!(running.finish().await.status, "completed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn owner_takeover_aborts_idle_capture_and_stops_new_commands_without_replaying_an_input() {
    let sim = Sim::new();
    let running = run(&sim, |_| {}, None);
    sim.ready.notified().await;
    running.abort.abort(Error::new("The operation was aborted."));
    let ended = tokio::time::timeout(Duration::from_secs(5), running.task).await.expect("ends").expect("the task");
    assert!(ended.is_err());
    sim.command("late", click(1)).await;
    assert_eq!(sim.closed(), 2);
    assert_eq!(sim.writes(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn duplicate_delivery_a_declined_action_or_an_uncertain_send_all_stop_without_another_click() {
    for mode in ["duplicate", "denied", "uncertain"] {
        let sim = Sim::new();
        let allow = mode != "denied";
        let running = run(&sim, |config| config.approve = approver(move || allow), None);
        sim.ready.notified().await;
        if mode == "uncertain" {
            *sim.sends.lock() = Sends::Fails;
        }
        sim.command("one", click(1)).await;
        if mode == "duplicate" {
            sim.command("one", click(2)).await;
        }
        assert_eq!(running.finish().await.status, "paused", "{mode}");
        assert_eq!(sim.writes(), if mode == "denied" { 0 } else { 1 }, "{mode}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn channel_failures_and_malformed_commands_have_distinct_safe_pause_summaries() {
    for mode in ["channel", "command", "json"] {
        let sim = Sim::new();
        let open = (mode == "json").then(|| {
            let script: Script = Arc::new(|_, _, send| {
                Box::pin(async move {
                    let _ = send.send(Ok("private-payload".to_owned()));
                })
            });
            incremental(script)
        });
        let running = run(&sim, |_| {}, open);
        sim.ready.notified().await;
        if mode == "channel" {
            sim.fail("private-payload");
        }
        if mode == "command" {
            let mut bad = click(1);
            bad["action"] = "private-payload".into();
            sim.command("a", bad).await;
        }
        let result = running.finish().await;
        assert_eq!(result.status, "paused", "{mode}");
        let expected = if mode == "channel" { "model connection" } else { "invalid command" };
        assert!(result.summary.contains(expected), "{mode}: {}", result.summary);
        assert!(!result.summary.contains("private-payload"), "{mode}");
        assert_eq!(sim.writes(), 0, "{mode}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pause_on_the_first_upload_survives_the_startup_abort_and_closes_both_resources() {
    let sim = Sim::new();
    let hook = sim.clone();
    *sim.frame_hook.lock() = Some(Arc::new(move || hook.fail("private-payload")));
    let result = run(&sim, |_| {}, None).finish().await;
    assert_eq!(result.status, "paused");
    assert!(result.summary.contains("model connection"), "{}", result.summary);
    assert_eq!(sim.closed(), 2);
    assert!(sim.texts.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_connection_failure_during_input_keeps_the_uncertain_dispatch_warning() {
    let sim = Sim::new();
    *sim.sends.lock() = Sends::Breaks;
    let running = run(&sim, |_| {}, None);
    sim.ready.notified().await;
    sim.command("a", click(1)).await;
    let result = running.finish().await;
    assert_eq!(result.summary, "Input may have reached the screen. Check the current state before continuing.");
    assert_eq!(sim.writes(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_same_observation_cannot_authorize_two_commands_even_when_the_screen_looks_unchanged() {
    let sim = Sim::new();
    *sim.sends.lock() = Sends::Plain;
    let running = run(&sim, |_| {}, None);
    sim.ready.notified().await;
    tokio::join!(sim.command(1, click(1)), sim.command(2, click(1)));
    assert_eq!(sim.writes(), 1);
    assert_eq!(sim.result(1).text("status"), Some("stale"));
    sim.command(3, done(2)).await;
    assert_eq!(running.finish().await.status, "paused");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unchanged_screen_cannot_silently_repeat_a_dispatch_with_a_fresh_frame_number() {
    let sim = Sim::new();
    *sim.sends.lock() = Sends::Plain;
    let running = run(&sim, |_| {}, None);
    sim.ready.notified().await;
    sim.command("a", click(1)).await;
    sim.command("b", click(2)).await;
    assert_eq!(running.finish().await.status, "paused");
    assert_eq!(sim.writes(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_changed_screen_preempts_incomplete_output_without_forwarding_a_stale_continuation() {
    let sim = Sim::new();
    let view = sim.clone();
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = calls.clone();
    let script: Script = Arc::new(move |number, request, send| {
        let (view, counted) = (view.clone(), counted.clone());
        Box::pin(async move {
            counted.fetch_add(1, Ordering::SeqCst);
            let id = frame_of(&request);
            if number == 1 {
                let _ = send.send(Ok("{\"frame\":1,".to_owned()));
                view.set_view("changed");
                until("the request is stopped", || request.signal.is_aborted()).await;
                let _ = send.send(Ok(format!("{}\n", click(1))));
            } else {
                let _ = send.send(Ok(format!("{}\n", done(id))));
            }
        })
    });
    let outcome = run(&sim, |_| {}, Some(incremental(script))).finish().await;
    assert_eq!(outcome.status, "completed");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(sim.writes(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_negative_decision_withdraws_a_pending_owner_prompt_without_waiting_for_its_answer() {
    let sim = Sim::new();
    let asked = Arc::new(Notify::new());
    let dismissed = Arc::new(Notify::new());
    let (wait, ask) = (asked.clone(), asked.clone());
    let (gone, note) = (dismissed.clone(), dismissed.clone());
    let running = run(
        &sim,
        |config| {
            config.judge = Arc::new(move |_, _| {
                let wait = wait.clone();
                Box::pin(async move {
                    wait.notified().await;
                    Ok(false)
                })
            });
            config.approve = Arc::new(move |_, gate| {
                let (ask, note) = (ask.clone(), note.clone());
                Box::pin(async move {
                    // The prompt stays open: only its gate tells it that the decision was no.
                    tokio::spawn(async move {
                        gate.stopped().await;
                        note.notify_one();
                    });
                    ask.notify_one();
                    std::future::pending().await
                })
            });
        },
        None,
    );
    sim.ready.notified().await;
    sim.command(1, click(1)).await;
    gone.notified().await;
    assert_eq!(running.finish().await.status, "paused");
    assert_eq!(sim.writes(), 0);
}

#[test]
fn the_strict_command_decoder_rejects_arbitrary_targets_invalid_points_multi_event_input_and_unknown_actions() {
    for patch in [
        json!({"action": "shell"}),
        json!({"host": "elsewhere"}),
        json!({"x": -1}),
        json!({"y": null}),
        json!({"frame": 1.4}),
        json!({"frame": 0}),
        json!({"action": "__proto__"}),
    ] {
        let mut command = click(1);
        for (key, value) in patch.as_object().expect("an object") {
            command[key.as_str()] = value.clone();
        }
        assert!(computer_command(&command).is_err(), "{patch}");
    }
    let mut text = done(1);
    text["action"] = "text".into();
    text["text"] = "a\nb".into();
    assert!(computer_command(&text).is_err());
    assert_eq!(computer_command(&click(1)).expect("valid").event, Some(json!({"type": "click", "x": 0.2, "y": 0.7})));
}
