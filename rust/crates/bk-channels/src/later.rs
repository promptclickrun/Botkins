//! What the computer with a channel doesn't ask for, when the bot is on another computer: what a turn says after its
//! channel message was answered (a helper's, teammate's or task's late result), and the first answer itself when that
//! computer stopped asking for it (it restarted, or couldn't reach the bot's computer). On one computer every finished
//! turn is answered where it is.
//!
//! The bot's computer keeps such a reply until the computer with the channel has taken it (`channel.later`), so it
//! survives a restart of either one and waits while the other is away. It names the channel message the reply goes on
//! with, never a destination: the computer with the channel keeps its own record of the messages it gave out and sends
//! to where that message came from, so a conversation that never wrote can't be written to.
//!
//! The first answer goes this way only when nobody has asked for it in a while, and the computer with the channel
//! keeps what it has of it, so none of it is sent twice. It takes none while it still asks.
//!
//! The bot's computer also saves which messages it takes in. After a restart it reads what became of each from its
//! chat, a result that came later too, so a turn that ended just before loses nothing. The answers to the messages of a
//! conversation arrive in the order of the messages, whether they are asked for or handed over.
//!
//! Nothing is asked of anybody while no reply waits. A version from before this neither says that it takes later
//! replies (`later` of `channel.submit`) or the first answer (`handOver`) nor sends any.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, now_ms};
use bk_core::{Workspace, queued};
use bk_state::{Chat, Message, Run, State};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{
    audit::Record,
    inbound::{Finished, MAX_SCAN, run_messages},
    manager::{Asker, ChannelManager, Remote, RemoteRow, Reply},
    remote::{RemotePeer, TURN_ID, active},
    remote_bridge::{OFFLINE_CODE, RemoteTurns},
    security::is_framed,
    types::interim_sends_live,
};

/// On the bot's computer, a key of the state: the replies that wait, oldest first.
const WAITING: &str = "channelLater";
const WAITING_KEEP_MS: i64 = 3 * 24 * 60 * 60_000;
const MOST_WAITING: usize = 100;
/// On the bot's computer, a key of the state: who asked for each message it took in, oldest first, so that a restart
/// here forgets none of them. As many and as long as the other computer takes replies ([`ASKED`]).
const OWED: &str = "channelOwed";

/// On the computer with the channel, a key of the state: the messages it gave to bots elsewhere, oldest first.
const ASKED: &str = "channelAsked";
const ASKED_KEEP_MS: i64 = 7 * 24 * 60 * 60_000;
const MOST_ASKED: usize = 500;

/// The longest reply that is handed over, and the most replies one message gets.
const LONGEST_REPLY: usize = 32_000;
const MOST_TAKEN: usize = 100;

/// On a run of the bot's computer: the places in the chat of the lines the other computer has or will get, and that
/// the turn's reply was seen to.
const HANDED_LINES: &str = "channelLines";
pub(crate) const ANSWERED: &str = "channelSent";

#[derive(Default)]
pub(crate) struct Later {
    /// Told when there is something to hand over, or a computer is worth trying again.
    wake: Notify,
    /// What didn't take a reply: how often it was tried, and when to try again. A computer that can't be reached is
    /// held under `(host, "")`, one conversation there that isn't ready under `(host, chat)`.
    waits: Mutex<HashMap<(String, String), (u32, Instant)>>,
}

/// One reply kept for the computer with the channel.
struct Kept {
    id: String,
    text: String,
    line: bool,
    /// It is of the first answer to the message, and of an interim line of it, which one.
    first: bool,
    number: Option<usize>,
    /// The turn that said it, for one that came later.
    run: Option<String>,
}

impl RemoteRow {
    /// Whether it has something of an answer that the asking computer may not have and that isn't kept for it yet.
    pub(crate) fn owes(&self) -> bool {
        self.asker.as_ref().is_some_and(|asker| {
            self.status != "cancelled" && (self.lines.len() > asker.lines || (self.status == "done" && !asker.reply && !self.reply.is_empty()))
        })
    }

    /// Takes what [`Self::owes`], to be kept: the lines in order, then the reply.
    fn take_owed(&mut self) -> Vec<Kept> {
        let Some(asker) = &mut self.asker else { return Vec::new() };
        let mut out: Vec<Kept> = self
            .lines
            .iter()
            .enumerate()
            .skip(asker.lines)
            .map(|(at, line)| {
                let id = reply_id(&self.id, &format!("first {at}"));
                Kept { id, text: line.clone(), line: true, first: true, number: Some(at), run: None }
            })
            .collect();
        asker.lines = self.lines.len();
        if self.status == "done" && !asker.reply && !self.reply.is_empty() {
            asker.reply = true;
            out.push(Kept { id: reply_id(&self.id, "first"), text: self.reply.clone(), line: false, first: true, number: None, run: None });
        }
        out
    }
}

/// Adds to the replies that wait for the computer `host`, for the message `turn`.
fn append(state: &mut State, host: &str, turn: &str, chat: &str, replies: Vec<Kept>) {
    let waiting = list_mut(state, WAITING);
    for reply in replies {
        if waiting.iter().any(|held| held.text("id") == Some(&reply.id)) {
            continue;
        }
        let mut row = json!({"id": reply.id, "host": host, "turn": turn, "chat": chat, "text": js::head(&reply.text, LONGEST_REPLY), "at": now_ms()});
        if reply.line {
            row.put("line", true);
        }
        if reply.first {
            row.put("first", true);
        }
        if let Some(number) = reply.number {
            row.put("number", number as i64);
        }
        if let Some(run) = reply.run {
            row.put("run", run);
        }
        waiting.push(row);
    }
    let over = waiting.len().saturating_sub(MOST_WAITING);
    waiting.drain(..over);
    order_first_answers(state);
}

/// Where a piece of an answer goes among those of its message: the lines by their number, the reply, what came later.
fn rank(held: &Value) -> (u8, u64) {
    match (held.yes("first"), held.yes("line")) {
        (true, true) => (0, held.at("number").as_u64().unwrap_or_default()),
        (true, false) => (1, 0),
        (false, _) => (2, 0),
    }
}

/// Puts the parts of first answers that wait in the order of their messages, per computer and conversation, in whatever
/// order their turns were heard of: each before anything of a later message, and before what came later of its own.
/// Nothing else moves, so later results keep the order they came in.
fn order_first_answers(state: &mut State) {
    let sorted = {
        // The records are kept in the order the messages were asked.
        let asked: HashMap<(&str, &str), usize> =
            list(state, OWED).iter().enumerate().filter_map(|(at, held)| Some(((held.text("host")?, held.text("turn")?), at))).collect();
        let waiting = list(state, WAITING);
        // Its message, and its place among that message's pieces. A message without a record is older than all that have one.
        let keys: Vec<_> =
            waiting.iter().map(|held| (held.text("host").zip(held.text("turn")).and_then(|message| asked.get(&message).copied()), rank(held))).collect();
        let mut order: Vec<usize> = Vec::with_capacity(waiting.len());
        for (at, held) in waiting.iter().enumerate() {
            let follows = |other: &usize| {
                waiting[*other].text("host") == held.text("host") && waiting[*other].text("chat") == held.text("chat") && keys[*other] > keys[at]
            };
            let before = if held.yes("first") { order.iter().position(follows) } else { None };
            order.insert(before.unwrap_or(order.len()), at);
        }
        (!order.is_sorted()).then(|| order.iter().map(|at| waiting[*at].clone()).collect::<Vec<_>>())
    };
    if let Some(sorted) = sorted {
        *list_mut(state, WAITING) = sorted;
    }
}

/// Notes on the record of a message what of its first answer goes out: the interim line `line`, or the reply. False
/// when it went out before or the message was given up, and nothing when there is no record.
fn mark_first(state: &mut State, turn: &str, line: Option<u64>) -> Option<bool> {
    let held = list_mut(state, ASKED).iter_mut().find(|held| held.text("turn") == Some(turn))?;
    if held.yes("dropped") {
        return Some(false);
    }
    Some(match line {
        Some(at) => {
            let fresh = held.whole("told").is_none_or(|told| at as i64 >= told);
            if fresh {
                held.put("told", at as i64 + 1);
            }
            fresh
        }
        None => {
            let fresh = !held.yes("answered");
            if fresh {
                held.put("answered", true);
            }
            fresh
        }
    })
}

fn list_mut<'a>(state: &'a mut State, key: &str) -> &'a mut Vec<Value> {
    let value = state.key_mut(key);
    if !value.is_array() {
        *value = Value::Array(Vec::new());
    }
    value.as_array_mut().expect("made a list just above")
}

fn list<'a>(state: &'a State, key: &str) -> &'a [Value] {
    state.key(key).as_array().map(Vec::as_slice).unwrap_or_default()
}

/// Removes what `gone` says, and changes nothing when that is nothing.
fn remove_where(state: &mut State, key: &str, gone: impl Fn(&Value) -> bool) {
    if list(state, key).iter().any(&gone) {
        list_mut(state, key).retain(|held| !gone(held));
    }
}

/// Marks the records of [`OWED`] that `theirs` picks.
fn mark_owed(state: &mut State, mark: &str, theirs: impl Fn(&Value) -> bool) {
    if list(state, OWED).iter().any(|held| theirs(held) && !held.yes(mark)) {
        for held in list_mut(state, OWED).iter_mut().filter(|held| theirs(held)) {
            held.put(mark, true);
            // The lines are kept only while the first answer may still go out.
            if mark != "accepted"
                && let Some(held) = held.as_object_mut()
            {
                held.shift_remove("lines");
            }
        }
    }
}

/// Whether the message of a record of [`OWED`] is in its chat, or waits for its turn there.
fn taken_in(state: &State, held: &Value) -> bool {
    let (chat, turn) = (held.text("chat").unwrap_or_default(), held.text("turn"));
    state.chat(chat).is_some_and(|chat| chat.messages.iter().rev().any(|message| message.client_message_id.as_deref() == turn))
        || queued(state, chat).iter().any(|item| item.text("clientMessageId") == turn)
}

/// Whether what the message of `key` has to say must wait for an earlier message of its conversation: an answer of one is
/// ready or on the list. Nothing of a later message holds it.
pub(crate) fn held_back(state: &State, remote: &Remote, key: &str) -> bool {
    let Some((at, _, row)) = remote.rows.get_full(key) else { return false };
    let says = row.status != "cancelled" && (!row.reply.is_empty() || !row.lines.is_empty());
    // Stopped since it was looked at, so that not even its lines go out.
    if says && active(row) && turn_of(state, &row.chat_id, &row.id).is_some_and(|run| run.status == "Stopped") {
        return true;
    }
    let Some(asker) = row.asker.as_ref().filter(|_| says) else { return false };
    let later = |held: &Value| remote.rows.values().skip(at + 1).any(|later| held.text("turn") == Some(&later.id));
    coming(state, remote, &row.chat_id, at, &asker.host)
        || list(state, WAITING)
            .iter()
            .filter(|held| held.text("host") == Some(&asker.host) && held.text("chat") == Some(&row.chat_id))
            .take_while(|held| held.text("turn") != Some(&row.id))
            .any(|held| !later(held))
}

/// How long after a turn ended its handler is waited for. Then the turn is taken in without it
/// ([`ChannelManager::take_unheard`]). It says when that is done, never when a later answer may go: that one waits until
/// the turn is taken in, however long ago it ended.
const HANDLER_MS: i64 = 60_000;

/// The run that answers the channel message `id` of a chat, when it has started.
fn turn_of<'a>(state: &'a State, chat: &str, id: &str) -> Option<&'a Run> {
    // One that waits for its turn is in no chat yet, and isn't looked for through all of it.
    if queued(state, chat).iter().any(|item| item.text("clientMessageId") == Some(id)) {
        return None;
    }
    let message = state.chat(chat)?.messages.iter().rev().take(MAX_SCAN).find(|held| held.client_message_id.as_deref() == Some(id))?;
    state.run(message.run_id.as_deref().or_else(|| message.extra.at("steeredRunId").as_str())?)
}

/// The turn of a row's message, when it is over and can be taken in but wasn't.
fn unheard<'a>(state: &'a State, row: &RemoteRow) -> Option<&'a Run> {
    let run = turn_of(state, &row.chat_id, &row.id).filter(|run| !run.is_working() && !run.extra.truthy(ANSWERED))?;
    // Only one that taking it in would give its answer, by what [`ChannelManager::finished_in`] reads: this holds
    // later answers however long, so a turn that can't be matched to the message must not count.
    let chat = state.chat(&row.chat_id).filter(|chat| json::truthy(chat.extra.at("channel").at("connectionId")))?;
    let matched = |(_, message): &(usize, &Message)| message.role == "user" && message.client_message_id.as_deref() == Some(&row.id);
    run_messages(chat, &run.id).iter().any(matched).then_some(run)
}

/// Whether the turn that said a reply on the list was stopped, as saved: a later result names its turn, a part of a
/// first answer its message.
fn was_stopped(state: &State, held: &Value) -> bool {
    let run = match held.text("run") {
        Some(run) => state.run(run),
        None => held.text("chat").zip(held.text("turn")).and_then(|(chat, id)| turn_of(state, chat, id)),
    };
    run.is_some_and(|run| run.status == "Stopped")
}

/// Whether one of the first `before` rows of the conversation `chat`, whose answers go to the computer `host`, has one
/// that isn't on the list yet: ready and kept on its row, or of a turn that is over and not taken in. The handlers of
/// finished turns run on their own, so that of a later turn can come first.
fn coming(state: &State, remote: &Remote, chat: &str, before: usize, host: &str) -> bool {
    remote
        .rows
        .values()
        .take(before)
        .filter(|row| row.chat_id == chat && row.asker.as_ref().is_some_and(|asker| asker.host == host))
        .any(|row| row.status == "done" && row.owes() || active(row) && unheard(state, row).is_some())
}

/// The ID of what a run says at one place. It is the same when it is worked out again after a restart, so the other
/// computer knows it has it.
fn reply_id(run: &str, part: &str) -> String {
    let hex: String = Sha256::digest(format!("{run}\0{part}").as_bytes()).iter().take(16).map(|byte| format!("{byte:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// The channel message that a turn of a chat goes on with, by the ID its computer gave it: the turn's own message, or
/// that of the turn that asked for what this one tells of. Nothing for what the person typed in Botkins, a routine or
/// any other turn, nor for a computer that takes no later replies.
fn goes_on_with(state: &State, chat: &Chat, run: &str) -> Option<String> {
    // The newest message of the chat's conversation, for one that was sent again and so has no ID.
    let latest = chat.extra.at("channel").text("later")?;
    let mut run = state.run(run)?;
    // A result's turn can start a helper, whose result starts another turn.
    for _ in 0..16 {
        // What was stopped sends nothing, nor does what it had started. What the person wrote to a helper themself is
        // new work of theirs.
        if run.status == "Stopped" || run.extra.truthy("childFollowUp") {
            return None;
        }
        let written = run_messages(chat, &run.id).into_iter().rev().find(|(_, message)| message.role == "user" && is_framed(message.words()));
        if let Some((_, message)) = written {
            return Some(message.client_message_id.as_deref().filter(|id| TURN_ID.is_match(id)).unwrap_or(latest).to_owned());
        }
        run = state.run(run.extra.text("childOf")?)?;
    }
    None
}

/// Notes that the reply of the turn `run`, which answered these messages too, went with a later one. They have their
/// own lines and no reply of their own, also after a restart.
pub(crate) fn note_joined(state: &mut State, keys: &[String], run: &str) {
    let theirs = |held: &Value| held.text("key").is_some_and(|key| keys.iter().any(|joined| joined == key));
    if keys.is_empty() || !list(state, OWED).iter().any(theirs) {
        return;
    }
    for held in list_mut(state, OWED).iter_mut().filter(|held| theirs(held)) {
        held.put("joined", run);
    }
}

/// Notes on a run which of its lines the other computer has or will get.
pub(crate) fn note_handed(state: &mut State, run: &str, places: &[usize]) {
    if places.is_empty() {
        return;
    }
    if let Some(run) = state.run_mut(run) {
        run.extra.list_mut(HANDED_LINES).extend(places.iter().map(|place| json!(place)));
    }
}

/// Saves the new lines of a message's first answer on its record. A turn can answer several messages, each with lines
/// of its own, and a restart gives each its own again, numbered as before.
pub(crate) fn note_lines(state: &mut State, key: &str, fresh: &[String]) {
    let theirs = |held: &Value| held.text("key") == Some(key) && !held.yes("answered");
    if fresh.is_empty() || !list(state, OWED).iter().any(theirs) {
        return;
    }
    for held in list_mut(state, OWED).iter_mut().filter(|held| theirs(held)) {
        let mut lines = held.list("lines").to_vec();
        lines.extend(fresh.iter().map(|line| json!(line)));
        held.put("lines", Value::Array(lines));
    }
}

/// The places [`note_handed`] noted.
pub(crate) fn handed_lines(extra: &bk_base::Map) -> Vec<usize> {
    extra.list(HANDED_LINES).iter().filter_map(Value::as_u64).map(|place| place as usize).collect()
}

impl ChannelManager {
    // ── the bot's computer ──────────────────────────────────────────────────────────────────────

    /// A turn of another computer's channel chat ended and no message waits for its answer. When it goes on with one
    /// that was answered already, the reply is kept for that computer.
    pub(crate) fn keep_late_reply(&self, ws: &Arc<Workspace>, chat_id: &str, run_id: &str, finished: &Finished) {
        let kept = self.keep_late_reply_in(&mut ws.write(), chat_id, run_id, finished);
        if kept {
            self.wake_later();
        }
    }

    /// The reply and the note that it was seen to are saved in one change.
    fn keep_late_reply_in(&self, state: &mut State, chat_id: &str, run_id: &str, finished: &Finished) -> bool {
        if finished.status == "Stopped" {
            self.forget_stopped(state, run_id);
        }
        // As a first reply from another computer: nothing of a turn that was stopped or failed.
        let over = !matches!(finished.status.as_str(), "Working" | "Stopped" | "Interrupted" | "Error") && finished.error.is_empty();
        // Looked at again: the turn can have been taken in after `finished` was read.
        let seen = state.run(run_id).is_some_and(|run| run.extra.truthy(ANSWERED));
        if !over || seen || finished.silent || finished.no_output {
            return false;
        }
        let Some((host, turn)) = self.late_destination(state, chat_id, run_id, finished) else { return false };
        let said: Vec<_> = finished.said.iter().filter(|said| !finished.handed.contains(&said.index)).cloned().collect();
        let interim_messages = finished.channel.yes("interimMessages");
        let text = self.scrub_text(&self.reply_text(chat_id, run_id, &said, interim_messages));
        if !text.is_empty() {
            let reply = Kept { id: reply_id(run_id, "reply"), text, line: false, first: false, number: None, run: Some(run_id.to_owned()) };
            self.keep_for(state, &host, &turn, chat_id, vec![reply]);
        }
        if let Some(run) = state.run_mut(run_id) {
            run.extra.put(ANSWERED, true);
        }
        true
    }

    /// The same for the interim lines of such a turn, as it writes them.
    pub(crate) fn keep_late_lines(&self, ws: &Arc<Workspace>, chat_id: &str, run_id: &str, finished: &Finished) {
        if !finished.channel.yes("interimMessages") {
            return;
        }
        {
            let mut state = ws.write();
            if state.run(run_id).is_some_and(|run| run.extra.truthy(ANSWERED)) {
                return;
            }
            let Some((host, turn)) = self.late_destination(&state, chat_id, run_id, finished) else { return };
            let fresh: Vec<_> =
                self.take_fresh_interims(chat_id, run_id, &finished.said).into_iter().filter(|said| !finished.handed.contains(&said.index)).collect();
            if fresh.is_empty() {
                return;
            }
            let lines: Vec<Kept> = fresh
                .iter()
                .map(|said| Kept {
                    id: reply_id(run_id, &said.index.to_string()),
                    text: self.scrub_text(js::trim(&said.text)),
                    line: true,
                    first: false,
                    number: None,
                    run: Some(run_id.to_owned()),
                })
                .collect();
            note_handed(&mut state, run_id, &fresh.iter().map(|said| said.index).collect::<Vec<_>>());
            self.keep_for(&mut state, &host, &turn, chat_id, lines);
        }
        self.wake_later();
    }

    /// The computer and the channel message of a late reply.
    fn late_destination(&self, state: &State, chat_id: &str, run_id: &str, finished: &Finished) -> Option<(String, String)> {
        let host = finished.channel.text("remoteHostId")?.to_owned();
        let turn = goes_on_with(state, state.chat(chat_id)?, run_id)?;
        let given_up = |held: &Value| held.yes("cancelled") && held.text("turn") == Some(&turn) && held.text("host") == Some(&host);
        if list(state, OWED).iter().any(given_up) {
            return None;
        }
        // Not the message's own turn when the other computer gave that message up, nor a second turn of a message that
        // reached here twice (a restart while it was being taken in).
        let unwanted = finished.users.iter().any(|(id, _)| *id == turn)
            && self.remote.lock().rows.values().any(|row| row.id == turn && (row.status == "cancelled" || (row.status == "done" && row.turn_id != run_id)));
        (!unwanted).then_some((host, turn))
    }

    /// Keeps replies until the computer `host` takes them. What is left of the message's first answer goes before
    /// them, asked for or not.
    fn keep_for(&self, state: &mut State, host: &str, turn: &str, chat: &str, replies: Vec<Kept>) {
        for row in self.remote.lock().rows.values_mut() {
            // What is left of an earlier answer of the chat goes too: left behind, it would arrive after these.
            let earlier = row.chat_id == chat && !active(row) && row.owes();
            if (earlier || row.id == turn) && row.asker.as_ref().is_some_and(|asker| asker.host == host) {
                let owed = row.take_owed();
                append(state, host, &row.id, &row.chat_id, owed);
            }
        }
        append(state, host, turn, chat, replies);
    }

    /// A stopped turn sends nothing more: what of it was still to be handed over goes.
    pub(crate) fn forget_stopped(&self, state: &mut State, run: &str) {
        let answered: Vec<(String, String)> = self
            .remote
            .lock()
            .rows
            .values()
            .filter(|row| row.status == "cancelled" && row.turn_id == run)
            .filter_map(|row| Some((row.asker.as_ref()?.host.clone(), row.id.clone())))
            .collect();
        remove_where(state, WAITING, |held| {
            held.text("run") == Some(run)
                || held.yes("first") && answered.iter().any(|(host, turn)| held.text("host") == Some(host) && held.text("turn") == Some(turn))
        });
    }

    pub(crate) fn wake_later(&self) {
        self.later.wake.notify_one();
    }

    /// Keeps the first answers that nobody has asked for in `quiet`. Gives how long until the next one is due.
    fn keep_unasked(&self, ws: &Workspace, quiet: Duration) -> Option<Duration> {
        let due = |row: &RemoteRow| row.owes() && row.asker.as_ref().is_some_and(|asker| asker.heard.elapsed() >= quiet);
        // The state is taken only when there is something to keep, and always before the rows.
        if self.remote.lock().rows.values().any(due) {
            let mut state = ws.write();
            let mut remote = self.remote.lock();
            // All that a chat has goes together, so that it arrives in the order of its messages.
            let chats: HashSet<String> = remote.rows.values().filter(|row| due(row)).map(|row| row.chat_id.clone()).collect();
            for row in remote.rows.values_mut().filter(|row| row.owes() && chats.contains(&row.chat_id)) {
                let Some(host) = row.asker.as_ref().map(|asker| asker.host.clone()) else { continue };
                let owed = row.take_owed();
                append(&mut state, &host, &row.id, &row.chat_id, owed);
            }
        }
        let remote = self.remote.lock();
        remote.rows.values().filter(|row| row.owes()).filter_map(|row| row.asker.as_ref()).map(|asker| quiet.saturating_sub(asker.heard.elapsed())).min()
    }

    /// Chats that are deleted take their waiting replies with them.
    pub(crate) fn forget_late_replies(&self, state: &mut State, chats: &[String]) {
        let theirs = |held: &Value| chats.iter().any(|chat| held.text("chat") == Some(chat));
        remove_where(state, WAITING, theirs);
        remove_where(state, OWED, theirs);
        for row in self.remote.lock().rows.values_mut().filter(|row| chats.contains(&row.chat_id)) {
            row.asker = None;
        }
    }

    /// Saves who asked for the turn `key`, in a change before the one that takes its message in: a restart then knows of
    /// every message that was taken in.
    pub(crate) fn keep_owed(&self, ws: &Workspace, key: &str, host: &str) {
        let mut state = ws.write();
        let remote = self.remote.lock();
        let Some(row) = remote.rows.get(key) else { return };
        let now = now_ms();
        let mut record = json!({
            "key": key, "turn": row.id, "fingerprint": row.fingerprint, "chat": row.chat_id, "host": host,
            "interim": row.interim_messages, "at": now,
        });
        // A computer that takes no first answer this way: only what comes later is looked for after a restart.
        if row.asker.is_none() {
            record.put("answered", true);
        }
        // Given up while it was on its way in.
        if row.status == "cancelled" {
            record.put("cancelled", true);
        }
        let saved = list_mut(&mut state, OWED);
        saved.retain(|held| held.whole("at").is_some_and(|at| now - at < ASKED_KEEP_MS));
        saved.push(record);
        let over = saved.len().saturating_sub(MOST_ASKED);
        saved.drain(..over);
    }

    /// The message of `key` is taken in: from now on a restart keeps it, even when it is taken back.
    pub(crate) fn owed_accepted(&self, ws: &Workspace, key: &str) {
        mark_owed(&mut ws.write(), "accepted", |held| held.text("key") == Some(key));
    }

    /// The message of `key` was refused.
    pub(crate) fn forget_owed(&self, ws: &Workspace, key: &str) {
        remove_where(&mut ws.write(), OWED, |held| held.text("key") == Some(key));
    }

    /// The other computer gave this message up: nothing of it goes, and no result that comes for it later.
    pub(crate) fn drop_turn(&self, ws: &Workspace, host: &str, turn: &str, key: &str) {
        let mut state = ws.write();
        mark_owed(&mut state, "cancelled", |held| held.text("key") == Some(key));
        remove_where(&mut state, WAITING, |held| held.text("host") == Some(host) && held.text("turn") == Some(turn));
        self.wake_later();
    }

    /// The computer that asked says that it has the answer: none of it waits any more. Results that come later still go.
    pub(crate) fn answer_arrived(&self, ws: &Workspace, host: &str, turn: &str, chat: &str) {
        let theirs = |held: &Value| held.text("host") == Some(host) && held.text("turn") == Some(turn);
        let mut state = ws.write();
        mark_owed(&mut state, "answered", theirs);
        remove_where(&mut state, WAITING, |held| held.yes("first") && theirs(held));
        // What stood behind it is tried now.
        self.later.waits.lock().remove(&(host.to_owned(), chat.to_owned()));
        self.wake_later();
    }

    /// The reply of a first answer was handed over, or refused for good. It goes after its lines, so all of it is.
    fn answer_taken(&self, ws: &Workspace, host: &str, turn: &str) {
        let mut state = ws.write();
        mark_owed(&mut state, "answered", |held| held.text("host") == Some(host) && held.text("turn") == Some(turn));
        for row in self.remote.lock().rows.values_mut().filter(|row| row.id == turn && row.asker.as_ref().is_some_and(|asker| asker.host == host)) {
            row.asker = None;
        }
    }

    /// Takes up the messages of [`OWED`] as the last run of this computer left them. One whose first answer isn't taken is
    /// back for the computer that asks after it or sends it again: an answer that is ready waits to be handed over at
    /// once, in the order asked and before anything newer, another goes when its turn ends. Nobody has asked this run
    /// yet, so what such a turn says is handed over unless somebody does.
    pub(crate) fn restore_owed(&self, state: &mut State) {
        let now = now_ms();
        let quiet = self.ports.remote.as_ref().map_or(Duration::ZERO, |remote| remote.quiet_after());
        let unheard = tokio::time::Instant::now().checked_sub(quiet).unwrap_or_else(tokio::time::Instant::now);
        // Forgotten: one that is too old, and one saved and then not taken in because the computer stopped between the
        // two, which starts when it is sent again.
        let gone: HashSet<String> = list(state, OWED)
            .iter()
            .filter(|held| held.whole("at").is_none_or(|at| now - at >= ASKED_KEEP_MS) || !held.yes("accepted") && !taken_in(state, held))
            .filter_map(|held| held.text("key").map(str::to_owned))
            .collect();
        remove_where(state, OWED, |held| held.text("key").is_none_or(|key| gone.contains(key)));
        let saved = list(state, OWED).to_vec();
        // A first answer is kept as long as a reply that waits.
        let owed: Vec<&Value> = saved.iter().filter(|held| !held.yes("answered") && held.whole("at").is_some_and(|at| now - at < WAITING_KEEP_MS)).collect();
        let text = |held: &Value, key: &str| held.text(key).unwrap_or_default().to_owned();
        {
            let mut remote = self.remote.lock();
            for held in &owed {
                let (key, chat) = (text(held, "key"), text(held, "chat"));
                let cancelled = held.yes("cancelled");
                // Its turn is over, and the reply went with a later message.
                let joined = held.text("joined");
                let status = if cancelled {
                    "cancelled"
                } else if joined.is_some() {
                    "done"
                } else {
                    "working"
                };
                let row = RemoteRow {
                    id: text(held, "turn"),
                    fingerprint: held.text("fingerprint").map(str::to_owned),
                    chat_id: chat.clone(),
                    status: status.into(),
                    silent: joined.is_some(),
                    turn_id: joined.unwrap_or_default().to_owned(),
                    lines: held.list("lines").iter().filter_map(Value::as_str).map(str::to_owned).collect(),
                    interim_messages: held.yes("interim"),
                    updated_at: now,
                    asker: (!cancelled).then(|| Asker { host: text(held, "host"), heard: unheard, lines: 0, reply: false }),
                    ..RemoteRow::default()
                };
                if status == "working" {
                    remote.queue.entry(chat).or_default().push(key.clone());
                }
                remote.rows.insert(key, row);
            }
        }
        // All are back before any is looked at: one turn can answer several.
        for held in &owed {
            self.catch_up_remote_turn(state, &text(held, "key"));
        }
        {
            let mut remote = self.remote.lock();
            for held in &owed {
                let Some(row) = remote.rows.get_mut(&text(held, "key")).filter(|row| !active(row) && row.owes()) else { continue };
                let replies = row.take_owed();
                append(state, &text(held, "host"), &row.id, &row.chat_id, replies);
            }
        }
        self.take_up_results(state, &saved);
        order_first_answers(state);
    }

    /// A result that came later is saved before its turn is heard of as over, and this computer may stop between the two.
    /// Only the result turns of these messages that nothing saw to are read, and no other chat.
    fn take_up_results(&self, state: &mut State, saved: &[Value]) {
        // What was stopped before anybody heard of it sends nothing either.
        let stopped: HashSet<String> = list(state, WAITING)
            .iter()
            .filter_map(|held| held.text("run"))
            .filter(|run| state.run(run).is_some_and(|run| run.status == "Stopped"))
            .map(str::to_owned)
            .collect();
        remove_where(state, WAITING, |held| held.text("run").is_some_and(|run| stopped.contains(run)));
        let chats: HashSet<&str> = saved.iter().filter_map(|held| held.text("chat")).collect();
        let mut over: Vec<(i64, String, String)> = state
            .runs()
            .iter()
            // Only one that ended well: a stopped, failed or cut off turn says nothing.
            .filter(|run| run.status == "Completed" && run.extra.has("childOf") && !run.extra.truthy(ANSWERED))
            .filter(|run| chats.contains(run.chat_id.as_str()))
            .map(|run| (run.finished.unwrap_or(run.time), run.chat_id.clone(), run.id.clone()))
            .collect();
        over.sort();
        for (_, chat, run) in over {
            let known = state
                .chat(&chat)
                .and_then(|held| goes_on_with(state, held, &run))
                .is_some_and(|turn| saved.iter().any(|held| held.text("chat") == Some(&chat) && held.text("turn") == Some(&turn)));
            let Some(finished) = self.finished_in(state, &chat, &run).filter(|_| known) else { continue };
            // A turn with a message of the channel in it answers that message, which is seen to above.
            if !finished.users.iter().any(|(_, text)| is_framed(text)) {
                self.keep_late_reply_in(state, &chat, &run, &finished);
            }
        }
    }

    /// A computer just asked something: it is there, so what waits for it goes now.
    pub(crate) fn heard_from(&self, host: &str) {
        if self.later.waits.lock().remove(&(host.to_owned(), String::new())).is_some() {
            self.later.wake.notify_one();
        }
    }

    /// Hands the waiting replies over, for as long as the workspace is open. With none waiting it only waits for one.
    pub(crate) async fn hand_over(self: Arc<Self>, ws: Weak<Workspace>, closing: CancellationToken) {
        let Some(remote) = self.ports.remote.clone() else { return };
        loop {
            let Some(open) = ws.upgrade() else { return };
            let unasked = self.keep_unasked(&open, remote.quiet_after());
            // A reply that is on its way when the host stops stays on the list.
            let next = tokio::select! {
                () = closing.cancelled() => return,
                next = self.hand_over_due(&open, &*remote) => next,
            };
            let next = [unasked, next].into_iter().flatten().min();
            drop(open);
            let pause = async {
                match next {
                    Some(next) => tokio::time::sleep(next).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                () = closing.cancelled() => return,
                () = self.later.wake.notified() => {}
                () = pause => {}
            }
        }
    }

    /// What has to be done before an answer of the conversation `chat` goes out, whether or not the handlers have run.
    /// Of its first `upto` rows, a turn that was stopped is taken in at once, so that it says nothing more, and one that
    /// ended [`HANDLER_MS`] ago as its handler would have. What a stopped turn has on the list goes. True when that
    /// changed something.
    fn take_unheard(&self, ws: &Workspace, chat: &str, upto: usize) -> bool {
        let stopped = |state: &State, held: &Value| held.text("chat") == Some(chat) && was_stopped(state, held);
        let (missed, listed) = {
            let state = ws.read();
            let remote = self.remote.lock();
            let due = |run: &Run| run.status == "Stopped" || now_ms() - run.finished.unwrap_or(run.time) >= HANDLER_MS;
            let missed: Vec<String> = remote
                .rows
                .iter()
                .take(upto)
                .filter(|(_, row)| row.chat_id == chat && active(row) && unheard(&state, row).is_some_and(due))
                .map(|(key, _)| key.clone())
                .collect();
            (missed, list(&state, WAITING).iter().any(|held| stopped(&state, held)))
        };
        if missed.is_empty() && !listed {
            return false;
        }
        let changed = {
            let mut state = ws.write();
            for key in &missed {
                self.catch_up_remote_turn(&mut state, key);
            }
            let gone: HashSet<String> =
                list(&state, WAITING).iter().filter(|held| stopped(&state, held)).filter_map(|held| held.text("id").map(str::to_owned)).collect();
            remove_where(&mut state, WAITING, |held| held.text("id").is_some_and(|id| gone.contains(id)));
            let remote = self.remote.lock();
            listed || missed.iter().any(|key| !remote.rows.get(key).is_some_and(active))
        };
        if changed {
            self.wake_later();
        }
        changed
    }

    /// [`Self::take_unheard`] up to the row `key`, before its answer is told.
    pub(crate) fn take_unheard_for(&self, ws: &Workspace, key: &str) {
        let own = self.remote.lock().rows.get_full(key).map(|(at, _, row)| (at, row.chat_id.clone()));
        if let Some((at, chat)) = own {
            self.take_unheard(ws, &chat, at + 1);
        }
    }

    /// The reply of the conversation `chat` that can go to the computer `host` now: the one that is first on the list at
    /// this moment. `None` when nothing waits any more, `Some(None)` while something that goes before is still to come.
    fn ready_to_send(&self, ws: &Workspace, host: &str, chat: &str) -> Option<Option<Value>> {
        let first = |state: &State| list(state, WAITING).iter().find(|held| held.text("host") == Some(host) && held.text("chat") == Some(chat)).cloned();
        // Where the row of the reply's message is.
        let own = |head: &Value| self.remote.lock().rows.values().position(|row| head.text("turn") == Some(&row.id) && row.chat_id == chat);
        let head = first(&ws.read())?;
        if self.take_unheard(ws, chat, own(&head).map_or(0, |at| at + 1)) {
            return Some(None);
        }
        // Read and looked at in one, so that nothing gets onto the list or is stopped in between.
        let state = ws.read();
        let head = first(&state)?;
        // Those of earlier messages go before it, and before what came later the first answer of its own message too.
        let before = own(&head).map_or(0, |at| at + usize::from(!head.yes("first")));
        let held = was_stopped(&state, &head) || coming(&state, &self.remote.lock(), chat, before, host);
        Some((!held).then_some(head))
    }

    /// Tries the oldest waiting reply of each chat that is due, so those of a chat arrive in order and one that isn't
    /// taken yet holds back no other chat's. Gives how long until the next one is due, or nothing when none waits.
    async fn hand_over_due(&self, ws: &Arc<Workspace>, remote: &dyn RemoteTurns) -> Option<Duration> {
        let now = now_ms();
        let old = |held: &Value| held.whole("at").is_none_or(|at| now - at >= WAITING_KEEP_MS);
        if list(&ws.read(), WAITING).iter().any(old) {
            remove_where(&mut ws.write(), WAITING, old);
        }
        // The conversations with something waiting. What is first of one is read when its turn comes: the list changes
        // while the reply of another is on its way.
        let mut chats: Vec<(String, String)> = Vec::new();
        for held in list(&ws.read(), WAITING) {
            let text = |key: &str| held.text(key).unwrap_or_default().to_owned();
            let chat = (text("host"), text("chat"));
            if !chats.contains(&chat) {
                chats.push(chat);
            }
        }
        if chats.is_empty() {
            self.later.waits.lock().clear();
        }
        let mut next: Option<Duration> = None;
        for (host, chat) in chats {
            let away = (host.clone(), String::new());
            let busy = (host.clone(), chat.clone());
            let left = {
                let waits = self.later.waits.lock();
                let now = Instant::now();
                [&away, &busy].iter().filter_map(|key| waits.get(*key)?.1.checked_duration_since(now)).filter(|left| !left.is_zero()).max()
            };
            let pause = match left {
                Some(left) => left,
                None => {
                    let Some(ready) = self.ready_to_send(ws, &host, &chat) else { continue };
                    let Some(head) = ready else {
                        // Tried again when that answer is on the list, which wakes this.
                        let pause = remote.later_pause(1);
                        next = Some(next.map_or(pause, |next| next.min(pause)));
                        continue;
                    };
                    let mut payload = json!({"id": head.at("id"), "turn": head.at("turn"), "text": head.at("text")});
                    for part in ["line", "first", "number"] {
                        if let Some(value) = head.get(part) {
                            payload.put(part, value.clone());
                        }
                    }
                    let answer = remote.later(&host, payload).await;
                    let taken = matches!(answer.as_ref().ok().and_then(|answer| answer.text("status")), Some("done" | "refused"));
                    if taken {
                        remove_where(&mut ws.write(), WAITING, |held| held.text("id") == head.text("id"));
                        if head.yes("first") && !head.yes("line") {
                            self.answer_taken(ws, &host, head.text("turn").unwrap_or_default());
                        }
                    }
                    let unreachable = answer.as_ref().is_err_and(|error| error.code() == Some(OFFLINE_CODE));
                    let mut waits = self.later.waits.lock();
                    if !unreachable {
                        waits.remove(&away);
                    }
                    if taken {
                        waits.remove(&busy);
                        Duration::ZERO
                    } else {
                        let key = if unreachable { away } else { busy };
                        let tries = waits.get(&key).map_or(0, |(tries, _)| *tries).saturating_add(1);
                        let pause = remote.later_pause(tries);
                        waits.insert(key, (tries, Instant::now() + pause));
                        pause
                    }
                }
            };
            next = Some(next.map_or(pause, |next| next.min(pause)));
        }
        next
    }

    // ── the computer with the channel ───────────────────────────────────────────────────────────

    /// Keeps where a message that goes to a bot on another computer came from.
    pub(crate) fn note_asked(&self, ws: &Workspace, conn: &Value, event: &crate::types::Inbound, turn: &str) {
        let now = now_ms();
        let mut row = json!({
            "turn": turn,
            "host": conn.at("botHostId"),
            "bot": conn.at("botId"),
            "connection": conn.at("id"),
            "conversation": event.conversation_id,
            "sender": event.sender.id,
            "at": now,
        });
        if let Some(thread) = &event.thread_id {
            row.put("thread", thread.clone());
        }
        let mut state = ws.write();
        let asked = list_mut(&mut state, ASKED);
        asked.retain(|held| held.whole("at").is_some_and(|at| now - at < ASKED_KEEP_MS));
        asked.push(row);
        let over = asked.len().saturating_sub(MOST_ASKED);
        asked.drain(..over);
    }

    /// Notes that what `line` says of a message's first answer (an interim line, else the reply) is sent now, and
    /// saves it first, so that the same handed over later isn't sent again. False when it went out already.
    pub(crate) async fn claim_first(&self, ws: &Arc<Workspace>, turn: &str, line: Option<u64>) -> bool {
        let fresh = mark_first(&mut ws.write(), turn, line).unwrap_or(true);
        if let Err(error) = ws.store().flush().await {
            tracing::warn!("a channel reply could not be noted: {}", error.message());
        }
        fresh
    }

    /// A message this computer gave up (the connection was paused, removed or started again) gets no reply later.
    pub(crate) fn give_up_asked(&self, turn: &str) {
        let Ok(ws) = self.workspace() else { return };
        let mut state = ws.write();
        if let Some(held) = list_mut(&mut state, ASKED).iter_mut().find(|held| held.text("turn") == Some(turn)) {
            held.put("dropped", true);
        }
    }

    /// A removed connection takes its record with it.
    pub(crate) fn forget_asked(&self, state: &mut State, connection: &str) {
        remove_where(state, ASKED, |held| held.text("connection") == Some(connection));
    }

    /// `channel.later`: a reply that a bot elsewhere had after its first one, or its first one (`first`) when this
    /// computer stopped asking. It goes to where the message it goes on with came from, once, while that connection is
    /// on and still that bot's. The answer's status is "done", "refused" (it will never be sent) or "working" (ask
    /// again).
    pub(crate) async fn take_later(&self, ws: &Arc<Workspace>, peer: &RemotePeer, id: &str, payload: &Value) -> Result<Value> {
        let turn = payload.text("turn").unwrap_or_default().to_owned();
        let text = payload.text("text").unwrap_or_default().to_owned();
        if turn.is_empty() || text.is_empty() || js::len(&text) > LONGEST_REPLY {
            return Err(Error::new("Invalid remote channel message payload."));
        }
        let status = |status: &str| Ok(json!({"status": status}));
        let asked = list(&ws.read(), ASKED).iter().find(|held| held.text("turn") == Some(&turn) && held.text("host") == Some(&peer.server_id)).cloned();
        let Some(asked) = asked else { return status("refused") };
        if asked.yes("dropped") {
            return status("refused");
        }
        let first = payload.yes("first");
        let line = payload.yes("line");
        let number = payload.at("number").as_u64().filter(|_| first && line);
        if !first {
            if asked.list("taken").iter().any(|held| held.as_str() == Some(id)) {
                return status("done");
            }
            if asked.list("taken").len() >= MOST_TAKEN {
                return status("refused");
            }
        }
        // Never beside the asking, nor before the first reply to that message.
        if self.remote.lock().sending.contains(&turn) {
            return status("working");
        }
        if first && number.map_or_else(|| asked.yes("answered"), |at| asked.whole("told").is_some_and(|told| (at as i64) < told)) {
            return status("done");
        }
        let connection = asked.text("connection").unwrap_or_default().to_owned();
        let to = Reply {
            conversation_id: asked.text("conversation").unwrap_or_default().to_owned(),
            thread_id: asked.text("thread").map(str::to_owned),
            sender_id: asked.text("sender").unwrap_or_default().to_owned(),
        };
        let Some(conn) = self.by_id(&ws.read(), &connection) else { return status("refused") };
        let why = if !conn.yes("enabled") || conn.yes("paused") {
            Some("inactive")
        } else if conn.at("botHostId") != asked.at("host") || conn.at("botId") != asked.at("bot") {
            Some("bot_changed")
        } else {
            None
        };
        if let Some(why) = why {
            self.audit.record(Record {
                connection_id: &connection,
                kind: conn.text("kind").unwrap_or_default(),
                sender_id: &to.sender_id,
                conversation_id: &to.conversation_id,
                thread_id: to.thread_id.as_deref().unwrap_or_default(),
                decision: "denied",
                reason: why,
                turn_id: &turn,
                ..Record::default()
            });
            return status("refused");
        }
        let wanted = !line || interim_sends_live(&conn);
        // A connection that is on but not up yet (this computer just started) takes it a moment later.
        if wanted && self.live(&connection).is_none() {
            return status("working");
        }
        // Marked and saved before it goes out, so a restart in the middle never sends it twice.
        let marked = if first {
            mark_first(&mut ws.write(), &turn, number).unwrap_or(false)
        } else {
            let mut state = ws.write();
            let held = list_mut(&mut state, ASKED).iter_mut().find(|held| held.text("turn") == Some(&turn));
            held.is_some_and(|held| {
                let fresh = !held.list("taken").iter().any(|taken| taken.as_str() == Some(id));
                if fresh {
                    let mut taken = held.list("taken").to_vec();
                    taken.push(json!(id));
                    held.put("taken", Value::Array(taken));
                }
                fresh
            })
        };
        if !marked {
            return status("done");
        }
        ws.store().flush().await?;
        if wanted && let Some(manager) = self.me() {
            // Of its own, so that it goes on when the other computer stops waiting for the answer.
            let sending = tokio::spawn(async move {
                let key = format!("remote:{connection}:{}:{}", to.conversation_id, to.thread_id.as_deref().unwrap_or_default());
                let decision = if line { "interim_sent" } else { "reply_sent" };
                manager.chain_send(&key, manager.send_remote_text(&conn, &to, &text, decision, &turn)).await;
            });
            let _ = sending.await;
        }
        status("done")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Turns are looked for and what may go is looked at one after the other. Were the hold a matter of time too, an
    // answer could go between the two: too new to be taken in at the first look, too old to hold at the second.
    #[test]
    fn a_turn_that_is_over_holds_later_answers_until_it_is_taken_in_however_long_ago_it_ended() {
        let mut state = State::default();
        let mut chat = Chat { id: "chat".into(), ..Chat::default() };
        chat.extra.put("channel", json!({"connectionId": "conn"}));
        chat.messages.push(Message { role: "user".into(), run_id: Some("run".into()), client_message_id: Some("one".into()), ..Message::default() });
        state.add_chat(chat);
        state.add_run(Run { id: "run".into(), chat_id: "chat".into(), status: "Completed".into(), ..Run::default() });
        let mut remote = Remote::default();
        let asker = Some(Asker { host: "mac".into(), heard: tokio::time::Instant::now(), lines: 0, reply: false });
        remote.rows.insert("one".into(), RemoteRow { id: "one".into(), chat_id: "chat".into(), status: "working".into(), asker, ..RemoteRow::default() });
        for ended in [now_ms(), now_ms() - HANDLER_MS + 1, now_ms() - HANDLER_MS, 0] {
            state.run_mut("run").expect("the run").finished = Some(ended);
            assert!(coming(&state, &remote, "chat", 1, "mac"), "{ended}");
        }
        // One that taking it in couldn't match to the message holds nothing: it would hold it for good.
        let mut unmatched = state.clone();
        let typed = Message { role: "user".into(), run_id: Some("run".into()), ..Message::default() };
        unmatched.chat_mut("chat").expect("the chat").messages.push(typed);
        assert!(!coming(&unmatched, &remote, "chat", 1, "mac"));
        state.run_mut("run").expect("the run").extra.put(ANSWERED, true);
        assert!(!coming(&state, &remote, "chat", 1, "mac"));
    }
}
