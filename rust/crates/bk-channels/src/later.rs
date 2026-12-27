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
//! The bot's computer also saves which messages it was asked about, until their answers are taken. After a restart it
//! reads what became of each from the chat, so a turn that ended just before loses nothing.
//!
//! Nothing is asked of anybody while no reply waits. A version from before this neither says that it takes later
//! replies (`later` of `channel.submit`) or the first answer (`handOver`) nor sends any.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, now_ms};
use bk_core::Workspace;
use bk_state::{Chat, State};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{
    audit::Record,
    inbound::{Finished, run_messages},
    manager::{Asker, ChannelManager, RemoteRow, Reply},
    remote::{RemotePeer, TURN_ID, active},
    remote_bridge::{OFFLINE_CODE, RemoteTurns},
    security::is_framed,
    types::interim_sends_live,
};

/// On the bot's computer, a key of the state: the replies that wait, oldest first.
const WAITING: &str = "channelLater";
const WAITING_KEEP_MS: i64 = 3 * 24 * 60 * 60_000;
const MOST_WAITING: usize = 100;
/// On the bot's computer, a key of the state: who asked for each turn whose first answer the other computer hasn't
/// taken, oldest first. Kept as long as a reply waits, so that a restart here forgets none of them.
const OWED: &str = "channelOwed";
const MOST_OWED: usize = 500;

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
            .map(|(at, line)| Kept { id: reply_id(&self.id, &format!("first {at}")), text: line.clone(), line: true, first: true, number: Some(at) })
            .collect();
        asker.lines = self.lines.len();
        if self.status == "done" && !asker.reply && !self.reply.is_empty() {
            asker.reply = true;
            out.push(Kept { id: reply_id(&self.id, "first"), text: self.reply.clone(), line: false, first: true, number: None });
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
        waiting.push(row);
    }
    let over = waiting.len().saturating_sub(MOST_WAITING);
    waiting.drain(..over);
}

/// Notes on the record of a message what of its first answer goes out: the interim line `line`, or the reply. False
/// when it went out before, and nothing when there is no record.
fn mark_first(state: &mut State, turn: &str, line: Option<u64>) -> Option<bool> {
    let held = list_mut(state, ASKED).iter_mut().find(|held| held.text("turn") == Some(turn))?;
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
        // What the person wrote to a helper themself is new work of theirs.
        if run.extra.truthy("childFollowUp") {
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

/// Notes on a run which of its lines the other computer has or will get.
pub(crate) fn note_handed(ws: &Workspace, run: &str, places: &[usize]) {
    if places.is_empty() {
        return;
    }
    if let Some(run) = ws.write().run_mut(run) {
        run.extra.list_mut(HANDED_LINES).extend(places.iter().map(|place| json!(place)));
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
        // As a first reply from another computer: nothing of a turn that was stopped or failed.
        let over = !matches!(finished.status.as_str(), "Working" | "Stopped" | "Interrupted" | "Error") && finished.error.is_empty();
        if !over || finished.answered || finished.silent || finished.no_output {
            return;
        }
        let Some((host, turn)) = self.late_destination(ws, chat_id, run_id, finished) else { return };
        let said: Vec<_> = finished.said.iter().filter(|said| !finished.handed.contains(&said.index)).cloned().collect();
        let interim_messages = finished.channel.yes("interimMessages");
        let text = self.scrub_text(&self.reply_text(chat_id, run_id, &said, interim_messages));
        if !text.is_empty() {
            let reply = Kept { id: reply_id(run_id, "reply"), text, line: false, first: false, number: None };
            self.keep_for(ws, &host, &turn, chat_id, vec![reply]);
        }
        if let Some(run) = ws.write().run_mut(run_id) {
            run.extra.put(ANSWERED, true);
        }
    }

    /// The same for the interim lines of such a turn, as it writes them.
    pub(crate) fn keep_late_lines(&self, ws: &Arc<Workspace>, chat_id: &str, run_id: &str, finished: &Finished) {
        if finished.answered || !finished.channel.yes("interimMessages") {
            return;
        }
        let Some((host, turn)) = self.late_destination(ws, chat_id, run_id, finished) else { return };
        let fresh: Vec<_> =
            self.take_fresh_interims(chat_id, run_id, &finished.said).into_iter().filter(|said| !finished.handed.contains(&said.index)).collect();
        let lines: Vec<Kept> = fresh
            .iter()
            .map(|said| Kept {
                id: reply_id(run_id, &said.index.to_string()),
                text: self.scrub_text(js::trim(&said.text)),
                line: true,
                first: false,
                number: None,
            })
            .collect();
        if !lines.is_empty() {
            note_handed(ws, run_id, &fresh.iter().map(|said| said.index).collect::<Vec<_>>());
            self.keep_for(ws, &host, &turn, chat_id, lines);
        }
    }

    /// The computer and the channel message of a late reply.
    fn late_destination(&self, ws: &Workspace, chat_id: &str, run_id: &str, finished: &Finished) -> Option<(String, String)> {
        let host = finished.channel.text("remoteHostId")?.to_owned();
        let turn = {
            let state = ws.read();
            goes_on_with(&state, state.chat(chat_id)?, run_id)?
        };
        // Not the message's own turn when the other computer gave that message up, nor a second turn of a message that
        // reached here twice (a restart while it was being taken in).
        let unwanted = finished.users.iter().any(|(id, _)| *id == turn)
            && self.remote.lock().rows.values().any(|row| row.id == turn && (row.status == "cancelled" || (row.status == "done" && row.turn_id != run_id)));
        (!unwanted).then_some((host, turn))
    }

    /// Keeps replies until the computer `host` takes them. What is left of the message's first answer goes before
    /// them, asked for or not.
    fn keep_for(&self, ws: &Workspace, host: &str, turn: &str, chat: &str, replies: Vec<Kept>) {
        {
            let mut state = ws.write();
            for row in self.remote.lock().rows.values_mut() {
                // What is left of an earlier answer of the chat goes too: left behind, it would arrive after these.
                let earlier = row.chat_id == chat && !active(row) && row.owes();
                if (earlier || row.id == turn) && row.asker.as_ref().is_some_and(|asker| asker.host == host) {
                    let owed = row.take_owed();
                    append(&mut state, host, &row.id, &row.chat_id, owed);
                }
            }
            append(&mut state, host, turn, chat, replies);
        }
        self.wake_later();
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

    /// Saves who asked for the turn `key`, now that its message is taken in.
    pub(crate) fn keep_owed(&self, ws: &Workspace, key: &str) {
        let mut state = ws.write();
        let remote = self.remote.lock();
        let Some(row) = remote.rows.get(key) else { return };
        let Some(asker) = &row.asker else { return };
        let now = now_ms();
        let saved = list_mut(&mut state, OWED);
        saved.retain(|held| held.whole("at").is_some_and(|at| now - at < WAITING_KEEP_MS));
        saved.push(json!({
            "key": key, "turn": row.id, "fingerprint": row.fingerprint, "chat": row.chat_id, "host": asker.host,
            "interim": row.interim_messages, "at": now,
        }));
        let over = saved.len().saturating_sub(MOST_OWED);
        saved.drain(..over);
    }

    /// The other computer has the answer of the turn `key`, or gave the turn up: nothing of it is kept for later.
    pub(crate) fn forget_owed(&self, ws: &Workspace, key: &str) {
        remove_where(&mut ws.write(), OWED, |held| held.text("key") == Some(key));
    }

    /// The reply of a first answer was handed over, or refused for good. It goes after its lines, so all of it is.
    fn answer_taken(&self, ws: &Workspace, host: &str, turn: &str) {
        let mut state = ws.write();
        remove_where(&mut state, OWED, |held| held.text("host") == Some(host) && held.text("turn") == Some(turn));
        for row in self.remote.lock().rows.values_mut().filter(|row| row.id == turn && row.asker.as_ref().is_some_and(|asker| asker.host == host)) {
            row.asker = None;
        }
    }

    /// Takes up the turns of [`OWED`] as the last run of this computer left them. Each is back for the computer that asks
    /// after it or sends its message again. One that is over waits to be handed over at once, in the order they were
    /// asked and before anything newer; another is answered when its turn ends. Nobody has asked this run yet, so what
    /// such a turn says is handed over unless somebody does.
    pub(crate) fn restore_owed(&self, state: &mut State) {
        let now = now_ms();
        let quiet = self.ports.remote.as_ref().map_or(Duration::ZERO, |remote| remote.quiet_after());
        let unheard = tokio::time::Instant::now().checked_sub(quiet).unwrap_or_else(tokio::time::Instant::now);
        remove_where(state, OWED, |held| held.whole("at").is_none_or(|at| now - at >= WAITING_KEEP_MS));
        let saved = list(state, OWED).to_vec();
        let text = |held: &Value, key: &str| held.text(key).unwrap_or_default().to_owned();
        {
            let mut remote = self.remote.lock();
            for held in &saved {
                let (key, chat) = (text(held, "key"), text(held, "chat"));
                let row = RemoteRow {
                    id: text(held, "turn"),
                    fingerprint: held.text("fingerprint").map(str::to_owned),
                    chat_id: chat.clone(),
                    status: "working".into(),
                    interim_messages: held.yes("interim"),
                    updated_at: now,
                    asker: Some(Asker { host: text(held, "host"), heard: unheard, lines: 0, reply: false }),
                    ..RemoteRow::default()
                };
                remote.queue.entry(chat).or_default().push(key.clone());
                remote.rows.insert(key, row);
            }
        }
        // All are back before any is looked at: one turn can answer several.
        for held in &saved {
            self.catch_up_remote_turn(state, &text(held, "key"));
        }
        let mut remote = self.remote.lock();
        for held in &saved {
            let Some(row) = remote.rows.get_mut(&text(held, "key")).filter(|row| !active(row) && row.owes()) else { continue };
            let owed = row.take_owed();
            append(state, &text(held, "host"), &row.id, &row.chat_id, owed);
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

    /// Tries the oldest waiting reply of each chat that is due, so those of a chat arrive in order and one that isn't
    /// taken yet holds back no other chat's. Gives how long until the next one is due, or nothing when none waits.
    async fn hand_over_due(&self, ws: &Arc<Workspace>, remote: &dyn RemoteTurns) -> Option<Duration> {
        let now = now_ms();
        let old = |held: &Value| held.whole("at").is_none_or(|at| now - at >= WAITING_KEEP_MS);
        if list(&ws.read(), WAITING).iter().any(old) {
            remove_where(&mut ws.write(), WAITING, old);
        }
        let mut heads: Vec<Value> = Vec::new();
        for held in list(&ws.read(), WAITING) {
            if !heads.iter().any(|head| head.text("host") == held.text("host") && head.text("chat") == held.text("chat")) {
                heads.push(held.clone());
            }
        }
        if heads.is_empty() {
            self.later.waits.lock().clear();
        }
        let mut next: Option<Duration> = None;
        for head in heads {
            let host = head.text("host").unwrap_or_default().to_owned();
            let away = (host.clone(), String::new());
            let busy = (host.clone(), head.text("chat").unwrap_or_default().to_owned());
            let left = {
                let waits = self.later.waits.lock();
                let now = Instant::now();
                [&away, &busy].iter().filter_map(|key| waits.get(*key)?.1.checked_duration_since(now)).filter(|left| !left.is_zero()).max()
            };
            let pause = match left {
                Some(left) => left,
                None => {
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
