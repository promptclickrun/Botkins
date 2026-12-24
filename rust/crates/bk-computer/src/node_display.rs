//! A display of a paired computer, seen and controlled from here: one approved, memory-only view per computer. Only the opening request and
//! the writes are jobs; polls read the same view without repeating pixels or audit entries.
//!
//! Both sides: [`open_node_display`] is what a task here does to a paired computer, [`begin_node_view`] is what that computer does for it.
//! Follows computer-node-display.mjs.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Result, Value, js, json, uuid};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tokio::{sync::Mutex as Queue, task::JoinHandle};

use crate::{
    Abort, Screen, Signal,
    computer::ComputerUse,
    display::{Capture, LiveDisplay, OpenOptions, Surface, Validate, open_computer_display},
    neighbours::Injector,
    tasks::{NodeOpen, check_computer_privacy},
};

const ENDED: &str = "Live control ended on the selected computer. Check its screen before continuing.";
/// How long a view stays open with nobody reading it.
const IDLE: Duration = Duration::from_secs(30);

fn required(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(Error::new(ENDED)) }
}

fn digest(frame: &Capture) -> String {
    let mut hash = Sha256::new();
    hash.update(format!("{}x{}:", js::number(frame.width), js::number(frame.height)));
    hash.update(&frame.jpeg);
    hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

// ── the side that looks ───────────────────────────────────────────────────────────────────────────────

struct Node {
    open: NodeOpen,
    me: Arc<crate::neighbours::Neighbours>,
    peer: crate::neighbours::Peer,
    session: String,
    epoch: u64,
    closed: AtomicBool,
    latest: Mutex<Option<(String, Capture)>>,
    display: Mutex<(String, f64, f64)>,
}

impl Node {
    fn guard(&self, key: &str, gate: Option<&Signal>) -> Result<()> {
        self.open.signal.check()?;
        if let Some(gate) = gate {
            gate.check()?;
        }
        (self.open.check)(Some(key))?;
        self.me.remote.require_turn(&self.open.ws, &self.open.turn)?;
        required(self.me.remote.epoch() == self.epoch)
    }

    async fn job(&self, id: &str, operation: &str, params: Value, gate: &Signal) -> Result<Value> {
        let reply = self.me.remote.job(&self.open.turn, &self.peer, id, operation, params, gate.clone()).await?;
        self.guard(if operation == "screen.input" { "node_screen_input" } else { "node_screen_capture" }, Some(gate))?;
        Ok(reply)
    }

    async fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        *self.latest.lock() = None;
        let _ = self.me.remote.call(&self.open.host, "job.cancel", json!({"id": self.session}), self.peer.pin.as_deref()).await;
    }
}

struct NodeDisplay(Arc<Node>);

impl LiveDisplay for NodeDisplay {
    fn id(&self) -> String {
        self.0.display.lock().0.clone()
    }

    fn width(&self) -> f64 {
        self.0.display.lock().1
    }

    fn height(&self) -> f64 {
        self.0.display.lock().2
    }

    fn capture(&self, gate: Option<Signal>) -> BoxFuture<Result<Capture>> {
        let node = self.0.clone();
        Box::pin(async move {
            node.guard("node_screen_capture", gate.as_ref())?;
            required(!node.closed.load(Ordering::SeqCst))?;
            let previous = node.latest.lock().as_ref().map(|(token, _)| token.clone());
            let reply = node
                .me
                .remote
                .call(&node.open.host, "job.status", json!({"id": node.session, "liveFrame": true, "previous": previous}), node.peer.pin.as_deref())
                .await?;
            node.guard("node_screen_capture", gate.as_ref())?;
            let token = reply.text("token");
            required(!node.closed.load(Ordering::SeqCst) && token.is_some())?;
            let token = token.unwrap_or_default().to_owned();
            if json::truthy(reply.at("same")) {
                let latest = node.latest.lock().clone();
                return match latest {
                    Some((held, frame)) if held == token => Ok(frame),
                    _ => Err(Error::new(ENDED)),
                };
            }
            let whole = |key: &str| reply.at(key).as_f64().filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0);
            let jpeg = reply.text("jpeg").filter(|jpeg| js::len(jpeg) <= 780_000);
            required(jpeg.is_some() && whole("width").is_some() && whole("height").is_some())?;
            let bytes = crate::tree::lenient_base64(jpeg.unwrap_or_default());
            required(bytes.len() > 3 && bytes[0] == 255 && bytes[1] == 216)?;
            let frame = Capture { jpeg: bytes, width: whole("width").unwrap_or_default(), height: whole("height").unwrap_or_default() };
            *node.latest.lock() = Some((token, frame.clone()));
            Ok(frame)
        })
    }

    fn send(&self, events: Vec<Value>, gate: Option<Signal>, validate: Option<Validate>) -> BoxFuture<Result<()>> {
        let node = self.0.clone();
        Box::pin(async move {
            node.guard("node_screen_input", gate.as_ref())?;
            if let Some(validate) = &validate {
                validate()?;
            }
            let frame = node.latest.lock().as_ref().map(|(token, _)| token.clone());
            required(!node.closed.load(Ordering::SeqCst) && frame.is_some())?;
            let display = node.display.lock().0.clone();
            let gate = gate.unwrap_or_else(Signal::never);
            let response =
                node.job(&uuid(), "screen.input", json!({"session": node.session, "display": display, "frame": frame, "events": events}), &gate).await?;
            required(response.at("sent") == &Value::Bool(true))
        })
    }

    fn close(&self) -> BoxFuture<()> {
        let node = self.0.clone();
        Box::pin(async move { node.close().await })
    }
}

/// Opens the display of a paired computer for a task: the computer must offer live control and be the one that was named.
pub async fn open_node_display(neighbours: &crate::neighbours::Neighbours, open: NodeOpen) -> Result<Arc<dyn LiveDisplay>> {
    let me = Arc::new(neighbours.clone());
    let epoch = me.remote.epoch();
    let shell = Node {
        open,
        me: me.clone(),
        peer: Default::default(),
        session: uuid(),
        epoch,
        closed: AtomicBool::new(false),
        latest: Mutex::new(None),
        display: Mutex::new((String::new(), 0.0, 0.0)),
    };
    shell.guard("node_screen_info", None)?;
    let peer = me.remote.peer(&shell.open.host).await?;
    shell.guard("node_screen_info", None)?;
    if !peer.online || peer.pin.is_none() || peer.server_id != shell.open.host || !peer.live {
        return Err(Error::new("Update the selected node and enable Computer use there before using real-time control."));
    }
    let node = Arc::new(Node { peer, ..shell });
    let attempt = async {
        let view = node.job(&node.session, "screen.live", json!({"display": node.open.display}), &node.open.signal).await?;
        let shown = view.filled("display").map(str::to_owned);
        required(shown.is_some() && node.open.display.as_deref().is_none_or(|display| display.is_empty() || Some(display) == shown.as_deref()))?;
        *node.display.lock() = (shown.unwrap_or_default(), view.at("width").as_f64().unwrap_or_default(), view.at("height").as_f64().unwrap_or_default());
        Ok::<(), Error>(())
    }
    .await;
    if let Err(error) = attempt {
        node.close().await;
        return Err(error);
    }
    Ok(Arc::new(NodeDisplay(node)))
}

// ── the side that is looked at ───────────────────────────────────────────────────────────────────────

/// The computer that is looked at and controlled by another: what it gives to the view.
pub trait NodeHost: Send + Sync {
    fn computer(&self) -> Arc<ComputerUse>;
    /// Whether this computer takes part in paired control.
    fn enabled(&self) -> bool;
    fn paused(&self) -> bool;
    /// The screen, and what posts input on it.
    fn screen(&self) -> Option<Arc<dyn Screen>>;
    fn injector(&self) -> Option<Arc<dyn Injector>>;
    /// The one view that is open now.
    fn current(&self) -> Option<Arc<NodeView>>;
    fn set_current(&self, view: Option<Arc<NodeView>>);
}

/// What was asked of this computer: which computer asked, for which bot, and for which display.
#[derive(Clone, Debug)]
pub struct NodeRow {
    pub host: String,
    pub source_bot_id: String,
    pub display: Option<String>,
}

/// A command from the paired computer: the frame it is grounded on, and the events.
#[derive(Clone, Debug)]
pub struct NodeJob {
    pub host: String,
    pub source_bot_id: String,
    pub display: String,
    pub frame: String,
    pub events: Vec<Value>,
}

/// One approved view, in memory only.
pub struct NodeView {
    host: Arc<dyn NodeHost>,
    row: NodeRow,
    device: Mutex<Option<Arc<dyn LiveDisplay>>>,
    controller: Abort,
    timer: Mutex<Option<JoinHandle<()>>>,
    last: Mutex<Option<(String, String)>>,
    reading: AtomicBool,
    writing: AtomicBool,
    draining: Queue<()>,
    shut: AtomicBool,
}

fn live_check(host: &Arc<dyn NodeHost>) -> Result<()> {
    let computer = host.computer();
    required(host.enabled() && !host.paused() && computer.workspace().is_ok_and(|ws| !ws.is_closing()) && computer.enabled() && !computer.controlling())?;
    let ws = computer.workspace()?;
    check_computer_privacy(&ws, &computer.neighbours)
}

/// Opens the view of a display for a paired computer: the first and every later look.
pub async fn begin_node_view(host: Arc<dyn NodeHost>, row: NodeRow, signal: Signal) -> Result<(Arc<NodeView>, Value)> {
    live_check(&host)?;
    required(host.current().is_none())?;
    let screen = host.screen().ok_or_else(|| Error::new("Viewing the screen isn't available on this computer."))?;
    let computer = host.computer();
    let view = Arc::new(NodeView {
        host: host.clone(),
        row: row.clone(),
        device: Mutex::new(None),
        controller: Abort::new(),
        timer: Mutex::new(None),
        last: Mutex::new(None),
        reading: AtomicBool::new(false),
        writing: AtomicBool::new(false),
        draining: Queue::new(()),
        shut: AtomicBool::new(false),
    });
    host.set_current(Some(view.clone()));
    computer.set_paired_view(&view);
    let opened = async {
        signal.check()?;
        let options = OpenOptions {
            display: row.display.clone().map(Value::String),
            signal: Some(Signal::any(&[&signal, &view.controller.signal()])),
            max_width: Some(1100.0),
            quality: Some(52.0),
            inject: host.injector(),
        };
        let device = open_computer_display(Surface { screen, platform: computer.platform.clone(), env: computer.env.clone() }, options).await?;
        view.check()?;
        let device: Arc<dyn LiveDisplay> = Arc::new(device);
        *view.device.lock() = Some(device.clone());
        view.touch();
        Ok::<_, Error>(json!({"display": device.id(), "width": js::number(device.width()), "height": js::number(device.height())}))
    }
    .await;
    match opened {
        Ok(shown) => Ok((view, shown)),
        Err(error) => {
            view.close().await;
            Err(error)
        }
    }
}

impl NodeView {
    pub(crate) fn is_closed(&self) -> bool {
        self.shut.load(Ordering::SeqCst)
    }

    /// The id of the display that is open.
    pub fn display(&self) -> Option<String> {
        self.device.lock().as_ref().map(|device| device.id())
    }

    fn check(self: &Arc<Self>) -> Result<()> {
        self.controller.signal().check()?;
        required(self.host.current().is_some_and(|held| Arc::ptr_eq(&held, self)))?;
        live_check(&self.host)
    }

    fn touch(self: &Arc<Self>) {
        let mut timer = self.timer.lock();
        if let Some(old) = timer.take() {
            old.abort();
        }
        let me = self.clone();
        *timer = Some(tokio::spawn(async move {
            tokio::time::sleep(IDLE).await;
            me.close().await;
        }));
    }

    /// Ends the view, and gives back when the display is closed.
    pub async fn close(self: &Arc<Self>) {
        if let Some(old) = self.timer.lock().take() {
            old.abort();
        }
        self.controller.abort(Error::new("The operation was aborted."));
        let device = self.device.lock().take();
        let _turn = self.draining.lock().await;
        if let Some(device) = device {
            device.close().await;
        }
        if !self.shut.swap(true, Ordering::SeqCst) && self.host.current().is_some_and(|held| Arc::ptr_eq(&held, self)) {
            self.host.set_current(None);
        }
    }

    /// The latest picture, or that it is the same as the one the other side has (`previous`).
    pub async fn read(self: &Arc<Self>, previous: Option<&str>) -> Result<Value> {
        self.check()?;
        let device = self.device.lock().clone();
        required(!self.reading.load(Ordering::SeqCst) && device.is_some())?;
        self.reading.store(true, Ordering::SeqCst);
        let outcome = async {
            let device = device.ok_or_else(|| Error::new(ENDED))?;
            let epoch = self.host.computer().neighbours.tab.epoch();
            let _held = self.host.computer().neighbours.tab.enter("screen.capture", epoch).await?;
            let frame = device.capture(Some(self.controller.signal())).await?;
            self.check()?;
            self.host.computer().neighbours.tab.captured(epoch)?;
            self.touch();
            let hash = digest(&frame);
            let last = self.last.lock().clone();
            if let (Some((held, token)), Some(previous)) = (&last, previous)
                && *held == hash
                && previous == token
            {
                return Ok(json!({"same": true, "token": previous}));
            }
            // Leave room for both base64 encodings in Teamwork's 1 MiB envelope.
            if frame.jpeg.len() > 585000 {
                return Err(Error::new("This display is too large for live paired control."));
            }
            let token = uuid();
            *self.last.lock() = Some((hash, token.clone()));
            Ok(json!({"token": token, "width": js::number(frame.width), "height": js::number(frame.height), "jpeg": STANDARD.encode(&frame.jpeg)}))
        }
        .await;
        self.reading.store(false, Ordering::SeqCst);
        outcome
    }

    /// Gives input a command of the paired computer asked for, after the person here allowed it.
    pub async fn send(self: &Arc<Self>, job: &NodeJob, command: &Signal, guard: &(dyn Fn() -> Result<()> + Sync)) -> Result<Value> {
        let gate = Signal::any(&[&self.controller.signal(), command]);
        let device = self.device.lock().clone();
        let validate = |view: &Arc<Self>| -> Result<()> {
            view.check()?;
            gate.check()?;
            guard()?;
            let last = view.last.lock().clone();
            required(
                job.host == view.row.host
                    && job.source_bot_id == view.row.source_bot_id
                    && device.as_ref().is_some_and(|device| job.display == device.id())
                    && last.as_ref().is_some_and(|(_, token)| *token == job.frame),
            )
        };
        validate(self)?;
        required(!self.writing.load(Ordering::SeqCst) && device.is_some())?;
        self.writing.store(true, Ordering::SeqCst);
        let outcome = async {
            let device = device.clone().ok_or_else(|| Error::new(ENDED))?;
            // Re-observe here after this computer's own approval.
            let current = device.capture(Some(gate.clone())).await?;
            validate(self)?;
            let expected = self.last.lock().as_ref().map(|(hash, _)| hash.clone());
            if expected.as_deref() != Some(digest(&current).as_str()) {
                return Err(Error::new("The display changed during approval. No input was sent."));
            }
            let again: Validate = {
                let me = self.clone();
                let (gate, job) = (gate.clone(), job.clone());
                let device_id = device.id();
                Arc::new(move || {
                    me.check()?;
                    gate.check()?;
                    let last = me.last.lock().clone();
                    required(
                        job.host == me.row.host
                            && job.source_bot_id == me.row.source_bot_id
                            && job.display == device_id
                            && last.as_ref().is_some_and(|(_, token)| *token == job.frame),
                    )
                })
            };
            device.send(job.events.clone(), Some(gate.clone()), Some(again)).await?;
            *self.last.lock() = None;
            Ok(json!({"sent": true}))
        }
        .await;
        let outcome = match outcome {
            Ok(done) => Ok(done),
            Err(error) => {
                self.close().await;
                Err(error)
            }
        };
        self.writing.store(false, Ordering::SeqCst);
        outcome
    }
}
