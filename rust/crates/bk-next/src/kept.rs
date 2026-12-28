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
//!
//! A compaction changes the start of the conversation anyway, so the session's system prompt is renewed with
//! it: what changed in the bot's instructions since the session began goes in there, and the notes that told
//! of it are left out of what is kept.

use std::{collections::VecDeque, sync::Arc};

use bk_base::Json;
use bk_proto::session::{PROMPT_RENEWED, Words, without_note};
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
/// Stands between the person's message and the newest part of a long turn.
const GAP: &str = "[Botkins: steps in between are left out here.]";
/// The window the engine is told of a model that names none.
const UNKNOWN_WINDOW: u64 = 128_000;
/// Bytes of text for one token: what English and code come to, and dense text, until the chat's last request
/// has told what its own text comes to.
const BYTES_PER_TOKEN: f64 = 3.5;
const DENSE: f64 = 2.0;
/// What a measurement can say. One below that isn't about the text.
const MEASURED: std::ops::RangeInclusive<f64> = 1.0..=4.5;
/// What one step of a turn adds, in tokens. A chat that starts closer than that to its set point is
/// compacted again at once.
const STEP: f64 = 4_000.0;
/// The share of the window's room that is used when something has to stay: text isn't equally dense everywhere.
const SURE: f64 = 0.9;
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

    /// Leaves the two ends of a piece that is larger than the window's room.
    fn shorten(&mut self, most: usize) {
        if self.len() <= most {
            return;
        }
        let whole = written(std::slice::from_ref(self));
        let half = most.saturating_sub(CUT.len() + 3) / 2;
        (self.text, self.result) = (format!("{}{CUT}\n{}", head(&whole, half), tail(&whole, half)), None);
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
            // What such a note says is in the prompt now.
            lines.push(format!("[User]: {}", without_note(words)));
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

fn by_person(message: &Value) -> bool {
    message.text("type") == Some("user")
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

    /// The next message of the person.
    async fn person(&mut self) -> Result<Option<Value>, ApiError> {
        if let Some(found) = self.held.iter().find(|message| by_person(message)) {
            return Ok(Some(found.clone()));
        }
        let Some(cursor) = &self.cursor else { return Ok(None) };
        let page = self.api.get(&format!("{}?type=user&limit=1&cursor={}", self.path, segment(cursor)), None, CALL).await?;
        Ok(page.list("data").first().cloned())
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
    /// How much is kept, in bytes of text, how much could be, and the window that was reckoned with.
    bytes: usize,
    most: usize,
    window: u64,
    /// How many of the newest pieces aren't in the summary: they stay, whatever they take.
    apart: usize,
    /// The chat was compacted after a rest, when it held more than is kept: a short one is kept whole.
    whole: bool,
    /// The bytes of a token it was reckoned with, at the least.
    density: f64,
}

impl Choice {
    fn to_value(&self) -> Value {
        json!({"id": self.id, "bytes": self.bytes, "most": self.most, "window": self.window, "apart": self.apart, "whole": self.whole,
            "density": self.density})
    }

    fn of(value: &Value) -> Option<Self> {
        let count = |key: &str| value.at(key).as_u64().and_then(|count| usize::try_from(count).ok());
        Some(Self {
            id: value.text("id")?.to_owned(),
            bytes: count("bytes")?,
            most: count("most")?,
            window: value.at("window").as_u64()?,
            apart: count("apart")?,
            whole: value.yes("whole"),
            density: value.at("density").as_f64()?,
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
    /// A summary that is there already, for the next request that asks for one.
    pub(crate) handed: Option<String>,
    /// The summary of the compaction after a rest.
    pub(crate) rested: Option<String>,
    /// The next request is the first one after a compaction.
    pub(crate) renews: bool,
}

/// The bytes of text for one token of a chat: what is likely, and what is safe to reckon a limit with.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Density {
    likely: f64,
    safe: f64,
}

/// How much of a chat is kept, and how much could be at the most, in bytes. `rest` is what a request has besides.
fn bytes_kept(window: f64, trigger: f64, keep: f64, rest: usize, reply: f64, density: Density) -> (usize, usize) {
    let asked = config::keep_recent_tokens(window, trigger, keep) as f64 * density.likely;
    let trigger = if trigger.is_finite() { trigger.clamp(25.0, 95.0) } else { 50.0 };
    let rest = rest as f64 / density.safe;
    // Less than the setting only where the chat would be compacted again at once.
    let below = (window * trigger / 100.0 - rest - STEP).max(LEAST) * density.safe;
    let most = ((window - reply) * SURE - rest).max(0.0) * density.safe;
    (asked.min(below).min(most) as usize, most as usize)
}

/// The pieces that are kept, the newest first.
#[derive(Default)]
struct Taking {
    pieces: Vec<Piece>,
    /// How many of them the summary doesn't have.
    apart: usize,
    /// Which one is the person's latest message.
    person: Option<usize>,
    /// Something older was left out.
    cut_off: bool,
    /// Something between the person's message and the rest was left out.
    gap: bool,
    /// Where the engine's own part begins, counted from the newest.
    engine: usize,
}

impl Taking {
    fn len(&self) -> usize {
        self.pieces.iter().map(Piece::len).sum()
    }

    /// Leaves out the oldest piece that isn't the person's message or among the `stay` newest.
    fn drop_oldest(&mut self, stay: usize) -> bool {
        let Some(at) = (stay..self.pieces.len()).rev().find(|at| Some(*at) != self.person) else { return false };
        self.pieces.remove(at);
        if let Some(person) = self.person.as_mut().filter(|person| **person > at) {
            *person -= 1;
            self.gap = true;
        }
        true
    }

    /// Makes it `bytes` large, as far as what has to stay allows, and never more than `most`.
    fn fit(&mut self, bytes: usize, most: usize) {
        let stay = self.apart.max(1);
        while self.len() > bytes && self.drop_oldest(stay) {}
        squeeze(&mut self.pieces, bytes);
        while self.len() > most && self.drop_oldest(1) {}
        if self.len() > most {
            let each = most / self.pieces.len();
            self.pieces.iter_mut().for_each(|piece| piece.shorten(each));
        }
        if let Some(person) = self.person.filter(|_| self.gap) {
            self.pieces.insert(person, Piece { message: String::new(), text: GAP.to_owned(), result: None, said: None });
        }
    }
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
        if !ask.summary {
            let grown = checkpoint.as_ref().map_or(0, String::len).saturating_sub(ask.checkpoint.as_ref().map_or(0, String::len));
            drop(state);
            self.note("sent", (ask.bytes + grown).into(), false);
            return HistoryAnswer { checkpoint, summary: None, prompt: self.renew() };
        }
        state.compacting.covers = ask.covers;
        HistoryAnswer { checkpoint, summary: state.compacting.handed.clone(), prompt: None }
    }

    /// The system prompt with all that is current, for the first request after a compaction. The workspace hears of it.
    fn renew(&self) -> Option<String> {
        let prompt = {
            let mut state = self.lock();
            if !std::mem::take(&mut state.compacting.renews) {
                return None;
            }
            let prompt = state.renewed.clone()?;
            let spec = state.spec.as_mut()?;
            if let Some(Words { instructions, context }) = spec.renewed.take() {
                (spec.instructions, spec.context) = (instructions, context);
            }
            spec.added = None;
            prompt
        };
        self.emit(PROMPT_RENEWED, json!({}), None);
        Some(prompt)
    }

    /// Keeps something with the chat: what was settled for its last compaction, and how large its last request was.
    fn note(&self, key: &str, value: Value, now: bool) {
        let Ok(host) = self.host() else { return };
        let mut noted = host.gateway.kept(&self.bridge).filter(Value::is_object).unwrap_or_else(|| json!({}));
        noted[key] = value;
        host.gateway.note_kept(&self.bridge, noted, now);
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
        let room = (window.saturating_sub(ask.reply) as f64 * SURE * kept.choice.density) as usize;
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
        let noted = host.gateway.kept(&self.bridge).unwrap_or_default();
        let settled = Choice::of(noted.at("choice")).filter(|choice| choice.id == id);
        if settled.is_none() {
            self.lock().compacting.renews = true;
        }
        // A chat that went on to a smaller model starts smaller there.
        let known = settled.clone().filter(|choice| choice.window <= window);
        walk.load().await?;
        let mut choice = match known {
            Some(choice) => choice,
            None => {
                let (setting, rested) = {
                    let state = self.lock();
                    let setting = state.spec.as_ref().map(|spec| spec.compaction.clone()).unwrap_or_default();
                    (setting, state.compacting.rested.as_deref().is_some_and(|rested| rested == summary))
                };
                let density = density(noted.at("sent").as_f64().unwrap_or(0.0), walk.held.iter());
                let rest = ask.bytes.saturating_sub(block.len()) + summary.len();
                let percent = |key: &str| setting.at(key).as_f64().unwrap_or(f64::NAN);
                let (bytes, most) = bytes_kept(window as f64, percent("triggerPercent"), percent("keepPercent"), rest, ask.reply as f64, density);
                let whole = rested || settled.as_ref().is_some_and(|choice| choice.whole);
                Choice { id, bytes, most, window, apart: usize::MAX, whole, density: density.safe }
            }
        };
        let covers = self.lock().compacting.covers.clone();
        let apart = settled.map(|choice| choice.apart);
        let mut taking = self.take(&mut walk, keep_from.as_deref(), covers.as_ref(), apart, choice.bytes).await?;
        choice.apart = taking.apart;
        if !taking.cut_off && !choice.whole {
            // The whole conversation is smaller than what may stay: the engine's own choice, its newest
            // exchange, so that it does become smaller.
            taking.pieces.truncate(taking.engine.max(taking.person.map_or(1, |person| person + 1)));
        }
        taking.fit(choice.bytes, choice.most);
        let kept = Kept { text: self.scrub(&written(&taking.pieces)), choice, summary, engine: block.to_owned(), beside: keep_from.is_some() };
        self.note("choice", kept.choice.to_value(), true);
        self.lock().compacting.kept = Some(kept.clone());
        Ok(kept)
    }

    /// The newest pieces that fit `bytes`. Whatever they take, the newest one is there, all that the summary
    /// doesn't have, and the person's latest message: that is what the chat is at work on.
    async fn take(self: &Arc<Self>, walk: &mut Walk, keep_from: Option<&str>, covers: Option<&Covers>, apart: Option<usize>, bytes: usize) -> Outcome<Taking> {
        let mut taking = Taking::default();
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
                used += piece.len();
                let latest = by_person(&message) && taking.person.is_none();
                taking.cut_off = !lacks && !taking.pieces.is_empty() && used > bytes;
                if !taking.cut_off || latest {
                    taking.person = taking.person.or(latest.then_some(taking.pieces.len()));
                    taking.pieces.push(piece);
                    taking.apart += usize::from(lacks);
                    taking.engine += usize::from(engines);
                }
                if taking.cut_off {
                    break 'messages;
                }
            }
            if keep_from.is_some() && message.text("id") == keep_from {
                (engines, lacks) = (false, false);
            }
        }
        if taking.person.is_none()
            && let Some(message) = walk.person().await?
        {
            (taking.person, taking.gap) = (Some(taking.pieces.len()), true);
            taking.pieces.extend(pieces(&message));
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
        self.compact_with_cancel(summary, &tokio_util::sync::CancellationToken::new()).await
    }

    pub(crate) async fn compact_with_cancel(self: &Arc<Self>, summary: &str, cancel: &tokio_util::sync::CancellationToken) -> Outcome<()> {
        let host = self.host()?;
        if let Some(client) = &host.rust_loop {
            let _work = self.work.lock().await;
            let _busy = host.busy();
            return self.native_compact(&host, client, Some(summary), cancel).await;
        }
        // The engine takes a summary only with one of its template's headings in it.
        self.lock().compacting.handed = Some(format!("## Important Context\n{}", self.scrub(summary.trim())));
        let started = bk_base::now_ms();
        let done = self.compact_cancel(cancel).await;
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
        // The engine can add a notice of its own to a message, on a new line.
        Covers::Text(text) => piece
            .said
            .as_deref()
            .map(str::trim)
            .filter(|said| !said.is_empty())
            .is_some_and(|said| text.trim().strip_prefix(said).is_some_and(|more| more.is_empty() || more.starts_with(['\n', '\r']))),
    }
}

/// How many bytes a token of this chat's text has: its last request, by what the provider counted in it. A last
/// request that has no count, because it was stopped or refused as too large, tells nothing.
fn density<'a>(sent: f64, mut newest: impl Iterator<Item = &'a Value>) -> Density {
    let count = |tokens: &Map<String, Value>| {
        let cache = tokens.get("cache").unwrap_or(&Value::Null);
        tokens.at("input").as_f64().unwrap_or(0.0) + cache.at("read").as_f64().unwrap_or(0.0) + cache.at("write").as_f64().unwrap_or(0.0)
    };
    let counted = newest
        .find(|message| message.text("type") == Some("assistant"))
        .filter(|message| message.at("error").is_null())
        .and_then(|message| message.object("tokens"))
        .map_or(0.0, count);
    let measured = sent / counted.max(1.0);
    if counted < 1_000.0 || measured < *MEASURED.start() {
        return Density { likely: BYTES_PER_TOKEN, safe: DENSE };
    }
    let measured = measured.min(*MEASURED.end());
    Density { likely: measured, safe: measured }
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
        let one = Density { likely: 1.0, safe: 1.0 };
        let kept = |window: f64, trigger: f64, keep: f64, rest: usize| bytes_kept(window, trigger, keep, rest, 4_000.0, one).0;
        // What a request has besides doesn't lower it, up to where the chat would be compacted again at once.
        for (window, rest, tokens) in [(1_000_000.0, 290_000, 200_000), (200_000.0, 56_000, 40_000), (64_000.0, 15_000, 12_800)] {
            assert_eq!(kept(window, 50.0, 20.0, rest), tokens);
        }
        assert_eq!(kept(64_000.0, 50.0, 20.0, 18_000), 10_000);
        assert_eq!(kept(64_000.0, 50.0, 20.0, 40_000), LEAST as usize);
        assert_eq!(kept(64_000.0, 95.0, 50.0, 62_000), 0);
    }

    #[test]
    fn text_that_was_not_measured_is_taken_for_dense_at_every_limit() {
        let unknown = density(0.0, [].iter());
        assert_eq!(unknown, Density { likely: BYTES_PER_TOKEN, safe: DENSE });
        for (window, trigger, keep) in [(200_000.0, 95.0, 85.0), (64_000.0, 95.0, 85.0), (200_000.0, 50.0, 40.0)] {
            let (bytes, most) = bytes_kept(window, trigger, keep, 20_000, 4_000.0, unknown);
            let tokens = (bytes + 20_000) as f64 / DENSE;
            assert!(tokens < window * trigger / 100.0 && tokens + 4_000.0 < window && bytes <= most, "{tokens} of {window}");
        }
    }

    /// Pieces from the newest on: a letter and a size, `P` for the person's message, `r` for a result.
    fn taking(sizes: &[(char, usize)], apart: usize) -> Taking {
        let piece = |(letter, size): &(char, usize)| {
            let text = letter.to_string().repeat(*size);
            let call = Call { id: "c".into(), name: "read".into(), input: Value::Null };
            let (text, result) = if *letter == 'r' { ("[Assistant tool call]: read".to_owned(), Some((call, vec![text]))) } else { (text, None) };
            Piece { message: letter.to_string(), text, result, said: None }
        };
        let person = sizes.iter().position(|(letter, _)| *letter == 'P');
        Taking { pieces: sizes.iter().map(piece).collect(), apart, person, ..Taking::default() }
    }

    #[test]
    fn the_persons_message_and_the_newest_piece_stay() {
        // A message larger than the share stays whole, and the result after it gives way.
        let mut large = taking(&[('r', 9_000), ('P', 20_000)], 0);
        large.fit(12_000, 100_000);
        assert_eq!(large.pieces[1].text.len(), 20_000);
        assert_eq!(large.pieces[0].result.as_ref().unwrap().1[0].len(), SHORT + CUT.len());
        // Results that fill the share make room for what was asked, and the place is marked.
        let mut long = taking(&[('r', 5_000), ('r', 5_000), ('r', 5_000), ('P', 3_000)], 0);
        long.fit(15_200, 100_000);
        assert!(long.len() <= 15_200 + GAP.len() + 2);
        assert_eq!(long.pieces.iter().map(|piece| piece.len() > 4_000).collect::<Vec<_>>(), [true, true, false, false]);
        assert!(long.pieces[2].text == GAP && long.pieces[3].text.starts_with('P'));
        // One result larger than the share is cut to it.
        let mut one = taking(&[('r', 40_000), ('P', 100)], 0);
        one.fit(12_000, 100_000);
        assert!(one.len() <= 12_000 && one.len() > 11_900);
        // What the summary doesn't have stays above the share, and not above the window.
        let mut apart = taking(&[('a', 5_000), ('b', 5_000), ('c', 5_000), ('P', 5_000)], 3);
        apart.fit(6_000, 100_000);
        assert_eq!(apart.pieces.len(), 4);
        apart.fit(6_000, 11_000);
        assert_eq!(apart.pieces.iter().map(|piece| &piece.text[..1]).collect::<Vec<_>>(), ["a", "[", "P"]);
        // Nothing passes the window: the two ends of what is too large are left.
        let mut most = taking(&[('é', 20_000), ('P', 90_000)], 0);
        most.fit(6_000, 30_000);
        assert!(most.len() <= 30_000 && most.pieces.len() == 2 && most.pieces[1].text.ends_with('P'), "{}", most.len());
    }

    #[test]
    fn a_summary_reaches_to_the_same_text_and_not_to_one_that_begins_like_it() {
        let said = |text: &str| pieces(&json!({"id": "m", "type": "user", "text": text})).remove(0);
        let covers = |text: &str| Covers::Text(text.to_owned());
        assert!(reaches(&covers("ok"), &said("ok")) && reaches(&covers("ok\n<system-update>\nx"), &said("ok")));
        assert!(!reaches(&covers("ok, do X"), &said("ok")) && !reaches(&covers("okay"), &said("ok")) && !reaches(&covers("ok"), &said("")));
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
        let answer = |tokens: Value| json!({"type": "assistant", "tokens": tokens});
        let answered = [json!({"type": "user"}), answer(json!({"input": 1000, "cache": {"read": 8000, "write": 1000}}))];
        let likely = |sent: f64, newest: &[Value]| density(sent, newest.iter()).likely;
        assert_eq!((likely(30_000.0, &answered), likely(20_000.0, &answered)), (3.0, 2.0));
        assert_eq!(density(20_000.0, answered.iter()).safe, 2.0);
        assert_eq!(likely(900_000.0, &answered), *MEASURED.end());
        // One that was refused or stopped has no count, and an older one belongs to a smaller request.
        let refused = [json!({"type": "assistant", "error": {"message": "too long"}}), answered[1].clone()];
        for (sent, newest) in [(0.0, &answered), (30_000.0, &refused)] {
            assert_eq!(density(sent, newest.iter()), Density { likely: BYTES_PER_TOKEN, safe: DENSE });
        }
    }

    #[test]
    fn what_was_settled_is_read_back() {
        let choice = Choice { id: "msg_1".into(), bytes: 10, most: 15, window: 20, apart: 3, whole: true, density: 2.5 };
        assert_eq!(Choice::of(&choice.to_value()), Some(choice));
        assert_eq!(Choice::of(&json!({"id": "x"})), None);
    }
}
