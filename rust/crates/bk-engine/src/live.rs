//! What is shown for a moment and never kept: a bot's gesture, a chat that is being compacted, who
//! was just named.

use std::{
    sync::{Arc, atomic::Ordering},
    time::Duration,
};

use bk_base::{Json, JsonMut, Map, Result, Value, js, now_ms};
use bk_core::Workspace;
use parking_lot::Mutex;
use tokio::sync::watch;

use crate::TurnEngine;

/// A gesture of a bot's face: a wave, a mood.
#[derive(Clone, Debug, PartialEq)]
pub struct Emote {
    pub state: &'static str,
    pub bot: Option<String>,
    pub at: i64,
    pub seq: u64,
    pub ttl_ms: i64,
}

impl Emote {
    fn shown(&self) -> Value {
        let mut shown = Map::new();
        shown.put("state", self.state);
        shown.set("botId", self.bot.clone());
        shown.put("at", self.at);
        shown.put("seq", self.seq);
        shown.put("ttlMs", self.ttl_ms);
        Value::Object(shown)
    }
}

const MOST_EMOTE_MS: f64 = 15_000.0;
/// How long the end of a compaction is shown.
const DONE_MS: u64 = 3500;
const FAILED_MS: u64 = 6000;

/// A chat whose conversation is being summarized, or just was.
#[derive(Clone, Debug)]
pub struct Compaction {
    /// "compacting", "compacted" or "failed".
    pub status: &'static str,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub error: Option<String>,
    /// How it ends, for whoever waits for it.
    over: Option<watch::Receiver<Option<Result<()>>>>,
    seq: u64,
}

const MENTIONS_KEPT_MS: i64 = 5 * 60_000;
const MOST_MENTIONS: usize = 100;

/// The mentions of the last minutes.
#[derive(Default)]
pub(crate) struct Mentioned(Mutex<Vec<Value>>);

impl Mentioned {
    pub(crate) fn add(&self, alerts: &[Value], now: i64) {
        let mut held = self.0.lock();
        held.retain(|alert| alert.whole("time").unwrap_or(0) >= now - MENTIONS_KEPT_MS);
        held.extend(alerts.iter().cloned());
        let over = held.len().saturating_sub(MOST_MENTIONS);
        held.drain(..over);
    }

    pub(crate) fn recent(&self, now: i64) -> Vec<Value> {
        let mut held = self.0.lock();
        held.retain(|alert| alert.whole("time").unwrap_or(0) >= now - MENTIONS_KEPT_MS);
        held.clone()
    }
}

impl TurnEngine {
    fn next(&self) -> u64 {
        self.shown.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Shows a gesture of a bot in a chat. Nothing when there is no such gesture.
    pub fn emote(&self, ws: &Arc<Workspace>, chat: &str, bot: Option<&str>, expression: &str, ttl: Option<f64>) -> Option<Value> {
        if chat.is_empty() || ws.is_closing() {
            return None;
        }
        let state = bk_a2ui::avatar::normalize_text(expression)?;
        let one_shot = bk_a2ui::avatar::ONE_SHOT_EXPRESSIONS.contains(&state);
        let usual = if one_shot { bk_a2ui::avatar::EMOTE_ONE_SHOT_TTL_MS } else { bk_a2ui::avatar::EMOTE_MOOD_TTL_MS };
        let ttl_ms = ttl.filter(|ttl| ttl.is_finite() && *ttl > 0.0).map_or(usual as i64, |ttl| ttl.min(MOST_EMOTE_MS) as i64);
        let emote = Emote { state, bot: bot.filter(|bot| !bot.is_empty()).map(str::to_owned), at: now_ms(), seq: self.next(), ttl_ms };
        let shown = emote.shown();
        let seq = emote.seq;
        self.emotes.lock().insert(chat.to_owned(), emote);
        ws.mark("emotes");
        let (engine, ws, chat) = (self.me(), ws.clone(), chat.to_owned());
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ttl_ms.unsigned_abs())).await;
            let mut emotes = engine.emotes.lock();
            if emotes.get(&chat).is_some_and(|emote| emote.seq == seq) {
                emotes.remove(&chat);
                drop(emotes);
                ws.mark("emotes");
            }
        });
        Some(shown)
    }

    /// The gestures that are still shown, by chat.
    pub fn emotes_shown(&self) -> Value {
        let now = now_ms();
        let emotes = self.emotes.lock();
        let mut chats: Vec<&String> = emotes.keys().collect();
        chats.sort_unstable_by_key(|chat| emotes[*chat].seq);
        Value::Object(
            chats.into_iter().filter(|chat| now - emotes[*chat].at <= emotes[*chat].ttl_ms).map(|chat| (chat.clone(), emotes[chat].shown())).collect(),
        )
    }

    /// Whether a chat's conversation is being summarized. It begins in a change of the state, as a
    /// turn does: of the two only one can have the chat.
    pub fn is_compacting(&self, chat: &str) -> bool {
        self.compactions.lock().get(chat).is_some_and(|compaction| compaction.status == "compacting")
    }

    /// How the compaction under way ends.
    pub(crate) fn compacting(&self, chat: &str) -> Option<watch::Receiver<Option<Result<()>>>> {
        self.compactions.lock().get(chat).filter(|compaction| compaction.status == "compacting").and_then(|compaction| compaction.over.clone())
    }

    /// Takes a chat for a compaction. The caller has the state to change.
    pub(crate) fn begin_compaction(&self, ws: &Workspace, chat: &str, started_at: i64, over: watch::Receiver<Option<Result<()>>>) {
        let compaction = Compaction { status: "compacting", started_at, finished_at: None, error: None, over: Some(over), seq: self.next() };
        self.compactions.lock().insert(chat.to_owned(), compaction);
        ws.mark("compactions");
    }

    /// Shows how a chat's compaction goes. Its end is shown for a few seconds.
    pub(crate) fn set_compaction(
        &self,
        ws: &Arc<Workspace>,
        chat: &str,
        status: &'static str,
        started_at: Option<i64>,
        finished_at: Option<i64>,
        error: Option<String>,
    ) {
        let seq = self.next();
        {
            let mut compactions = self.compactions.lock();
            let started_at = started_at.or_else(|| compactions.get(chat).map(|held| held.started_at)).unwrap_or_else(now_ms);
            let error = error.filter(|error| !error.is_empty()).map(|error| js::head(&error, 300).to_owned());
            compactions.insert(chat.to_owned(), Compaction { status, started_at, finished_at, error, over: None, seq });
        }
        ws.mark("compactions");
        let shown_for = match status {
            "compacted" => DONE_MS,
            "failed" => FAILED_MS,
            _ => return,
        };
        let (engine, ws, chat) = (self.me(), ws.clone(), chat.to_owned());
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(shown_for)).await;
            let mut compactions = engine.compactions.lock();
            if compactions.get(&chat).is_some_and(|held| held.seq == seq) {
                compactions.remove(&chat);
                drop(compactions);
                ws.mark("compactions");
            }
        });
    }

    pub(crate) fn clear_compaction(&self, ws: &Workspace, chat: &str) {
        if self.compactions.lock().remove(chat).is_some() {
            ws.mark("compactions");
        }
    }

    /// The compactions under way or just over, by chat.
    pub fn compactions_shown(&self) -> Value {
        let compactions = self.compactions.lock();
        let mut chats: Vec<&String> = compactions.keys().collect();
        chats.sort_unstable_by_key(|chat| compactions[*chat].seq);
        let shown = |held: &Compaction| {
            let mut shown = Map::new();
            shown.put("status", held.status);
            shown.put("startedAt", held.started_at);
            shown.set("finishedAt", held.finished_at);
            shown.set("error", held.error.clone());
            Value::Object(shown)
        };
        Value::Object(chats.into_iter().map(|chat| (chat.clone(), shown(&compactions[chat]))).collect())
    }
}
