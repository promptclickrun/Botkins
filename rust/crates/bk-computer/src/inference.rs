//! One model request, never a chat session, a tool loop or a failover.
//!
//! A selection names a model in its provider's catalog; the line to the provider (its sign-in, its address) belongs to
//! [`Gateway`](crate::neighbours::Gateway). Follows computer-inference.mjs.

use std::sync::{Arc, LazyLock};

use bk_base::{Error, Json, Map, Result, Value, js, json, now_ms};
use bk_core::{Turn, Workspace};
use regex::Regex;

use crate::{
    Neighbours, Signal,
    models::validate_selection,
    neighbours::{Streamed, Target, UsageRecord},
};

/// The code of an error whose sentence is the person's to read. Anything else becomes a plain one.
pub const MODEL_ERROR: &str = "COMPUTER_MODEL";
const UNAVAILABLE: &str = "The selected computer-use model is unavailable. Check Model providers in Settings.";

/// An error that says what is wrong with the model, in words the person reads.
pub fn model_error(message: impl Into<String>) -> Error {
    Error::coded(MODEL_ERROR, message)
}

fn unavailable() -> Error {
    model_error(UNAVAILABLE)
}

fn plain(error: Error) -> Error {
    if error.code() == Some(MODEL_ERROR) { error } else { unavailable() }
}

/// The path of each API behind the gateway.
pub fn path(api: &str) -> Option<&'static str> {
    match api {
        "completions" => Some("chat/completions"),
        "responses" => Some("responses"),
        "messages" => Some("v1/messages"),
        _ => None,
    }
}

fn enabled(neighbours: &Neighbours, choice: &Value) -> Result<String> {
    let id = choice.filled("provider").unwrap_or_default();
    if id.is_empty() || !neighbours.providers.is_enabled(id) {
        return Err(unavailable());
    }
    if neighbours.providers.held(choice) {
        return Err(model_error("The selected computer-use model is temporarily on hold."));
    }
    Ok(id.to_owned())
}

/// The model a selection names, found in the catalog of its provider and the API it is asked through.
pub async fn resolve_model(neighbours: &Neighbours, selection: &Value, vision: bool, signal: Option<&Signal>) -> Result<Target> {
    resolve(neighbours, selection, vision, signal).await.map_err(plain)
}

async fn resolve(neighbours: &Neighbours, selection: &Value, vision: bool, signal: Option<&Signal>) -> Result<Target> {
    if selection.filled("provider").is_none() || selection.text("model").is_none_or(|model| js::trim(model).is_empty()) {
        return Err(unavailable());
    }
    let id = enabled(neighbours, selection)?;
    let wait = async {
        let status = neighbours.providers.status(&id).await;
        let catalog = neighbours.providers.catalog().await?;
        Ok((status, catalog))
    };
    let (status, catalog) = match signal {
        Some(signal) => signal.race(wait).await?,
        None => wait.await?,
    };
    let Some(status) =
        status.filter(|status| json::truthy(status.at("connected")) && !json::truthy(status.at("error")) && status.at("installed") != &Value::Bool(false))
    else {
        return Err(unavailable());
    };
    // A missing pinned id is never resolved to a family alias that can change later.
    let entry = catalog.iter().find(|entry| {
        entry.text("provider") == Some(id.as_str())
            && entry.at("id") == selection.at("model")
            && (!json::truthy(selection.at("source")) || entry.at("source") == selection.at("source"))
    });
    let Some(entry) = entry.filter(|entry| entry.at("enabled") != &Value::Bool(false) && entry.at("disabled") != &Value::Bool(true)) else {
        return Err(unavailable());
    };
    let choice = validate_selection(std::slice::from_ref(entry), selection)?;
    // Local OpenAI-compatible catalogs often don't declare image support.
    if vision && entry.at("vision") == &Value::Bool(false) {
        return Err(model_error("The selected computer-use model cannot read images."));
    }
    let api = async { neighbours.gateway.api(&choice, entry, &status).await.map_err(|_| unavailable()) };
    let api = match signal {
        Some(signal) => signal.race(api).await?,
        None => api.await?,
    };
    if path(&api).is_none() || enabled(neighbours, &choice)? != id {
        return Err(unavailable());
    }
    Ok(Target { choice, entry: entry.clone(), api })
}

/// Checks a concrete selection without making a reply.
pub async fn check_computer_model(neighbours: &Neighbours, selection: &Value, vision: bool, signal: Option<&Signal>) -> Result<Value> {
    Ok(resolve_model(neighbours, selection, vision, signal).await?.choice)
}

/// A picture the model is shown.
#[derive(Clone, Debug)]
pub struct InlineImage {
    pub data: String,
    pub mime_type: String,
}

fn image_url(image: &InlineImage) -> String {
    format!("data:{};base64,{}", image.mime_type, image.data)
}

/// The body of the request, in the shape of the API.
pub fn request_body(target: &Target, system: Option<&str>, prompt: &str, images: &[InlineImage]) -> Value {
    let (provider, model) = (target.choice.text("provider"), target.choice.at("model"));
    let effort = target.choice.at("reasoningEffort");
    let effort = json::truthy(effort).then_some(effort);
    let mut body = Map::new();
    match target.api.as_str() {
        "responses" => {
            let mut content = vec![json!({"type": "input_text", "text": prompt})];
            content.extend(images.iter().map(|image| json!({"type": "input_image", "image_url": image_url(image)})));
            body.insert("model".into(), model.clone());
            body.insert("stream".into(), true.into());
            body.insert("store".into(), false.into());
            if let Some(system) = system {
                body.insert("instructions".into(), system.into());
            }
            body.insert("input".into(), json!([{"role": "user", "content": content}]));
            if let Some(effort) = effort {
                body.insert("reasoning".into(), json!({"effort": effort}));
            }
        }
        "messages" => {
            let mut content = vec![json!({"type": "text", "text": prompt})];
            content
                .extend(images.iter().map(|image| json!({"type": "image", "source": {"type": "base64", "media_type": image.mime_type, "data": image.data}})));
            body.insert("model".into(), model.clone());
            body.insert("stream".into(), true.into());
            if let Some(system) = system {
                body.insert("system".into(), system.into());
            }
            body.insert("messages".into(), json!([{"role": "user", "content": content}]));
            let max = target.entry.at("maxOutput");
            body.insert("max_tokens".into(), if max.is_null() { 16384.into() } else { max.clone() });
            if json::truthy(target.entry.at("adaptiveThinking")) {
                body.insert("thinking".into(), json!({"type": "adaptive"}));
            }
            if let Some(effort) = effort {
                body.insert("output_config".into(), json!({"effort": effort}));
            }
        }
        _ => {
            let content = if images.is_empty() {
                Value::from(prompt)
            } else {
                let mut parts = vec![json!({"type": "text", "text": prompt})];
                parts.extend(images.iter().map(|image| json!({"type": "image_url", "image_url": {"url": image_url(image)}})));
                Value::Array(parts)
            };
            body.insert("model".into(), model.clone());
            body.insert("stream".into(), true.into());
            body.insert("stream_options".into(), json!({"include_usage": true}));
            let mut messages = Vec::new();
            if let Some(system) = system.filter(|system| !system.is_empty()) {
                messages.push(json!({"role": "system", "content": system}));
            }
            messages.push(json!({"role": "user", "content": content}));
            body.insert("messages".into(), Value::Array(messages));
            if let Some(effort) = effort {
                if provider == Some("openrouter") {
                    body.insert("reasoning".into(), json!({"effort": effort}));
                } else {
                    body.insert("reasoning_effort".into(), effort.clone());
                }
            }
        }
    }
    Value::Object(body)
}

/// What one event of the stream says.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Part {
    pub text: Option<String>,
    pub done: bool,
    pub finished: bool,
}

fn failed() -> Error {
    model_error("The computer-use model stopped before finishing its reply.")
}

/// The new text or the end an event brings. A failure of the model is an error.
pub fn answer_part(api: &str, event: &Value) -> Result<Part> {
    if json::truthy(event.at("error")) || event.text("type") == Some("error") {
        return Err(failed());
    }
    let text = |value: &Value| value.as_str().map(str::to_owned);
    match api {
        "messages" => {
            let stop = event.at("delta").at("stop_reason");
            if json::truthy(stop) && stop.as_str() != Some("end_turn") && stop.as_str() != Some("stop_sequence") {
                return Err(failed());
            }
            if event.text("type") == Some("content_block_delta") && event.at("delta").text("type") == Some("text_delta") {
                return Ok(Part { text: text(event.at("delta").at("text")), ..Part::default() });
            }
            Ok(Part { done: event.text("type") == Some("message_stop"), ..Part::default() })
        }
        "responses" => {
            let kind = event.text("type");
            if json::truthy(event.at("response").at("error")) || kind == Some("response.failed") || kind == Some("response.incomplete") {
                return Err(failed());
            }
            if kind == Some("response.output_text.delta") {
                return Ok(Part { text: text(event.at("delta")), ..Part::default() });
            }
            Ok(Part { done: kind == Some("response.completed"), ..Part::default() })
        }
        _ => {
            if event.as_str() == Some("[DONE]") {
                return Ok(Part { done: true, ..Part::default() });
            }
            let part = event.at("choices").as_array().and_then(|choices| choices.first()).unwrap_or(&Value::Null);
            let reason = part.at("finish_reason");
            if json::truthy(reason) && reason.as_str() != Some("stop") {
                return Err(failed());
            }
            // Completions can send a usage-only chunk after the last token.
            Ok(Part { text: text(part.at("delta").at("content")), done: false, finished: reason.as_str() == Some("stop") })
        }
    }
}

static FRAMES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r?\n\r?\n").expect("a fixed pattern"));
static LINES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r?\n").expect("a fixed pattern"));
static EVENT_STREAM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^text/event-stream\b").expect("a fixed pattern"));
/// The most a half-read event may hold, in UTF-16 units.
const MAX_PENDING: usize = 16 * 1024 * 1024;

/// The events of a response, one at a time. A frame and a character can both span reads.
pub struct Events {
    body: tokio::sync::mpsc::Receiver<Result<Vec<u8>>>,
    bytes: Vec<u8>,
    pending: String,
    ready: std::collections::VecDeque<Value>,
    started: bool,
}

impl Events {
    /// Opens a response as a stream of events. `provider` is the one the request went to.
    pub fn open(response: Streamed, provider: &str) -> Result<Self> {
        if !(200..300).contains(&response.status) {
            return Err(model_error(format!("The computer-use model request failed (HTTP {}).", response.status)));
        }
        // The ChatGPT plan streams Responses events without a Content-Type header. Still require well-formed, completed events.
        let plan = provider == "codex" && response.content_type.is_none() && response.status == 200;
        if !plan && !response.content_type.as_deref().is_some_and(|kind| EVENT_STREAM.is_match(kind)) {
            return Err(model_error(format!("The computer-use model did not return a stream (HTTP {}).", response.status)));
        }
        Ok(Self { body: response.body, bytes: Vec::new(), pending: String::new(), ready: Default::default(), started: false })
    }

    /// The text that arrived whole, with what is left of a character kept for the next read.
    fn take_text(&mut self) -> Result<String> {
        let valid = match std::str::from_utf8(&self.bytes) {
            Ok(text) => text.len(),
            Err(error) if error.error_len().is_none() => error.valid_up_to(),
            Err(_) => return Err(Error::new("invalid UTF-8")),
        };
        let text = String::from_utf8_lossy(&self.bytes[..valid]).into_owned();
        self.bytes.drain(..valid);
        Ok(text)
    }

    /// The next event, or none at the end of the body.
    pub async fn next(&mut self) -> Result<Option<Value>> {
        loop {
            if let Some(event) = self.ready.pop_front() {
                return Ok(Some(event));
            }
            let Some(chunk) = self.body.recv().await else { return Ok(None) };
            self.bytes.extend(chunk?);
            let mut text = self.take_text()?;
            if !self.started && !text.is_empty() {
                self.started = true;
                if let Some(rest) = text.strip_prefix('\u{feff}') {
                    text = rest.to_owned();
                }
            }
            self.pending.push_str(&text);
            let mut frames: Vec<String> = FRAMES.split(&self.pending).map(str::to_owned).collect();
            self.pending = frames.pop().unwrap_or_default();
            if js::len(&self.pending) > MAX_PENDING {
                return Err(model_error("The computer-use model sent an oversized event."));
            }
            for frame in frames {
                let data = LINES.split(&frame).filter_map(|line| line.strip_prefix("data:")).map(js::trim_start).collect::<Vec<_>>().join("\n");
                if data.is_empty() {
                    continue;
                }
                self.ready.push_back(if data == "[DONE]" { Value::from(data) } else { serde_json::from_str(&data).map_err(|_| Error::new("bad event"))? });
            }
        }
    }
}

/// What a request is for.
#[derive(Clone, Debug)]
pub struct ModelRequest {
    pub system: Option<String>,
    pub prompt: String,
    pub images: Vec<InlineImage>,
    pub bot_id: String,
    pub chat_id: String,
}

static BASE64: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9+/]+={0,2}$").expect("a fixed pattern"));

/// What was generated so far, which says how it ended: a reply that was cut short is never taken for a whole one.
pub struct ModelStream {
    ws: Arc<Workspace>,
    neighbours: Neighbours,
    selection: Value,
    request: ModelRequest,
    signal: Option<Signal>,
    parent: Option<Arc<Turn>>,
    time: i64,
    target: Option<Target>,
    events: Option<Events>,
    usage: Option<Map>,
    status: &'static str,
    wrote: bool,
    complete: bool,
    ended: bool,
    as_reply: bool,
}

/// Starts a request to the model a selection names. Nothing is sent until the first [`ModelStream::next`].
pub fn stream_computer_model(ws: &Arc<Workspace>, neighbours: &Neighbours, selection: Value, request: ModelRequest, signal: Option<Signal>) -> ModelStream {
    let parent = ws.active.get(&request.chat_id);
    ModelStream {
        ws: ws.clone(),
        neighbours: neighbours.clone(),
        selection,
        request,
        signal,
        parent,
        time: now_ms(),
        target: None,
        events: None,
        usage: None,
        status: "Stopped",
        wrote: false,
        complete: false,
        ended: false,
        as_reply: false,
    }
}

fn stopped() -> Error {
    Error::coded("AbortError", "Computer use was stopped.")
}

impl ModelStream {
    /// The request is the turn's own answer (a guest's, desktop/desktop/guests.mjs), not a worker's.
    pub fn as_reply(mut self) -> Self {
        self.as_reply = true;
        self
    }

    fn check(&self) -> Result<()> {
        self.signal.as_ref().map_or(Ok(()), Signal::check)
    }

    async fn begin(&mut self) -> Result<()> {
        self.check()?;
        let valid = |image: &InlineImage| ["image/jpeg", "image/png", "image/webp"].contains(&image.mime_type.as_str()) && BASE64.is_match(&image.data);
        if !self.request.images.iter().all(valid) {
            return Err(model_error("Computer use needs an inline image."));
        }
        let target = resolve_model(&self.neighbours, &self.selection, !self.request.images.is_empty(), self.signal.as_ref()).await?;
        self.check()?;
        let body = request_body(&target, self.request.system.as_deref(), &self.request.prompt, &self.request.images);
        let sending = self.neighbours.gateway.send(&target, body, self.signal.clone().unwrap_or_else(Signal::never));
        let response = match &self.signal {
            Some(signal) => signal.race(sending).await?,
            None => sending.await?,
        };
        self.events = Some(Events::open(response, target.choice.text("provider").unwrap_or_default())?);
        self.target = Some(target);
        Ok(())
    }

    async fn step(&mut self) -> Result<Option<String>> {
        if self.events.is_none() {
            self.begin().await?;
        }
        loop {
            let Some(events) = self.events.as_mut() else { return Ok(None) };
            let next = match &self.signal {
                Some(signal) => signal.race(events.next()).await?,
                None => events.next().await?,
            };
            let Some(event) = next else { break };
            self.check()?;
            if event.is_null() {
                return Err(Error::new("bad event"));
            }
            let counts = [event.at("message").at("usage"), event.at("response").at("usage"), event.at("usage")].into_iter().find(|counts| !counts.is_null());
            if let Some(Value::Object(counts)) = counts {
                self.usage.get_or_insert_with(Map::new).extend(counts.clone());
            }
            let api = self.target.as_ref().map(|target| target.api.clone()).unwrap_or_default();
            let part = answer_part(&api, &event)?;
            self.complete |= part.done || part.finished;
            if part.done {
                break;
            }
            if let Some(text) = part.text.filter(|text| !text.is_empty()) {
                self.wrote = true;
                return Ok(Some(text));
            }
        }
        self.check()?;
        if !self.complete || !self.wrote {
            return Err(model_error("The computer-use model did not finish a text reply."));
        }
        self.status = "Done";
        Ok(None)
    }

    /// The next piece of the answer, or none when it is whole. A reply that stopped short is an error.
    pub async fn next(&mut self) -> Result<Option<String>> {
        if self.ended {
            return Ok(None);
        }
        match self.step().await {
            Ok(Some(text)) => Ok(Some(text)),
            Ok(None) => {
                self.ended = true;
                Ok(None)
            }
            Err(error) => {
                self.ended = true;
                if self.signal.as_ref().is_some_and(Signal::is_aborted) {
                    return Err(stopped());
                }
                self.status = "Failed";
                Err(plain_stream(error))
            }
        }
    }
}

fn plain_stream(error: Error) -> Error {
    if error.code() == Some(MODEL_ERROR) { error } else { model_error("The computer-use model stream failed.") }
}

impl Drop for ModelStream {
    /// Counts what was used, however it ended.
    fn drop(&mut self) {
        if let (Some(usage), Some(target)) = (self.usage.take(), self.target.take()) {
            self.neighbours.usage.record(
                &self.ws,
                self.parent.as_ref(),
                UsageRecord {
                    target,
                    usage: Value::Object(usage),
                    bot_id: self.request.bot_id.clone(),
                    chat_id: self.request.chat_id.clone(),
                    time: self.time,
                    status: Some(self.status),
                    as_reply: self.as_reply,
                },
            );
        }
    }
}
