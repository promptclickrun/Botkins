//! What a chat keeps word for word when it is compacted: `compactKeepPercent` of its own model's window.
//!
//! The engine writes the summary and says when. What it keeps beside it doesn't follow the setting: it
//! has one number for all its chats, a summary written ahead of time keeps only what came after it, and
//! every tool result is cut to 1,250 characters. So the engine is told to keep as little as it can, and
//! the session writes that part itself, from the engine's own messages, as each request passes the
//! gateway. The results in it go through the session's filter, as they do in any request.
//!
//! What was settled for a compaction is kept with the chat, so that every later request starts with the
//! same text and the model's cache of it holds, also after a restart.

use std::{collections::VecDeque, sync::Arc};

use bk_base::{Json, json::truthy};
use serde_json::{Map, Value, json};

use crate::{
    api::{ApiError, CALL, EngineApi, segment},
    config,
    failure::{Failure, Outcome},
    host::Host,
    registry::{Covers, HistoryAnswer, HistoryAsk, ResultCall},
    session::Session,
};

/// The two ends of the summary in the engine's message (2.3.2), and of what is kept beside it.
const SUMMARY_OPENS: &str = "<summary>\n";
const SUMMARY_CLOSES: &str = "\n</summary>";
const RECENT_OPENS: &str = "\n\n<recent-context>\n";
const RECENT_CLOSES: &str = "\n</recent-context>";
const CLOSES: &str = "\n</conversation-checkpoint>";

/// What the engine leaves of a result, in characters. Only one that has to stay and doesn't fit is cut here.
const SHORT: usize = 1_250;
const CUT: &str = "\n[truncated]";
/// The window the engine is told of a model that names none.
const UNKNOWN_WINDOW: u64 = 128_000;
/// Bytes of a request for one token: what English and code come to, until the chat's last request has
/// told what its own text comes to, and how far from that it can be.
const BYTES_PER_TOKEN: f64 = 3.5;
const DENSITIES: std::ops::RangeInclusive<f64> = 2.5..=4.5;
/// A chat has at least this share of its window to go on with, in percent, before it is compacted again:
/// what the settings leave between the two of them.
const HEADWAY: f64 = 10.0;
/// The least that is kept, in tokens, as in the setting's own sum (`config::keep_recent_tokens`).
const LEAST: f64 = 4_000.0;
/// How many messages are asked for at once; fewer when so many are too large for one answer.
const PAGES: [u32; 3] = [50, 10, 1];

/// A tool call, as its result is checked.
#[derive(Clone, Debug, PartialEq)]
struct Call {
    id: String,
    name: String,
    input: Value,
}

/// One piece of a conversation as it is written down: a text, or a tool call with its result.
#[derive(Clone, Debug, PartialEq)]
struct Piece {
    /// The engine's message it is part of.
    message: String,
    text: String,
    /// The call, and what it gave: a list of texts, each checked on its own.
    result: Option<(Call, Vec<String>)>,
    /// The text itself, to find how far a summary reached.
    said: Option<String>,
}

impl Piece {
    fn len(&self) -> usize {
        self.text.len() + self.result.as_ref().map_or(0, |(_, texts)| texts.iter().map(|text| text.len() + 1).sum()) + 2
    }
}

fn attached(mime: &str, name: Option<&str>) -> String {
    name.map_or_else(|| format!("[Attached {mime}]"), |name| format!("[Attached {mime}: {name}]"))
}

fn results_of(content: &Value) -> Vec<String> {
    let text = |part: &Value| match part.text("text") {
        Some(text) if part.text("type") == Some("text") => text.to_owned(),
        _ => attached(part.text("mime").unwrap_or_default(), part.text("name")),
    };
    content.as_array().into_iter().flatten().map(text).collect()
}

/// A message's pieces in their order, written as the engine writes them (`SessionRecentText` of 2.3.2).
fn pieces(message: &Value) -> Vec<Piece> {
    let id = message.text("id").unwrap_or_default();
    let piece = |text: String, said: Option<&str>| Piece { message: id.to_owned(), text, result: None, said: said.map(str::to_owned) };
    let words = message.text("text").unwrap_or_default();
    match message.text("type").unwrap_or_default() {
        "user" => {
            let mut lines: Vec<String> = Vec::new();
            for skill in message.list("skills") {
                if let Some(text) = skill.text("text") {
                    lines.push(format!("[Skill activated: {}]\n{text}", skill.text("name").unwrap_or_default()));
                }
            }
            lines.push(format!("[User]: {words}"));
            for file in message.list("files") {
                let source = file.at("source");
                let name = file.text("name").or_else(|| source.text("uri").filter(|_| source.text("type") == Some("uri")));
                lines.push(attached(file.text("mime").unwrap_or_default(), Some(name.unwrap_or("inline attachment"))));
            }
            vec![piece(lines.join("\n"), Some(words))]
        }
        "assistant" => message
            .list("content")
            .iter()
            .filter_map(|part| match part.text("type")? {
                "text" => part.text("text").map(|text| piece(format!("[Assistant]: {text}"), Some(text))),
                "tool" => {
                    let (name, state) = (part.text("name").unwrap_or_default(), part.at("state"));
                    let input = state.at("input");
                    let shown = input.as_str().map_or_else(|| input.to_string(), str::to_owned);
                    let (label, texts) = match state.text("status") {
                        Some("completed") => ("\n[Tool result]: ", results_of(state.at("content"))),
                        Some("error") => ("\n[Tool error]: ", vec![state.at("error").text("message").unwrap_or_default().to_owned()]),
                        _ => ("", Vec::new()),
                    };
                    let call = Call { id: part.text("id").unwrap_or_default().to_owned(), name: name.to_owned(), input: input.clone() };
                    Some(Piece {
                        message: id.to_owned(),
                        text: format!("[Assistant tool call]: {name}({shown}){label}"),
                        result: Some((call, texts)),
                        said: None,
                    })
                }
                _ => None,
            })
            .collect(),
        "synthetic" => vec![piece(format!("[Synthetic context]: {words}"), Some(words))],
        "skill" => vec![piece(format!("[Skill activated: {}]\n{words}", message.text("name").unwrap_or_default()), None)],
        "shell" if message.at("metadata").yes("background") => Vec::new(),
        "shell" => {
            let command = message.text("command").unwrap_or_default();
            let call = Call { id: id.to_owned(), name: "shell".into(), input: json!({"command": command}) };
            let output = message.at("output").text("output").unwrap_or_default().to_owned();
            vec![Piece { message: id.to_owned(), text: format!("[Shell]: {command}\n"), result: Some((call, vec![output])), said: None }]
        }
        "location-switched" => {
            let folder = message.at("location").text("directory").unwrap_or_default();
            vec![piece(format!("[User]: The working directory has been changed to {folder}."), None)]
        }
        _ => Vec::new(),
    }
}

/// The messages of an engine session, the newest first, from a place in it.
struct Walk {
    api: Arc<EngineApi>,
    path: String,
    cursor: Option<String>,
    held: VecDeque<Value>,
}

impl Walk {
    /// The next page after the cursor.
    async fn load(&mut self) -> Result<(), ApiError> {
        let Some(cursor) = self.cursor.take() else { return Ok(()) };
        let mut last = Ok(());
        for limit in PAGES {
            match self.api.get(&format!("{}?limit={limit}&cursor={}", self.path, segment(&cursor)), None, CALL).await {
                Ok(page) => {
                    self.held.extend(page.list("data").iter().cloned());
                    self.cursor = page.at("cursor").text("next").filter(|_| !page.list("data").is_empty()).map(str::to_owned);
                    return Ok(());
                }
                Err(error) => last = Err(error),
            }
        }
        last
    }

    async fn next(&mut self) -> Result<Option<Value>, ApiError> {
        if self.held.is_empty() {
            self.load().await?;
        }
        Ok(self.held.pop_front())
    }

    /// The compaction whose summary a request starts with, and a walk that begins before it.
    async fn before(api: Arc<EngineApi>, engine_id: &str, block: &str) -> Result<Option<(Value, Walk)>, ApiError> {
        let path = format!("/api/session/{}/message", segment(engine_id));
        let mut next = format!("{path}?type=compaction&limit=1&order=desc");
        loop {
            let page = api.get(&next, None, CALL).await?;
            let Some(found) = page.list("data").first().cloned() else { return Ok(None) };
            let Some(cursor) = page.at("cursor").text("next").map(str::to_owned) else { return Ok(None) };
            if found.text("status") == Some("completed") && found.text("summary").is_some_and(|summary| split(block, summary).is_some()) {
                return Ok(Some((found, Walk { api, path, cursor: Some(cursor), held: VecDeque::new() })));
            }
            next = format!("{path}?type=compaction&limit=1&cursor={}", segment(&cursor));
        }
    }
}

/// The parts of the engine's message around what it kept, when it holds this summary: what comes before,
/// and what it kept, if it did.
fn split<'a>(block: &'a str, summary: &str) -> Option<(&'a str, Option<&'a str>)> {
    let start = block.find(SUMMARY_OPENS)? + SUMMARY_OPENS.len();
    let rest = block[start..].strip_prefix(summary)?.strip_prefix(SUMMARY_CLOSES)?;
    let head = &block[..block.len() - rest.len()];
    let recent = rest.strip_suffix(CLOSES)?;
    if recent.is_empty() {
        return Some((head, None));
    }
    Some((head, Some(recent.strip_prefix(RECENT_OPENS)?.strip_suffix(RECENT_CLOSES)?)))
}

fn joined(head: &str, kept: &str) -> String {
    if kept.is_empty() { format!("{head}{CLOSES}") } else { format!("{head}{RECENT_OPENS}{kept}{RECENT_CLOSES}{CLOSES}") }
}

/// The end of a text in at most `most` bytes, on whole characters.
fn tail(text: &str, most: usize) -> &str {
    let mut from = text.len().saturating_sub(most);
    while !text.is_char_boundary(from) {
        from += 1;
    }
    &text[from..]
}

fn head(text: &str, most: usize) -> &str {
    let mut to = most.min(text.len());
    while !text.is_char_boundary(to) {
        to -= 1;
    }
    &text[..to]
}

/// What was settled for one compaction.
#[derive(Clone, Debug, PartialEq)]
struct Choice {
    /// The engine's id of the compaction.
    id: String,
    /// How much is kept, in bytes of text, and the window that was reckoned with.
    bytes: usize,
    window: u64,
    /// How many of the newest pieces aren't in the summary: they stay, whatever they take.
    apart: usize,
    /// The chat was compacted after a rest, when it held more than is kept: a short one is kept whole.
    whole: bool,
}

impl Choice {
    fn to_value(&self) -> Value {
        json!({"id": self.id, "bytes": self.bytes, "window": self.window, "apart": self.apart, "whole": self.whole})
    }

    fn of(value: &Value) -> Option<Self> {
        let count = |key: &str| value.at(key).as_u64().and_then(|count| usize::try_from(count).ok());
        Some(Self {
            id: value.text("id")?.to_owned(),
            bytes: count("bytes")?,
            window: value.at("window").as_u64()?,
            apart: count("apart")?,
            whole: value.yes("whole"),
        })
    }
}

/// The start of the conversation as this session last wrote it.
#[derive(Clone, Debug)]
pub struct Kept {
    choice: Choice,
    summary: String,
    /// The engine's message it stands for.
    engine: String,
    text: String,
    /// The engine itself kept something beside this summary.
    beside: bool,
}

/// What a session knows for its next compaction.
#[derive(Clone, Debug, Default)]
pub struct Compacting {
    pub(crate) kept: Option<Kept>,
    /// How far the last summary that was asked for reaches.
    covers: Option<Covers>,
    /// The bytes of the last request of the conversation itself.
    sent: usize,
    /// A summary that is there already, for the next request that asks for one.
    pub(crate) handed: Option<String>,
    /// The summary of the compaction after a rest.
    pub(crate) rested: Option<String>,
}

/// How much of a chat is kept, in tokens. `rest` is what a request has besides.
fn tokens_kept(window: f64, trigger: f64, keep: f64, rest: f64, reply: f64) -> f64 {
    let asked = config::keep_recent_tokens(window, trigger, keep) as f64;
    let trigger = if trigger.is_finite() { trigger.clamp(25.0, 95.0) } else { 50.0 };
    // A chat whose instructions and tools fill the window up to the set point would be compacted over
    // and over: what it keeps leaves room to go on.
    let room = window * (trigger - HEADWAY) / 100.0 - rest;
    asked.min(room.max(LEAST)).min((window - reply - rest).max(0.0))
}

/// The pieces that stay whole, and those that have to stay, the newest first.
struct Taking {
    pieces: Vec<Piece>,
    apart: usize,
    /// Something older was left out.
    cut_off: bool,
    /// Where the engine's own part begins, counted from the newest.
    engine: usize,
}

/// Cuts the results that have to stay until they fit, the oldest first, and none below what the engine leaves.
fn squeeze(pieces: &mut [Piece], bytes: usize) {
    let mut over = pieces.iter().map(Piece::len).sum::<usize>().saturating_sub(bytes);
    for piece in pieces.iter_mut().rev() {
        let Some((_, texts)) = &mut piece.result else { continue };
        for text in texts {
            let spare = text.len().saturating_sub(SHORT + CUT.len());
            if over == 0 || spare == 0 {
                continue;
            }
            let less = spare.min(over);
            *text = format!("{}{CUT}", head(text, text.len() - less - CUT.len()));
            over -= less;
        }
    }
}

fn written(pieces: &[Piece]) -> String {
    let mut out = String::new();
    let mut before: Option<&str> = None;
    for piece in pieces.iter().rev() {
        if let Some(before) = before {
            out.push_str(if before == piece.message { "\n" } else { "\n\n" });
        }
        before = Some(&piece.message);
        out.push_str(&piece.text);
        if let Some((_, texts)) = &piece.result {
            out.push_str(&texts.join("\n"));
        }
    }
    out
}

impl Session {
    /// Answers the gateway about one request: what the conversation starts with, and the summary that was
    /// handed over. Whatever goes wrong, the engine's own text goes out without the secrets in it.
    pub(crate) async fn history(self: &Arc<Self>, ask: HistoryAsk) -> HistoryAnswer {
        let _one = self.settling.lock().await;
        let checkpoint = match &ask.checkpoint {
            Some(block) => Some(match self.start_of(block, &ask).await {
                Ok(Some(text)) => text,
                Ok(None) => self.scrub(block),
                Err(error) => {
                    tracing::warn!(%error, "what a compaction kept couldn't be read");
                    self.scrub(block)
                }
            }),
            None => None,
        };
        let mut state = self.lock();
        let compacting = &mut state.compacting;
        if !ask.summary {
            let grown = checkpoint.as_ref().map_or(0, String::len).saturating_sub(ask.checkpoint.as_ref().map_or(0, String::len));
            compacting.sent = ask.bytes + grown;
            return HistoryAnswer { checkpoint, summary: None };
        }
        compacting.covers = ask.covers;
        HistoryAnswer { checkpoint, summary: compacting.handed.clone() }
    }

    /// The first message with what the setting keeps, or nothing when it is to stay as it is.
    async fn start_of(self: &Arc<Self>, block: &str, ask: &HistoryAsk) -> Outcome<Option<String>> {
        let window = self.lock().window.unwrap_or(UNKNOWN_WINDOW);
        let held = self.lock().compacting.kept.clone().filter(|kept| kept.choice.window <= window && (ask.summary || kept.engine == block));
        let known = held.and_then(|kept| split(block, &kept.summary).map(|parts| (parts.0.to_owned(), parts.1.is_some(), kept.clone())));
        let (head, recent, kept) = match known {
            Some(known) => known,
            None => {
                let host = self.host()?;
                let Some((server, engine)) = host.running().zip(self.reference()) else { return Ok(None) };
                let Some((compaction, walk)) = Walk::before(server.api.clone(), &engine, block).await? else { return Ok(None) };
                let summary = compaction.text("summary").unwrap_or_default().to_owned();
                let Some((head, recent)) = split(block, &summary) else { return Ok(None) };
                // The engine takes its part out when it writes the whole history down for a summary: it is in there.
                let beside = compaction.at("metadata").filled("keepID").is_some();
                if recent.is_none() && (beside || ask.summary) {
                    return Ok(None);
                }
                let kept = self.settle(&host, &compaction, summary, walk, block, ask, window).await?;
                (head.to_owned(), recent.is_some(), kept)
            }
        };
        if !recent && kept.beside {
            return Ok(None);
        }
        if ask.summary {
            return Ok(Some(joined(&head, self.for_summary(&kept, block, ask, window))));
        }
        Ok(Some(joined(&head, &kept.text)))
    }

    /// The engine sizes the request for a summary without what is kept here. When both together don't fit,
    /// the oldest of it is left out there, which an earlier summary has.
    fn for_summary<'a>(&self, kept: &'a Kept, block: &str, ask: &HistoryAsk, window: u64) -> &'a str {
        let rest = ask.bytes.saturating_sub(block.len()) + kept.summary.len();
        let room = (window.saturating_sub(ask.reply) as f64 * (*DENSITIES.start() + BYTES_PER_TOKEN) / 2.0) as usize;
        tail(&kept.text, room.saturating_sub(rest))
    }

    /// Settles what a compaction keeps, or finds what was settled for it, and writes it down.
    #[allow(clippy::too_many_arguments)]
    async fn settle(
        self: &Arc<Self>,
        host: &Arc<Host>,
        compaction: &Value,
        summary: String,
        mut walk: Walk,
        block: &str,
        ask: &HistoryAsk,
        window: u64,
    ) -> Outcome<Kept> {
        let id = compaction.text("id").unwrap_or_default().to_owned();
        let keep_from = compaction.at("metadata").filled("keepID").map(str::to_owned);
        let settled = host.gateway.kept(&self.bridge).as_ref().and_then(Choice::of).filter(|choice| choice.id == id);
        // A chat that went on to a smaller model starts smaller there.
        let known = settled.clone().filter(|choice| choice.window <= window);
        walk.load().await?;
        let mut choice = match known {
            Some(choice) => choice,
            None => {
                let (setting, sent, rested) = {
                    let state = self.lock();
                    let compacting = &state.compacting;
                    let setting = state.spec.as_ref().map(|spec| spec.compaction.clone()).unwrap_or_default();
                    (setting, compacting.sent, compacting.rested.as_deref().is_some_and(|rested| rested == summary))
                };
                let density = density(sent, walk.held.iter());
                let rest = (ask.bytes.saturating_sub(block.len()) + summary.len()) as f64 / density;
                let percent = |key: &str| setting.at(key).as_f64().unwrap_or(f64::NAN);
                let tokens = tokens_kept(window as f64, percent("triggerPercent"), percent("keepPercent"), rest, ask.reply as f64);
                let whole = rested || settled.as_ref().is_some_and(|choice| choice.whole);
                Choice { id, bytes: (tokens * density) as usize, window, apart: usize::MAX, whole }
            }
        };
        let covers = self.lock().compacting.covers.clone();
        let apart = settled.map(|choice| choice.apart);
        let mut taking = self.take(&mut walk, keep_from.as_deref(), covers.as_ref(), apart, choice.bytes).await?;
        choice.apart = taking.apart;
        if !taking.cut_off && !choice.whole {
            // The whole conversation is smaller than what may stay: the engine's own choice, its newest
            // exchange, so that it does become smaller.
            taking.pieces.truncate(taking.engine);
        }
        squeeze(&mut taking.pieces, choice.bytes);
        let kept = Kept { text: self.scrub(&written(&taking.pieces)), choice, summary, engine: block.to_owned(), beside: keep_from.is_some() };
        host.gateway.note_kept(&self.bridge, kept.choice.to_value());
        self.lock().compacting.kept = Some(kept.clone());
        Ok(kept)
    }

    /// The newest pieces that fit `bytes`, and all that the summary doesn't have.
    async fn take(self: &Arc<Self>, walk: &mut Walk, keep_from: Option<&str>, covers: Option<&Covers>, apart: Option<usize>, bytes: usize) -> Outcome<Taking> {
        let mut taking = Taking { pieces: Vec::new(), apart: 0, cut_off: false, engine: 0 };
        // Whether the walk is still among what the engine kept, and among what the summary lacks.
        let (mut engines, mut lacks) = (keep_from.is_some(), keep_from.is_some());
        let mut used = 0;
        'messages: while let Some(message) = walk.next().await? {
            if message.text("type") == Some("compaction") && message.text("status") == Some("completed") {
                (engines, lacks) = (false, false);
            }
            for mut piece in pieces(&message).into_iter().rev() {
                lacks = match apart {
                    Some(apart) => taking.pieces.len() < apart,
                    None => lacks && !covers.is_some_and(|covers| reaches(covers, &piece)),
                };
                self.check(&mut piece).await;
                let size = piece.len();
                if !lacks && used + size > bytes {
                    taking.cut_off = true;
                    break 'messages;
                }
                used += size;
                taking.pieces.push(piece);
                taking.apart += usize::from(lacks);
                taking.engine += usize::from(engines);
            }
            if keep_from.is_some() && message.text("id") == keep_from {
                (engines, lacks) = (false, false);
            }
        }
        Ok(taking)
    }

    /// A result as the model has read it: cut to the tools' own caps, through the plugins, and without secrets.
    async fn check(self: &Arc<Self>, piece: &mut Piece) {
        let Some((call, texts)) = &mut piece.result else { return };
        for text in texts {
            let asked = ResultCall { id: Some(call.id.clone()), text: std::mem::take(text), last: false, call: Some((call.name.clone(), call.input.clone())) };
            *text = self.checked_result(asked).await;
        }
    }

    /// Has the engine compact this chat with a summary that is there already, so that no model is asked. One that
    /// the engine wrote ahead of time serves as well, and then it takes its own.
    pub async fn compact_with(self: &Arc<Self>, summary: &str) -> Outcome<()> {
        // The engine takes a summary only with one of its template's headings in it.
        self.lock().compacting.handed = Some(format!("## Important Context\n{}", self.scrub(summary.trim())));
        let started = bk_base::now_ms();
        let done = self.compact().await;
        self.lock().compacting.handed = None;
        done?;
        let host = self.host()?;
        let Some((server, engine)) = host.running().zip(self.reference()) else { return Err(Failure::new("This conversation isn't open.")) };
        let page = server.api.get(&format!("/api/session/{}/message?type=compaction&limit=1&order=desc", segment(&engine)), None, CALL).await?;
        let last = page.list("data").first().cloned().unwrap_or_default();
        let new = last.at("time").at("created").as_i64().is_some_and(|created| created >= started);
        match last.text("summary").filter(|_| new && last.text("status") == Some("completed")) {
            Some(summary) => {
                self.lock().compacting.rested = Some(summary.to_owned());
                Ok(())
            }
            None => Err(Failure::new(last.at("error").text("message").filter(|_| new).unwrap_or("The conversation wasn't compacted."))),
        }
    }
}

/// Whether a piece is the newest thing that a summary has read.
fn reaches(covers: &Covers, piece: &Piece) -> bool {
    match covers {
        Covers::Call(id) => piece.result.as_ref().is_some_and(|(call, _)| call.id == *id),
        // The engine can add a notice of its own to a message.
        Covers::Text(text) => piece.said.as_deref().is_some_and(|said| !said.trim().is_empty() && text.trim().starts_with(said.trim())),
    }
}

/// How many bytes a token of this chat's text has: its last request, by what the provider counted in it.
fn density<'a>(sent: usize, mut newest: impl Iterator<Item = &'a Value>) -> f64 {
    let count = |tokens: &Map<String, Value>| {
        let cache = tokens.get("cache").unwrap_or(&Value::Null);
        tokens.at("input").as_f64().unwrap_or(0.0) + cache.at("read").as_f64().unwrap_or(0.0) + cache.at("write").as_f64().unwrap_or(0.0)
    };
    let counted = newest
        .find(|message| message.text("type") == Some("assistant") && truthy(message.at("tokens")) && message.at("error").is_null())
        .and_then(|message| message.object("tokens"))
        .map_or(0.0, count);
    if sent == 0 || counted < 1_000.0 { BYTES_PER_TOKEN } else { (sent as f64 / counted).clamp(*DENSITIES.start(), *DENSITIES.end()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(id: &str, result: &str) -> Value {
        json!({"type": "tool", "id": id, "name": "read", "state": {"status": "completed", "input": {"path": "a"}, "content": [{"type": "text", "text": result}]}})
    }

    #[test]
    fn a_conversation_is_written_as_the_engine_writes_it_with_whole_results() {
        let long = "x".repeat(5_000);
        let messages = [
            json!({"id": "m1", "type": "user", "text": "Look", "files": [{"mime": "image/png", "name": "a.png", "source": {"type": "inline"}}, {"mime": "text/plain", "source": {"type": "uri", "uri": "file:///b"}}]}),
            json!({"id": "m2", "type": "assistant", "content": [{"type": "reasoning", "text": "hm"}, {"type": "text", "text": "Reading."}, tool("c1", &long),
                {"type": "tool", "id": "c2", "name": "shell", "state": {"status": "error", "input": {}, "error": {"message": "No"}}}]}),
            json!({"id": "m3", "type": "system", "text": "not told"}),
            json!({"id": "m4", "type": "synthetic", "text": "note"}),
        ];
        let newest: Vec<Piece> = messages.iter().flat_map(pieces).rev().collect();
        let expected = format!(
            "[User]: Look\n[Attached image/png: a.png]\n[Attached text/plain: file:///b]\n\n[Assistant]: Reading.\n[Assistant tool call]: read({{\"path\":\"a\"}})\n[Tool result]: {long}\n[Assistant tool call]: shell({{}})\n[Tool error]: No\n\n[Synthetic context]: note"
        );
        assert_eq!(written(&newest), expected);
    }

    #[test]
    fn a_result_is_cut_only_when_it_has_to_stay_and_does_not_fit() {
        let newest = || -> Vec<Piece> {
            [json!({"id": "m1", "type": "assistant", "content": [tool("c1", &"a".repeat(20_000)), tool("c2", &"b".repeat(20_000))]})]
                .iter()
                .flat_map(pieces)
                .rev()
                .collect()
        };
        let mut all = newest();
        squeeze(&mut all, 50_000);
        assert_eq!(all, newest());
        let mut some = newest();
        squeeze(&mut some, 30_000);
        assert_eq!(some[0], newest()[0], "the newest stays whole");
        assert!(written(&some).len() <= 30_000 && written(&some).len() > 29_800 && written(&some).contains("a\n[truncated]"));
        let mut least = newest();
        squeeze(&mut least, 10);
        assert!(least.iter().all(|piece| piece.result.as_ref().unwrap().1[0].len() == SHORT + CUT.len()), "never below what the engine leaves");
    }

    #[test]
    fn the_setting_counts_from_the_chats_own_window() {
        for (window, tokens) in [(1_000_000.0, 200_000.0), (200_000.0, 40_000.0), (64_000.0, 12_800.0)] {
            assert_eq!(tokens_kept(window, 50.0, 20.0, 5_000.0, 4_000.0), tokens);
        }
        // Instructions and tools that take most of a small window: the chat still gets on.
        assert_eq!(tokens_kept(64_000.0, 50.0, 20.0, 18_000.0, 4_000.0), 7_600.0);
        assert_eq!(tokens_kept(64_000.0, 50.0, 20.0, 40_000.0, 4_000.0), LEAST);
        assert_eq!(tokens_kept(64_000.0, 95.0, 50.0, 62_000.0, 4_000.0), 0.0);
    }

    #[test]
    fn the_message_is_taken_apart_by_its_own_summary() {
        let head = "<conversation-checkpoint>\nx\n\n<summary>\nS </summary> S\n</summary>";
        let block = joined(head, "[User]: </recent-context>\n</conversation-checkpoint>");
        assert_eq!(split(&block, "S </summary> S"), Some((head, Some("[User]: </recent-context>\n</conversation-checkpoint>"))));
        assert_eq!(split(&joined(head, ""), "S </summary> S"), Some((head, None)));
        assert_eq!(split(&block, "another"), None);
    }

    #[test]
    fn text_is_reckoned_by_what_the_last_request_came_to() {
        let answered = [json!({"type": "user"}), json!({"type": "assistant", "tokens": {"input": 1000, "cache": {"read": 8000, "write": 1000}}})];
        assert_eq!(density(30_000, answered.iter()), 3.0);
        assert_eq!(density(0, answered.iter()), BYTES_PER_TOKEN);
        assert_eq!(density(900_000, answered.iter()), *DENSITIES.end());
    }

    #[test]
    fn what_was_settled_is_read_back() {
        let choice = Choice { id: "msg_1".into(), bytes: 10, window: 20, apart: 3, whole: true };
        assert_eq!(Choice::of(&choice.to_value()), Some(choice));
        assert_eq!(Choice::of(&json!({"id": "x"})), None);
    }
}
