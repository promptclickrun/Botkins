//! The other end of a remote channel turn: this computer runs the agent for an iMessage
//! conversation that another of the owner's computers is connected to.
//!
//! Follows desktop/desktop/channels/index.mjs (`receiveRemoteTurn`, `findOrCreateRemoteChat`,
//! `pruneRemoteTurns`, `remoteTurnSnapshot`). The host's peer transport calls
//! [`ChannelManager::receive_remote_turn`] for `channel.bots`, `channel.submit`, `channel.status`
//! and `channel.cancel`, after it checked that the other computer has the same owner. So does the
//! computer the agent runs on, for `channel.later` (`later.rs`).

use std::sync::{Arc, LazyLock};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::{Workspace, queued};
use bk_state::{Chat, State};
use regex::Regex;
use sha2::{Digest, Sha256};
use tokio::time::Instant;

use crate::{
    later,
    manager::{Asker, ChannelManager, Remote, RemoteRow},
    security::{frame_channel_message, frame_owner_message},
    types::{clean_string, normalize_inbound_event},
};

const RETENTION_MS: i64 = 30 * 60_000;
const MAX_TURNS: usize = 500;
const LONGEST_TEXT: usize = 32_000;

pub(crate) static TURN_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").expect("a fixed pattern"));

/// The computer that asks, as the peer transport verified it.
#[derive(Clone, Debug, Default)]
pub struct RemotePeer {
    pub profile_id: String,
    pub server_id: String,
    pub server_key: String,
    pub target_id: String,
    pub target_key: String,
    /// The asking computer's name.
    pub name: String,
    /// This computer's name, as the other one calls it.
    pub target_name: String,
}

/// SHA-256 of the JSON of a list of values, in hex.
fn digest(values: &Value) -> String {
    Sha256::digest(js::stringify(values).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn snapshot(row: &RemoteRow) -> Value {
    let mut out = Map::new();
    out.put("status", row.status.clone());
    if !row.reply.is_empty() {
        out.put("reply", row.reply.clone());
    }
    // Nothing more of a stopped turn goes out.
    if !row.lines.is_empty() && row.status != "cancelled" {
        out.put("lines", json!(row.lines));
    }
    if row.silent {
        out.put("silent", true);
    }
    if !row.error.is_empty() {
        out.put("error", row.error.clone());
    }
    if !row.turn_id.is_empty() {
        out.put("turnId", row.turn_id.clone());
    }
    if row.asker.is_some() {
        out.put("handOver", true);
    }
    Value::Object(out)
}

/// What the computer that asks is told of a message. While an earlier one of its conversation still has its answer to
/// deliver, this one is still working.
fn told(state: &State, remote: &Remote, key: &str) -> Value {
    if later::held_back(state, remote, key) {
        return json!({"status": "working", "handOver": true});
    }
    snapshot(&remote.rows[key])
}

pub(crate) fn active(row: &RemoteRow) -> bool {
    matches!(row.status.as_str(), "pending" | "working")
}

/// How a turn that waits ended without anybody saying so: its chat was deleted, its message was taken back while it
/// waited, or the message couldn't be sent. Gives the row's status and error, or nothing while it can still be answered.
pub(crate) fn lost(state: &State, chat: &str, turn: &str) -> Option<(&'static str, String)> {
    let Some(chat) = state.chat(chat) else { return Some(("cancelled", String::new())) };
    if let Some(message) = chat.messages.iter().rev().find(|message| message.client_message_id.as_deref() == Some(turn)) {
        let run = state.run(message.run_id.as_deref()?)?;
        return (!run.is_working() && run.ending.as_deref() == Some("failed")).then(|| ("failed", run.detail.clone().unwrap_or_default()));
    }
    // While the chat works, the message may be on its way into the turn.
    let waits = queued(state, &chat.id).iter().any(|item| item.text("clientMessageId") == Some(turn))
        || state.runs().iter().any(|run| run.chat_id == chat.id && run.is_working());
    (!waits).then(|| ("cancelled", String::new()))
}

struct Asked {
    connection_id: String,
    kind: String,
    label: String,
    bot_id: String,
    conversation_id: String,
    thread_id: String,
    sender_display: String,
    tool_profile: &'static str,
    notify_phone: bool,
    interim_messages: bool,
    /// The computer with the channel found the message to be from the person's own account.
    owner: bool,
    /// The message's ID, when the computer with the channel takes replies that come after the first.
    later: Option<String>,
}

impl ChannelManager {
    /// Forgets the answers that were taken or given up half an hour ago, and the oldest ones past 500.
    fn prune_remote_turns(&self) {
        let cutoff = now_ms() - RETENTION_MS;
        let mut remote = self.remote.lock();
        // One whose answer isn't taken stays, so that its message sent again doesn't start a second turn.
        remote.rows.retain(|_, row| active(row) || row.asker.is_some() || row.updated_at >= cutoff);
        while remote.rows.len() > MAX_TURNS {
            let Some((key, row)) = remote.rows.get_index(0) else { break };
            if active(row) || row.owes() {
                break;
            }
            let key = key.clone();
            remote.rows.shift_remove(&key);
        }
    }

    /// The chat on this computer for a conversation of another computer's iMessage channel.
    fn find_or_create_remote_chat(&self, ws: &Arc<Workspace>, peer: &RemotePeer, asked: &Asked) -> String {
        let mut state = ws.write();
        let existing = state
            .chats()
            .iter()
            .find(|chat| {
                let channel = chat.extra.at("channel");
                channel.text("remoteHostId") == Some(peer.server_id.as_str())
                    && channel.text("connectionId") == Some(asked.connection_id.as_str())
                    && channel.text("conversationId") == Some(asked.conversation_id.as_str())
                    && crate::types::text_or_empty(channel.at("threadId")) == asked.thread_id
            })
            .map(|chat| chat.id.clone());
        if let Some(id) = existing {
            if let Some(chat) = state.chat_mut(&id) {
                if !asked.bot_id.is_empty() && chat.bot_id != asked.bot_id {
                    chat.bot_id = asked.bot_id.clone();
                    chat.extra.put("restartSession", true);
                }
                let channel = chat.extra.object_mut("channel");
                channel.put("label", asked.label.clone());
                channel.put("toolProfile", asked.tool_profile);
                channel.put("notifyPhone", asked.notify_phone);
                channel.put("interimMessages", asked.interim_messages);
                if asked.owner {
                    channel.put("ownerSeen", true);
                }
                match &asked.later {
                    Some(turn) => {
                        channel.put("later", turn.clone());
                    }
                    None => {
                        channel.shift_remove("later");
                    }
                }
                let name = if !peer.name.is_empty() { peer.name.clone() } else { crate::types::text_or_empty(channel.at("remoteHostName")) };
                channel.put("remoteHostName", name);
            }
            return id;
        }
        let shown = if asked.sender_display.is_empty() { &asked.conversation_id } else { &asked.sender_display };
        let title = js::head(&format!("{}: {shown}", asked.label), 80).to_owned();
        let now = now_ms();
        let mut chat = Chat {
            id: bk_base::uuid(),
            bot_id: asked.bot_id.clone(),
            title: Some(title),
            time: now,
            created_at: Some(now),
            established: Some(false),
            ..Chat::default()
        };
        let mut channel = Map::new();
        channel.put("connectionId", asked.connection_id.clone());
        channel.put("remoteHostId", peer.server_id.clone());
        if !peer.name.is_empty() {
            channel.put("remoteHostName", peer.name.clone());
        }
        channel.put("kind", asked.kind.clone());
        channel.put("label", asked.label.clone());
        channel.put("conversationId", asked.conversation_id.clone());
        if !asked.thread_id.is_empty() {
            channel.put("threadId", asked.thread_id.clone());
        }
        channel.put("toolProfile", asked.tool_profile);
        channel.put("notifyPhone", asked.notify_phone);
        channel.put("interimMessages", asked.interim_messages);
        if asked.owner {
            channel.put("ownerSeen", true);
        }
        if let Some(turn) = &asked.later {
            channel.put("later", turn.clone());
        }
        chat.extra.put("channel", Value::Object(channel));
        let id = chat.id.clone();
        state.add_chat(chat);
        id
    }

    /// One request of another computer: `channel.bots`, `channel.submit`, `channel.status`, `channel.cancel` or
    /// `channel.later`.
    pub async fn receive_remote_turn(&self, ws: &Arc<Workspace>, peer: &RemotePeer, operation: &str, payload: &Value) -> Result<Value> {
        if ws.is_closing() {
            return Err(Error::new("The destination computer is closing."));
        }
        let identity = [&peer.profile_id, &peer.server_id, &peer.server_key, &peer.target_id, &peer.target_key];
        if identity.iter().any(|part| part.is_empty()) {
            return Err(Error::new("Missing host identity."));
        }

        if operation == "channel.bots" {
            let bots: Vec<Value> = ws
                .read()
                .bots()
                .iter()
                .filter(|bot| bot.hidden != Some(true) && bot.created_by.as_deref().is_none_or(str::is_empty))
                .map(|bot| {
                    let mut row = Map::new();
                    row.put("id", bot.id.clone());
                    row.put("name", bot.name.clone());
                    if let Some(role) = bot.role.as_deref().map(js::trim).filter(|role| !role.is_empty()) {
                        row.put("role", role);
                    }
                    Value::Object(row)
                })
                .collect();
            return Ok(json!({"hostName": peer.target_name, "bots": bots}));
        }
        if !["channel.submit", "channel.status", "channel.cancel", "channel.later"].contains(&operation) {
            return Err(Error::new(format!("Unsupported channel peer operation \"{operation}\".")));
        }
        let turn_id = payload.text("id").filter(|id| TURN_ID.is_match(id)).map(str::to_owned);
        let Some(turn_id) = turn_id else { return Err(Error::new("Invalid remote channel turn ID.")) };

        if operation == "channel.later" {
            return self.take_later(ws, peer, &turn_id, payload).await;
        }
        self.heard_from(&peer.server_id);

        self.prune_remote_turns();
        let host_hash = digest(&json!(identity));
        let key = format!("{host_hash}:{turn_id}");

        if operation == "channel.cancel" {
            let mut stop_chat = None;
            let status = {
                let mut remote = self.remote.lock();
                match remote.rows.get_mut(&key) {
                    None => {
                        let row = RemoteRow { id: turn_id.clone(), status: "cancelled".into(), updated_at: now_ms(), ..RemoteRow::default() };
                        remote.rows.insert(key.clone(), row);
                        "cancelled".to_owned()
                    }
                    Some(row) if active(row) => {
                        row.status = "cancelled".into();
                        row.updated_at = now_ms();
                        row.asker = None;
                        let chat = row.chat_id.clone();
                        if let Some(queue) = remote.queue.get_mut(&chat) {
                            let at = queue.iter().position(|held| *held == key);
                            if let Some(at) = at {
                                queue.remove(at);
                            }
                            if queue.is_empty() {
                                remote.queue.remove(&chat);
                            }
                            if at == Some(0) {
                                stop_chat = Some(chat);
                            }
                        }
                        "cancelled".to_owned()
                    }
                    Some(row) => {
                        // A ready answer can still be waiting for its first delivery.
                        // A poll or a repeated submit must see the same cancellation
                        // now as it will after restore_owed reads the saved marker.
                        if row.status == "done" && row.asker.is_some() {
                            row.status = "cancelled".into();
                            row.updated_at = now_ms();
                            row.reply.clear();
                            row.lines.clear();
                        }
                        row.asker = None;
                        row.status.clone()
                    }
                }
            };
            // Given up over there, over or not: nothing of it is kept for later.
            self.drop_turn(ws, &peer.server_id, &turn_id, &key);
            if let Some(chat) = stop_chat {
                let _ = ws.engine().stop(ws, &chat, Map::new()).await;
            }
            return Ok(json!({"status": status}));
        }

        if operation == "channel.status" {
            self.end_lost_turn(ws, &key);
            self.take_unheard_for(ws, &key);
            let (answer, arrived) = {
                let state = ws.read();
                let mut remote = self.remote.lock();
                let Some(row) = remote.rows.get_mut(&key) else { return Err(Error::new("Unknown remote channel turn.")) };
                if let Some(asker) = &mut row.asker {
                    asker.heard = Instant::now();
                }
                let arrived = (payload.yes("got") && !active(row)).then(|| row.chat_id.clone());
                if arrived.is_some() {
                    row.asker = None;
                }
                (told(&state, &remote, &key), arrived)
            };
            if let Some(chat) = arrived {
                self.answer_arrived(ws, &peer.server_id, &turn_id, &chat);
            }
            return Ok(answer);
        }

        // channel.submit
        {
            let remote = self.remote.lock();
            if let Some(row) = remote.rows.get(&key)
                && row.status == "cancelled"
                && row.fingerprint.is_none()
            {
                return Ok(snapshot(row));
            }
        }
        let kind = crate::types::clean_text(&crate::types::text_or_empty(payload.at("kind")), 32).to_lowercase();
        if kind != "imessage" {
            return Err(Error::new("Remote channel turns are only supported for iMessage."));
        }
        let clean = |value: &Value, max: usize| clean_string(&if value.is_null() { Value::String(String::new()) } else { value.clone() }, max);
        let connection_id = clean(payload.at("connectionId"), 120);
        let label = Some(clean(payload.at("label"), 80)).filter(|label| !label.is_empty()).unwrap_or_else(|| "iMessage".to_owned());
        let bot_ref = clean(payload.at("botId"), 120);
        let conversation_id = clean(payload.at("conversationId"), 240);
        let thread_id = clean(payload.at("threadId"), 240);
        let sender = payload.at("sender");
        let sender_id = clean(sender.at("id"), 240);
        let shown = if sender.has("display") && !sender.at("display").is_null() { sender.at("display").clone() } else { Value::String(sender_id.clone()) };
        let sender_display = clean(&shown, 160);
        let text = payload.text("text").unwrap_or_default().to_owned();
        if connection_id.is_empty() || bot_ref.is_empty() || conversation_id.is_empty() || sender_id.is_empty() || js::len(&text) > LONGEST_TEXT {
            return Err(Error::new("Invalid remote channel message payload."));
        }

        let fingerprint = digest(&json!([connection_id, bot_ref, conversation_id, thread_id, sender_id, text]));
        // For one sent again: what has to be done before its answer is told.
        self.take_unheard_for(ws, &key);
        {
            let state = ws.read();
            let mut remote = self.remote.lock();
            if let Some(row) = remote.rows.get_mut(&key) {
                if row.fingerprint.as_deref() != Some(fingerprint.as_str()) {
                    return Err(Error::new("This remote channel turn ID already identifies a different message."));
                }
                if let Some(asker) = &mut row.asker {
                    asker.heard = Instant::now();
                }
                return Ok(told(&state, &remote, &key));
            }
        }

        let bot = ws
            .read()
            .bots()
            .iter()
            .find(|bot| {
                bot.hidden != Some(true)
                    && bot.created_by.as_deref().is_none_or(str::is_empty)
                    && (bot.id == bot_ref || bot.name.to_lowercase() == bot_ref.to_lowercase())
            })
            .map(|bot| bot.id.clone());
        let Some(bot) = bot else { return Err(Error::new(format!("Agent \"{bot_ref}\" is unavailable on this computer."))) };

        let tool_profile = if payload.text("toolProfile") == Some("standard") { "standard" } else { "restricted" };
        let notify_phone = payload.at("notifyPhone") == &Value::Bool(true);
        // An older computer says nothing about it, which means off.
        let interim_messages = payload.yes("interimMessages");
        // Likewise: nothing said means the message isn't the person's.
        let owner = payload.yes("owner");
        let asked = Asked {
            connection_id: connection_id.clone(),
            kind: kind.clone(),
            label: label.clone(),
            bot_id: bot,
            conversation_id: conversation_id.clone(),
            thread_id: thread_id.clone(),
            sender_display: sender_display.clone(),
            tool_profile,
            notify_phone,
            interim_messages,
            owner,
            later: payload.yes("later").then(|| turn_id.clone()),
        };
        let chat = self.find_or_create_remote_chat(ws, peer, &asked);
        let asker =
            (asked.later.is_some() && payload.yes("handOver")).then(|| Asker { host: peer.server_id.clone(), heard: Instant::now(), lines: 0, reply: false });

        let synthetic = json!({"id": connection_id, "kind": kind, "label": label, "policy": {"toolProfile": tool_profile}});
        let mut raw = Map::new();
        raw.put("channel", kind.clone());
        raw.put("conversationId", conversation_id.clone());
        if !thread_id.is_empty() {
            raw.put("threadId", thread_id.clone());
        }
        raw.put("sender", json!({"id": sender_id, "display": sender_display}));
        raw.put("text", self.scrub_text(&text));
        raw.put("isDirect", json::truthy(payload.at("isDirect")));
        raw.put("mentionsBot", json::truthy(payload.at("mentionsBot")));
        let safe = normalize_inbound_event(&Value::Object(raw), &[]);
        let framed = if owner { frame_owner_message(&safe.to_json(), &synthetic) } else { frame_channel_message(&safe.to_json(), &synthetic) };

        let row = RemoteRow {
            id: turn_id.clone(),
            fingerprint: Some(fingerprint),
            framed_text: framed.clone(),
            chat_id: chat.clone(),
            status: "working".into(),
            interim_messages,
            updated_at: now_ms(),
            asker,
            ..RemoteRow::default()
        };
        let first = {
            let mut remote = self.remote.lock();
            remote.rows.insert(key.clone(), row);
            remote.queue.entry(chat.clone()).or_default().push(key.clone());
            snapshot(&remote.rows[&key])
        };

        let mut options = Map::new();
        options.put("title", js::head(&format!("{label}: {sender_display}"), 100));
        options.put("clientMessageId", turn_id);
        if asked.later.is_some() {
            self.keep_owed(ws, &key, &peer.server_id);
        }
        let engine = ws.engine();
        let sent = if owner { engine.submit_from_owner(ws, &chat, &framed, options) } else { engine.submit(ws, &chat, &framed, options) };
        match sent {
            Ok(sent) => {
                self.owed_accepted(ws, &key);
                if let Some(manager) = self.me() {
                    tokio::spawn(async move {
                        if let Err(error) = sent.finished().await {
                            manager.fail_remote_row(&key, &chat, error.message());
                        }
                    });
                }
            }
            Err(error) => {
                self.forget_owed(ws, &key);
                self.fail_remote_row(&key, &chat, error.message());
            }
        }
        Ok(first)
    }

    fn end_lost_turn(&self, ws: &Arc<Workspace>, key: &str) {
        let waiting = self.remote.lock().rows.get(key).filter(|row| active(row)).map(|row| (row.chat_id.clone(), row.id.clone()));
        let Some((chat, turn)) = waiting else { return };
        let ended = lost(&ws.read(), &chat, &turn);
        match ended {
            Some(("failed", why)) => self.fail_remote_row(key, &chat, &why),
            Some((status, _)) => self.end_remote_row(key, &chat, status, ""),
            None => {}
        }
    }

    /// A remote turn that could not start or ended in an error.
    fn fail_remote_row(&self, key: &str, chat: &str, message: &str) {
        let error = self.scrub_text(if message.is_empty() { "Remote agent turn failed." } else { message });
        self.end_remote_row(key, chat, "failed", &error);
    }

    pub(crate) fn end_remote_row(&self, key: &str, chat: &str, status: &str, error: &str) {
        let mut remote = self.remote.lock();
        let Some(row) = remote.rows.get_mut(key).filter(|row| active(row)) else { return };
        row.status = status.to_owned();
        row.error = error.to_owned();
        row.updated_at = now_ms();
        if let Some(queue) = remote.queue.get_mut(chat) {
            queue.retain(|held| held != key);
            if queue.is_empty() {
                remote.queue.remove(chat);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_ids_are_uuids() {
        assert!(TURN_ID.is_match("0123ABCD-0123-4567-89ab-0123456789ab"));
        assert!(!TURN_ID.is_match("not-a-uuid"));
    }
}
