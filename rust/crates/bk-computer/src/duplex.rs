//! OpenAI Realtime's WebSocket protocol, for a model that sees the screen and answers with commands: one socket per live task. The receiver
//! never waits for the display, an approval or `response.done` to take new input.
//!
//! The socket is made only from the selected provider's own connection. A redirect is never followed, nothing reconnects, no provider event
//! is logged and no input is sent again. Follows computer-duplex.mjs.

use std::{
    future::Future,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Map, Result, Value, js, json, json::number, now_ms};
use bk_core::{BoxFuture, Workspace};
use parking_lot::Mutex;
use tokio::sync::{mpsc, oneshot};
use url::Url;

use crate::{
    Abort, Neighbours, Signal,
    gemini::{gemini_computer_text, open_gemini},
    models::{computer_protocol, validate_selection},
    neighbours::{Connection, SocketOptions, Wire, WireEvent},
    stream::{Deltas, LiveChannel, LiveFrame, Opening},
};

/// What the live model is given to call.
pub fn command_tool() -> Value {
    json!({
        "type": "function",
        "name": "computer_command",
        "description": "Issue one command grounded on the latest numbered frame. Await its result and check the new frame before acting again.",
        "parameters": {
            "type": "object",
            "additionalProperties": false,
            "required": ["frame", "action", "reason"],
            "properties": {
                "frame": {"type": "integer", "minimum": 1},
                "reason": {"type": "string", "maxLength": 600},
                "action": {"type": "string", "enum": ["click", "doubleClick", "rightClick", "move", "scroll", "text", "key", "pause", "done"]},
                "x": {"type": "number"},
                "y": {"type": "number"},
                "dx": {"type": "integer"},
                "dy": {"type": "integer"},
                "text": {"type": "string"},
                "key": {"type": "string"},
                "modifiers": {"type": "array", "items": {"type": "string"}},
            },
        },
    })
}

/// Whether a model can be driven over a live connection.
pub fn supports_computer_duplex(neighbours: &Neighbours, choice: &Value) -> bool {
    computer_protocol(neighbours, Some(choice)).is_some()
}

fn unavailable() -> Error {
    Error::new("The selected real-time model is unavailable. Check its connection in Model providers.")
}

fn interrupted() -> Error {
    Error::new("The real-time connection ended. Check the screen before continuing.")
}

/// Where the socket of a provider is, and what it is opened with.
pub fn connection(neighbours: &Neighbours, choice: &Value) -> Result<(String, Vec<(String, String)>)> {
    let id = choice.filled("provider").unwrap_or_default();
    if id.is_empty() || !neighbours.providers.is_enabled(id) || neighbours.providers.held(choice) {
        return Err(unavailable());
    }
    let endpoint = neighbours.providers.connection(id);
    let Some(base) = endpoint.as_ref().and_then(|endpoint| endpoint.filled("baseUrl")) else { return Err(unavailable()) };
    let mut url = Url::parse(base).map_err(|_| unavailable())?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    let scheme = url.scheme().to_owned();
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some_and(|query| !query.is_empty())
        || url.fragment().is_some_and(|hash| !hash.is_empty())
        || !(scheme == "https" || (local && scheme == "http"))
    {
        return Err(unavailable());
    }
    url.set_scheme(if scheme == "https" { "wss" } else { "ws" }).map_err(|()| unavailable())?;
    let path = format!("{}/realtime", url.path().trim_end_matches('/'));
    url.set_path(&path);
    url.query_pairs_mut().clear().append_pair("model", choice.text("model").unwrap_or_default());
    let headers = endpoint
        .as_ref()
        .map(|endpoint| {
            endpoint.at("headers").as_object().map(|headers| headers.iter().map(|(key, value)| (key.clone(), js::string(value))).collect()).unwrap_or_default()
        })
        .unwrap_or_default();
    Ok((url.to_string(), headers))
}

/// Checks that a live model can be used now, without making a request: its protocol, its place in the catalog and its connection.
pub async fn check_realtime_model(ws: &Arc<Workspace>, neighbours: &Neighbours, choice: &Value, signal: &Signal) -> Result<Value> {
    signal.check()?;
    let protocol = computer_protocol(neighbours, Some(choice));
    let Some(protocol) = protocol.filter(|_| !json::truthy(choice.at("reasoningEffort")) && !neighbours.providers.held(choice)) else {
        return Err(unavailable());
    };
    let mut options = Map::new();
    options.insert("computerUse".into(), true.into());
    let catalog = signal.race(ws.engine().models(ws, options)).await?;
    signal.check()?;
    let fits: Vec<Value> = catalog
        .into_iter()
        .filter(|model| {
            model.at("id") == choice.at("model")
                && model.at("provider") == choice.at("provider")
                && json::truthy(model.at("vision"))
                && json::truthy(model.at("tools"))
                && json::truthy(model.at("computerDuplex"))
        })
        .collect();
    let selected = validate_selection(&fits, choice)?;
    if protocol == "realtime-events" {
        connection(neighbours, &selected)?;
    }
    if protocol == "gemini-live" && !neighbours.voice.has_key("gemini") {
        return Err(unavailable());
    }
    if protocol == "chatgpt-rtc" && !neighbours.chatgpt.computer() {
        return Err(unavailable());
    }
    Ok(selected)
}

// ── the socket ───────────────────────────────────────────────────────────────────────────────────────

struct Core {
    wire: Arc<dyn Wire>,
    signal: Signal,
    subscription: bool,
    closed: AtomicBool,
    configured: AtomicBool,
    ready: Mutex<Option<oneshot::Sender<Result<()>>>>,
    time: Mutex<i64>,
    on_error: Arc<dyn Fn(Error) + Send + Sync>,
    stop: Abort,
}

/// A connection that was opened and told it can do the job.
#[derive(Clone)]
pub struct Socket(Arc<Core>);

impl Core {
    fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        if !self.configured.load(Ordering::SeqCst)
            && let Some(ready) = self.ready.lock().take()
        {
            let why = if self.signal.is_aborted() {
                self.signal.reason().unwrap_or_else(unavailable)
            } else if self.subscription {
                Error::new("This ChatGPT session didn't confirm screen input and command support. Choose another computer-use model.")
            } else {
                unavailable()
            };
            let _ = ready.send(Err(why));
        }
        self.wire.terminate();
        self.stop.abort(Error::new("closed"));
    }

    fn fail(&self) {
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        self.close();
        if self.configured.load(Ordering::SeqCst) && !self.signal.is_aborted() {
            (self.on_error)(interrupted());
        }
    }

    fn send(&self, message: &Value) -> Result<()> {
        self.signal.check()?;
        if self.closed.load(Ordering::SeqCst) || !self.wire.is_open() || self.wire.buffered() > 6_000_000 {
            return Err(interrupted());
        }
        if message.text("type") == Some("response.create") {
            *self.time.lock() = now_ms();
        }
        if self.wire.send(&js::stringify(message)).is_err() {
            self.fail();
        }
        Ok(())
    }
}

impl Socket {
    /// Sends one message.
    pub fn send(&self, message: &Value) -> Result<()> {
        self.0.send(message)
    }

    /// Adds one message of the person's side to the conversation.
    pub fn item(&self, content: Vec<Value>) -> Result<()> {
        self.send(&json!({"type": "conversation.item.create", "item": {"type": "message", "role": "user", "content": content}}))
    }

    /// Ends the connection.
    pub fn close(&self) {
        self.0.close();
    }
}

fn text_part(value: &str) -> Value {
    json!({"type": "input_text", "text": value})
}

fn image_part(mime: &str, data: &str) -> Value {
    json!({"type": "input_image", "image_url": format!("data:{mime};base64,{data}")})
}

const PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

struct Setup {
    system: String,
    live: bool,
    chat_id: String,
    bot_id: String,
}

type OnEvent = Arc<dyn Fn(&Value) -> Result<()> + Send + Sync>;

async fn connect(
    ws: &Arc<Workspace>,
    neighbours: &Neighbours,
    choice: &Value,
    signal: &Signal,
    setup: Setup,
    on_event: OnEvent,
    on_error: Arc<dyn Fn(Error) + Send + Sync>,
) -> Result<(Socket, oneshot::Receiver<Result<()>>)> {
    signal.check()?;
    let protocol = computer_protocol(neighbours, Some(choice));
    let subscription = protocol == Some("chatgpt-rtc");
    if !subscription && protocol != Some("realtime-events") {
        return Err(unavailable());
    }
    let parent = ws.active.get(&setup.chat_id);
    let Connection { wire, events } = if subscription {
        neighbours.connect.chatgpt(&setup.system, signal.clone()).await?
    } else {
        let (url, headers) = connection(neighbours, choice)?;
        neighbours.connect.websocket(&url, headers, SocketOptions { max_payload: 6_000_000, handshake_ms: 12000 }).await?
    };
    signal.check()?;
    let (ready_tx, ready_rx) = oneshot::channel();
    let core = Arc::new(Core {
        wire,
        signal: signal.clone(),
        subscription,
        closed: AtomicBool::new(false),
        configured: AtomicBool::new(false),
        ready: Mutex::new(Some(ready_tx)),
        time: Mutex::new(now_ms()),
        on_error,
        stop: Abort::new(),
    });
    let socket = Socket(core.clone());
    let (reader, choice, neighbours, ws) = (core.clone(), choice.clone(), neighbours.clone(), ws.clone());
    tokio::spawn(async move { read(reader, events, setup, on_event, parent, ws, neighbours, choice).await });
    Ok((socket, ready_rx))
}

#[allow(clippy::too_many_arguments)]
async fn read(
    core: Arc<Core>,
    mut events: mpsc::UnboundedReceiver<WireEvent>,
    setup: Setup,
    on_event: OnEvent,
    parent: Option<Arc<bk_core::Turn>>,
    ws: Arc<Workspace>,
    neighbours: Neighbours,
    choice: Value,
) {
    let socket = Socket(core.clone());
    let deadline = tokio::time::sleep(Duration::from_millis(if core.subscription { 60_000 } else { 15_000 }));
    tokio::pin!(deadline);
    let mut probing = false;
    let stopped = core.stop.signal();
    let aborted = core.signal.clone();
    loop {
        let timer_on = !core.configured.load(Ordering::SeqCst);
        tokio::select! {
            biased;
            _ = stopped.stopped() => break,
            _ = aborted.stopped() => { core.close(); break }
            _ = &mut deadline, if timer_on => { core.fail(); break }
            event = events.recv() => {
                let Some(event) = event else { core.fail(); break };
                match event {
                    WireEvent::Error | WireEvent::Close => { core.fail(); break }
                    WireEvent::Open => {
                        let mut session = json!({"type": "realtime", "instructions": setup.system, "output_modalities": ["text"], "audio": {"input": {"turn_detection": null}}});
                        if setup.live
                            && let Some(fields) = session.as_object_mut()
                        {
                            fields.insert("tools".into(), json!([command_tool()]));
                            fields.insert("tool_choice".into(), "required".into());
                        }
                        if socket.send(&json!({"type": "session.update", "session": session})).is_err() {
                            core.fail();
                            break;
                        }
                    }
                    WireEvent::Message { bytes, binary, .. } => {
                        if core.closed.load(Ordering::SeqCst) || core.signal.is_aborted() {
                            continue;
                        }
                        let handled = handle(&core, &socket, &setup, &on_event, &parent, &ws, &neighbours, &choice, &mut probing, binary, &bytes);
                        if handled.is_err() {
                            core.fail();
                            break;
                        }
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle(
    core: &Arc<Core>,
    socket: &Socket,
    setup: &Setup,
    on_event: &OnEvent,
    parent: &Option<Arc<bk_core::Turn>>,
    ws: &Arc<Workspace>,
    neighbours: &Neighbours,
    choice: &Value,
    probing: &mut bool,
    binary: bool,
    bytes: &[u8],
) -> Result<()> {
    if binary {
        return Err(interrupted());
    }
    let event: Value = serde_json::from_slice(bytes).map_err(|_| interrupted())?;
    let kind = event.text("type").unwrap_or_default();
    if kind == "error" {
        return Err(interrupted());
    }
    let configured = core.configured.load(Ordering::SeqCst);
    let ready = |core: &Arc<Core>| {
        core.configured.store(true, Ordering::SeqCst);
        if let Some(ready) = core.ready.lock().take() {
            let _ = ready.send(Ok(()));
        }
    };
    if kind == "session.updated" && !configured {
        if core.subscription {
            if *probing {
                return Ok(());
            }
            // The app server can publish the initial voice configuration before acknowledging ours. Wait for the matching tools or the timeout.
            let modalities = event.at("session").list("output_modalities");
            let has_tool = event.at("session").list("tools").iter().any(|tool| tool.text("name") == Some("computer_command"));
            if !modalities.iter().any(|modality| modality.as_str() == Some("text")) || (setup.live && !has_tool) {
                return Ok(());
            }
            // A voice answer alone proves nothing about images. Probe with a synthetic pixel before the display loop may capture.
            *probing = true;
            socket.send(&json!({"type": "conversation.item.create", "item": {"id": "image_probe", "type": "message", "role": "user", "content": [image_part("image/png", PIXEL)]}}))?;
            return Ok(());
        }
        ready(core);
    } else if *probing
        && !configured
        && ["conversation.item.added", "conversation.item.created", "conversation.item.done"].contains(&kind)
        && event.at("item").text("id") == Some("image_probe")
    {
        if !event.at("item").list("content").iter().any(|part| part.text("type") == Some("input_image")) {
            return Err(interrupted());
        }
        socket.send(&json!({"type": "conversation.item.delete", "item_id": "image_probe"}))?;
        ready(core);
    } else if configured {
        if kind == "response.done"
            && json::truthy(event.at("response").at("usage"))
            && let Some(parent) = parent
        {
            let target = crate::neighbours::Target { choice: choice.clone(), entry: json!({}), api: "realtime".into() };
            let record = crate::neighbours::UsageRecord {
                target,
                usage: event.at("response").at("usage").clone(),
                bot_id: setup.bot_id.clone(),
                chat_id: setup.chat_id.clone(),
                time: *core.time.lock(),
                status: None,
                as_reply: false,
            };
            neighbours.usage.record(ws, Some(parent), record);
        }
        on_event(&event)?;
    }
    Ok(())
}

// ── a live display over it ───────────────────────────────────────────────────────────────────────────

#[derive(Default)]
struct Active {
    frame: u64,
    id: Option<String>,
    cancel: bool,
    call: Option<Value>,
    called: bool,
}

#[derive(Default)]
struct Dialogue {
    active: Option<Active>,
    pending: Option<String>,
    frame: u64,
    started: bool,
    closed: bool,
    pictures: Vec<String>,
}

struct Duplex {
    socket: Mutex<Option<Socket>>,
    state: Mutex<Dialogue>,
    signal: Signal,
}

impl Duplex {
    fn socket(&self) -> Result<Socket> {
        self.socket.lock().clone().ok_or_else(interrupted)
    }

    fn request(&self) -> Result<()> {
        {
            let mut state = self.state.lock();
            if state.closed || self.signal.is_aborted() || !state.started || state.frame == 0 || state.active.is_some() || state.pending.is_some() {
                return Ok(());
            }
            let frame = state.frame;
            state.active = Some(Active { frame, ..Active::default() });
        }
        self.socket()?.send(&json!({"type": "response.create"}))
    }
}

impl Duplex {
    fn on_event(&self, event: &Value, on_command: &Arc<dyn Fn(Value, Value) -> BoxFuture<()> + Send + Sync>) -> Result<()> {
        if self.state.lock().closed || self.signal.is_aborted() {
            return Ok(());
        }
        match event.text("type").unwrap_or_default() {
            "response.created" => {
                let cancel = {
                    let mut state = self.state.lock();
                    let id = event.at("response").filled("id");
                    let Some(active) = state.active.as_mut().filter(|active| active.id.is_none()) else { return Err(interrupted()) };
                    let Some(id) = id else { return Err(interrupted()) };
                    active.id = Some(id.to_owned());
                    active.cancel.then(|| id.to_owned())
                };
                if let Some(id) = cancel {
                    self.socket()?.send(&json!({"type": "response.cancel", "response_id": id}))?;
                }
            }
            "response.output_item.added" => {
                let mut state = self.state.lock();
                if let Some(active) = state.active.as_mut()
                    && active.id.as_deref() == event.text("response_id")
                    && event.at("item").text("type") == Some("function_call")
                {
                    active.call = Some(event.at("item").clone());
                }
            }
            "response.function_call_arguments.done" => {
                let command = {
                    let mut state = self.state.lock();
                    let frame = state.frame;
                    let pending = state.pending.is_some();
                    let Some(active) = state.active.as_mut() else { return Ok(()) };
                    if active.cancel || active.id.as_deref() != event.text("response_id") {
                        return Ok(());
                    }
                    let name = event.text("name").or_else(|| active.call.as_ref().and_then(|call| call.text("name")));
                    let call_id = event.filled("call_id");
                    let arguments = event.at("arguments").as_str();
                    if pending
                        || active.called
                        || name != Some("computer_command")
                        || call_id.is_none()
                        || active.call.as_ref().is_some_and(|call| call.at("call_id") != event.at("call_id"))
                        || arguments.is_none_or(|arguments| js::len(arguments) > 4096)
                    {
                        return Err(interrupted());
                    }
                    let command: Value = serde_json::from_str(arguments.unwrap_or_default()).map_err(|_| interrupted())?;
                    // A provider may use a newer frame received during this response. The shared consumer checks it against the actual display.
                    let number = command.at("frame").as_f64().filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0);
                    if number.is_none_or(|n| n < active.frame as f64 || n > frame as f64) {
                        return Err(interrupted());
                    }
                    active.called = true;
                    let id = call_id.unwrap_or_default().to_owned();
                    state.pending = Some(id.clone());
                    (id, command)
                };
                tokio::spawn(on_command(Value::from(command.0), command.1));
            }
            "response.done" => {
                let finished = {
                    let mut state = self.state.lock();
                    let Some(active) = state.active.as_ref().filter(|active| active.id.is_some() && active.id.as_deref() == event.at("response").text("id"))
                    else {
                        return Ok(());
                    };
                    if !active.cancel && (event.at("response").text("status") != Some("completed") || !active.called) {
                        return Err(interrupted());
                    }
                    state.active = None;
                    true
                };
                if finished {
                    self.request()?;
                }
            }
            _ => {}
        }
        Ok(())
    }
}

struct DuplexChannel(Arc<Duplex>);

impl LiveChannel for DuplexChannel {
    fn frame(&self, frame: Arc<LiveFrame>) -> BoxFuture<Result<()>> {
        let duplex = self.0.clone();
        Box::pin(async move {
            if duplex.state.lock().closed || duplex.signal.is_aborted() {
                return Ok(());
            }
            // Only the current and the previous observation stay in the model's context.
            let item = format!("frame_{}", frame.id);
            let content = vec![
                text_part(&js::stringify(&json!({"frame": frame.id, "width": number(frame.width), "height": number(frame.height)}))),
                image_part("image/jpeg", &STANDARD.encode(&frame.jpeg)),
            ];
            let socket = duplex.socket()?;
            socket.send(&json!({"type": "conversation.item.create", "item": {"id": item, "type": "message", "role": "user", "content": content}}))?;
            let dropped = {
                let mut state = duplex.state.lock();
                state.pictures.push(item);
                let dropped = (state.pictures.len() > 2).then(|| state.pictures.remove(0));
                state.frame = frame.id;
                dropped
            };
            if let Some(old) = dropped {
                socket.send(&json!({"type": "conversation.item.delete", "item_id": old}))?;
            }
            Ok(())
        })
    }

    fn steer(&self, goal: String) -> BoxFuture<Result<()>> {
        let duplex = self.0.clone();
        Box::pin(async move {
            if duplex.state.lock().closed || duplex.signal.is_aborted() {
                return Ok(());
            }
            let cancel = {
                let mut state = duplex.state.lock();
                match state.active.as_mut().filter(|active| !active.called && !active.cancel) {
                    Some(active) => {
                        active.cancel = true;
                        Some(active.id.clone())
                    }
                    None => None,
                }
            };
            let socket = duplex.socket()?;
            if let Some(Some(id)) = cancel {
                socket.send(&json!({"type": "response.cancel", "response_id": id}))?;
            }
            socket.item(vec![text_part(&js::stringify(&json!({"request": goal})))])?;
            duplex.state.lock().started = true;
            duplex.request()
        })
    }

    fn result(&self, id: Value, value: Value) -> BoxFuture<Result<()>> {
        let duplex = self.0.clone();
        Box::pin(async move {
            let call = js::string(&id);
            {
                let mut state = duplex.state.lock();
                if state.closed || duplex.signal.is_aborted() || state.pending.as_deref() != Some(call.as_str()) {
                    return Ok(());
                }
                state.pending = None;
            }
            duplex.socket()?.send(
                &json!({"type": "conversation.item.create", "item": {"type": "function_call_output", "call_id": call, "output": js::stringify(&value)}}),
            )?;
            duplex.request()
        })
    }

    fn close(&self) -> BoxFuture<()> {
        let duplex = self.0.clone();
        Box::pin(async move {
            duplex.state.lock().closed = true;
            if let Ok(socket) = duplex.socket() {
                socket.close();
            }
        })
    }
}

/// Opens the live connection for a model: the OpenAI Realtime protocol, the ChatGPT subscription's data channel, or Gemini Live.
pub async fn open_computer_duplex(
    ws: &Arc<Workspace>,
    neighbours: &Neighbours,
    choice: &Value,
    opening: Opening,
    chat_id: &str,
    bot_id: &str,
) -> Result<Arc<dyn LiveChannel>> {
    if computer_protocol(neighbours, Some(choice)) == Some("gemini-live") {
        return open_gemini(ws, neighbours, choice, opening, chat_id, bot_id, command_tool()).await;
    }
    let Opening { signal, system, on_command, on_error } = opening;
    let duplex = Arc::new(Duplex { socket: Mutex::new(None), state: Mutex::new(Dialogue::default()), signal: signal.clone() });
    let handler = duplex.clone();
    let on_event: OnEvent = Arc::new(move |event| handler.on_event(event, &on_command));
    let setup = Setup { system: system.to_owned(), live: true, chat_id: chat_id.to_owned(), bot_id: bot_id.to_owned() };
    let (socket, ready) = connect(ws, neighbours, choice, &signal, setup, on_event, on_error).await?;
    *duplex.socket.lock() = Some(socket);
    ready.await.map_err(|_| interrupted())??;
    Ok(Arc::new(DuplexChannel(duplex)))
}

/// What the standard loop asks of a real-time model that only speaks live.
pub struct TextRequest {
    pub system: String,
    pub prompt: String,
    pub images: Vec<crate::inference::InlineImage>,
    pub signal: Signal,
    pub chat_id: String,
    pub bot_id: String,
}

struct OneShot(Option<BoxFuture<Result<String>>>);

impl Deltas for OneShot {
    fn next(&mut self) -> std::pin::Pin<Box<dyn Future<Output = Result<Option<String>>> + Send + '_>> {
        Box::pin(async move {
            match self.0.take() {
                Some(work) => work.await.map(Some),
                None => Ok(None),
            }
        })
    }
}

/// A real-time-only default must still work with the standard tools: asks for the loop's JSON on that same model, without opening a live
/// display. Gives the whole reply as one piece.
pub fn realtime_computer_text(ws: &Arc<Workspace>, neighbours: &Neighbours, choice: &Value, request: TextRequest) -> Box<dyn Deltas> {
    let (ws, neighbours, choice) = (ws.clone(), neighbours.clone(), choice.clone());
    Box::new(OneShot(Some(Box::pin(async move {
        // A task can start with a cold catalog after a restart.
        if computer_protocol(&neighbours, Some(&choice)).is_none() {
            let mut options = Map::new();
            options.insert("computerUse".into(), true.into());
            request.signal.race(ws.engine().models(&ws, options)).await?;
        }
        check_realtime_model(&ws, &neighbours, &choice, &request.signal).await?;
        if computer_protocol(&neighbours, Some(&choice)) == Some("gemini-live") {
            return gemini_computer_text(&ws, &neighbours, &choice, &request).await;
        }
        let signal = request.signal.clone();
        let (reply_tx, reply_rx) = oneshot::channel::<Result<String>>();
        let reply = Arc::new(Mutex::new(Some(reply_tx)));
        let settle = {
            let reply = reply.clone();
            move |outcome: Result<String>| {
                if let Some(reply) = reply.lock().take() {
                    let _ = reply.send(outcome);
                }
            }
        };
        let output = Arc::new(Mutex::new(String::new()));
        let on_event: OnEvent = {
            let (output, settle) = (output.clone(), settle.clone());
            Arc::new(move |event| {
                let mut output = output.lock();
                if event.text("type") == Some("response.output_text.delta") {
                    output.push_str(event.text("delta").unwrap_or_default());
                }
                if js::len(&output) > 65536 {
                    return Err(interrupted());
                }
                if event.text("type") == Some("response.done") {
                    if output.is_empty() || event.at("response").text("status") != Some("completed") {
                        return Err(interrupted());
                    }
                    settle(Ok(output.clone()));
                }
                Ok(())
            })
        };
        let failing = settle.clone();
        let on_error: Arc<dyn Fn(Error) + Send + Sync> = Arc::new(move |error| failing(Err(error)));
        let setup = Setup { system: request.system.clone(), live: false, chat_id: request.chat_id.clone(), bot_id: request.bot_id.clone() };
        let (socket, ready) = connect(&ws, &neighbours, &choice, &signal, setup, on_event, on_error).await?;
        let work = async {
            ready.await.map_err(|_| interrupted())??;
            signal.check()?;
            let mut content = vec![text_part(&request.prompt)];
            content.extend(request.images.iter().map(|image| image_part(&image.mime_type, &image.data)));
            socket.item(content)?;
            socket.send(&json!({"type": "response.create"}))?;
            tokio::select! {
                biased;
                why = signal.stopped() => Err(why),
                reply = reply_rx => reply.map_err(|_| interrupted())?,
            }
        }
        .await;
        socket.close();
        work
    }))))
}
