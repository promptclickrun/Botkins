//! What waits for the person in each chat: the cards of its messages and turns that still ask for
//! something.
//!
//! A device lists these without opening the chats, so all of a chat's cards count, however far back
//! they are. The messages stay on disk: what their cards ask is noted once, when the host starts,
//! and again for the messages that change.
//!
//! Follows desktop/desktop/inbox-actions.mjs.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_a2ui::{decisions::pending_a2ui_decisions, prompt::a2ui_prompt_kind};
use bk_base::{Json, JsonMut, Result, Value, js, json};
use bk_core::{OWNER, rules};
use bk_state::{Chat, Doc, Message, Run, Store};
use sha2::{Digest, Sha256};

use crate::turns::Turns;

/// A prompt of the person's is looked for this far back. One that is older leaves the cards before
/// it to the past all the same.
const PROMPT_REACH: usize = 2_000;

/// What [`Inbox::rows`] reads of a turn.
pub const READ_OF_A_RUN: [&str; 7] = ["id", "chatId", "time", "status", "forkId", "a2uiSurfaces", "connects"];

/// What a card asks.
#[derive(Clone, Debug, PartialEq)]
struct Asked {
    /// The row a device is sent, without what depends on the rest of the chat.
    row: Value,
    /// A question of the conversation, which a later prompt of the person's leaves behind.
    personal: bool,
    /// When it was asked anew, or made.
    revision: Value,
    asked_anew: bool,
}

/// A card of a message or of a turn, by its surface.
#[derive(Clone, Debug, PartialEq)]
struct Surface {
    id: String,
    /// When it was put to the person last.
    at: Value,
    asks: Vec<Asked>,
}

/// The cards of one message or turn.
#[derive(Clone, Debug, Default, PartialEq)]
struct Cards {
    run: Option<String>,
    working: bool,
    /// The row of a workflow's card that needs the person.
    action: Option<Value>,
    surfaces: Vec<Surface>,
}

fn key_of(parts: &[Value]) -> String {
    let digest = Sha256::digest(js::stringify(&Value::from(parts.to_vec())).as_bytes());
    let mut key = URL_SAFE_NO_PAD.encode(digest);
    key.truncate(22);
    key
}

fn surface(surface: &Value, time: &Value) -> Option<Surface> {
    let id = surface.filled("surfaceId")?.to_owned();
    let made = if surface.at("createdAt").is_null() { time.clone() } else { surface.at("createdAt").clone() };
    let resumes = surface.at("workflow").filled("onAction");
    // A workflow that resumes has its own pending approval already. Only the host can issue a
    // checkout.
    let ours = resumes == Some("resume") || (id.starts_with("payment_approval_") && !surface.truthy("hostPayment"));
    let decisions = if ours { Vec::new() } else { pending_a2ui_decisions(surface, None) };
    let asks = decisions.into_iter().map(|decision| {
        let what = if decision.scope_path.is_empty() { decision.id.clone() } else { json!([decision.id, decision.scope_path]) };
        let mut row =
            json!({"key": key_of(&[decision.kind.into(), id.as_str().into(), surface.at("createdAt").clone(), what]), "kind": decision.kind, "time": made});
        if decision.shared {
            row.put("members", if resumes.is_some() { "workflow" } else { "chat" });
        }
        Asked {
            row,
            personal: decision.kind != "approval" && !decision.dispatch && resumes.is_none() && !decision.shared,
            revision: if surface.at("promptAt").is_null() { made.clone() } else { surface.at("promptAt").clone() },
            asked_anew: !surface.at("promptAt").is_null(),
        }
    });
    let at = if surface.at("promptAt").is_null() { surface.at("updatedAt") } else { surface.at("promptAt") };
    Some(Surface { asks: asks.collect(), at: at.clone(), id })
}

fn surfaces(source: &impl Json, time: &Value) -> Vec<Surface> {
    source.list("a2uiSurfaces").iter().filter_map(|each| surface(each, time)).collect()
}

fn cards_of(message: &Message) -> Option<Cards> {
    let card = message.extra.at("actionCard");
    if !bk_base::json::truthy(card) && message.extra.list("a2uiSurfaces").is_empty() {
        return None;
    }
    let time = message.time.map_or(json!(0), Value::from);
    let prompt = card.at("dispatch").text("prompt").map(js::trim).filter(|prompt| !prompt.is_empty());
    let needs = card.filled("id").filter(|_| card.text("state") == Some("open") && card.yes("needsYou") && prompt.is_some());
    Some(Cards {
        run: message.run_id.clone(),
        working: false,
        action: needs.map(|id| json!({"key": key_of(&["dispatch".into(), id.into()]), "kind": "action", "time": time})),
        surfaces: surfaces(&message.extra, &time),
    })
}

/// The cards of every chat.
#[derive(Default)]
pub struct Inbox(HashMap<String, BTreeMap<usize, Arc<Cards>>>);

impl Inbox {
    /// Reads the cards of all messages that are on disk. Before anything is changed, off the
    /// threads that answer.
    pub fn load(store: &Store) -> Result<Self> {
        const WITH_CARDS: &str = "SELECT chat_id, seq, data FROM messages WHERE data LIKE '%\"actionCard\"%' OR data LIKE '%\"a2uiSurfaces\"%'";
        let mut inbox = Self::default();
        for row in store.query_long(WITH_CARDS, &[])? {
            let [chat, seq, data] = &row[..] else { continue };
            let (Some(chat), Some(seq), Some(data)) = (chat.as_str(), seq.as_i64(), data.as_str()) else { continue };
            let Some(cards) = serde_json::from_str(data).ok().map(<Message as Doc>::from_map).as_ref().and_then(cards_of) else { continue };
            inbox.0.entry(chat.to_owned()).or_default().insert(usize::try_from(seq).unwrap_or(0), Arc::new(cards));
        }
        Ok(inbox)
    }

    pub fn forget(&mut self, chat: &str) {
        self.0.remove(chat);
    }

    /// Looks again at the messages of a chat that changed. The ones that weren't read since are as
    /// they were.
    pub fn look(&mut self, chat: &Chat) {
        self.look_from(chat, 0);
    }

    /// An append only changes the cards of the new messages.
    pub fn look_from(&mut self, chat: &Chat, from: usize) {
        let held = self.0.entry(chat.id.clone()).or_default();
        held.split_off(&chat.messages.len());
        for (at, message) in chat.messages.loaded_since(from) {
            match cards_of(message) {
                Some(cards) => {
                    if held.get(&at).is_none_or(|before| **before != cards) {
                        held.insert(at, Arc::new(cards));
                    }
                }
                None => {
                    held.remove(&at);
                }
            }
        }
        if held.is_empty() {
            self.0.remove(&chat.id);
        }
    }

    /// The rows of a chat, newest message first, then its turns. `runs` are the ones with cards of their own ([`Turns::with_cards`]).
    /// It can read far back in the messages, so it is given a copy of the chat when the state is free.
    pub fn rows(&self, chat: &Chat, runs: &[Run], turns: &Turns) -> Vec<Value> {
        let hosted = chat.panel_id.as_deref().is_some_and(|id| !id.is_empty()) || chat.extra.truthy("helper") || chat.extra.truthy("hostDispatch");
        let held = self.0.get(&chat.id);
        if hosted || (held.is_none() && runs.is_empty()) {
            return Vec::new();
        }
        let mut rows =
            Rows { rows: Vec::new(), seen: HashSet::new(), chat, turns, prompt: held.and_then(|held| last_prompt(chat, turns, *held.first_key_value()?.0)) };
        for (at, cards) in held.into_iter().flatten().rev() {
            if let Some(action) = &cards.action {
                let mut row = action.clone();
                row.put("at", *at);
                rows.rows.push(row);
            }
            rows.collect(cards, Some(*at));
        }
        let mut connections: Vec<(String, Value, Option<usize>)> = Vec::new();
        for run in runs {
            if run.extra.filled("forkId").is_some_and(|fork| Some(fork) != chat.extra.text("activeFork")) {
                continue;
            }
            let from = rules::place_since(chat, run.time);
            let at = chat.messages.since(from).rposition(|message| message.run_id.as_deref() == Some(&run.id)).map(|offset| from + offset);
            if at.is_none() && !run.is_working() {
                continue;
            }
            let cards = Cards { run: Some(run.id.clone()), working: run.is_working(), action: None, surfaces: surfaces(&run.extra, &run.time.into()) };
            rows.collect(&cards, at);
            // A card its bot took back says nothing about an earlier one for the same app.
            for card in run.extra.list("connects").iter().filter(|card| card.text("status") != Some("withdrawn")) {
                let toolkit = js::string(card.at("toolkit"));
                match connections.iter_mut().find(|(held, ..)| *held == toolkit) {
                    Some(prior) if later(card.at("updatedAt"), prior.1.at("updatedAt")) => (prior.1, prior.2) = (card.clone(), at),
                    Some(_) => {}
                    None => connections.push((toolkit, card.clone(), at)),
                }
            }
        }
        let mut rows = rows.rows;
        for (_, card, at) in connections {
            let Some(id) = card.filled("id").filter(|_| card.text("status") == Some("expired") && !card.truthy("resumed")) else { continue };
            let mut row = json!({"key": key_of(&["connection".into(), id.into()]), "kind": "connection", "time": card.at("updatedAt")});
            row.set("at", at);
            rows.push(row);
        }
        rows
    }
}

fn later(a: &Value, b: &Value) -> bool {
    a.as_f64().unwrap_or(f64::NAN) > b.as_f64().unwrap_or(f64::NAN)
}

/// Where the person's own last prompt is, when it comes after the first card.
fn last_prompt(chat: &Chat, turns: &Turns, first: usize) -> Option<(usize, Value)> {
    let from = first.max(chat.messages.len().saturating_sub(PROMPT_REACH));
    let own = |message: &&Message| {
        message.role == "user"
            && !["from", "automatic", "taskUpdate", "receipt", "answer", "steeredRunId"].iter().any(|key| message.extra.truthy(key))
            && message.extra.at("author").filled("memberId").is_none_or(|member| member == OWNER)
            && message.run_id.as_deref().is_none_or(|run| !turns.is_automatic(run))
            && a2ui_prompt_kind(&message.text.clone().map_or(Value::Null, Value::from)).is_none()
    };
    let time = |message: &Message| message.time.map_or(Value::Null, Value::from);
    let found = chat.messages.since(from).rposition(|message| own(&message)).map(|offset| from + offset);
    match found {
        Some(at) => Some((at, chat.messages.get(at).map(time).unwrap_or_default())),
        // Nothing for so long: the cards from before that are of the past.
        None if from > first => Some((from, chat.messages.get(from).map(time).unwrap_or_default())),
        None => None,
    }
}

struct Rows<'a> {
    rows: Vec<Value>,
    seen: HashSet<String>,
    chat: &'a Chat,
    turns: &'a Turns,
    prompt: Option<(usize, Value)>,
}

impl Rows<'_> {
    fn collect(&mut self, cards: &Cards, at: Option<usize>) {
        let turn_over = !cards.working && cards.run.as_deref().is_none_or(|run| !self.turns.is_live(run));
        for surface in &cards.surfaces {
            if !self.seen.insert(surface.id.clone()) {
                continue;
            }
            // A bot can put an earlier card to the person anew, in answer to the new prompt.
            let anew = self.turns.refreshes(&self.chat.id, &surface.id);
            let finished = turn_over && !anew;
            let passed = self.prompt.as_ref().is_some_and(|(prompt, time)| at.is_some_and(|at| at < *prompt) && !later(&surface.at, time));
            let superseded = finished && (self.chat.is_archived() || passed);
            for asked in &surface.asks {
                if superseded && asked.personal {
                    continue;
                }
                let mut row = asked.row.clone();
                row.set("at", at);
                let past = finished && asked.personal;
                row.set("optional", past.then_some(true));
                row.set("revision", (past || asked.asked_anew).then(|| asked.revision.clone()));
                self.rows.push(row);
            }
        }
    }
}
