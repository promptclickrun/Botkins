//! Gemini Live for computer use: Voice's one-use session over a WebSocket. No audio input, speaker, browser or long-lived key on this
//! channel, and only the named function can run. Follows computer-gemini.mjs.

use std::{
    collections::HashSet,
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

use crate::{
    Abort, Neighbours, Signal,
    duplex::TextRequest,
    failure::live_failure,
    inference::InlineImage,
    neighbours::{Connection, GeminiRequest, SocketOptions, Target, UsageRecord, Wire, WireEvent},
    stream::{LiveChannel, LiveFrame, Opening},
};

/// What the model is given to call when the standard loop asks it for a command in text.
pub fn native_tool() -> Value {
    json!({
        "name": "native_command",
        "description": "Return one standard computer command as a JSON string in json.",
        "parameters": {"type": "object", "properties": {"json": {"type": "string"}}, "required": ["json"]},
    })
}

type OnCommand = Arc<dyn Fn(Value, Value) -> BoxFuture<()> + Send + Sync>;
type OnError = Arc<dyn Fn(Error) + Send + Sync>;

struct State {
    pending: Option<String>,
    time: i64,
    last_frame: i64,
    last_id: u64,
    requested: bool,
    seen: HashSet<String>,
}

struct Gemini {
    wire: Arc<dyn Wire>,
    neighbours: Neighbours,
    signal: Signal,
    stopped: Abort,
    live: bool,
    tool: String,
    closed: AtomicBool,
    configured: AtomicBool,
    ready: Mutex<Option<oneshot::Sender<Result<()>>>>,
    on_error: OnError,
    state: Mutex<State>,
}

impl Gemini {
    fn failed(&self, code: &str) -> Error {
        live_failure(if self.live { code } else { "gemini" })
    }

    fn gate(&self) -> Signal {
        Signal::any(&[&self.signal, &self.stopped.signal()])
    }

    fn close(&self, error: Option<Error>) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.stopped.abort(Error::new("closed"));
        if !self.configured.load(Ordering::SeqCst)
            && let Some(ready) = self.ready.lock().take()
        {
            let why = if self.signal.is_aborted() {
                self.signal.reason().unwrap_or_else(|| self.failed("setup"))
            } else {
                error.unwrap_or_else(|| self.failed("setup"))
            };
            let _ = ready.send(Err(why));
        }
        self.wire.terminate();
    }

    fn fail(&self, code: &str) {
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        let error = self.failed(code);
        self.close(Some(error.clone()));
        if self.configured.load(Ordering::SeqCst) && !self.signal.is_aborted() {
            (self.on_error)(error);
        }
    }

    fn send(&self, value: &Value) -> Result<()> {
        self.gate().check()?;
        if !self.wire.is_open() {
            return Err(self.failed("closed"));
        }
        if self.wire.buffered() > 3_000_000 {
            return Err(self.failed("busy"));
        }
        if self.wire.send(&js::stringify(value)).is_err() {
            self.fail("connection");
        }
        Ok(())
    }

    fn request(&self, prompt: &str, images: &[InlineImage]) -> Result<()> {
        let mut parts: Vec<Value> = images.iter().map(|image| json!({"inlineData": {"data": image.data, "mimeType": image.mime_type}})).collect();
        parts.push(json!({"text": prompt}));
        self.state.lock().requested = true;
        self.send(&json!({"clientContent": {"turns": [{"role": "user", "parts": parts}], "turnComplete": true}}))
    }
}

/// The error codes of the provider, as local labels.
fn provider_code(error: &Value) -> &'static str {
    match error.at("code").as_f64() {
        Some(429.0) => "quota",
        Some(401.0 | 403.0) => "denied",
        Some(400.0) => "request",
        _ => "provider",
    }
}

#[allow(clippy::too_many_arguments)]
async fn open(
    ws: &Arc<Workspace>,
    neighbours: &Neighbours,
    choice: &Value,
    signal: Signal,
    system: &str,
    chat_id: &str,
    bot_id: &str,
    on_command: OnCommand,
    on_error: OnError,
    tool: Value,
) -> Result<Arc<Gemini>> {
    if !neighbours.voice.has_key("gemini") {
        return Err(Error::new("Connect Gemini in Voice before using Gemini Live."));
    }
    signal.check()?;
    let name = tool.text("name").unwrap_or_default().to_owned();
    let live = name == "computer_command";
    let failed = |code: &str| live_failure(if live { code } else { "gemini" });
    let tail = if live {
        "Each frame number labels the immediately preceding video image. Wait for the function response before the next action. If waitForNextFrame is true wait for a newer labeled image."
    } else {
        "Put your entire command object in the json field."
    };
    let instructions = format!("{system}\nOnly call {name}. Never speak or describe the screen aloud. {tail}");
    let model = choice.text("model").unwrap_or_default().to_owned();
    let offer = signal
        .race(
            neighbours
                .voice
                .live_gemini(GeminiRequest { model: model.clone(), voice: "Aoede".into(), instructions, tools: vec![tool.clone()] }, signal.clone()),
        )
        .await;
    let offer = match offer {
        Ok(offer) => offer,
        Err(_) => {
            signal.check()?;
            return Err(failed("setup"));
        }
    };
    signal.check()?;
    let setup_ok = offer.at("setup").at("setup").text("model") == Some(format!("models/{model}").as_str())
        && offer
            .at("setup")
            .at("setup")
            .list("tools")
            .iter()
            .any(|group| group.list("functionDeclarations").iter().any(|declared| declared.text("name") == Some(name.as_str())));
    if !setup_ok {
        return Err(failed("setup"));
    }
    let mut setup = offer.at("setup").at("setup").as_object().cloned().unwrap_or_default();
    setup.shift_remove("inputAudioTranscription");
    setup.shift_remove("outputAudioTranscription");
    // Video can arrive during a function call without interrupting that call.
    setup.insert("realtimeInputConfig".into(), json!({"activityHandling": "NO_INTERRUPTION"}));
    let url = offer.text("url").unwrap_or_default().to_owned();
    let Connection { wire, events } = neighbours
        .connect
        .websocket(&url, Vec::new(), SocketOptions { max_payload: 2_000_000, handshake_ms: 12000 })
        .await
        .map_err(|_| failed("connection"))?;
    let parent = ws.active.get(chat_id);
    let (ready_tx, ready_rx) = oneshot::channel();
    let gemini = Arc::new(Gemini {
        wire,
        neighbours: neighbours.clone(),
        signal: signal.clone(),
        stopped: Abort::new(),
        live,
        tool: name,
        closed: AtomicBool::new(false),
        configured: AtomicBool::new(false),
        ready: Mutex::new(Some(ready_tx)),
        on_error,
        state: Mutex::new(State { pending: None, time: now_ms(), last_frame: 0, last_id: 0, requested: false, seen: HashSet::new() }),
    });
    let reader = (gemini.clone(), ws.clone(), choice.clone(), chat_id.to_owned(), bot_id.to_owned());
    tokio::spawn(async move { read(reader.0, events, Value::Object(setup), on_command, parent, reader.1, reader.2, reader.3, reader.4).await });
    ready_rx.await.map_err(|_| failed("setup"))??;
    Ok(gemini)
}

#[allow(clippy::too_many_arguments)]
async fn read(
    gemini: Arc<Gemini>,
    mut events: mpsc::UnboundedReceiver<WireEvent>,
    setup: Value,
    on_command: OnCommand,
    parent: Option<Arc<bk_core::Turn>>,
    ws: Arc<Workspace>,
    choice: Value,
    chat_id: String,
    bot_id: String,
) {
    let deadline = tokio::time::sleep(Duration::from_secs(15));
    tokio::pin!(deadline);
    let (stopped, aborted) = (gemini.stopped.signal(), gemini.signal.clone());
    loop {
        let timer_on = !gemini.configured.load(Ordering::SeqCst);
        tokio::select! {
            biased;
            _ = stopped.stopped() => break,
            _ = aborted.stopped() => { gemini.close(None); break }
            _ = &mut deadline, if timer_on => { gemini.fail("timeout"); break }
            event = events.recv() => {
                match event {
                    None | Some(WireEvent::Close) => { gemini.fail("closed"); break }
                    Some(WireEvent::Error) => { gemini.fail("connection"); break }
                    Some(WireEvent::Open) => {
                        if gemini.send(&json!({"setup": setup})).is_err() {
                            gemini.fail("setup");
                            break;
                        }
                    }
                    Some(WireEvent::Message { bytes, .. }) => {
                        if gemini.closed.load(Ordering::SeqCst) || gemini.gate().is_aborted() {
                            continue;
                        }
                        let handled = message(&gemini, &bytes, &on_command, &parent, &ws, &choice, &chat_id, &bot_id);
                        if let Err(code) = handled {
                            gemini.fail(code);
                            if gemini.closed.load(Ordering::SeqCst) {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
}

/// One message of the provider. `Err` is the label of what went wrong.
#[allow(clippy::too_many_arguments)]
fn message(
    gemini: &Arc<Gemini>,
    bytes: &[u8],
    on_command: &OnCommand,
    parent: &Option<Arc<bk_core::Turn>>,
    ws: &Arc<Workspace>,
    choice: &Value,
    chat_id: &str,
    bot_id: &str,
) -> std::result::Result<(), &'static str> {
    let event: Value = serde_json::from_slice(bytes).map_err(|_| "event")?;
    if json::truthy(event.at("error")) {
        return Err(provider_code(event.at("error")));
    }
    if json::truthy(event.at("goAway")) {
        return Err("ended");
    }
    if json::truthy(event.at("serverContent").at("interrupted")) {
        return Err("interrupted");
    }
    if json::truthy(event.at("toolCallCancellation")) {
        return Err("canceled");
    }
    if !gemini.neighbours.voice.has_key("gemini") {
        return Err("access");
    }
    if !gemini.configured.load(Ordering::SeqCst) {
        if !json::truthy(event.at("setupComplete")) {
            return Err("setup");
        }
        gemini.configured.store(true, Ordering::SeqCst);
        if let Some(ready) = gemini.ready.lock().take() {
            let _ = ready.send(Ok(()));
        }
        return Ok(());
    }
    if json::truthy(event.at("usageMetadata"))
        && let Some(parent) = parent
    {
        let usage = event.at("usageMetadata");
        let mut counts = Map::new();
        let pick = |keys: &[&str]| keys.iter().map(|key| usage.at(key)).find(|value| !value.is_null()).cloned();
        for (key, value) in [
            ("input_tokens", pick(&["promptTokenCount"])),
            ("output_tokens", pick(&["responseTokenCount", "candidatesTokenCount"])),
            ("cache_read_input_tokens", pick(&["cachedContentTokenCount"])),
        ] {
            if let Some(value) = value {
                counts.insert(key.into(), value);
            }
        }
        let time = gemini.state.lock().time;
        gemini.neighbours.usage.record(
            ws,
            Some(parent),
            UsageRecord {
                target: Target { choice: choice.clone(), entry: json!({}), api: "gemini-live".into() },
                usage: Value::Object(counts),
                bot_id: bot_id.to_owned(),
                chat_id: chat_id.to_owned(),
                time,
                status: None,
                as_reply: false,
            },
        );
        gemini.state.lock().time = now_ms();
    }
    if !json::truthy(event.at("toolCall")) {
        let state = gemini.state.lock();
        if json::truthy(event.at("serverContent").at("turnComplete")) && state.requested && state.pending.is_none() && state.seen.is_empty() {
            return Err("empty");
        }
        return Ok(());
    }
    let calls = event.at("toolCall").at("functionCalls").as_array();
    let call = calls.and_then(|calls| calls.first());
    if gemini.state.lock().pending.is_some() {
        return Err("pending");
    }
    let limit = if gemini.live { 4096 } else { 65536 };
    let id = call.and_then(|call| call.at("id").as_str()).filter(|id| !id.is_empty() && js::len(id) <= 256);
    let valid = gemini.state.lock().requested
        && calls.is_some_and(|calls| calls.len() == 1)
        && id.is_some()
        && call.is_some_and(|call| {
            call.text("name") == Some(gemini.tool.as_str()) && json::truthy(call.at("args")) && js::len(&js::stringify(call.at("args"))) <= limit
        });
    let (Some(id), Some(call), true) = (id, call, valid) else { return Err("tool") };
    {
        let mut state = gemini.state.lock();
        if !state.seen.insert(id.to_owned()) {
            return Err("duplicate");
        }
        state.pending = Some(id.to_owned());
    }
    tokio::spawn(on_command(Value::from(id), call.at("args").clone()));
    Ok(())
}

struct GeminiChannel(Arc<Gemini>);

impl LiveChannel for GeminiChannel {
    fn paced(&self) -> bool {
        true
    }

    /// Gemini Live accepts video at one frame per second. The shared producer keeps the newest pending observation instead of buffering a movie.
    fn wait_for_frame(&self) -> Option<BoxFuture<()>> {
        let (gemini, wait) = (self.0.clone(), self.0.state.lock().last_frame + 1000 - now_ms());
        Some(Box::pin(async move {
            if wait > 0 {
                let _ = gemini.gate().sleep(Duration::from_millis(wait as u64)).await;
            }
        }))
    }

    fn frame(&self, frame: Arc<LiveFrame>) -> BoxFuture<Result<()>> {
        let gemini = self.0.clone();
        Box::pin(async move {
            gemini.gate().check()?;
            if !gemini.neighbours.voice.has_key("gemini") {
                return Err(gemini.failed("access"));
            }
            let requested = {
                let mut state = gemini.state.lock();
                state.last_frame = now_ms();
                state.last_id = frame.id;
                state.requested
            };
            gemini.send(&json!({"realtimeInput": {"video": {"mimeType": "image/jpeg", "data": STANDARD.encode(&frame.jpeg)}}}))?;
            if requested {
                gemini.send(&json!({"realtimeInput": {"text": js::stringify(&json!({"frame": frame.id, "width": number(frame.width), "height": number(frame.height)}))}}))?;
            }
            Ok(())
        })
    }

    fn steer(&self, goal: String) -> BoxFuture<Result<()>> {
        let gemini = self.0.clone();
        Box::pin(async move {
            let last = {
                let mut state = gemini.state.lock();
                state.requested = true;
                state.last_id
            };
            gemini.send(&json!({"realtimeInput": {"text": js::stringify(&json!({"request": goal, "frame": last}))}}))
        })
    }

    fn result(&self, id: Value, response: Value) -> BoxFuture<Result<()>> {
        let gemini = self.0.clone();
        Box::pin(async move {
            let call = js::string(&id);
            let last = {
                let mut state = gemini.state.lock();
                if gemini.closed.load(Ordering::SeqCst) || state.pending.as_deref() != Some(call.as_str()) {
                    return Ok(());
                }
                state.pending = None;
                state.last_id
            };
            let mut observed = response.as_object().cloned().unwrap_or_default();
            let wait = response.at("waitForNextFrame") == &Value::Bool(true);
            observed.insert("frame".into(), last.into());
            observed.insert("waitForNextFrame".into(), wait.into());
            gemini.send(&json!({"toolResponse": {"functionResponses": [{"id": call, "name": gemini.tool, "response": observed}]}}))
        })
    }

    fn close(&self) -> BoxFuture<()> {
        let gemini = self.0.clone();
        Box::pin(async move { gemini.close(None) })
    }
}

/// Opens Gemini Live for a live session on a display.
pub async fn open_gemini(
    ws: &Arc<Workspace>,
    neighbours: &Neighbours,
    choice: &Value,
    opening: Opening,
    chat_id: &str,
    bot_id: &str,
    tool: Value,
) -> Result<Arc<dyn LiveChannel>> {
    let Opening { signal, system, on_command, on_error } = opening;
    let gemini = open(ws, neighbours, choice, signal, system, chat_id, bot_id, on_command, on_error, tool).await?;
    Ok(Arc::new(GeminiChannel(gemini)))
}

/// The standard loop's JSON from a Gemini Live model, as one piece of text.
pub async fn gemini_computer_text(ws: &Arc<Workspace>, neighbours: &Neighbours, choice: &Value, request: &TextRequest) -> Result<String> {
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
    let on_command: OnCommand = {
        let settle = settle.clone();
        Arc::new(move |_id, args| {
            match args.text("json") {
                Some(text) => settle(Ok(text.to_owned())),
                None => settle(Err(live_failure("gemini"))),
            }
            Box::pin(async {})
        })
    };
    let failing = settle.clone();
    let on_error: OnError = Arc::new(move |error| failing(Err(error)));
    let gemini =
        open(ws, neighbours, choice, request.signal.clone(), &request.system, &request.chat_id, &request.bot_id, on_command, on_error, native_tool()).await?;
    let work = async {
        gemini.request(&request.prompt, &request.images)?;
        tokio::select! {
            biased;
            why = request.signal.stopped() => Err(why),
            reply = reply_rx => reply.map_err(|_| live_failure("gemini"))?,
        }
    }
    .await;
    gemini.close(None);
    work
}
