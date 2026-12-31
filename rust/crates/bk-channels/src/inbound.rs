//! What arrives from a channel and what goes back: the checks on every message (who may write, how
//! much, how often), the chat each conversation gets, typing signals, and the reply of a turn.
//!
//! Follows desktop/desktop/channels/index.mjs (`handleInbound`, `findOrCreateChat`, `startTyping`,
//! `chainSend`, `handleInterim`, `handleTurnFinished`, `sendReply`, `dispatchRemoteTurn`).
//!
//! A stranger's message never reaches a model before the pairing the policy asks for: the checks
//! come first, and the only thing the pairing branch does is to tell the sender the code to give.

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::number, now_ms};
use bk_core::{Turn, Workspace};
use bk_state::{Chat, Message, Run, State};
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

use crate::{
    adapter::{Event, Outgoing, Place, send_parts},
    audit::Record,
    later,
    manager::{ChannelManager, Remote, Reply, Typing, today_key},
    owner::owner_account,
    remote::lost,
    security::{frame_channel_message, frame_owner_message, is_framed, save_channel_attachment},
    types::{MAX_PENDING_PAIRINGS, PAIRING_TTL_MS, interim_sends_live, normalize_inbound_event, policy_of},
};

const RATE_WINDOW_MS: i64 = 60_000;
const TYPING_INTERVAL: Duration = Duration::from_secs(4);
const PAIRING_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
/// The most messages of a chat looked at to find what one turn wrote.
pub(crate) const MAX_SCAN: usize = 5000;

/// What the manager decided about one message.
#[derive(Debug, Default)]
pub struct Outcome {
    pub decision: String,
    pub reason: Option<String>,
    /// The pairing code that was given to the sender.
    pub code: Option<String>,
    pub chat_id: Option<String>,
    pub remote_host_id: Option<String>,
    /// For a message given to an agent on another computer: ends when its reply went out.
    pub pending: Option<JoinHandle<()>>,
}

impl Outcome {
    fn of(decision: &str) -> Self {
        Self { decision: decision.to_owned(), ..Self::default() }
    }

    fn because(decision: &str, reason: &str) -> Self {
        Self { decision: decision.to_owned(), reason: Some(reason.to_owned()), ..Self::default() }
    }
}

fn pairing_code() -> String {
    bk_base::random_bytes::<6>().iter().map(|byte| char::from(PAIRING_ALPHABET[usize::from(*byte) % PAIRING_ALPHABET.len()])).collect()
}

/// One assistant message of a run, with its place in the chat.
#[derive(Clone)]
pub(crate) struct Said {
    pub(crate) index: usize,
    pub(crate) text: String,
    interim: bool,
}

/// What a finished turn left in its chat, copied out so the state isn't held while it is used.
#[derive(Default)]
pub(crate) struct Finished {
    pub(crate) channel: Value,
    pub(crate) status: String,
    pub(crate) error: String,
    detail: String,
    pub(crate) silent: bool,
    pub(crate) no_output: bool,
    pub(crate) said: Vec<Said>,
    /// The user messages of the run: their `clientMessageId` and their text.
    pub(crate) users: Vec<(String, String)>,
    run_known: bool,
    /// A turn Botkins started itself to tell the bot something, which has no message in the chat.
    told: bool,
    /// Of a chat that runs here for another computer: the lines of the run it has or will get ([`later::note_handed`]).
    pub(crate) handed: Vec<usize>,
}

/// The waiting turns of other computers that a run answers, oldest first, by their key in `rows`.
fn matching_rows(remote: &Remote, chat_id: &str, finished: &Finished) -> Vec<String> {
    let Some(queue) = remote.queue.get(chat_id).filter(|queue| !queue.is_empty()) else { return Vec::new() };
    let tagged: Vec<&str> = finished.users.iter().map(|(id, _)| id.as_str()).filter(|id| !id.is_empty()).collect();
    if !tagged.is_empty() {
        return queue.iter().filter(|key| remote.rows.get(*key).is_some_and(|row| tagged.contains(&row.id.as_str()))).cloned().collect();
    }
    if finished.users.is_empty() {
        // A turn that only tells of a late result isn't the answer to a message that waits behind it.
        return if finished.told { Vec::new() } else { vec![queue[0].clone()] };
    }
    let framed_of = |key: &String| remote.rows.get(key).map(|row| row.framed_text.as_str()).unwrap_or_default();
    if let Some(first) = queue.iter().find(|key| finished.users.iter().any(|(_, text)| text == framed_of(key))) {
        vec![first.clone()]
    } else if finished.users.iter().any(|(_, text)| is_framed(text)) {
        vec![queue[0].clone()]
    } else {
        Vec::new()
    }
}

/// Leaves only the turns that still wait for an answer.
fn still_active(remote: &Remote, keys: Vec<String>) -> Vec<String> {
    keys.into_iter().filter(|key| remote.rows.get(key).is_some_and(|row| matches!(row.status.as_str(), "pending" | "working"))).collect()
}

/// The messages of one run, oldest first, as far back as its first user message.
pub(crate) fn run_messages<'a>(chat: &'a Chat, run: &str) -> Vec<(usize, &'a Message)> {
    let mut found = Vec::new();
    let mut at = chat.messages.len();
    let floor = at.saturating_sub(MAX_SCAN);
    while at > floor {
        at -= 1;
        let Some(message) = chat.messages.get(at) else { continue };
        let own = message.run_id.as_deref() == Some(run);
        let steered = message.extra.at("steeredRunId").as_str() == Some(run);
        if own || steered {
            found.push((at, message));
            if own && !steered && message.role == "user" {
                break;
            }
        }
    }
    found.reverse();
    found
}

impl ChannelManager {
    fn record(&self, conn: &Value, event: &crate::types::Inbound, decision: &str, reason: &str) {
        self.audit.record(Record {
            connection_id: conn.text("id").unwrap_or_default(),
            kind: conn.text("kind").unwrap_or_default(),
            sender_id: &event.sender.id,
            conversation_id: &event.conversation_id,
            thread_id: event.thread_id.as_deref().unwrap_or_default(),
            decision,
            reason,
            ..Record::default()
        });
    }

    /// Checks the sliding one-minute limits of the sender and of the connection.
    fn check_rate_limit(&self, conn: &Value, sender: &str) -> std::result::Result<(), &'static str> {
        let now = now_ms();
        let cutoff = now - RATE_WINDOW_MS;
        let limits = policy_of(conn.at("policy")).at("limits").clone();
        let id = js::string(conn.at("id"));
        let mut rates = self.rates.lock();
        let key = format!("{id}:{sender}");
        let mut mine: Vec<i64> = rates.sender.get(&key).map(|list| list.iter().copied().filter(|at| *at > cutoff).collect()).unwrap_or_default();
        if mine.len() as f64 >= js::to_number(limits.at("senderPerMinute")) {
            rates.sender.insert(key, mine);
            return Err("sender_rate_limit");
        }
        let mut all: Vec<i64> = rates.connection.get(&id).map(|list| list.iter().copied().filter(|at| *at > cutoff).collect()).unwrap_or_default();
        if all.len() as f64 >= js::to_number(limits.at("connectionPerMinute")) {
            rates.connection.insert(id, all);
            return Err("connection_rate_limit");
        }
        mine.push(now);
        all.push(now);
        rates.sender.insert(key, mine);
        rates.connection.insert(id, all);
        Ok(())
    }

    /// Checks the cap of turns for today. The owner is told once a day when it is hit.
    fn check_daily_cap(&self, ws: &Arc<Workspace>, conn: &Value) -> bool {
        let (now, id) = (now_ms(), js::string(conn.at("id")));
        let today = today_key(now);
        let cap = js::to_number(policy_of(conn.at("policy")).at("limits").at("dailyTurnCap"));
        let verdict = self.change(ws, &id, |conn| {
            let usage = conn.at("dailyUsage");
            if !usage.is_object() || usage.text("date") != Some(today.as_str()) {
                conn.put("dailyUsage", json!({"date": today, "turns": 0, "capNotified": false}));
            }
            let usage = conn.at("dailyUsage");
            if js::to_number(usage.at("turns")) >= cap {
                let first = !usage.yes("capNotified");
                if first {
                    conn.object_mut("dailyUsage").put("capNotified", true);
                }
                return (false, first);
            }
            (true, false)
        });
        let (ok, first) = verdict.unwrap_or((true, false));
        if first {
            self.notify_daily_cap_hit(ws, conn, cap);
        }
        ok
    }

    fn notify_daily_cap_hit(&self, ws: &Arc<Workspace>, conn: &Value, cap: f64) {
        let (label, kind) = (js::string(conn.at("label")), js::string(conn.at("kind")));
        let cap = js::number(cap);
        let hit = crate::manager::CapHit {
            title: format!("Channel \"{label}\" hit its daily turn cap ({cap})"),
            body: format!(
                "Inbound messages on {kind} (\"{label}\") are paused for the rest of today after reaching {cap} turns. Raise the daily cap or review activity in Settings › Channels."
            ),
            connection_id: js::string(conn.at("id")),
            kind,
            bot_id: if json::truthy(conn.at("botId")) {
                js::string(conn.at("botId"))
            } else {
                ws.read().bots().first().map(|bot| bot.id.clone()).unwrap_or_default()
            },
        };
        if let Some(alerts) = &self.ports.alerts {
            alerts.daily_cap_hit(ws, &hit);
        }
    }

    /// Whether a message is the person's own, by the accounts they entered. Matched and kept in one
    /// change, so the ID that a username first matched is the only one from then on.
    fn owner_writes(&self, ws: &Arc<Workspace>, connection_id: &str, event: &crate::types::Inbound) -> bool {
        self.change(ws, connection_id, |conn| {
            let kind = conn.text("kind").unwrap_or_default().to_owned();
            let Some(found) = owner_account(&kind, conn.at("policy").list("ownerAccounts"), event) else { return false };
            if let Some(pin) = found.pin
                && let Some(list) = conn.get_mut("policy").and_then(|policy| policy.get_mut("ownerAccounts")).and_then(Value::as_array_mut)
                && let Some(entry) = list.iter_mut().find(|entry| entry.text("account") == Some(found.account.as_str()))
            {
                entry.put("id", pin);
            }
            true
        })
        .unwrap_or(false)
    }

    /// Keeps the conversation an allowlisted sender writes from, so a notification to them knows where to go.
    fn remember_dm_conversation(&self, ws: &Arc<Workspace>, conn_id: &str, sender: &str, conversation: &str) {
        if conversation.is_empty() {
            return;
        }
        self.change(ws, conn_id, |conn| {
            let Some(list) = conn.get_mut("policy").and_then(|policy| policy.get_mut("allowlist")).and_then(Value::as_array_mut) else { return };
            if let Some(entry) = list.iter_mut().find(|entry| entry.text("senderId") == Some(sender))
                && entry.text("conversationId") != Some(conversation)
            {
                entry.put("conversationId", conversation);
            }
        });
    }

    /// The chat of this conversation (and thread) on this connection: the one there is, or a new one.
    fn find_or_create_chat(&self, ws: &Arc<Workspace>, conn: &Value, event: &crate::types::Inbound) -> Result<String> {
        let thread = event.thread_id.clone().unwrap_or_default();
        let conn_id = js::string(conn.at("id"));
        let bound = js::string(conn.at("botId"));
        let mut state = ws.write();
        let existing = state
            .chats()
            .iter()
            .find(|chat| {
                let channel = chat.extra.at("channel");
                channel.text("connectionId") == Some(conn_id.as_str())
                    && channel.text("conversationId") == Some(event.conversation_id.as_str())
                    && crate::types::text_or_empty(channel.at("threadId")) == thread
            })
            .map(|chat| (chat.id.clone(), chat.bot_id.clone()));
        if let Some((id, bot)) = existing {
            // The bound bot follows the owner's choice.
            if !bound.is_empty()
                && bot != bound
                && let Some(chat) = state.chat_mut(&id)
            {
                chat.bot_id = bound;
                chat.extra.put("restartSession", true);
            }
            return Ok(id);
        }
        let bot = if bound.is_empty() { state.bots().first().map(|bot| bot.id.clone()).unwrap_or_default() } else { bound };
        if bot.is_empty() {
            return Err(Error::new(format!("Channel \"{}\" has no bot bound.", js::string(conn.at("label")))));
        }
        if state.bot(&bot).is_none() {
            return Err(Error::new("Unknown bot"));
        }
        let title = js::head(
            &format!("{}: {}", js::string(conn.at("label")), if event.sender.display.is_empty() { &event.conversation_id } else { &event.sender.display }),
            80,
        )
        .to_owned();
        let now = now_ms();
        let mut chat =
            Chat { id: bk_base::uuid(), bot_id: bot, title: Some(title), time: now, created_at: Some(now), established: Some(false), ..Chat::default() };
        let mut channel = Map::new();
        channel.put("connectionId", conn_id);
        channel.put("kind", conn.at("kind").clone());
        channel.put("label", conn.at("label").clone());
        channel.put("conversationId", event.conversation_id.clone());
        if let Some(thread) = &event.thread_id {
            channel.put("threadId", thread.clone());
        }
        chat.extra.put("channel", Value::Object(channel));
        let id = chat.id.clone();
        state.add_chat(chat);
        Ok(id)
    }

    // ── typing and read receipts ────────────────────────────────────────────────────────────────

    /// The task owns the original adapter and takes its bubble down even when the
    /// connection has already been removed. It must never resume on a replacement.
    fn start_typing(&self, key: &str, connection: &str, conversation: &str, thread: Option<&str>) -> CancellationToken {
        let Some(live) = self.running.lock().get(connection).filter(|live| live.adapter.can_type()).cloned() else { return CancellationToken::new() };
        let cancel = live.cancel.child_token();
        let mut active = self.typing.lock();
        let previous = active.remove(key);
        if let Some(previous) = &previous {
            previous.cancel.cancel();
        }
        let (me, name, generation) = (self.me.clone(), key.to_owned(), self.next_number());
        let place = Place { conversation_id: conversation.to_owned(), thread_id: thread.map(str::to_owned) };
        let stop = cancel.clone();
        let adapter = live.adapter;
        let closing = self.ws.upgrade().map(|ws| ws.closing().clone()).unwrap_or_default();
        let task = tokio::spawn(async move {
            if let Some(previous) = previous {
                let _ = previous.task.await;
            }
            let ping = async {
                loop {
                    let _ = adapter.typing(&place).await;
                    tokio::time::sleep(TYPING_INTERVAL).await;
                }
            };
            tokio::select! {
                biased;
                () = stop.cancelled() => {},
                () = closing.cancelled() => {},
                // Limit an orphaned indicator only. A quiet turn may continue indefinitely.
                () = tokio::time::sleep(Duration::from_secs(120)), if adapter.imsg_status().is_some() => {},
                () = ping => {},
            }
            let _ = tokio::time::timeout(Duration::from_secs(3), adapter.stop_typing(&place)).await;
            if let Some(manager) = me.upgrade() {
                let mut active = manager.typing.lock();
                if active.get(&name).is_some_and(|entry| entry.generation == generation) {
                    active.remove(&name);
                }
            }
        });
        active.insert(key.into(), Typing { generation, task, cancel: cancel.clone(), connection_id: connection.into(), owner: None });
        cancel
    }

    pub(crate) fn stop_typing(&self, key: &str, owner: Option<&str>) {
        let active = self.typing.lock();
        if let Some(typing) = active.get(key)
            && (owner.is_none() || typing.owner.is_none() || typing.owner.as_deref() == owner)
        {
            typing.cancel.cancel();
        }
    }

    /// Marks an accepted message read on the channel (a read receipt), where the adapter can.
    fn mark_read(&self, connection: &str, event: &crate::types::Inbound) {
        let Some(adapter) = self.live(connection).filter(|adapter| adapter.can_mark_read()) else { return };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let place = Place { conversation_id: event.conversation_id.clone(), thread_id: event.thread_id.clone() };
            runtime.spawn(async move { adapter.mark_read(&place).await });
        }
    }

    /// Runs one send of a chat after the ones before it: an interim is out before the reply after it.
    pub(crate) async fn chain_send<F: std::future::Future<Output = ()>>(&self, chat: &str, work: F) {
        let (done, wait) = oneshot::channel::<()>();
        let number = self.next_number();
        let before = {
            let mut chains = self.chains.lock();
            chains.insert(chat.to_owned(), (number, futures_util::FutureExt::shared(wait))).map(|(_, before)| before)
        };
        if let Some(before) = before {
            let _ = before.await;
        }
        work.await;
        drop(done);
        let mut chains = self.chains.lock();
        if chains.get(chat).is_some_and(|(held, _)| *held == number) {
            chains.remove(chat);
        }
    }

    // ── a message arrives ───────────────────────────────────────────────────────────────────────

    /// The pipeline every adapter's messages go through.
    pub async fn handle_inbound(&self, connection_id: &str, incoming: Event) -> Result<Outcome> {
        self.take_in(connection_id, incoming, true).await
    }

    /// [`Self::handle_inbound`] of a message that was posted to the webhook of a connection without a
    /// credential to check it with. Nothing proves who sent it, so it is never the person's own.
    pub(crate) async fn handle_posted(&self, connection_id: &str, incoming: Event) -> Result<Outcome> {
        self.take_in(connection_id, incoming, false).await
    }

    async fn take_in(&self, connection_id: &str, incoming: Event, from_the_service: bool) -> Result<Outcome> {
        let ws = self.workspace()?;
        let Some(conn) = self.by_id(&ws.read(), connection_id) else { return Ok(Outcome::because("denied", "inactive")) };
        if !conn.yes("enabled") || conn.yes("paused") {
            return Ok(Outcome::because("denied", "inactive"));
        }
        let mut raw = incoming.raw.clone();
        if !json::truthy(raw.at("channel")) {
            raw.put("channel", conn.at("kind").clone());
        }
        let event = normalize_inbound_event(&raw, &incoming.sources);
        if event.conversation_id.is_empty() || event.sender.id.is_empty() {
            return Ok(Outcome::because("denied", "invalid_event"));
        }
        self.set_status(connection_id, None, Some(""), Some(now_ms()));
        // `set_status` of an event alone keeps the state; the detail is emptied, as the JavaScript does.
        let policy = policy_of(conn.at("policy"));
        let adapter = self.live(connection_id);

        // 1. The bot's own messages and other bots' messages are ignored by default.
        if policy.yes("ignoreBots") && (event.is_self || event.sender.is_bot) {
            // The account's own message is skipped so the bot never answers itself. No one was blocked, so no entry.
            if !event.is_self {
                self.record(&conn, &event, "ignored_bot", "bot_sender");
            }
            return Ok(Outcome::of("ignored_bot"));
        }

        // The person's own account: it needs no place on the allowlist, and its messages are theirs.
        let owner = from_the_service && !policy.list("ownerAccounts").is_empty() && self.owner_writes(&ws, connection_id, &event);

        // 2. The DM or group policy, before any quota is spent or a turn starts.
        if event.is_direct {
            if policy.text("dm") == Some("off") {
                self.record(&conn, &event, "denied", "dm_off");
                return Ok(Outcome::because("denied", "dm_off"));
            }
            let allowlisted = policy.list("allowlist").iter().any(|entry| entry.text("senderId") == Some(event.sender.id.as_str()));
            if allowlisted {
                self.remember_dm_conversation(&ws, connection_id, &event.sender.id, &event.conversation_id);
            }
            if policy.text("dm") == Some("allowlist") && !allowlisted && !owner {
                self.record(&conn, &event, "denied", "not_allowlisted");
                return Ok(Outcome::because("denied", "not_allowlisted"));
            }
            if policy.text("dm") == Some("pairing") && !allowlisted && !owner {
                let code = self.issue_pairing(&ws, connection_id, &event);
                self.record(&conn, &event, "paired", "pairing_code_issued");
                if let Some(adapter) = adapter {
                    let text = format!("Pairing required. Ask the owner to approve code {code} in Botkins (or run `botkins channels pair approve {code}`).");
                    let _ = adapter.send(&Outgoing { conversation_id: event.conversation_id.clone(), thread_id: event.thread_id.clone(), text }).await;
                }
                return Ok(Outcome { decision: "paired".into(), code: Some(code), ..Outcome::default() });
            }
        } else {
            let groups = policy.at("groups");
            if !groups.yes("enabled") {
                self.record(&conn, &event, "denied", "groups_off");
                return Ok(Outcome::because("denied", "groups_off"));
            }
            if !groups.list("channels").iter().any(|channel| channel.as_str() == Some(event.conversation_id.as_str())) {
                self.record(&conn, &event, "denied", "channel_not_listed");
                return Ok(Outcome::because("denied", "channel_not_listed"));
            }
            if groups.text("mode") == Some("mention") && !event.mentions_bot {
                self.record(&conn, &event, "denied", "mention_required");
                return Ok(Outcome::because("denied", "mention_required"));
            }
        }

        // 3. The longest message.
        if js::len(&event.text) as f64 > js::to_number(policy.at("limits").at("maxInboundLength")) {
            self.record(&conn, &event, "denied", "max_inbound_length");
            return Ok(Outcome::because("denied", "max_inbound_length"));
        }

        // 4. How often the sender and the connection write.
        if let Err(reason) = self.check_rate_limit(&conn, &event.sender.id) {
            self.record(&conn, &event, "rate_limited", reason);
            return Ok(Outcome::because("rate_limited", reason));
        }

        // 5. The cap of turns for today.
        if !self.check_daily_cap(&ws, &conn) {
            self.record(&conn, &event, "rate_limited", "daily_turn_cap");
            return Ok(Outcome::because("rate_limited", "daily_turn_cap"));
        }

        // 6. Files: their type and size, saved in a folder of their own.
        let limits = policy.at("limits");
        let allowed: Vec<String> = limits.list("allowedAttachmentTypes").iter().map(js::string).collect();
        let mut saved: Vec<Value> = Vec::new();
        for attachment in &event.attachments {
            match save_channel_attachment(&self.sandbox, connection_id, attachment, js::to_number(limits.at("maxAttachmentBytes")), &allowed).await {
                Ok(Some(file)) => saved.push(file),
                Ok(None) => {}
                Err(error) => {
                    self.record(&conn, &event, "denied", if error.message().is_empty() { "attachment_rejected" } else { error.message() });
                    return Ok(Outcome::because("denied", "attachment_rejected"));
                }
            }
        }

        // 7. The workflows that wait for a channel message.
        if let Some(workflows) = &self.ports.workflows {
            workflows.on_channel_message(&json!({
                "channel": conn.at("kind"),
                "connection": conn.at("id"),
                "conversation": event.conversation_id,
                "sender": event.sender.id,
                "text": event.text,
                "isDirect": event.is_direct,
                "mentionsBot": event.mentions_bot,
            }));
        }

        // 8. An agent on another computer answers, or the chat of this one.
        if json::truthy(conn.at("botHostId")) {
            return Ok(self.dispatch_remote_turn(&ws, &conn, &event, &policy, owner));
        }
        let chat_id = self.find_or_create_chat(&ws, &conn, &event)?;
        let mut safe = event.clone();
        safe.text = self.scrub_text(&event.text);
        let framed = if owner { frame_owner_message(&safe.to_json(), &conn) } else { frame_channel_message(&safe.to_json(), &conn) };
        self.change(&ws, connection_id, |conn| {
            let turns = js::to_number(conn.at("dailyUsage").at("turns"));
            conn.object_mut("dailyUsage").put("turns", number(turns + 1.0));
        });
        self.record(&conn, &event, "allowed", "");
        self.pending.lock().insert(
            chat_id.clone(),
            Reply { conversation_id: event.conversation_id.clone(), thread_id: event.thread_id.clone(), sender_id: event.sender.id.clone() },
        );
        self.mark_read(connection_id, &event);
        let typing = self.start_typing(&chat_id, connection_id, &event.conversation_id, event.thread_id.as_deref());

        let mut options = Map::new();
        options.put("attachments", Value::Array(saved));
        options.put("title", js::head(&format!("{}: {}", js::string(conn.at("label")), event.sender.display), 100));
        let engine = ws.engine();
        let sent = if owner { engine.submit_from_owner(&ws, &chat_id, &framed, options) } else { engine.submit(&ws, &chat_id, &framed, options) };
        match sent {
            Ok(sent) => {
                if let Some(active) = self.typing.lock().get_mut(&chat_id).filter(|_| !typing.is_cancelled()) {
                    active.owner.clone_from(&sent.run);
                }
                if let Some(manager) = self.me() {
                    let (conn, event) = (conn.clone(), event.clone());
                    tokio::spawn(async move {
                        let observes_end = sent.over.is_some() || (!sent.queued && sent.run.is_none());
                        let result = sent.finished().await;
                        if observes_end || result.is_err() {
                            typing.cancel();
                        }
                        if let Err(error) = result {
                            manager.turn_failed(&conn, &event, error.message());
                        }
                    });
                }
            }
            Err(error) => {
                typing.cancel();
                self.turn_failed(&conn, &event, error.message());
            }
        }
        Ok(Outcome { decision: "allowed".into(), chat_id: Some(chat_id), ..Outcome::default() })
    }

    fn turn_failed(&self, conn: &Value, event: &crate::types::Inbound, message: &str) {
        self.record(conn, event, "error", &self.scrub_text(if message.is_empty() { "turn_failed" } else { message }));
    }

    /// Gives an unpaired sender a code (the one they already have, while it lasts).
    fn issue_pairing(&self, ws: &Arc<Workspace>, connection_id: &str, event: &crate::types::Inbound) -> String {
        let now = now_ms();
        self.change(ws, connection_id, |conn| {
            let mut pending: Vec<Value> = conn
                .list("pendingPairings")
                .iter()
                .filter(|pairing| !json::truthy(pairing.at("expiresAt")) || js::to_number(pairing.at("expiresAt")) > now as f64)
                .cloned()
                .collect();
            let code = match pending.iter().find(|pairing| pairing.text("senderId") == Some(event.sender.id.as_str())) {
                Some(held) => js::string(held.at("code")),
                None => {
                    let mut code = pairing_code();
                    while pending.iter().any(|pairing| pairing.text("code") == Some(code.as_str())) {
                        code = pairing_code();
                    }
                    pending.push(json!({
                        "code": code,
                        "senderId": event.sender.id,
                        "display": event.sender.display,
                        "conversationId": event.conversation_id,
                        "createdAt": now,
                        "expiresAt": now + PAIRING_TTL_MS,
                    }));
                    if pending.len() > MAX_PENDING_PAIRINGS {
                        pending.remove(0);
                    }
                    code
                }
            };
            conn.put("pendingPairings", Value::Array(pending));
            code
        })
        .unwrap_or_default()
    }

    // ── an agent on another computer answers ────────────────────────────────────────────────────

    fn dispatch_remote_turn(&self, ws: &Arc<Workspace>, conn: &Value, event: &crate::types::Inbound, policy: &Value, owner: bool) -> Outcome {
        let Some(remote) = self.ports.remote.clone() else {
            self.record(conn, event, "error", "remote_bridge_unavailable");
            return Outcome::because("error", "remote_bridge_unavailable");
        };
        let id = js::string(conn.at("id"));
        self.change(ws, &id, |conn| {
            let turns = js::to_number(conn.at("dailyUsage").at("turns"));
            conn.object_mut("dailyUsage").put("turns", number(turns + 1.0));
        });
        self.record(conn, event, "allowed", "");
        let key = format!("remote:{id}:{}:{}", event.conversation_id, event.thread_id.as_deref().unwrap_or_default());
        self.mark_read(&id, event);
        let typing = self.start_typing(&key, &id, &event.conversation_id, event.thread_id.as_deref()).drop_guard();

        let cancel = CancellationToken::new();
        let number = self.next_number();
        let mut payload = json!({
            "connectionId": conn.at("id"),
            "kind": conn.at("kind"),
            "label": conn.at("label"),
            "botId": conn.at("botId"),
            "conversationId": event.conversation_id,
        });
        if let Some(thread) = &event.thread_id {
            payload["threadId"] = json!(thread);
        }
        payload["sender"] = json!({"id": event.sender.id, "display": event.sender.display});
        payload["text"] = json!(self.scrub_text(&event.text));
        payload["isDirect"] = json!(event.is_direct);
        payload["mentionsBot"] = json!(event.mentions_bot);
        payload["toolProfile"] = json!(if policy.text("toolProfile") == Some("standard") { "standard" } else { "restricted" });
        payload["notifyPhone"] = json!(policy.at("notifyPhone") == &Value::Bool(true));
        payload["interimMessages"] = json!(interim_sends_live(conn));
        // A reply that goes on with this message later is taken too (`channel.later`), by this ID of it.
        let turn = bk_base::uuid();
        payload["id"] = json!(turn);
        payload["later"] = json!(true);
        // So is the first reply, should this computer stop asking for it.
        payload["handOver"] = json!(true);
        self.note_asked(ws, conn, event, &turn);
        {
            let mut remote = self.remote.lock();
            remote.sending.insert(turn.clone());
            remote.outbound.entry(id.clone()).or_default().push((number, cancel.clone(), turn.clone()));
        }
        // The channel is here, so this computer says who wrote: without the flag it wasn't the person.
        if owner {
            payload["owner"] = json!(true);
        }

        let host = js::string(conn.at("botHostId"));
        let host_for_outcome = host.clone();
        let (me, ws, conn, event) = (self.me.clone(), ws.clone(), conn.clone(), event.clone());
        let pending = tokio::spawn(async move {
            let Some(manager) = me.upgrade() else { return };
            let may_send =
                || manager.by_id(&ws.read(), conn.text("id").unwrap_or_default()).is_some_and(|current| current.yes("enabled") && !current.yes("paused"));
            let to = Reply { conversation_id: event.conversation_id.clone(), thread_id: event.thread_id.clone(), sender_id: event.sender.id.clone() };
            // The lines go out beside the polling, and all of them before the reply.
            let (lines, mut arriving) = mpsc::unbounded_channel::<String>();
            let send_lines = async {
                let mut at = 0;
                while let Some(line) = arriving.recv().await {
                    // Looked at again after the claim: the message can be given up while that is saved.
                    if !cancel.is_cancelled() && may_send() && manager.claim_first(&ws, &turn, Some(at)).await && !cancel.is_cancelled() {
                        manager.send_remote_text(&conn, &to, &line, "interim_sent", "").await;
                    }
                    at += 1;
                }
            };
            // A computer that stops asks no more and cancels nothing: the other one goes on and hands the reply over.
            let closing = ws.closing().clone();
            let asking = async {
                let _typing = typing;
                tokio::select! {
                    biased;
                    () = closing.cancelled() => None,
                    answer = remote.run_turn(&host, payload, lines, &cancel) => Some(answer),
                }
            };
            let (answer, ()) = tokio::join!(asking, send_lines);
            let Some(answer) = answer else { return };
            let mut hands_over = false;
            match answer {
                Ok(answer) => {
                    hands_over = answer.hands_over;
                    let fresh = manager.claim_first(&ws, &turn, None).await;
                    if fresh && !cancel.is_cancelled() && !answer.silent && !js::trim(&answer.reply).is_empty() && may_send() {
                        manager.send_remote_text(&conn, &to, &answer.reply, "reply_sent", &answer.turn_id).await;
                    }
                }
                Err(error) => {
                    if !(crate::remote_bridge::is_aborted(&error) && cancel.is_cancelled()) {
                        manager.record(
                            &conn,
                            &event,
                            "error",
                            &manager.scrub_text(if error.message().is_empty() { "remote_turn_failed" } else { error.message() }),
                        );
                    }
                }
            }
            {
                let mut remote = manager.remote.lock();
                remote.sending.remove(&turn);
                if let Some(turns) = remote.outbound.get_mut(conn.text("id").unwrap_or_default()) {
                    turns.retain(|(held, ..)| *held != number);
                    if turns.is_empty() {
                        remote.outbound.remove(conn.text("id").unwrap_or_default());
                    }
                }
            }
            if hands_over {
                // Lost, it is handed over once more and found to be here already.
                let _ = remote.received(&host, &turn).await;
            }
        });
        Outcome { decision: "allowed".into(), remote_host_id: Some(host_for_outcome), pending: Some(pending), ..Outcome::default() }
    }

    /// Sends the reply of an agent on another computer, or one of its interim lines, through the
    /// local adapter.
    pub(crate) async fn send_remote_text(&self, conn: &Value, to: &Reply, text: &str, decision: &str, turn_id: &str) {
        let Some(adapter) = self.live(conn.text("id").unwrap_or_default()) else { return };
        let safe = self.scrub_text(js::trim(text));
        let chunks = adapter.capabilities().prepare(&safe);
        if chunks.is_empty() {
            return;
        }
        let sent = send_parts(&*adapter, &to.conversation_id, to.thread_id.as_deref(), &chunks).await;
        let failed = sent.as_ref().err().map(|error| self.scrub_text(if error.message().is_empty() { "remote_turn_failed" } else { error.message() }));
        self.audit.record(Record {
            connection_id: conn.text("id").unwrap_or_default(),
            kind: conn.text("kind").unwrap_or_default(),
            sender_id: &to.sender_id,
            conversation_id: &to.conversation_id,
            thread_id: to.thread_id.as_deref().unwrap_or_default(),
            decision: if failed.is_some() { "error" } else { decision },
            reason: failed.as_deref().unwrap_or_else(|| sent.unwrap_or_default()),
            turn_id: if failed.is_some() { "" } else { turn_id },
            reply_parts: failed.is_none().then_some(chunks.len() as f64),
        });
    }

    // ── what a turn left behind ─────────────────────────────────────────────────────────────────

    /// Reads what a run wrote, with the state held for a moment.
    fn read_finished(&self, ws: &Workspace, chat_id: &str, run_id: &str) -> Option<Finished> {
        self.finished_in(&ws.read(), chat_id, run_id)
    }

    /// [`Self::read_finished`], for who has the state.
    pub(crate) fn finished_in(&self, state: &State, chat_id: &str, run_id: &str) -> Option<Finished> {
        let chat = state.chat(chat_id)?;
        let channel = chat.extra.at("channel").clone();
        if !json::truthy(channel.at("connectionId")) {
            return None;
        }
        let run = state.run(run_id);
        let mut out = Finished { channel, run_known: run.is_some(), ..Finished::default() };
        if let Some(run) = run {
            out.told = run.extra.truthy("reaction");
            out.handed = later::handed_lines(&run.extra);
            out.status = run.status.clone();
            out.detail = run.detail.clone().unwrap_or_default();
            out.error = if json::truthy(run.extra.at("error")) { js::string(run.extra.at("error")) } else { String::new() };
            out.silent = json::truthy(run.extra.at("silent"));
            out.no_output = json::truthy(run.extra.at("noOutput"));
        }
        for (index, message) in run_messages(chat, run_id) {
            match message.role.as_str() {
                "assistant" if message.run_id.as_deref() == Some(run_id) => {
                    if let Some(text) = message.text.as_deref().filter(|text| !js::trim(text).is_empty()) {
                        out.said.push(Said { index, text: text.to_owned(), interim: message.interim == Some(true) });
                    }
                }
                "user" => out.users.push((message.client_message_id.clone().unwrap_or_default(), message.text.clone().unwrap_or_default())),
                _ => {}
            }
        }
        Some(out)
    }

    /// The interim lines of a run that were not taken yet. From now on they count as sent.
    pub(crate) fn take_fresh_interims<'a>(&self, chat_id: &str, run_id: &str, said: &'a [Said]) -> Vec<&'a Said> {
        let mut sent = self.sent_interims.lock();
        said.iter().filter(|said| said.interim && sent.insert((chat_id.to_owned(), run_id.to_owned(), said.index))).collect()
    }

    /// What a finished turn answers with, for a channel of this computer and of another one alike.
    /// An interim line that was already sent is never in it. The others are in it only when the
    /// connection sends interim messages. A turn that ended (failed or stopped) with only interim
    /// text still answers, with its last line.
    pub(crate) fn reply_text(&self, chat_id: &str, run_id: &str, said: &[Said], interim_messages: bool) -> String {
        let own: Vec<&Said> = {
            let sent = self.sent_interims.lock();
            said.iter().filter(|said| !sent.contains(&(chat_id.to_owned(), run_id.to_owned(), said.index))).collect()
        };
        let mut replies: Vec<&Said> = own.iter().copied().filter(|said| interim_messages || !said.interim).collect();
        if replies.is_empty() {
            replies.extend(own.last());
        }
        replies.iter().map(|said| js::trim(&said.text)).collect::<Vec<_>>().join("\n\n")
    }

    /// Keeps the new interim lines of a turn that runs here for another computer, which sends them
    /// when it asks how the turn is doing, or, when it no longer asks, gets them handed over.
    fn keep_remote_lines(&self, ws: &Arc<Workspace>, chat_id: &str, run_id: &str, finished: &Finished) {
        let none = matching_rows(&self.remote.lock(), chat_id, finished).is_empty();
        if none {
            self.keep_late_lines(ws, chat_id, run_id, finished);
            return;
        }
        {
            // The lines and whose they are are saved in one change.
            let mut state = ws.write();
            let mut remote = self.remote.lock();
            // The turn that gets the reply gets the lines too.
            let Some(primary) = still_active(&remote, matching_rows(&remote, chat_id, finished)).pop() else { return };
            let Some(row) = remote.rows.get_mut(&primary).filter(|row| row.interim_messages) else { return };
            let fresh = self.take_fresh_interims(chat_id, run_id, &finished.said);
            let lines: Vec<String> = fresh.iter().map(|said| self.scrub_text(js::trim(&said.text))).collect();
            row.lines.extend(lines.iter().cloned());
            row.updated_at = now_ms();
            drop(remote);
            later::note_handed(&mut state, run_id, &fresh.iter().map(|said| said.index).collect::<Vec<_>>());
            later::note_lines(&mut state, &primary, &lines);
        }
        self.wake_later();
    }

    /// Called when a turn commits text before a tool call. With interim messages on for the
    /// connection, each goes out as its own message right away.
    pub(crate) fn handle_interim(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) {
        if turn.own_run.is_some() {
            return;
        }
        let Some(finished) = self.read_finished(ws, &turn.chat_id, &turn.run_id) else { return };
        if finished.no_output {
            return;
        }
        if json::truthy(finished.channel.at("remoteHostId")) {
            self.keep_remote_lines(ws, &turn.chat_id, &turn.run_id, &finished);
            return;
        }
        let conn_id = js::string(finished.channel.at("connectionId"));
        let Some(conn) = self.by_id(&ws.read(), &conn_id) else { return };
        if !conn.yes("enabled") || conn.yes("paused") || !interim_sends_live(&conn) {
            return;
        }
        let Some(adapter) = self.live(&conn_id) else { return };
        let fresh = self.take_fresh_interims(&turn.chat_id, &turn.run_id, &finished.said);
        if fresh.is_empty() {
            return;
        }
        let meta = self.pending.lock().get(&turn.chat_id).cloned().unwrap_or_else(|| Reply {
            conversation_id: js::string(finished.channel.at("conversationId")),
            thread_id: finished.channel.text("threadId").map(str::to_owned),
            sender_id: String::new(),
        });
        let joined = fresh.iter().map(|said| js::trim(&said.text)).collect::<Vec<_>>().join("\n\n");
        let Some(manager) = self.me() else { return };
        let (chat, run) = (turn.chat_id.clone(), turn.run_id.clone());
        let text = self.scrub_text(&joined);
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        runtime.spawn(async move {
            let work = async {
                let chunks = adapter.capabilities().prepare(&text);
                let record = |decision: &str, reason: &str, parts: Option<f64>| {
                    manager.audit.record(Record {
                        connection_id: &conn_id,
                        kind: conn.text("kind").unwrap_or_default(),
                        sender_id: &meta.sender_id,
                        conversation_id: &meta.conversation_id,
                        thread_id: meta.thread_id.as_deref().unwrap_or_default(),
                        decision,
                        reason,
                        turn_id: &run,
                        reply_parts: parts,
                    });
                };
                match send_parts(&*adapter, &meta.conversation_id, meta.thread_id.as_deref(), &chunks).await {
                    Ok(reason) => record("interim_sent", reason, Some(chunks.len() as f64)),
                    Err(error) => record("error", &manager.scrub_text(if error.message().is_empty() { "interim_send_failed" } else { error.message() }), None),
                }
            };
            manager.chain_send(&chat, work).await;
        });
    }

    /// Called whenever a turn finishes: what an agent on another computer was asked is answered
    /// to it; what a person wrote from a channel is answered there, split and formatted for it.
    pub(crate) async fn handle_turn_finished(&self, ws: &Arc<Workspace>, chat_id: &str, run_id: &str) {
        let Some(finished) = self.read_finished(ws, chat_id, run_id) else { return };
        if !finished.run_known {
            return;
        }
        self.stop_typing(chat_id, Some(run_id));
        if json::truthy(finished.channel.at("remoteHostId")) {
            let waited = self.answer_waiting(&mut ws.write(), chat_id, run_id, &finished);
            if waited {
                self.wake_later();
            } else {
                self.keep_late_reply(ws, chat_id, run_id, &finished);
            }
            return;
        }
        let conn_id = js::string(finished.channel.at("connectionId"));
        let Some(conn) = self.by_id(&ws.read(), &conn_id) else { return };
        if !conn.yes("enabled") || conn.yes("paused") {
            return;
        }
        let Some(adapter) = self.live(&conn_id) else { return };
        let meta = self.pending.lock().get(chat_id).cloned().unwrap_or_else(|| Reply {
            conversation_id: js::string(finished.channel.at("conversationId")),
            thread_id: finished.channel.text("threadId").map(str::to_owned),
            sender_id: String::new(),
        });
        if finished.silent || finished.no_output {
            return;
        }
        let raw = self.reply_text(chat_id, run_id, &finished.said, interim_sends_live(&conn));
        if raw.is_empty() {
            return;
        }
        // Defense in depth: never echo a vault secret into an outside channel.
        let safe = self.scrub_text(&raw);
        let chunks = adapter.capabilities().prepare(&safe);
        if chunks.is_empty() {
            return;
        }
        let work = async {
            let record = |decision: &str, reason: &str, parts: Option<f64>| {
                self.audit.record(Record {
                    connection_id: &conn_id,
                    kind: conn.text("kind").unwrap_or_default(),
                    sender_id: &meta.sender_id,
                    conversation_id: &meta.conversation_id,
                    thread_id: meta.thread_id.as_deref().unwrap_or_default(),
                    decision,
                    reason,
                    turn_id: run_id,
                    reply_parts: parts,
                });
            };
            // A duplicate Turn event, even after restart, is not permission to resend a
            // possibly successful iMessage. Claim the run before the first side effect.
            if conn.text("kind") == Some("imessage") {
                {
                    let mut state = ws.write();
                    let Some(run) = state.run_mut(run_id) else { return };
                    if run.extra.truthy("imessageAttempted") {
                        return;
                    }
                    run.extra.put("imessageAttempted", true);
                }
                if ws.store().flush().await.is_err() {
                    record("error", "Could not save the iMessage attempt.", None);
                    return;
                }
            }
            match send_parts(&*adapter, &meta.conversation_id, meta.thread_id.as_deref(), &chunks).await {
                Ok(reason) => record("reply_sent", reason, Some(chunks.len() as f64)),
                Err(error) => record("error", &self.scrub_text(if error.message().is_empty() { "reply_send_failed" } else { error.message() }), None),
            }
        };
        self.chain_send(chat_id, work).await;
    }

    /// Brings a turn that was saved over a restart up to what its chat says: the lines the other computer has or will get
    /// are not said again, and a turn that is over has its answer. Nothing to do while its message waits.
    pub(crate) fn catch_up_remote_turn(&self, state: &mut State, key: &str) {
        let waiting = self.remote.lock().rows.get(key).filter(|row| row.status == "working").map(|row| (row.chat_id.clone(), row.id.clone()));
        let Some((chat_id, turn)) = waiting else { return };
        if let Some((status, why)) = lost(state, &chat_id, &turn) {
            self.end_remote_row(key, &chat_id, status, &why);
            return;
        }
        let message = state.chat(&chat_id).and_then(|chat| chat.messages.iter().rev().find(|held| held.client_message_id.as_deref() == Some(&turn)));
        // Still in line for its turn when it isn't there.
        let run = message.and_then(|held| held.run_id.clone().or_else(|| held.extra.at("steeredRunId").as_str().map(str::to_owned)));
        let Some(run_id) = run else { return };
        let works = state.run(&run_id).is_some_and(Run::is_working);
        let Some(finished) = self.finished_in(state, &chat_id, &run_id) else { return };
        // What the other computer has or will get is in no reply.
        self.sent_interims.lock().extend(finished.handed.iter().map(|place| (chat_id.clone(), run_id.clone(), *place)));
        if !works {
            self.answer_waiting(state, &chat_id, &run_id, &finished);
        }
    }

    /// [`Self::finish_remote_turn`] and what it means for what is saved, in one change.
    fn answer_waiting(&self, state: &mut State, chat_id: &str, run_id: &str, finished: &Finished) -> bool {
        let Some(joined) = self.finish_remote_turn(chat_id, run_id, finished) else { return false };
        later::note_joined(state, &joined, run_id);
        if let Some(run) = state.run_mut(run_id) {
            run.extra.put(later::ANSWERED, true);
        }
        if finished.status == "Stopped" {
            self.forget_stopped(state, run_id);
        }
        true
    }

    /// The turn of a chat that runs here for another computer's iMessage channel is over: its row
    /// takes the answer for the computer that asks after it. False when no message waits for it.
    fn finish_remote_turn(&self, chat_id: &str, run_id: &str, finished: &Finished) -> Option<Vec<String>> {
        let mut remote = self.remote.lock();
        let matched = matching_rows(&remote, chat_id, finished);
        if matched.is_empty() {
            return None;
        }
        if let Some(queue) = remote.queue.get_mut(chat_id) {
            queue.retain(|key| !matched.contains(key));
            if queue.is_empty() {
                remote.queue.remove(chat_id);
            }
        }
        let active = still_active(&remote, matched);
        let mut joined = Vec::new();
        let Some(primary) = active.last().cloned() else { return Some(joined) };
        let now = now_ms();
        // One that a restart cut off and that doesn't go on has no answer.
        let failed = matches!(finished.status.as_str(), "Error" | "Interrupted") || !finished.error.is_empty();
        let why = || {
            let text = if !finished.error.is_empty() {
                finished.error.clone()
            } else if !finished.detail.is_empty() {
                finished.detail.clone()
            } else {
                "Remote agent turn failed.".to_owned()
            };
            self.scrub_text(&text)
        };
        for key in &active[..active.len() - 1] {
            if let Some(row) = remote.rows.get_mut(key) {
                row.turn_id = run_id.to_owned();
                row.updated_at = now;
                if finished.status == "Stopped" {
                    row.status = "cancelled".into();
                } else if failed {
                    row.status = "failed".into();
                    row.error = why();
                } else {
                    row.status = "done".into();
                    row.silent = true;
                    joined.push(key.clone());
                }
            }
        }
        let Some(row) = remote.rows.get_mut(&primary) else { return Some(joined) };
        let text = self.scrub_text(&self.reply_text(chat_id, run_id, &finished.said, row.interim_messages));
        row.turn_id = run_id.to_owned();
        row.updated_at = now;
        if finished.status == "Stopped" {
            row.status = "cancelled".into();
        } else if failed {
            row.status = "failed".into();
            row.error = why();
        } else if finished.silent || finished.no_output {
            row.status = "done".into();
            row.silent = true;
        } else {
            row.status = "done".into();
            row.silent = text.is_empty();
            row.reply = text;
        }
        Some(joined)
    }
}
