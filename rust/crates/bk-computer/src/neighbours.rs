//! What computer use asks of the rest of the host. Each trait is one thing another area gives; each has a default that answers as a host
//! without it would: it does nothing, or refuses. The host that wires the crate in gives the real ones.

use std::sync::Arc;

use bk_base::{Error, Result, Value, json};
use bk_core::{BoxFuture, Turn, Workspace};
use tokio::sync::{OwnedSemaphorePermit, mpsc};

use crate::Signal;

fn refused<T: Send + 'static>(what: &'static str) -> BoxFuture<Result<T>> {
    Box::pin(async move { Err(bk_core::unavailable(what)) })
}

// ── the screen ──────────────────────────────────────────────────────────────────────────────────────

/// A display, as the shell lists it.
#[derive(Clone, Debug, PartialEq)]
pub struct DisplayInfo {
    pub id: String,
    pub label: Option<String>,
    pub width: f64,
    pub height: f64,
    pub primary: bool,
}

/// A picture of a display.
#[derive(Clone, Debug, Default)]
pub struct Shot {
    pub jpeg: Vec<u8>,
    pub width: Option<f64>,
    pub height: Option<f64>,
}

/// What the person has allowed the app to do. A permission that is not known is `None`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Granted {
    pub accessibility: Option<bool>,
    pub screen_recording: Option<bool>,
}

/// Where the input of a display goes, in the coordinates of the whole desktop (X11).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// One batch of tidied actions for one display.
#[derive(Clone, Debug)]
pub struct Injection {
    pub display: DisplayInfo,
    pub displays: Vec<DisplayInfo>,
    pub bounds: Option<Bounds>,
    pub events: Vec<Value>,
}

/// Posts the pointer and keys on the computer.
pub trait Injector: Send + Sync {
    fn inject(&self, request: Injection) -> BoxFuture<Result<()>>;
}

/// The shell of the app, or the driver program, that draws the screen, gives input and asks for permissions. Nothing here is called
/// unless the person turned computer use on and a task is under way.
pub trait Screen: Send + Sync {
    /// The system by its name in the apps ("darwin", "linux", "win32").
    fn platform(&self) -> String {
        bk_core::platform().to_owned()
    }
    fn displays(&self) -> BoxFuture<Result<Vec<Value>>>;
    /// A picture of one display, at most `max_width` wide, as a JPEG of this quality.
    fn capture(&self, display: &str, max_width: u32, quality: u8) -> BoxFuture<Result<Shot>>;
    /// What is allowed now, at once. `None` when the shell does not tell it that way.
    fn granted(&self) -> Option<Granted> {
        None
    }
    /// What is allowed now, `{ screenRecording?, accessibility? }`. `None` when the shell cannot be asked.
    fn permissions(&self) -> Option<BoxFuture<Result<Value>>> {
        None
    }
    /// Asks the system to show its permission prompt: "accessibility" or "screenRecording".
    fn request(&self, _kind: &str) -> Option<BoxFuture<Result<()>>> {
        None
    }
    /// Where the input of a display goes, on a system that needs it (X11). `None` when the shell has no such answer.
    fn input_bounds(&self, _display: &str) -> Option<Result<Bounds>> {
        None
    }
    /// What posts input here, or one line for the person that says why nothing can.
    fn injector(&self) -> std::result::Result<Arc<dyn Injector>, String> {
        Err("Controlling the screen isn't available on this system yet.".into())
    }
}

/// The screen of a [`bk_core::Host`]. The host's own capture answers `{ jpeg: <base64>, width, height }`, its displays a list of
/// `{ id, label, width, height, primary }`, its permissions `{ screenRecording, accessibility }`; input is its own to give.
pub struct HostScreen {
    pub host: Arc<dyn bk_core::Host>,
    pub injector: Option<Arc<dyn Injector>>,
}

impl Screen for HostScreen {
    fn displays(&self) -> BoxFuture<Result<Vec<Value>>> {
        let shown = self.host.screen_displays();
        Box::pin(async move {
            let shown = shown.await?;
            Ok(shown.as_array().cloned().unwrap_or_default())
        })
    }

    fn capture(&self, display: &str, max_width: u32, quality: u8) -> BoxFuture<Result<Shot>> {
        let shown = self.host.screen_capture(json!({"display": display, "maxWidth": max_width, "quality": quality}));
        Box::pin(async move {
            use bk_base::Json;
            let shown = shown.await?;
            let jpeg = crate::tree::lenient_base64(shown.text("jpeg").unwrap_or_default());
            Ok(Shot { jpeg, width: shown.number("width"), height: shown.number("height") })
        })
    }

    fn permissions(&self) -> Option<BoxFuture<Result<Value>>> {
        Some(self.host.screen_permissions())
    }

    fn injector(&self) -> std::result::Result<Arc<dyn Injector>, String> {
        self.injector.clone().ok_or_else(|| "Controlling the screen isn't available on this system yet.".to_owned())
    }
}

// ── the connections of a live model ──────────────────────────────────────────────────────────────────

/// What a connection tells.
#[derive(Debug)]
pub enum WireEvent {
    Open,
    /// `held` counts the message against its connection's cap until whoever reads it lets it go.
    Message {
        bytes: Vec<u8>,
        binary: bool,
        held: Option<OwnedSemaphorePermit>,
    },
    Error,
    Close,
}

/// One open connection, written to.
pub trait Wire: Send + Sync {
    /// Sends one text. Refuses when the connection is not open or the text is too big for it.
    fn send(&self, text: &str) -> Result<()>;
    /// How much was sent that the other side has not taken.
    fn buffered(&self) -> usize;
    /// Whether it is open.
    fn is_open(&self) -> bool;
    /// Ends it at once.
    fn terminate(&self);
}

/// A connection with what it tells, in order.
pub struct Connection {
    pub wire: Arc<dyn Wire>,
    pub events: mpsc::UnboundedReceiver<WireEvent>,
}

/// How a socket is opened.
#[derive(Clone, Debug)]
pub struct SocketOptions {
    pub max_payload: usize,
    pub handshake_ms: u64,
}

/// Opens the connections of a live model. A redirect is never followed, and nothing reconnects.
pub trait Connect: Send + Sync {
    /// A WebSocket at this address with these headers.
    fn websocket(&self, _url: &str, _headers: Vec<(String, String)>, _options: SocketOptions) -> BoxFuture<Result<Connection>> {
        refused("A live connection")
    }
    /// The ordered data channel of a ChatGPT subscription session (WebRTC, by the package that owns it). It closes when `signal` stops.
    fn chatgpt(&self, _system: &str, _signal: Signal) -> BoxFuture<Result<Connection>> {
        refused("A live connection")
    }
}

/// What a Gemini Live session is opened with.
#[derive(Clone, Debug)]
pub struct GeminiRequest {
    pub model: String,
    pub voice: String,
    pub instructions: String,
    pub tools: Vec<Value>,
}

/// Voice's connections: the Gemini key, and the one-use sessions made from it.
pub trait Voice: Send + Sync {
    fn has_key(&self, _provider: &str) -> bool {
        false
    }
    /// The live models of a provider: `(id, name)`.
    fn live_models(&self, _provider: &str) -> BoxFuture<Vec<(String, String)>> {
        Box::pin(async { Vec::new() })
    }
    /// `{ url, setup: { setup: … } }`.
    fn live_gemini(&self, _request: GeminiRequest, _signal: Signal) -> BoxFuture<Result<Value>> {
        refused("Gemini Live")
    }
    /// Changes whenever the Gemini connection is signed in or out.
    fn epoch(&self) -> u64 {
        0
    }
}

/// The ChatGPT subscription's connection for live computer use.
pub trait Chatgpt: Send + Sync {
    /// Whether the subscription can be asked at all.
    fn available(&self) -> bool {
        false
    }
    /// Whether it has the live computer channel.
    fn computer(&self) -> bool {
        false
    }
    fn epoch(&self) -> u64 {
        0
    }
}

// ── models and providers ────────────────────────────────────────────────────────────────────────────

/// A provider that is on.
#[derive(Clone, Debug, Default)]
pub struct ProviderRow {
    pub id: String,
    /// Whether it bills by use (`false` for a subscription).
    pub metered: Option<bool>,
    /// Whether it is connected now.
    pub connected: bool,
    /// The models it offers for computer use, as catalog rows.
    pub computer_models: Vec<Value>,
}

/// The model providers.
pub trait Providers: Send + Sync {
    /// Those that are switched on.
    fn enabled(&self) -> Vec<ProviderRow> {
        Vec::new()
    }
    fn is_enabled(&self, _id: &str) -> bool {
        false
    }
    /// The provider's models for computer use, whether or not it is connected (`computerModels()` of the JavaScript provider).
    fn computer_models(&self, _id: &str) -> Vec<Value> {
        Vec::new()
    }
    /// `{ connected, installed?, error?, plan? }`.
    fn status(&self, _id: &str) -> BoxFuture<Option<Value>> {
        Box::pin(async { None })
    }
    /// Every model of every provider that is on, as the chat picker has them.
    fn catalog(&self) -> BoxFuture<Result<Vec<Value>>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    /// Whether a model is held back for a while (after failures).
    fn held(&self, _choice: &Value) -> bool {
        false
    }
    /// The provider's own endpoint for the live protocol: `{ baseUrl, headers }`.
    fn connection(&self, _id: &str) -> Option<Value> {
        None
    }
    /// Changes whenever the provider is switched, signed in or out.
    fn epoch(&self, _id: &str) -> u64 {
        0
    }
    /// The provider that answers when a choice names none.
    fn default_provider(&self) -> Option<String> {
        None
    }
}

/// The model a standard computer request goes to, resolved.
#[derive(Clone, Debug)]
pub struct Target {
    pub choice: Value,
    pub entry: Value,
    /// "completions", "responses" or "messages".
    pub api: String,
}

/// What a request to a model comes back as.
pub struct Streamed {
    pub status: u16,
    pub content_type: Option<String>,
    /// The body in pieces. An `Err` ends it.
    pub body: mpsc::Receiver<Result<Vec<u8>>>,
}

/// The line to the model for one request (the gateway, with its sign-ins). Never a chat session, a tool loop or a failover.
pub trait Gateway: Send + Sync {
    /// Which API this provider's model is asked through, or why it cannot be: `Err` is always shown as "The selected computer-use model is
    /// unavailable. Check Model providers in Settings." The caller has found the catalog `entry` and the provider's `status`.
    fn api(&self, _choice: &Value, _entry: &Value, _status: &Value) -> BoxFuture<Result<String>> {
        Box::pin(async { Err(Error::new("unavailable")) })
    }
    /// Sends one request once. A rejected sign-in is not renewed.
    fn send(&self, _target: &Target, _body: Value, _signal: Signal) -> BoxFuture<Result<Streamed>> {
        refused("A model request")
    }
}

/// What a request to a model cost.
#[derive(Clone, Debug)]
pub struct UsageRecord {
    pub target: Target,
    /// The provider's own counts (`input_tokens`, `prompt_tokens`, …).
    pub usage: Value,
    pub bot_id: String,
    pub chat_id: String,
    pub time: i64,
    /// "Done", "Failed" or "Stopped"; none for a live session's own report.
    pub status: Option<&'static str>,
    /// The request was the turn's own answer, so it is not counted as a worker's beside it.
    pub as_reply: bool,
}

/// Puts what a computer-use request cost in the turn's usage (or, with no turn, a run of its own).
pub trait Usage: Send + Sync {
    fn record(&self, ws: &Arc<Workspace>, parent: Option<&Arc<Turn>>, record: UsageRecord);
}

/// The Decision model that checks each live action.
pub trait Decisions: Send + Sync {
    /// Whether the choice has an endpoint a live task may use (HTTPS or loopback).
    fn endpoint(&self, _selection: &Value) -> bool {
        false
    }
    /// Checks a connected provider the person chose: its provider is on and set up.
    fn check(&self, _choice: &Value) -> Result<Value> {
        Err(Error::new("Choose a Decision model in Settings first."))
    }
    /// The probability, between 0 and 1, that the answer to `question` is yes (`decide` of the JavaScript host).
    fn probability(&self, _selection: &Value, _bot_id: &str, _state: Value, _question: Value, _signal: Signal) -> BoxFuture<Result<f64>> {
        refused("The Decision model")
    }
}

// ── the rest of the host ────────────────────────────────────────────────────────────────────────────

/// Which tools a turn may use now.
pub trait Scope: Send + Sync {
    /// Refuses with the sentence that says why the tool is not allowed in this turn (`evaluateToolScopeDecision`).
    fn allowed(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, tool: &str) -> Result<()> {
        let state = ws.read();
        let family = if tool.starts_with("node_") { "teamwork" } else { "computerUse" };
        match ws.policy().of(ws, &state, turn, &turn.speaking(), tool, Some(family)) {
            "denied" => Err(Error::new(format!("Tool \"{tool}\" is not allowed in this turn."))),
            "off" => Err(Error::new(format!("Tool \"{tool}\" is turned off for this bot."))),
            _ => Ok(()),
        }
    }
}

/// What must finish before the screen is shown or driven: private entry and checkout.
pub trait Privacy: Send + Sync {
    /// Whether a payment, a locked wallet, a protected screen or a visible secret in the working tab is in the way.
    fn private_entry(&self, _ws: &Arc<Workspace>) -> bool {
        false
    }
}

/// The browser's working tab: the screen and the tab are never used by two things at once.
pub trait WorkingTab: Send + Sync {
    /// Changes when the person takes the tab over.
    fn epoch(&self) -> Option<u64> {
        None
    }
    /// Waits for a place to use the screen. The place is kept while the guard lives; it is refused when the epoch is no longer the tab's.
    fn enter(&self, _name: &str, _epoch: Option<u64>) -> BoxFuture<Result<Box<dyn Send>>> {
        Box::pin(async { Ok(Box::new(()) as Box<dyn Send>) })
    }
    /// Called after a successful screen capture while the place is still held.
    fn captured(&self, _epoch: Option<u64>) -> Result<()> {
        Ok(())
    }
}

/// A paired computer, as Teamwork knows it.
#[derive(Clone, Debug, Default)]
pub struct Peer {
    pub server_id: String,
    pub name: String,
    pub online: bool,
    pub pin: Option<String>,
    /// Whether it offers live screen control, version 1 (`screen.live`).
    pub live: bool,
    /// The version of `computer.step` it takes; 0 when it offers none.
    pub step: i64,
}

/// What a task on a paired computer needs of Teamwork.
pub trait Remote: Send + Sync {
    /// Refuses unless this turn may use another computer.
    fn require_turn(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> Result<()> {
        Err(Error::new("Cross-host Teamwork is available in a private owner chat with Teamwork and access enabled."))
    }
    fn peer(&self, _host: &str) -> BoxFuture<Result<Peer>> {
        Box::pin(async { Err(Error::new("Choose a computer from list_node_hosts.")) })
    }
    /// Changes when the set of paired computers does.
    fn epoch(&self) -> u64 {
        0
    }
    /// A job on the other computer. `id` names it, `operation` is `screen.live` or `screen.input`.
    fn job(&self, _turn: &Arc<Turn>, _peer: &Peer, _id: &str, _operation: &str, _params: Value, _signal: Signal) -> BoxFuture<Result<Value>> {
        refused("A job on another computer")
    }
    /// A plain call to the other computer.
    fn call(&self, _host: &str, _method: &str, _params: Value, _pin: Option<&str>) -> BoxFuture<Result<Value>> {
        refused("A call to another computer")
    }
    /// Cancels what this computer does for others' computer jobs; returns when they are over.
    fn cancel_jobs(&self) -> BoxFuture<()> {
        Box::pin(async {})
    }
    /// Whether a paired computer is viewing and controlling this display now.
    fn view_active(&self) -> bool {
        false
    }
}

/// A bot's profile files and the digest of what a voice may know.
pub trait Profiles: Send + Sync {
    /// The text of a profile file, trimmed; empty when there is none or it cannot be read.
    fn profile(&self, _ws: &Arc<Workspace>, _bot: &str, _file: &str) -> String {
        String::new()
    }
    /// The lines with a precise place left out.
    fn strip_precise_location(&self, text: &str) -> String {
        text.to_owned()
    }
    /// The compiled digest of the owner's context for a voice, when a valid one is on disk. Schedules a rebuild when it is missing or stale.
    fn voice_digest(&self, _ws: &Arc<Workspace>, _bot: &str) -> Option<String> {
        None
    }
}

/// What the app shows of the work of a bot on a screen.
pub type Activity = Arc<dyn Fn(Value, Option<Frame>) + Send + Sync>;

/// One picture of the screen for a person who is watching it.
#[derive(Clone, Debug)]
pub struct Frame {
    pub jpeg: Vec<u8>,
    pub width: Value,
    pub height: Value,
}

/// Tells the engine that a turn takes corrections for the display it controls, or no longer does.
pub type Corrector = Arc<dyn Fn(&Arc<Turn>, Option<bk_core::Corrects>) + Send + Sync>;

/// Everything the crate asks of others. [`Neighbours::default`] answers as a host with none of them.
#[derive(Clone)]
pub struct Neighbours {
    pub screen: Option<Arc<dyn Screen>>,
    pub connect: Arc<dyn Connect>,
    pub voice: Arc<dyn Voice>,
    pub chatgpt: Arc<dyn Chatgpt>,
    pub providers: Arc<dyn Providers>,
    pub gateway: Arc<dyn Gateway>,
    pub usage: Arc<dyn Usage>,
    pub decisions: Arc<dyn Decisions>,
    pub scope: Arc<dyn Scope>,
    pub privacy: Arc<dyn Privacy>,
    pub tab: Arc<dyn WorkingTab>,
    pub remote: Arc<dyn Remote>,
    pub profiles: Arc<dyn Profiles>,
    /// Told what the bot does on the screen, with a picture when somebody watches.
    pub activity: Activity,
    /// Whether a phone is watching the screen now.
    pub viewing: Arc<dyn Fn() -> bool + Send + Sync>,
    /// Tells the engine that a turn takes corrections for the display it controls (`task.computerSteer`): called at the start of a
    /// task, and with nothing at its end.
    pub corrects: Corrector,
}

struct Nothing;
impl Connect for Nothing {}
impl Voice for Nothing {}
impl Chatgpt for Nothing {}
impl Providers for Nothing {}
impl Gateway for Nothing {}
impl Usage for Nothing {
    fn record(&self, _ws: &Arc<Workspace>, _parent: Option<&Arc<Turn>>, _record: UsageRecord) {}
}
impl Decisions for Nothing {}
impl Scope for Nothing {}
impl Privacy for Nothing {}
impl WorkingTab for Nothing {}
impl Remote for Nothing {}
impl Profiles for Nothing {}

impl Default for Neighbours {
    fn default() -> Self {
        let nothing = Arc::new(Nothing);
        Self {
            screen: None,
            connect: nothing.clone(),
            voice: nothing.clone(),
            chatgpt: nothing.clone(),
            providers: nothing.clone(),
            gateway: nothing.clone(),
            usage: nothing.clone(),
            decisions: nothing.clone(),
            scope: nothing.clone(),
            privacy: nothing.clone(),
            tab: nothing.clone(),
            remote: nothing.clone(),
            profiles: nothing,
            activity: Arc::new(|_, _| {}),
            viewing: Arc::new(|| false),
            corrects: Arc::new(|_, _| {}),
        }
    }
}
