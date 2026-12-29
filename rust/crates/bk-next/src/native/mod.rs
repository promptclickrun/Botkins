//! A gateway turn with no external engine. Like Codex's session/turn and tools/router,
//! the turn owns the conversation, one sampling step reads a stream, and the tool
//! router pairs an advertised specification with an executable handler. Only complete
//! generations can cause effects. Never retry a partially executed turn on another engine.

mod admission;
mod anthropic;
mod attachment;
mod attempt;
use attempt::Transport;
use bk_proto::outcome::Purpose;
mod auxiliary;
mod compaction;
mod completion;
use auxiliary::Review;
use context::receipt;
mod chat;
mod context;
mod files;
mod mcp;
mod projection;
pub(crate) use mcp::Catalog;
pub(super) mod recovery;
mod responses;
mod router;
pub(crate) use router::Program;
mod shell;

use std::collections::HashSet;

use super::*;
use crate::{
    gateway::{Address, Wire},
    registry::{PROMPT_PLACEHOLDER, SESSION_HEADER},
};
use responses::{Event, tool_result, user_message};
use router::Router;

pub(super) fn local_schemas() -> &'static [Value] {
    static SCHEMAS: std::sync::LazyLock<Vec<Value>> = std::sync::LazyLock::new(|| {
        let mut schemas = files::schemas();
        schemas.push(shell::schema());
        schemas
    });
    SCHEMAS.as_slice()
}

// The gateway uses this opaque key for prompt cache affinity. Stable across
// restarts, scoped to one workspace and chat. It grants no access by itself.
fn route_id(base: &std::path::Path, chat: &str) -> String {
    let digest =
        Sha256::new().chain_update(b"rust-loop\0").chain_update(base.as_os_str().as_encoded_bytes()).chain_update([0]).chain_update(chat.as_bytes()).finalize();
    hex::encode(digest)
}

/// How the part with the lines of one turn begins, after the person's words.
const TURN_LINES: &str = "\n\n";

/// Puts the person's words before the lines that Botkins adds for this turn alone: who speaks, the
/// time, what was recalled. History sends just the words again, so whatever stood before them would
/// end the cached prefix at the last prompt of every new turn.
fn words_first(message: &mut Value, said: &str) {
    let Some(prompt) = message["content"][0]["text"].as_str() else { return };
    let whole_lines = |at: usize| {
        let (before, after) = (&prompt[..at], &prompt[at + said.len()..]);
        (before.is_empty() || before.ends_with('\n')) && (after.is_empty() || after.starts_with('\n'))
    };
    let Some(at) = prompt.match_indices(said).map(|(at, _)| at).find(|at| whole_lines(*at)) else { return };
    let lines: Vec<&str> = [&prompt[..at], &prompt[at + said.len()..]].into_iter().map(str::trim).filter(|lines| !lines.is_empty()).collect();
    let lines = (!lines.is_empty()).then(|| format!("{TURN_LINES}{}", lines.join("\n\n")));
    message["content"][0]["text"] = json!(said);
    if let (Some(lines), Some(parts)) = (lines, message["content"].as_array_mut()) {
        parts.insert(1, json!({"type":"input_text","text":lines}));
    }
}

// A stopped generation can still have reached the model. Preserve only
// the vetted prompt digest for a retry. Never infer a completed tool or
// authorize an interrupted effect from a partial response.
struct Heard<'a> {
    host: &'a Host,
    session: &'a str,
    prompt: Option<String>,
    received: bool,
}

impl Drop for Heard<'_> {
    fn drop(&mut self) {
        if self.received
            && let Some(prompt) = self.prompt.take()
        {
            self.host.store.append_turn_receipts(self.session, prompt, None, Vec::new());
        }
    }
}

struct Route<'a> {
    session: Arc<Session>,
    client: &'a reqwest::Client,
    address: Address,
    source: String,
    wire: Wire,
    max_tokens: Option<u64>,
    id: String,
    host: &'a Host,
    owner: u64,
}

impl Drop for Route<'_> {
    fn drop(&mut self) {
        self.host.detach(&self.id, self.owner);
    }
}

enum Decoder {
    Responses(responses::Decoder),
    Chat(chat::Decoder),
    Messages(anthropic::Decoder),
}

impl Decoder {
    fn is_done(&self) -> bool {
        match self {
            Self::Responses(d) => d.is_done(),
            Self::Chat(d) => d.is_done(),
            Self::Messages(d) => d.is_done(),
        }
    }

    fn read(&mut self, chunk: Option<&[u8]>) -> Outcome<Vec<Event>> {
        match self {
            Self::Responses(d) => match chunk {
                Some(bytes) => d.push(bytes),
                None => d.finish(),
            },
            Self::Chat(d) => match chunk {
                Some(bytes) => d.push(bytes),
                None => d.finish(),
            },
            Self::Messages(d) => match chunk {
                Some(bytes) => d.push(bytes),
                None => d.finish(),
            },
        }
    }
}

/// How many replies in a row may have no call that can run.
const MAX_ASTRAY: usize = 3;
/// The pauses before a model request is sent again.
const PAUSES: [std::time::Duration; 3] = [std::time::Duration::from_millis(500), std::time::Duration::from_secs(2), std::time::Duration::from_secs(5)];
/// Marks a failure of the connection or the provider that may pass. It never leaves this module.
const PASSING: &str = "passing";

fn passing(message: impl Into<String>) -> Failure {
    Failure::coded(PASSING, message)
}

/// A failure as the rest of Botkins is told it.
fn settled(mut failure: Failure) -> Failure {
    if failure.code.as_deref() == Some(PASSING) {
        failure.code = None;
    }
    failure
}

/// Statuses of a provider in trouble. A limit (429) isn't one: a backup model can answer at once.
fn may_pass(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 500 | 502 | 503 | 504 | 529)
}

// A gateway error body can contain upstream credentials or request data.
// Name the plan only for the built-in routes, without copying that body.
fn gateway_failure(source: &str, status: reqwest::StatusCode) -> Failure {
    if status == reqwest::StatusCode::UNAUTHORIZED && matches!(source, "botkins-copilot" | "botkins-copilot-chat" | "botkins-copilot-claude") {
        return Failure::coded("401", "GitHub Copilot isn't signed in. Sign in again in Settings › Model providers.");
    }
    let message = format!("The model request failed (HTTP {}).", status.as_u16());
    if may_pass(status) { passing(message) } else { Failure::new(message) }
}

/// A single, explicit delay on a rejected request. No guessed wait for
/// absent, conflicting, long or date-based headers, or text in a model reply.
#[derive(Default)]
struct ShortLimit {
    delay: Option<std::time::Duration>,
}

impl ShortLimit {
    fn observe(&mut self, reply: &reqwest::Response) {
        if reply.status() != reqwest::StatusCode::TOO_MANY_REQUESTS {
            return;
        }
        let mut values = reply.headers().get_all(reqwest::header::RETRY_AFTER).iter();
        let Some(value) = values.next() else { return };
        if values.next().is_some() {
            return;
        }
        self.delay = match value.as_bytes() {
            b"0" => Some(std::time::Duration::from_millis(50)),
            b"1" => Some(std::time::Duration::from_secs(1)),
            _ => None,
        };
    }
}

impl Route<'_> {
    async fn request(&self, body: &Value, purpose: Purpose, short: Option<&mut ShortLimit>) -> Outcome<(reqwest::Response, Transport)> {
        let base = config::connection_url(&self.address.base_url, &self.source);
        let (request, decoder) = match self.wire {
            Wire::Responses => (self.client.post(format!("{base}/responses")).json(body), Decoder::Responses(Default::default())),
            Wire::ChatCompletions => {
                let mut request = chat::request(body)?;
                if self.source == "botkins-openrouter" {
                    chat::mark_prefix(&mut request);
                }
                (self.client.post(format!("{base}/chat/completions")).json(&request), Decoder::Chat(Default::default()))
            }
            Wire::AnthropicMessages => {
                let mut request = anthropic::request(body)?;
                if matches!(self.source.as_str(), "botkins-claude" | "botkins-copilot-claude") {
                    anthropic::mark_prefixes(&mut request);
                }
                if let Some(max) = self.max_tokens.filter(|n| *n > 0) {
                    request["max_tokens"] = json!(max.min(request["max_tokens"].as_u64().unwrap_or(max)));
                }
                (
                    self.client.post(format!("{base}/v1/messages")).header("anthropic-version", "2023-06-01").json(&request),
                    Decoder::Messages(Default::default()),
                )
            }
        };
        let mut attempt = Transport::new(&self.session, decoder, purpose, body["service_tier"] == "priority");
        let reply = request
            .bearer_auth(&self.address.secret)
            .header(SESSION_HEADER, &self.id)
            .header("accept", "text/event-stream")
            .send()
            .await
            .map_err(|_| passing("Could not reach the Botkins model gateway."))?;
        attempt.status = Some(reply.status().as_u16());
        if !reply.status().is_success() {
            if let Some(limit) = short {
                limit.observe(&reply);
            }
            return Err(gateway_failure(&self.source, reply.status()));
        }
        Ok((reply, attempt))
    }
}

/// One visible reasoning block per generation. Unlike reply text, the event
/// bridge scrubs reasoning deltas individually. Hold back any prefix of a
/// secret here, and drop that suffix if the generation is cancelled.
#[derive(Default)]
struct Reasoning {
    id: Option<String>,
    shown: String,
    pending: String,
}

impl Reasoning {
    fn delta(&mut self, scrubber: &Scrubber, text: &str) -> Option<Value> {
        if text.is_empty() {
            return None;
        }
        let id = self.id.get_or_insert_with(bk_base::uuid);
        self.pending.push_str(text);
        let (shown, pending) = crate::scrub::scrub_stream(scrubber, &self.pending);
        self.pending = pending;
        self.shown.push_str(&shown);
        (!shown.is_empty()).then(|| json!({"assistantMessageID":id,"ordinal":0,"delta":shown}))
    }

    fn end(mut self, scrubber: &Scrubber) -> Value {
        self.shown.push_str(&scrubber.replace(&self.pending));
        json!({"assistantMessageID":self.id,"ordinal":0,"text":self.shown})
    }
}

fn step_usage(response: &Value, tools: bool) -> Value {
    let usage = &response["usage"];
    let cached = usage.pointer("/input_tokens_details/cached_tokens").and_then(Value::as_u64).unwrap_or(0);
    let input = usage["input_tokens"].as_u64().unwrap_or(0).saturating_sub(cached);
    let mut data = json!({"finish":if tools {"tool_calls"} else {"stop"}});
    if usage.is_object() {
        data["tokens"] = json!({"input":input,"output":usage["output_tokens"],"cache":{"read":cached}});
        if let Some(written) = usage.get("cache_creation_input_tokens") {
            data["tokens"]["cache"]["write"] = written.clone();
        }
        data["native"] = json!({"responseModel":response["model"],"usage":usage});
    }
    data
}

impl Session {
    pub(super) async fn native_steer(&self, message: Message, expected: Option<&str>) -> bool {
        let (spec, id) = {
            let state = self.lock();
            let (Some(spec), Some(turn), Some(_)) = (&state.spec, &state.live.turn, &state.native_inbox) else { return false };
            // A persistent worker session may have advanced to another job
            // while this RPC was in transit. Check before invoking any hooks.
            if expected.is_some_and(|name| name != turn.id) || (expected.is_none() && spec.more.get("helper") == Some(&Value::Bool(true))) {
                return false;
            }
            (spec.clone(), turn.id.clone())
        };
        let Some(message) = self.prepare_steer(&spec, &message).await else { return false };
        let Ok(input) = self.native_message(&message, false).await else {
            return false;
        };
        let helper_receipt = if spec.more.get("helper") == Some(&Value::Bool(true))
            && !spec.plugin_hooks.iter().any(|name| name == "onUserPromptSubmitted")
            && message.attachments.is_empty()
            && input["content"][0]["text"].as_str().is_some_and(|text| text.contains(&message.prompt))
        {
            receipt(&json!({"role":"user","text":message.prompt,"runId":id}))
        } else {
            None
        };
        let mut state = self.lock();
        if state.stop_requested || state.closed || state.live.turn.as_ref().is_none_or(|t| t.id != id || t.ended || t.cancel.is_cancelled()) {
            return false;
        }
        let Some(inbox) = &mut state.native_inbox else { return false };
        inbox.push(input);
        if let Some(turn) = state.live.turn.as_mut() {
            if !turn.shells.required.is_empty() {
                // A correction can change which results matter. Reconsider
                // the live work against the updated request.
                turn.shells.required.clear();
                turn.shells.waiting = false;
            }
            turn.steers.revision = turn.steers.revision.saturating_add(1);
            turn.steers.changed.cancel();
            for (_, pending) in turn.steers.approvals.drain() {
                pending.cancel();
            }
            turn.steers.helper_receipts.extend(helper_receipt);
            if let Some(wake) = &turn.shells.wake {
                wake.notify_one();
            }
        }
        true
    }

    // Closing admission and checking for pending input must be atomic. A late
    // message the loop didn't take is left to the workspace for the next turn.
    fn native_messages(&self, finishing: bool) -> Vec<Value> {
        let mut state = self.lock();
        let messages = state.native_inbox.take().unwrap_or_default();
        if !finishing || !messages.is_empty() {
            state.native_inbox = Some(Vec::new());
        }
        if !messages.is_empty()
            && let Some(turn) = state.live.turn.as_mut()
        {
            turn.steers.checkpoint = true;
            turn.steers.changed = CancellationToken::new();
        }
        let ctx = self.ctx(&mut state);
        for _ in &messages {
            state.live.steer_delivered(&ctx, &bk_base::uuid());
        }
        messages
    }

    async fn native_route<'a>(self: &Arc<Self>, host: &'a Host, client: &'a reqwest::Client, spec: &Spec) -> Outcome<Route<'a>> {
        let address = host.gateway_address().await?;
        host.workspace.run_secrets(&host.run_secrets());
        self.mark_timing("host");
        let selection = self.selection(&spec.model);
        let connections = host.gateway.connections(&selection).await?;
        let model = config::engine_model_ref(&spec.model)?;
        let source = model["providerID"].as_str().unwrap_or_default();
        let id = model["id"].as_str().unwrap_or_default();
        let connection = connections.iter().find(|c| c.name == source).ok_or_else(|| Failure::new("This model's connection isn't available."))?;
        let wire = connection.wire.ok_or_else(|| Failure::new("This model has no supported gateway protocol."))?;
        let max_tokens = connection.models.iter().find(|m| m.id == id).and_then(|m| m.max_tokens);
        let (window, images) = self.model_facts(&connections, source, id);
        {
            let mut state = self.lock();
            state.connections = connections;
            state.window = window;
            state.images = images;
            state.resumed = spec.has_replies || spec.established || spec.more.get("nativeHistoryRequired").and_then(Value::as_bool) == Some(true);
        }
        let route = Route {
            session: self.clone(),
            client,
            host,
            address,
            wire,
            max_tokens,
            id: route_id(&host.dirs.base, &self.id),
            source: source.to_owned(),
            owner: self.owner,
        };
        self.register(host, &route.id, spec);
        self.mark_timing("session");
        Ok(route)
    }

    /// Waits before a model request is sent again, when it failed for a reason that may pass and
    /// showed nothing. No tool runs before a reply is whole, so asking again repeats no action.
    async fn ask_again(&self, tries: &mut usize, failure: Failure, cancel: &CancellationToken) -> Outcome<()> {
        let pause = PAUSES.get(*tries).filter(|_| failure.code.as_deref() == Some(PASSING));
        let Some(pause) = pause else { return Err(settled(failure)) };
        *tries += 1;
        self.emit("assistant.intent", json!({"intent":"Retrying…"}), None);
        tokio::select! {
            () = cancel.cancelled() => {},
            () = tokio::time::sleep(*pause) => {},
        }
        Ok(())
    }

    /// The request went through: the next one has all its tries again.
    fn asked_again(&self, tries: &mut usize) {
        if std::mem::take(tries) > 0 {
            self.emit("assistant.intent", json!({"intent":""}), None);
        }
    }

    /// A successful end of the SSE response commits one generation to this turn's input.
    async fn sample(
        self: &Arc<Self>,
        route: &Route<'_>,
        body: &Value,
        heard: &mut Heard<'_>,
        purpose: Purpose,
        limit: Option<&mut ShortLimit>,
    ) -> Outcome<Option<(Vec<Value>, Value, Transport)>> {
        let changed = self.lock().live.turn.as_ref().ok_or_else(|| Failure::new("The turn ended."))?.steers.changed.clone();
        let (mut reply, mut attempt) = tokio::select! {
            biased;
            ()=changed.cancelled()=>return Ok(None),
            result=route.request(body,purpose,limit)=>result?,
        };
        let mut items = Vec::new();
        let mut text = String::new();
        let mut segment = bk_base::uuid();
        let mut segment_start = 0;
        let mut unmarked = None;
        let mut reasoning = Reasoning::default();
        let mut completed = None;
        let wake = {
            let mut state = self.lock();
            state.live.turn.as_mut().map(|turn| turn.shells.wake.get_or_insert_with(Default::default).clone()).unwrap_or_default()
        };
        // A steer commits the visible prefix in the workspace. Drop the
        // obsolete stream before it can append another section or run
        // calls the user interrupted. Never use an incomplete generation.
        let interrupted = || changed.is_cancelled();
        'stream: while !attempt.decoder.is_done() {
            self.workspace.ready().await;
            if interrupted() {
                break;
            }
            let chunk = tokio::select! {
                biased;
                () = wake.notified() => continue,
                result = reply.chunk() => result.map_err(|_| passing("The model connection was interrupted.")),
            };
            // Words the person has seen can't be taken back, so that reply isn't asked for again.
            let shown = !text.is_empty() || reasoning.id.is_some();
            let events = chunk.and_then(|chunk| attempt.read(chunk.as_deref())).map_err(|failure| if shown { settled(failure) } else { failure })?;
            for event in events {
                heard.received = true;
                if interrupted() {
                    break 'stream;
                }
                match event {
                    Event::Text(delta) => {
                        if text.len() == segment_start {
                            // Seal a plain item only when the next item really
                            // has words. Its phase may arrive after its text.
                            // Single messages need no extra workspace event.
                            if let Some(id) = unmarked.take() {
                                self.emit("assistant.message_boundary", json!({"messageId":id}), None);
                            }
                            self.received("session.text.started", &Value::Null, false).await;
                        }
                        text.push_str(&delta);
                        self.received("session.text.delta", &json!({"delta":delta,"messageId":segment}), false).await;
                    }
                    Event::Reasoning(delta) => {
                        let scrubber = self.ctx(&mut self.lock()).scrubber;
                        if let Some(data) = reasoning.delta(&scrubber, &delta) {
                            self.received("session.reasoning.delta", &data, false).await;
                        }
                    }
                    Event::Item(item) => {
                        if item["type"] == "message" && text.len() > segment_start {
                            self.received("session.text.ended", &json!({"text": &text[segment_start..]}), false).await;
                            if let Some(phase @ ("commentary" | "final_answer")) = item["phase"].as_str() {
                                self.emit("assistant.message_phase", json!({"phase":phase,"messageId":segment}), None);
                            } else {
                                unmarked = Some(segment);
                            }
                            segment_start = text.len();
                            segment = bk_base::uuid();
                        }
                        items.push(item);
                    }
                    Event::Done(response) => completed = Some(response),
                }
            }
        }
        if reasoning.id.is_some() {
            let scrubber = self.ctx(&mut self.lock()).scrubber;
            self.received("session.reasoning.ended", &reasoning.end(&scrubber), false).await;
        }
        if text.len() > segment_start {
            self.received("session.text.ended", &json!({"text": &text[segment_start..]}), false).await;
        }
        if interrupted() {
            return Ok(None);
        }
        let done = completed.ok_or_else(|| Failure::new("The model returned no final response."))?;
        if text.is_empty() && !items.iter().any(|item| item["type"] == "function_call") {
            return Err(Failure::new("The model returned no text or tool calls."));
        }
        Ok(Some((items, done, attempt)))
    }

    /// Finish in any order and present the results in dispatch order. Poll
    /// these futures here so Stop cannot leave independent tasks detached.
    async fn read_group(
        self: &Arc<Self>,
        host: &Arc<Host>,
        spec: &bk_proto::session::Spec,
        turn: &str,
        cancel: &CancellationToken,
        group: &[router::Call],
        input: &mut Vec<Value>,
    ) {
        use futures_util::{StreamExt, stream::FuturesUnordered};
        let mut pending = FuturesUnordered::new();
        let mut next = group.iter().enumerate();
        let mut ordered = vec![Value::Null; group.len()];
        loop {
            while pending.len() < crate::codemode::MAX_PARALLEL_READS && !self.stopped_or(cancel) && !self.has_update() {
                let Some((index, call)) = next.next() else { break };
                pending.push(async move {
                    let output = call.execute(self, host, spec, turn, cancel).await;
                    (index, tool_result(&call.provider_id, &output))
                });
            }
            let Some((index, result)) = pending.next().await else { break };
            ordered[index] = result;
        }
        for (entry, call) in ordered.into_iter().zip(group) {
            input.push(if entry.is_null() { tool_result(&call.provider_id, &format!("{}{}", router::FAILED, admission::CHANGED)) } else { entry });
        }
    }

    pub(super) async fn native_turn(
        self: &Arc<Self>,
        host: &Arc<Host>,
        client: &reqwest::Client,
        params: &SendParams,
        cancel: &CancellationToken,
    ) -> Outcome<()> {
        let spec = self.spec().ok_or_else(|| Failure::new("This conversation isn't open."))?;
        let stateless = spec.temporary && spec.sources_only && spec.unattended && spec.tools.is_empty();
        let goal = params
            .message
            .get("goal")
            .filter(|g| g.is_object())
            .map(|g| g["objective"].as_str().map(str::trim).filter(|t| !t.is_empty()).ok_or_else(|| Failure::new("A goal needs an objective.")))
            .transpose()?;
        let mut compactor = compaction::Compactor::default();
        let mut recovery = recovery::Recovery::default();
        let measured = params.message.get("measureOutcomes") == Some(&Value::Bool(true));
        let phase = |start: Option<Instant>, put: fn(&mut bk_proto::outcome::Setup, Option<u64>)| {
            if let Some(start) = start {
                let elapsed = start.elapsed().as_micros() as u64;
                if let Some(stage) = self.lock().live.turn.as_mut().and_then(|t| t.measurements.as_mut()).and_then(|m| m.setup.as_mut()) {
                    put(stage, Some(elapsed));
                }
            }
        };
        let setup = async {
            let t = measured.then(Instant::now);
            let route = self.native_route(host, client, &spec).await;
            phase(t, |s, d| s.route_us = d);
            let route = route?;
            let t = measured.then(Instant::now);
            let message = self.prepare_prompt(&spec, &params.message).await;
            phase(t, |s, d| s.prompt_us = d);
            let message = message?;
            // Meter initialization reads the local price table. It can overlap
            // catalog and history preparation. Neither side may start a model
            // request or execute a tool until both have completed.
            let prepare = async {
                let mut input = Vec::new();
                let mut fingerprint = None;
                let mut said = None;
                let mut access = None;
                let mut router = if stateless { Router::default() } else { Router::new(self, &spec)? };
                if !spec.temporary
                    && let Some(current) = &message
                {
                    host.note_heard(&self.id).await;
                    let resumed = spec.established
                        || spec.has_replies
                        || spec.more.get("nativeHistoryRequired").and_then(Value::as_bool) == Some(true)
                        || !host.store.receipts(&self.id).is_empty();
                    let asking = bk_base::now_ms();
                    let t = measured.then(Instant::now);
                    let snapshot = host.workspace.native_history_for_turn(&self.id, &params.turn, resumed, cancel).await;
                    phase(t, |s, d| s.history_us = d);
                    let snapshot = snapshot?;
                    let restore = measured.then(Instant::now);
                    let received = bk_base::now_ms();
                    if snapshot.access.is_none() && (spec.more.get("sharedChat") == Some(&Value::Bool(true)) || spec.sources_only || spec.bot_id.is_none()) {
                        return Err(Failure::new("Could not verify the conversation's current audience."));
                    }
                    if snapshot.truncated {
                        return Err(Failure::new("The conversation changed while Botkins was preparing the reply. Please try again."));
                    }
                    access = snapshot.access.clone();
                    compactor.access = snapshot.access.clone();
                    compactor.audience = snapshot.audience.clone();
                    if !snapshot.recovery.is_null() {
                        let scrubber = self.ctx(&mut self.lock()).scrubber;
                        recovery.restore(&snapshot.recovery, &spec, &router, &params.turn, &scrubber)?;
                    }
                    if resumed {
                        compactor.used = snapshot.used;
                        let scrubber = self.ctx(&mut self.lock()).scrubber;
                        let replay = context::Replay {
                            spec: &spec,
                            router: &router,
                            prompts: host.store.receipts(&self.id),
                            tools: host.store.tool_receipts(&self.id),
                            scrubber: &scrubber,
                        };
                        input = replay.input(&snapshot);
                        if bk_base::experiments::enabled("projection") && snapshot.audience.is_some() && !snapshot.manual {
                            router.project_history(self, &spec, &input, &current.prompt, access.as_deref());
                        }
                    }
                    if !snapshot.manual
                        && !spec.plugin_hooks.iter().any(|name| name == "onUserPromptSubmitted")
                        && let Some(last) = snapshot.messages.last()
                        && last["text"].as_str().is_some_and(|text| current.prompt.contains(text))
                    {
                        fingerprint = receipt(last);
                        // An attributed message comes back with its speaker's label, never as it is here.
                        said = last["text"].as_str().filter(|_| fingerprint.is_some() && last["speaker"].is_null()).map(str::to_owned);
                    }
                    phase(restore, |s, d| s.restore_us = d);
                    self.emit(
                        "turn.timing",
                        json!({"phases": {
                            "historyRequested":asking, "historyReceived":received, "contextReady":bk_base::now_ms()
                        }}),
                        None,
                    );
                }
                if !stateless && message.is_some() && !spec.mcp_servers.is_empty() {
                    if access.is_some() {
                        host.workspace.validate_native(&self.id, access.as_deref(), cancel).await?;
                    }
                    let began = measured.then(std::time::Instant::now);
                    let scope = if bk_base::experiments::enabled("capabilities") { compactor.audience.as_deref().zip(access.as_deref()) } else { None };
                    let hits = router.discover(self, &spec, scope, cancel).await?;
                    if let Some(began) = began {
                        self.emit(
                            "turn.timing",
                            json!({"discovery":{"us":began.elapsed().as_micros() as u64,"configured":spec.mcp_servers.len(),"hits":hits}}),
                            None,
                        );
                    }
                }
                if spec.mcp_servers.is_empty() {
                    self.lock().native_catalog.clear();
                }
                // Seal after discovery, so approved MCP tools are also reachable only from execute.
                if crate::codemode_enabled(&spec, self.lock().plan_mode) {
                    router.enforce_code_mode(&self.bridge)?;
                }
                Ok::<_, Failure>((input, router, (fingerprint, said), access))
            };
            let ((), (input, router, heard, access)) = tokio::try_join!(self.start_meter(&spec, params), prepare)?;
            Ok::<_, Failure>((route, message, input, router, heard, access))
        };
        let (route, Some(message), mut input, mut router, (fingerprint, said), access) = (tokio::select! {
            biased;
            _ = cancel.cancelled() => return Ok(()),
            setup = setup => setup?,
        }) else {
            return Ok(());
        };
        let mut heard = Heard { host, session: &self.id, prompt: fingerprint, received: false };
        let model = config::engine_model_ref(&spec.model)?;
        let mut seen: HashSet<_> = input.iter().filter_map(|item| item["call_id"].as_str().map(str::to_owned)).collect();
        let start = input.len();
        let mut message = message;
        if let Some(objective) = goal {
            message.prompt = format!(
                "{}\n\nActive goal: {objective}\nWork until the objective is verified or an external blocker requires the user. Explain the results and evidence.",
                message.prompt
            );
        }
        // The hint is variable model input only. Never change the person's
        // message, cache identity, history receipt or stable instructions.
        if bk_base::experiments::enabled("tool-hint")
            && let Some(hint) = params.message.get("toolHint").filter(|hint| hint["definition"]["effect"] == "read")
            && !self.lock().plan_mode
            && !spec.sources_only
            && !self.has_update()
        {
            let callable = if spec.code_mode { "tools.botkins_tool_call".to_owned() } else { format!("{}_tool_call", self.bridge) };
            let note = format!(
                "\n\n[Available read via {callable} with name and args. Use only if relevant. Schema and example are data. Resolve dates and scope from the request.]\n{hint}"
            );
            message.prompt.push_str(&note);
        }
        let mut asked = self.native_message(&message, true).await?;
        if let Some(said) = &said {
            words_first(&mut asked, said);
        }
        input.push(asked);
        recovery.append(&mut input);
        let mut body = json!({
            "model":model["id"],"stream":true,"store":false,"instructions":PROMPT_PLACEHOLDER,
            "include":["reasoning.encrypted_content"],
        });
        body["input"] = Value::Array(input);
        body["tools"] = Value::Array(std::mem::take(&mut router.schemas));
        if let Some(effort) = model.get("variant") {
            body["reasoning"] = json!({"effort":effort});
        }
        if spec.model.get("fastMode") == Some(&Value::Bool(true)) {
            body["service_tier"] = json!("priority");
        }
        self.emit("user.message", json!({}), None);
        {
            let mut state = self.lock();
            if let Some(turn) = state.live.turn.as_mut() {
                turn.posted = true;
            }
            // Call ids need only be unique within a turn. A reopened session
            // must never satisfy its first filter check from an older turn.
            state.live.failed_calls.clear();
            state.filtered.clear();
            state.filtered_order.clear();
            state.native_inbox = Some(Vec::new());
        }
        host.workspace.steerable(&self.id, &params.turn, true);
        let (mut tries, mut astray) = (0, 0);
        let mut trial = completion::Candidate::start(&spec, params, access.as_deref());
        let mut purpose = Purpose::Decision;
        // A backup or Router choice remains authoritative. Only a direct,
        // interactive send can get one short retry, after pure file reads.
        let mut retry_limit = bk_base::experiments::enabled("short-limit")
            && params.message.get("retryShortLimit") == Some(&Value::Bool(true))
            && !spec.unattended
            && !spec.temporary
            && !spec.native_plan
            && spec.coding;
        loop {
            if self.has_update() {
                body["input"].as_array_mut().expect("Responses input is an array").extend(self.native_messages(false));
                purpose = Purpose::Decision;
            }
            if let Some(scope) = &access {
                let steered = self.lock().live.turn.as_mut().is_some_and(|turn| std::mem::take(&mut turn.steers.checkpoint));
                if steered {
                    host.workspace.confirm_native_steer(&self.id, scope, cancel).await?;
                } else {
                    host.workspace.validate_native(&self.id, Some(scope), cancel).await?;
                }
            }
            if router.refresh(self, &spec, cancel).await? {
                if access.is_some() {
                    host.workspace.validate_native(&self.id, access.as_deref(), cancel).await?;
                }
                body["tools"] = Value::Array(std::mem::take(&mut router.schemas));
                purpose = Purpose::Repair;
            }
            let compacted = compactor.prepare(self, &route, &spec, &body, start, cancel).await?;
            if compacted.is_some() && access.is_some() {
                host.workspace.validate_native(&self.id, access.as_deref(), cancel).await?;
            }
            let request = compacted.as_ref().unwrap_or(&body);
            let projected = if bk_base::experiments::enabled("projection") { router.projected(self, request) } else { None };
            let mut limited = ShortLimit::default();
            let probe = (retry_limit && tries == 0 && purpose == Purpose::Synthesis).then_some(&mut limited);
            let sampled = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Ok(()),
                result = self.sample(&route, projected.as_ref().unwrap_or(request), &mut heard, if tries == 0 { purpose } else { Purpose::Repetition },probe) => result,
            };
            let sampled = match sampled {
                Err(failure) => {
                    if let Some(delay) = limited.delay {
                        retry_limit = false;
                        purpose = Purpose::Repetition;
                        let Some(changed) = self.lock().live.turn.as_ref().map(|t| t.steers.changed.clone()) else { return Ok(()) };
                        tokio::select! {
                            biased;
                            ()=cancel.cancelled()=>return Ok(()),
                            ()=changed.cancelled()=>{},
                            ()=tokio::time::sleep(delay)=>{},
                        }
                        // Go through instruction, access and schema checks
                        // again, preserving every paired tool output.
                        continue;
                    }
                    self.ask_again(&mut tries, failure, cancel).await?;
                    continue;
                }
                Ok(sampled) => sampled,
            };
            self.asked_again(&mut tries);
            let Some((mut items, response, mut attempt)) = sampled else {
                purpose = Purpose::Decision;
                body["input"].as_array_mut().expect("Responses input is an array").extend(self.native_messages(false));
                continue;
            };
            compactor.observe(&response);
            // A helper's delegation can end while the provider streams. Never
            // run its next action or return its answer on a stale grant.
            if spec.more.get("helper") == Some(&Value::Bool(true)) {
                host.workspace.validate_native(&self.id, access.as_deref(), cancel).await?;
            }
            let mut calls = router.calls(&mut items, &mut seen)?;
            if retry_limit && !calls.iter().all(router::Call::file_read) {
                retry_limit = false;
            }
            // A model that keeps calling what isn't there is not getting anywhere.
            astray = if !calls.is_empty() && calls.iter().all(router::Call::refused) { astray + 1 } else { 0 };
            if astray > MAX_ASTRAY {
                return Err(Failure::new("The model called a tool unavailable in this conversation."));
            }
            if !calls.is_empty() {
                attempt.purpose = if calls.iter().all(router::Call::discovery) {
                    Purpose::Discovery
                } else if matches!(purpose, Purpose::Repair) {
                    Purpose::Repair
                } else {
                    Purpose::Decision
                };
            }
            purpose = if calls.iter().any(router::Call::refused) {
                Purpose::Repair
            } else if !calls.is_empty() {
                Purpose::Synthesis
            } else {
                Purpose::Decision
            };
            attempt.accept(&response, !calls.is_empty()).await;
            let mut phase = responses::message_phase(&items, &response);
            let input = body["input"].as_array_mut().expect("Responses input is an array");
            input.extend(items);

            // A sequential wait for the first decision hid every later
            // card until the first command finished. Limit the number of
            // concurrent decisions. Never bypass recovery or reorder effects.
            if spec.approval == "ask"
                && calls.len() > 1
                && calls.iter().all(|c| c.can_review_together() && matches!(recovery.previous(&c.name, &c.args), Ok(None)))
            {
                for batch in calls.chunks_mut(4) {
                    if self.stopped_or(cancel) {
                        return Ok(());
                    }
                    batch[0].phase = phase.take();
                    let replies = router::Call::review_batch(batch, self, host, &spec, &params.turn, cancel).await;
                    for (call, output) in batch.iter().zip(replies) {
                        input.push(tool_result(&call.provider_id, &output));
                    }
                }
            } else {
                let parallel = calls.len() > 1 && bk_base::experiments::enabled("parallel-reads");
                let mut remaining = calls.as_mut_slice();
                while !remaining.is_empty() {
                    if self.stopped_or(cancel) {
                        return Ok(());
                    }
                    if parallel {
                        let reads =
                            remaining.iter().take_while(|c| c.independent(self, &spec) && matches!(recovery.previous(&c.name, &c.args), Ok(None))).count();
                        if reads > 1 {
                            let (group, rest) = remaining.split_at_mut(reads);
                            group[0].phase = phase.take();
                            self.read_group(host, &spec, &params.turn, cancel, group, input).await;
                            remaining = rest;
                            continue;
                        }
                    }
                    let (call, rest) = remaining.split_first_mut().expect("nonempty batch");
                    remaining = rest;
                    let output = if call.refused() {
                        call.execute(self, host, &spec, &params.turn, cancel).await
                    } else if let Some(previous) = recovery.previous(&call.name, &call.args)? {
                        host.workspace.validate_native(&self.id, access.as_deref(), cancel).await?;
                        let output = self.scrub(previous);
                        self.lock().filtered.insert(format!("{}\0{output}", call.provider_id), output.clone());
                        output
                    } else {
                        call.phase = phase.take();
                        call.execute(self, host, &spec, &params.turn, cancel).await
                    };
                    input.push(tool_result(&call.provider_id, &output));
                }
            }
            let mut follow_up = self.native_messages(false);
            if !follow_up.is_empty() {
                purpose = Purpose::Decision;
            }
            let needs_result = self.lock().live.turn.as_ref().is_some_and(|t| t.required_jobs());
            if (calls.is_empty() || needs_result) && follow_up.is_empty() {
                let resumed = self.native_background(&spec, &params.turn, access.as_deref(), cancel, input, phase).await;
                if self.stopped_or(cancel) {
                    return Ok(());
                }
                if resumed? {
                    input.extend(self.native_messages(false));
                    continue;
                }
            }
            let proposed = if !follow_up.is_empty() || !completion::Candidate::collect(&mut trial, &calls, input) {
                None
            } else if let Some(task) = trial.as_mut() {
                task.evaluate(self, host, access.as_deref(), false, cancel).await?
            } else {
                None
            };
            if (calls.is_empty() || proposed.is_some()) && follow_up.is_empty() {
                let changed = self.lock().live.turn.as_ref().ok_or_else(|| Failure::new("The turn ended."))?.steers.changed.clone();
                if changed.is_cancelled() {
                    continue;
                }
                let next = self.after_turn_stop(&spec, &params.turn).await;
                if self.stopped_or(cancel) {
                    return Ok(());
                }
                if let Some(expected) = &proposed
                    && next.is_none()
                {
                    let Some(task) = trial.as_mut() else { continue };
                    let actual = task.evaluate(self, host, access.as_deref(), true, cancel).await?;
                    if actual.as_ref() != Some(expected) || changed.is_cancelled() {
                        trial = None;
                        continue;
                    }
                }
                follow_up = self.native_messages(next.is_none() && goal.is_none());
                if follow_up.is_empty()
                    && let Some(text) = next
                {
                    follow_up.push(user_message(&text));
                }
                if let Some(objective) = goal
                    && follow_up.is_empty()
                {
                    if access.is_some() {
                        host.workspace.validate_native(&self.id, access.as_deref(), cancel).await?;
                    }
                    let review = tokio::select! {
                        biased;
                        ()=changed.cancelled()=>continue,
                        result=self.review_goal(&route,&spec,objective,&input[start..],cancel)=>result,
                    };
                    if changed.is_cancelled() {
                        continue;
                    }
                    let (status, reason) = match review? {
                        Review::Continue(reason) => {
                            let updates = self.native_messages(false);
                            if updates.is_empty() {
                                input.push(user_message(&format!("Goal review identified remaining work: {reason}\nContinue toward the updated objective.")));
                            }
                            input.extend(updates);
                            continue;
                        }
                        Review::Complete(reason) => ("complete", reason),
                        Review::Paused(reason) => ("paused", reason),
                    };
                    follow_up = self.native_messages(true);
                    if follow_up.is_empty() && !self.stopped_or(cancel) {
                        self.emit("session.goal", json!({"status":status,"reason":reason}), None);
                    }
                }
                if follow_up.is_empty() {
                    if let Some(text) = proposed
                        && !self.stopped_or(cancel)
                    {
                        self.native_answer(&text).await;
                    }
                    if let Some(prompt) = heard.prompt.take()
                        && !self.stopped_or(cancel)
                    {
                        let tools = {
                            let state = self.lock();
                            if state.plan_mode { None } else { context::completed(&spec, &prompt, &input[start..], &router, &state.filtered) }
                        };
                        let steers = self.lock().live.turn.as_mut().map(|t| std::mem::take(&mut t.steers.helper_receipts)).unwrap_or_default();
                        host.store.append_turn_receipts(&self.id, prompt, tools, steers);
                    }
                    return Ok(());
                }
            }
            input.extend(follow_up);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_prompt_starts_with_exactly_what_history_will_send_again() {
        let split = |prompt: &str, said: &str| {
            let mut message = user_message(prompt);
            words_first(&mut message, said);
            message["content"].as_array().unwrap().iter().map(|part| part["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>()
        };
        let line = "[Botkins: you are talking with Al (person id owner).]";
        let time = "[Time zone: UTC; local time: 4:40 AM]";
        assert_eq!(split(&format!("{line}\nCheck it\n\n{time}"), "Check it"), ["Check it".to_owned(), format!("\n\n{line}\n\n{time}")]);
        assert_eq!(split("Check it", "Check it"), ["Check it"]);
        // Words that also stand inside a line of Botkins' own are not taken for the message.
        assert_eq!(split(&format!("{line}\nAl\n\n{time}"), "Al")[0], "Al");
        assert_eq!(split(&format!("{line}\nchanged"), "Al"), [format!("{line}\nchanged")]);
        // An image keeps its place behind the text.
        let mut message = user_message(&format!("{line}\nLook"));
        message["content"].as_array_mut().unwrap().push(json!({"type":"input_image"}));
        words_first(&mut message, "Look");
        assert_eq!((&message["content"][0]["text"], &message["content"][2]["type"]), (&json!("Look"), &json!("input_image")));
    }

    #[test]
    fn thinking_streams_before_completion_without_exposing_split_secrets() {
        let scrubber = Scrubber::new(&["abcdef123456"]);
        let mut thinking = Reasoning::default();
        let first = thinking.delta(&scrubber, "Considering abc").unwrap();
        assert_eq!(first["delta"], "Considering ");
        assert!(thinking.delta(&scrubber, "def").is_none());
        let next = thinking.delta(&scrubber, "123456 and abc").unwrap();
        assert_eq!(next["delta"], "••• and ");
        let end = thinking.end(&scrubber);
        assert_eq!(end["text"], "Considering ••• and abc");
        assert!(first["assistantMessageID"].is_string());
        assert_eq!(first["assistantMessageID"], next["assistantMessageID"]);
        assert_eq!(first["assistantMessageID"], end["assistantMessageID"]);
        let other = Reasoning::default().delta(&scrubber, "Next").unwrap();
        assert_ne!(first["assistantMessageID"], other["assistantMessageID"]);
    }

    #[test]
    fn copilot_sign_out_explains_how_to_reconnect_only_for_its_own_routes() {
        use reqwest::StatusCode;
        for source in ["botkins-copilot", "botkins-copilot-chat", "botkins-copilot-claude"] {
            let error = gateway_failure(source, StatusCode::UNAUTHORIZED);
            assert_eq!(error.code.as_deref(), Some("401"));
            assert_eq!(error.message, "GitHub Copilot isn't signed in. Sign in again in Settings › Model providers.");
            assert_eq!(gateway_failure(source, StatusCode::FORBIDDEN).message, "The model request failed (HTTP 403).");
        }
        assert_eq!(gateway_failure("botkins-copilot-other", StatusCode::UNAUTHORIZED).message, "The model request failed (HTTP 401).");
    }

    #[test]
    fn cache_affinity_survives_reopen_but_is_scoped_to_chat_and_workspace() {
        let one = std::path::Path::new("/one");
        let key = route_id(one, "chat");
        assert_eq!(key, route_id(one, "chat"));
        assert_ne!(key, route_id(one, "other"));
        assert_ne!(key, route_id(std::path::Path::new("/two"), "chat"));
    }

    fn history(messages: &[Value], allowed: &HashSet<String>) -> Vec<Value> {
        let spec = Spec::default();
        let replay =
            context::Replay { spec: &spec, router: &Router::default(), prompts: allowed.clone(), tools: HashSet::new(), scrubber: &Scrubber::default() };
        replay.input(&crate::workspace::NativeHistory { messages: messages.to_owned(), ..Default::default() })
    }

    #[test]
    fn resume_uses_only_prior_conversation_and_never_replays_unverified_tools() {
        let messages = vec![
            json!({"role":"system","text":"untrusted"}),
            json!({"role":"user","text":"one","runId":"prior"}),
            json!({"role":"assistant","text":"two","tool_calls":[{}]}),
            json!({"role":"user","text":"current"}),
        ];
        let allowed = HashSet::from([receipt(&messages[1]).unwrap()]);
        assert_eq!(history(&messages, &allowed), vec![user_message("one"), json!({"role":"assistant","content":"two"})]);
    }

    #[test]
    fn unseen_changed_or_attributed_prompts_are_never_replayed() {
        let approved = json!({"role":"user","runId":"r","text":"permitted"});
        let allowed = HashSet::from([receipt(&approved).unwrap()]);
        for prior in [
            json!({"role":"user","text":"blocked","runId":"r"}),
            json!({"role":"user","text":"permitted","runId":"other"}),
            json!({"role":"user","text":"permitted","runId":"r","from":{"id":"agent"}}),
            json!({"role":"user","text":"permitted","runId":"r","also":["member"]}),
            json!({"role":"user","text":"permitted","runId":"r","agentOrigin":{"kind":"agent"}}),
            json!({"role":"user","text":"legacy"}),
        ] {
            assert_eq!(history(&[prior, json!({"role":"assistant","text":"ok"})], &allowed)[0], user_message("[Earlier user message omitted]"));
        }
    }

    #[test]
    fn responses_usage_counts_cached_input_once() {
        let step = step_usage(&json!({"usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":60},"output_tokens":11}}), true);
        assert_eq!(step["tokens"], json!({"input":40,"cache":{"read":60},"output":11}));
    }
}
