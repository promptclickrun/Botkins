//! The evidence of a check: what the person's own sources say now, and what the deciding side is told of them.
//!
//! Follows `proactive-context.mjs`. Evidence is rebuilt from the bot's current, permitted sources at each wake. Only the
//! bounded packet for a running check and fingerprints for deduplication are saved.

use std::{cell::OnceCell, collections::HashMap};

use bk_base::{Json, JsonMut, Map, Value, js, json};
use bk_core::Workspace;
use bk_memory::context::read_owner_proactive_context;
use bk_memory::guard::is_precise_location_text;
use bk_memory::live::Live;
use bk_memory::profile_files::{prompt_profile_context, read_profile};
use bk_state::{Chat, Docs, Message, Run, State};

use crate::learning::{digest, skill_catalog};
use crate::outside::Around;

/// How long after a conversation's last message the check leaves it alone.
pub const LIVE_CHAT: i64 = 30 * 60_000;

/// What a check's evidence is built from.
pub struct Sources<'a> {
    pub ws: &'a Workspace,
    pub state: &'a State,
    pub around: &'a dyn Around,
}

/// One piece of evidence: its kind, a text of at most 550 units on one line, and where it came from. Its id is made of both.
pub fn fact(kind: &str, origin: &str, value: &str, at: Option<f64>, source: Option<Value>) -> Value {
    let text = js::head(&js::one_line(value), 550).to_owned();
    let id = format!("{kind}-{}", digest(&format!("{origin}\n{text}")));
    let mut out = Map::new();
    out.put("id", id.clone());
    out.put("kind", kind);
    out.put("key", id);
    out.put("text", text);
    if let Some(at) = at.filter(|at| at.is_finite() && at.abs() <= 8.64e15) {
        out.put("at", crate::util::num(at));
    }
    if let Some(source) = source.filter(bk_base::json::truthy) {
        out.put("source", source);
    }
    Value::Object(out)
}

/// How much of the end of a chat is looked through for what the person said.
const TAIL: usize = 24;

/// The conversations a person has with a bot, the newest first: none with others in it, and none of a routine's.
fn talks<'a>(from: &Sources<'a>, bot_id: &str, person: &str) -> Vec<&'a Chat> {
    let bot = from.state.bot(bot_id);
    let mut chats: Vec<&Chat> = from
        .state
        .chats()
        .iter()
        .filter(|chat| {
            if chat.bot_id != bot_id || chat.person() != person {
                return false;
            }
            let routine = chat.schedules.iter().flatten().any(|entry| entry.truthy("routine"));
            let more = ["temporary", "helper", "panelId", "forkedFrom"].iter().any(|key| chat.extra.truthy(key));
            if chat.bot_ids.is_some() || more || routine {
                return false;
            }
            match (&chat.project_id, bot) {
                (None, _) => true,
                (Some(project), Some(bot)) => from
                    .state
                    .docs(Docs::Projects)
                    .iter()
                    .find(|p| p.text("id") == Some(project))
                    .is_some_and(|project| bk_core::rules::can_use_project(from.state, bot, project)),
                _ => false,
            }
        })
        .collect();
    chats.sort_by_key(|chat| std::cmp::Reverse(chat.time));
    chats
}

/// Guard the same authorized conversations the reviewer can see. Row versions change on edits as
/// well as appends, and comparing them never loads message pages while the destination is locked.
pub(crate) fn conversation_versions(from: &Sources, bot: &str, person: &str) -> Vec<u64> {
    talks(from, bot, person)
        .into_iter()
        .filter(|chat| !chat.messages.is_empty() && !from.around.invited(from.state, &chat.id))
        .map(|chat| chat.messages.version())
        .collect()
}

/// Six conversations are enough for a check, and some of the newest are passed over.
pub const FOR_A_CHECK: usize = 12;

/// Reads the ends of the newest conversations, `most` at most, while the state is free: [`personal_evidence`] goes through them, and
/// they are on disk.
pub fn read_ahead(ws: &Workspace, around: &dyn Around, bot_id: &str, person: &str, most: usize) {
    ws.store().read_ahead(|state| {
        let watches = crate::agent::config(state, bot_id).is_some_and(|config| config.texts("watch").contains(&"context"));
        if !watches {
            return Vec::new();
        }
        let end = |chat: &Chat| (chat.id.clone(), chat.messages.len().saturating_sub(TAIL)..chat.messages.len());
        talks(&Sources { ws, state, around }, bot_id, person).into_iter().take(most).map(end).collect()
    });
}

#[derive(Default)]
struct Facts {
    list: Vec<Value>,
    at: HashMap<String, usize>,
}

impl Facts {
    /// Keeps a fact unless it says exactly where somebody is. The last of equal ones wins, in the place of the first.
    fn put(&mut self, item: Value) {
        let text = item.text("text").unwrap_or_default();
        if text.is_empty() || is_precise_location_text(text) {
            return;
        }
        let id = item.text("id").unwrap_or_default();
        match self.at.get(id) {
            Some(at) => self.list[*at] = item,
            None => {
                self.at.insert(id.to_owned(), self.list.len());
                self.list.push(item);
            }
        }
    }
}

/// The facts of a person from the sources the bot may read now. `include_active` keeps conversations still going
/// (a decision needs them; the wake leaves them to the chat's own turn).
pub fn personal_evidence(from: &Sources, bot_id: &str, person: &str, include_active: bool, now: i64) -> Vec<Value> {
    let mut facts = Facts::default();
    let mut push = |item: Value| facts.put(item);
    let ground = Live::new(from.ws, from.state);
    if person == "owner" {
        // Both files are per bot on this computer and have no per-member provenance.
        let entries = from.around.memory_entries(from.state, bot_id);
        let skipped = entries.len().saturating_sub(24);
        for (at, note) in entries.iter().skip(skipped).enumerate() {
            push(fact("memory", bot_id, note, None, Some(json!({"type": "legacy", "file": "MEMORY.md", "line": at + 1, "botId": bot_id}))));
        }
        // An unreadable optional profile must not prevent checks of other sources.
        if let Ok(user) = read_profile(&ground, bot_id, "USER.md") {
            let kept: Vec<(usize, &str)> =
                user.split('\n').enumerate().filter(|(_, raw)| !js::trim(raw).is_empty() && !raw.starts_with('#') && !is_precise_location_text(raw)).collect();
            for (line, text) in kept.iter().skip(kept.len().saturating_sub(8)) {
                push(fact("memory", bot_id, text, None, Some(json!({"type": "legacy", "file": "USER.md", "line": line + 1, "botId": bot_id}))));
            }
        }
    }
    let team = from.ws.team();
    if person == "owner" || bk_core::people::member_can_spaces(&team, person, "view") {
        let goals =
            from.state.docs(Docs::Spaces).iter().find(|space| space.text("builtin") == Some("goals") && space.text("createdBy").unwrap_or("owner") == person);
        if let (Some(goals), Some(board)) = (goals, from.state.key("board").as_array()) {
            let mut open: Vec<&Value> = board
                .iter()
                .filter(|item| {
                    item.text("spaceId") == goals.text("id") && item.text("botId") == Some(bot_id) && item.text("kind") == Some("goal") && is_showing(item, now)
                })
                .collect();
            // A stable sort, newest first.
            open.sort_by(|a, b| b.number("updatedAt").unwrap_or(0.0).total_cmp(&a.number("updatedAt").unwrap_or(0.0)));
            for item in open.into_iter().take(4) {
                let due = match item.number("deadlineAt").filter(|at| at.abs() <= 8.64e15) {
                    Some(at) => format!("Due: {}.", bk_base::time::iso(at as i64)),
                    None => String::new(),
                };
                let progress =
                    if item.truthy("progressCount") { format!("Progress entries: {}.", js::string(item.at("progressCount"))) } else { String::new() };
                let title = item.text("title").unwrap_or_default();
                let body = item.text("body").unwrap_or_default();
                let text = [title, due.as_str(), progress.as_str(), body].iter().filter(|part| !part.is_empty()).copied().collect::<Vec<_>>().join(" ");
                let id = item.text("id").unwrap_or_default();
                push(fact("goal", id, &text, item.number("updatedAt"), Some(json!({"type": "derived", "from": [id]}))));
            }
        }
    }
    said(from, bot_id, person, include_active, now, usize::MAX, &mut facts);
    facts.list
}

/// What the person said last in each of the newest conversations, with the bot's reply: `most` facts at least, when there are so many.
/// The state is held meanwhile, and a person can have thousands of conversations: no more is copied than is told of them.
fn said(from: &Sources, bot_id: &str, person: &str, include_active: bool, now: i64, most: usize, facts: &mut Facts) {
    // To look one up goes through all turns, so they are all looked at once.
    let runs = OnceCell::new();
    let run_of = |id: &str| -> Option<&Run> {
        runs.get_or_init(|| from.state.runs().iter().rev().map(|run| (run.id.as_str(), run)).collect::<HashMap<_, _>>()).get(id).copied()
    };
    let turn_of =
        |m: &Message| -> Option<String> { m.run_id.clone().filter(|id| !id.is_empty()).or_else(|| m.extra.filled("steeredRunId").map(str::to_owned)) };
    // A reply only travels with the person's own interactive turn. Assistant messages posted by routines, including this
    // agent's own delivered suggestions, have no such pair.
    let mine = |m: &Message| {
        // A marked message is a bot's or an outside agent's, never this person's own interactive turn.
        if m.role != "user" || m.extra.truthy("from") || m.extra.truthy("answer") || js::trim(m.words()).is_empty() {
            return false;
        }
        if m.extra.at("author").text("memberId").unwrap_or("owner") != person {
            return false;
        }
        let Some(id) = turn_of(m) else { return true };
        let Some(run) = run_of(&id) else { return false };
        (run.status == "Completed" || (include_active && run.status == "Working"))
            && !run.extra.truthy("proactive")
            && run.extra.at("scheduleId").is_null()
            && run.task_id.is_none()
            && run.panel_id.is_none()
    };
    let before = facts.list.len();
    let mut used = 0;
    for chat in talks(from, bot_id, person) {
        if from.around.invited(from.state, &chat.id) {
            continue;
        }
        // A conversation the person is still in belongs to that chat's turn: the check waits until it goes quiet.
        let last = chat.messages.iter().rev().find(|m| !m.extra.truthy("proactiveRunId")).and_then(|m| m.time).unwrap_or(0);
        if !include_active && now - last < LIVE_CHAT {
            continue;
        }
        // The newest first, from the back, so no earlier page of a long history is read.
        let tail: Vec<&Message> = chat.messages.iter().rev().take(TAIL).collect();
        let recent: Vec<(usize, &Message)> =
            tail.iter().enumerate().filter(|(_, m)| mine(m)).take(2).map(|(back, m)| (chat.messages.len() - 1 - back, *m)).collect();
        if recent.is_empty() {
            continue;
        }
        for (index, message) in recent.into_iter().rev() {
            let id = turn_of(message);
            let reply = id
                .as_deref()
                .and_then(|id| tail.iter().find(|m| m.run_id.as_deref() == Some(id) && m.role == "assistant" && !bk_base::json::truthy(&m.field("interim"))));
            let words = message.words();
            let text = match reply.map(|reply| reply.words()).filter(|reply| !reply.is_empty()) {
                Some(reply) => format!("Person: {} / Earlier bot reply: {}", js::head(words, 280), js::head(reply, 220)),
                None => words.to_owned(),
            };
            let time = message.field("time").as_f64();
            let source = time.filter(|time| *time > 0.0).map(|time| {
                let mut source = json!({"type": "chat", "chatId": chat.id, "message": index, "messageTime": crate::util::num(time), "botId": bot_id});
                if let Some(id) = id {
                    source.put("runId", id);
                }
                source
            });
            let mut item = fact("chat", &chat.id, &text, time, source);
            // A resolution can come much later than the request. Preserve its time in the review only.
            if include_active && let Some(at) = reply.and_then(|m| m.time) {
                item.put("replyAt", bk_base::time::iso(at));
            }
            facts.put(item);
        }
        used += 1;
        if (!include_active && used == 6) || facts.list.len() - before >= most {
            break;
        }
    }
}

/// The reviewer needs chronological context, never chat or run identifiers.
pub(crate) fn personal_rows(facts: &[Value]) -> Vec<Value> {
    facts
        .iter()
        .map(|fact| {
            let mut row = json!({"kind": fact.at("kind"), "text": fact.at("text")});
            if let Some(at) = fact.text("replyAt") {
                row.put("replyAt", at);
            }
            row
        })
        .collect()
}

/// Whether a board item shows on Today: open, and not put away for today.
fn is_showing(item: &Value, now: i64) -> bool {
    item.text("status") == Some("open") && !item.number("snoozedUntil").is_some_and(|until| until > now as f64)
}

/// A conversation can settle an issue even before it goes quiet enough to trigger a wake.
pub fn current_context(from: &Sources, bot_id: &str, person: &str, now: i64) -> Vec<Value> {
    personal_evidence(from, bot_id, person, true, now)
}

/// What [`current_context`] looks at of a turn, for who has a copy with no more than that.
pub const READ_OF_A_RUN: [&str; 6] = ["id", "status", "proactive", "scheduleId", "taskId", "panelId"];

/// The texts of [`current_context`] that are of conversations, `most` at most.
pub fn said_lately(from: &Sources, bot_id: &str, person: &str, now: i64, most: usize) -> Vec<String> {
    let mut facts = Facts::default();
    said(from, bot_id, person, true, now, most, &mut facts);
    facts.list.iter().take(most).filter_map(|fact| fact.text("text").map(str::to_owned)).collect()
}

/// The bot's own instructions and profile files, as a decision is made against them.
pub fn decision_profile(from: &Sources, bot_id: &str) -> String {
    let ground = Live::new(from.ws, from.state);
    let instructions = from.state.bot(bot_id).and_then(|bot| bot.instructions.clone()).unwrap_or_default();
    [instructions, prompt_profile_context(&ground, bot_id, &[])].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n")
}

/// What the deciding side knows besides the check itself.
pub struct Decision<'a> {
    pub bot_id: &'a str,
    pub check: &'a Value,
    pub gate: &'a Value,
    /// The delivery decision, not the prompt: it carries the whole profile, memory and recall.
    pub deciding: bool,
    /// What was learnt, as the learning policy lets this check see it.
    pub learning: Option<&'a Value>,
    /// Whether the learning policy is on (`ws.learningPolicy.enabled`).
    pub policy: bool,
    /// Whether this check may train (`trainingAllowed`).
    pub training: bool,
    /// Whether the bot watches the person's context.
    pub watches_context: bool,
    /// The [`current_context`], when it was looked through before.
    pub personal: Option<Vec<Value>>,
    /// The chat of the person's routine, for the tool policy.
    pub routine_chat: Option<&'a str>,
    /// Text a memory or wiki search of this check returned.
    pub recall: &'a [String],
    pub now: i64,
}

/// What a check is told of the person besides its evidence (`decisionContext`, without the rolling recommendations).
pub fn decision_context(from: &Sources, d: &Decision) -> Value {
    let owner = d.check.text("person") == Some("owner");
    let history: &[Value] = if d.training { d.learning.map_or(&[][..], |learning| learning.list("history")) } else { &[] };
    let recipes: Vec<Value> = skill_catalog(history)
        .into_iter()
        .filter(|recipe| recipe.truthy("up") || recipe.truthy("down"))
        .map(|recipe| {
            let label = if d.policy { recipe.texts("sources").join(" + ").into() } else { recipe.at("label").clone() };
            json!({"label": label, "up": recipe.at("up"), "down": recipe.at("down")})
        })
        .collect();
    let outcomes: Vec<Value> = d
        .gate
        .list("log")
        .iter()
        .filter(|entry| matches!(entry.text("outcome"), Some("alerted" | "held")))
        .map(|entry| {
            let row = history.iter().find(|row| row.at("runId") == entry.at("runId"));
            let alert = d.gate.list("alerts").iter().find(|alert| alert.at("runId") == entry.at("runId"));
            let item = alert
                .and_then(|alert| alert.filled("itemId"))
                .and_then(|id| from.state.key("board").as_array().and_then(|board| board.iter().find(|item| item.text("id") == Some(id))));
            let mut out = Map::new();
            out.put("at", entry.at("at").clone());
            out.put("outcome", entry.at("outcome").clone());
            if entry.has("said") {
                out.put("said", entry.at("said").clone());
            }
            if entry.text("outcome") == Some("held") {
                let reason = if entry.at("detailCode").is_null() { entry.at("reason") } else { entry.at("detailCode") };
                if !reason.is_null() {
                    out.put("reason", reason.clone());
                }
            }
            if let Some(result) = alert.map(|alert| alert.at("result")).filter(|result| bk_base::json::truthy(result)) {
                out.put("result", result.clone());
            }
            if let Some(item) = item {
                out.put("status", item.at("status").clone());
            }
            let feedback = item
                .and_then(|item| item.filled("reason"))
                .filter(|reason| !d.policy && row.is_some_and(|row| row.truthy("vote")) && !is_precise_location_text(reason));
            if let Some(feedback) = feedback {
                out.put("feedback", feedback);
            }
            let method = if d.policy {
                &Value::Null
            } else if row.is_some_and(|row| !row.at("method").is_null()) {
                row.map_or(&Value::Null, |row| row.at("method"))
            } else {
                entry.at("method")
            };
            if !method.is_null() {
                out.put("method", method.clone());
            }
            if let Some(vote) = row.map(|row| row.at("vote")).filter(|vote| !vote.is_null()) {
                out.put("vote", vote.clone());
            }
            if let Some(response) = row.map(|row| row.at("response")).filter(|response| bk_base::json::truthy(response)) {
                out.put("response", response.clone());
            }
            if let Some(chosen) = alert.map(|alert| alert.at("chosen")).filter(|chosen| !chosen.is_null()) {
                out.put("chosen", chosen.clone());
            }
            if let Some(until) = alert.map(|alert| alert.at("until")).filter(|until| !until.is_null()) {
                out.put("until", until.clone());
            }
            Value::Object(out)
        })
        .collect();
    let person = d.check.text("person").unwrap_or("owner");
    let personal: Vec<Value> = if d.deciding && d.watches_context {
        d.personal.clone().unwrap_or_else(|| current_context(from, d.bot_id, person, d.now))
    } else {
        d.check.list("evidence").iter().filter(|e| e.text("kind") != Some("signal")).cloned().collect()
    };
    let mut context = json!({
        "recipes": recipes,
        "outcomes": outcomes,
        "personal": personal_rows(&personal),
    });
    if !owner {
        return context;
    }
    let enabled = |tool: &str| from.around.tool_enabled(from.state, d.bot_id, d.routine_chat, tool);
    let ground = Live::new(from.ws, from.state);
    let owner_context = read_owner_proactive_context(&ground, d.bot_id);
    let feed_taste = if d.training { js::trim(&from.around.feed_taste(d.bot_id)).to_owned() } else { String::new() };
    let notes = if enabled("note_list") { from.around.working_notes(from.state, d.bot_id) } else { Vec::new() };
    context.put("preferences", owner_context.preferences);
    context.put("partsOff", owner_context.parts_off);
    context.put("synthesis", owner_context.synthesis);
    context.put("people", owner_context.people);
    context.put("feedTaste", feed_taste);
    context.put("notes", notes);
    if d.deciding {
        context.put("profile", decision_profile(from, d.bot_id));
        let mut memory: Vec<String> = Vec::new();
        let mut add = |text: String| {
            if !memory.contains(&text) {
                memory.push(text);
            }
        };
        for line in from.around.memory_entries(from.state, d.bot_id).into_iter().filter(|line| !is_precise_location_text(line)) {
            add(line);
        }
        if enabled("memory_search") {
            // One scan for the entire batch, before ranking. The search UI's recent results cap would drop an old standing
            // rule before it could compete.
            for text in from.around.bank_entries(from.state, d.bot_id).into_iter().filter(|text| !is_precise_location_text(text)) {
                add(text);
            }
        }
        context.put("memory", memory);
        context.put("recall", d.recall.to_vec());
    }
    context
}
