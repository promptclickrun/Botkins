//! Channels as places a routine or a workflow step can notify ("channel-notify-v1").
//!
//! Follows desktop/desktop/channels/index.mjs (`notifyDestinations` … `notifyWorkflowStep`). The
//! owner picks the destinations when setting a routine or a workflow step up; a model never picks
//! one at run time. Only a conversation the connection already serves can be chosen (a paired or
//! allowlisted DM, or a listed group channel), and it is checked again before each send, so taking
//! someone off the allowlist also stops the notifications to them.

use std::{collections::HashSet, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, time};
use bk_core::Workspace;
use bk_state::State;

use crate::{
    adapter::Outgoing,
    audit::Record,
    manager::ChannelManager,
    security::scrub_secrets,
    types::{MAX_NOTIFY_TEXT, clean_notify_channels, clean_text, destination_key, policy_of, text_or_empty},
};

/// The notification settings a person starts with (`defaultSettings.notifications`).
fn default_notifications() -> Value {
    json!({
        "replies": true,
        "routines": true,
        "requests": true,
        "reminders": true,
        "goalLetters": false,
        "quietHours": {"enabled": false, "from": "22:00", "to": "07:00"},
        "bots": {"mode": "all", "ids": []},
        "mutedBots": [],
    })
}

/// A time of day as minutes, the way `Number` reads each part: not a number when it isn't one.
fn minutes(text: &Value) -> f64 {
    let text = if text.is_null() { "undefined".to_owned() } else { js::string(text) };
    let mut parts = text.split(':').map(|part| js::to_number(&Value::String(part.to_owned())));
    parts.next().unwrap_or(f64::NAN) * 60.0 + parts.next().unwrap_or(f64::NAN)
}

/// Whether the moment falls in the quiet window. The start is inside, the end is not.
fn in_quiet_hours(quiet: &Value, at: i64) -> bool {
    if !quiet.yes("enabled") {
        return false;
    }
    let (from, to) = (minutes(quiet.at("from")), minutes(quiet.at("to")));
    if from == to {
        return false;
    }
    let local = time::in_zone(at, None);
    let now = f64::from(local.hour()) * 60.0 + f64::from(local.minute());
    if from < to { from <= now && now < to } else { now >= from || now < to }
}

/// Whether a bot's alerts are on: not muted, and among those chosen when only some are.
fn allows_bot(prefs: &Value, bot: &str) -> bool {
    if bot.is_empty() {
        return true;
    }
    if prefs.list("mutedBots").iter().any(|muted| muted.as_str() == Some(bot)) {
        return false;
    }
    let filter = prefs.at("bots");
    if filter.text("mode") == Some("only") {
        return filter.list("ids").iter().any(|id| id.as_str() == Some(bot));
    }
    true
}

/// The first non-empty line of a text, trimmed of Markdown markers and shortened to `max` units.
fn first_line(text: &str, max: usize) -> String {
    let line = text
        .split('\n')
        .map(|line| js::trim(line.trim_start_matches(|ch: char| matches!(ch, '#' | '>' | '*' | '-' | '`') || js::is_space(ch))))
        .find(|line| !line.is_empty())
        .unwrap_or("");
    if js::len(line) > max { format!("{}…", js::head(line, max - 1)) } else { line.to_owned() }
}

/// What came of a notification to one destination.
fn outcome(target: &Value, ok: bool, reason: Option<&str>) -> Value {
    let mut out = Map::new();
    out.put("connectionId", target.at("connectionId").clone());
    out.put("conversationId", target.at("conversationId").clone());
    if json::truthy(target.at("threadId")) {
        out.put("threadId", target.at("threadId").clone());
    }
    out.put("ok", ok);
    if let Some(reason) = reason.filter(|reason| !reason.is_empty()) {
        out.put("reason", reason);
    }
    Value::Object(out)
}

/// A destination that wasn't sent to, with the reason, and whatever else it said.
fn skipped(target: &Value, reason: &str) -> Value {
    let mut out = target.as_object().cloned().unwrap_or_default();
    out.put("ok", false);
    out.put("reason", reason);
    Value::Object(out)
}

impl ChannelManager {
    /// The conversations a connection may send a notification to: its allowlisted DMs and its listed
    /// group channels. A DM's conversation is the one the person last wrote from (or their id, where
    /// a DM is named by it, as on Telegram and iMessage).
    pub fn notify_destinations_in(&self, state: &State, reference: &Value) -> Vec<Value> {
        let conns: Vec<Value> = if json::truthy(reference) { self.find(state, reference).into_iter().collect() } else { self.connections(state) };
        let mut out = Vec::new();
        for conn in conns {
            let policy = policy_of(conn.at("policy"));
            let raw = conn.at("policy").list("allowlist");
            let mut base = Map::new();
            base.put("connectionId", conn.at("id").clone());
            base.put("kind", conn.at("kind").clone());
            base.put("label", conn.at("label").clone());
            base.put("paused", conn.yes("paused") || !conn.yes("enabled"));
            let with = |conversation: &str, kind: &str, display: &str| {
                let mut row = base.clone();
                row.put("conversationId", conversation);
                row.put("type", kind);
                row.put("display", display);
                Value::Object(row)
            };
            if policy.text("dm") != Some("off") {
                for entry in policy.list("allowlist") {
                    let sender = js::string(entry.at("senderId"));
                    let remembered = raw
                        .iter()
                        .find(|candidate| candidate.text("senderId") == Some(sender.as_str()))
                        .map(|candidate| crate::types::clean_text(&text_or_empty(candidate.at("conversationId")), 200))
                        .unwrap_or_default();
                    let conversation = if !remembered.is_empty() {
                        remembered
                    } else if json::truthy(entry.at("conversationId")) {
                        js::string(entry.at("conversationId"))
                    } else if matches!(conn.text("kind"), Some("telegram" | "imessage")) {
                        sender.clone()
                    } else {
                        String::new()
                    };
                    if conversation.is_empty() {
                        continue;
                    }
                    let display = if json::truthy(entry.at("display")) { js::string(entry.at("display")) } else { sender };
                    out.push(with(&conversation, "dm", &display));
                }
            }
            for channel in policy.at("groups").list("channels") {
                let name = js::string(channel);
                out.push(with(&name, "group", &name));
            }
        }
        out
    }

    /// [`ChannelManager::notify_destinations_in`] for the workspace's own state.
    pub fn notify_destinations(&self, ws: &Workspace, reference: &Value) -> Vec<Value> {
        self.notify_destinations_in(&ws.read(), reference)
    }

    /// Whether one destination is one the connection serves right now.
    fn is_approved_destination(&self, state: &State, target: &Value) -> bool {
        self.notify_destinations_in(state, target.at("connectionId"))
            .iter()
            .any(|known| known.at("connectionId") == target.at("connectionId") && known.at("conversationId") == target.at("conversationId"))
    }

    /// Cleans and checks channel destinations chosen by the owner. Refuses one that its connection
    /// doesn't serve. A destination already saved in `keep` passes even if it is no longer served
    /// (so an edit that only removes others isn't refused); it is still checked when sent.
    pub fn check_notify_targets(&self, ws: &Workspace, raw: &Value, keep: &[Value]) -> Result<Vec<Value>> {
        self.check_notify_targets_in(&ws.read(), raw, keep)
    }

    /// [`ChannelManager::check_notify_targets`] for a caller that holds the state.
    pub fn check_notify_targets_in(&self, state: &State, raw: &Value, keep: &[Value]) -> Result<Vec<Value>> {
        let targets = clean_notify_channels(raw)?;
        let kept: HashSet<String> = keep.iter().map(destination_key).collect();
        for target in &targets {
            let Some(conn) = self.by_id(state, &js::string(target.at("connectionId"))) else {
                return Err(Error::new(format!("Unknown channel connection \"{}\".", js::string(target.at("connectionId")))));
            };
            if kept.contains(&destination_key(target)) {
                continue;
            }
            if !self.is_approved_destination(state, target) {
                return Err(Error::new(format!(
                    "\"{}\" isn't an approved conversation on {}. Pair or allowlist the person, or list the group channel, in Settings › Channels first.",
                    js::string(target.at("conversationId")),
                    js::string(conn.at("label"))
                )));
            }
        }
        Ok(targets)
    }

    /// A short, safe description of destinations for a routine or a workflow step ("Telegram: Colt").
    pub fn describe_notify_targets(&self, ws: &Workspace, targets: &[Value]) -> Vec<String> {
        self.describe_notify_targets_in(&ws.read(), targets)
    }

    /// [`ChannelManager::describe_notify_targets`] for a caller that holds the state.
    pub fn describe_notify_targets_in(&self, state: &State, targets: &[Value]) -> Vec<String> {
        let all = self.notify_destinations_in(state, &Value::Null);
        targets
            .iter()
            .map(|target| {
                let conn = self.by_id(state, &js::string(target.at("connectionId")));
                let known =
                    all.iter().find(|known| known.at("connectionId") == target.at("connectionId") && known.at("conversationId") == target.at("conversationId"));
                let label = conn
                    .as_ref()
                    .filter(|conn| json::truthy(conn.at("label")))
                    .map(|conn| js::string(conn.at("label")))
                    .unwrap_or_else(|| js::string(target.at("connectionId")));
                let shown = known
                    .filter(|known| json::truthy(known.at("display")))
                    .map(|known| js::string(known.at("display")))
                    .unwrap_or_else(|| js::string(target.at("conversationId")));
                format!("{label}: {shown}")
            })
            .collect()
    }

    /// Sends one notification to one owner-chosen destination. Never fails: the result says what
    /// happened, and the audit log keeps a line for every send, skip and failure.
    pub async fn notify(&self, ws: &Arc<Workspace>, target: &Value, title: &str, body: &str, source_id: &str) -> Value {
        let clean = clean_notify_channels(&json!([target])).ok().and_then(|list| list.into_iter().next());
        let Some(clean) = clean else {
            return json!({"connectionId": text_or_empty(target.at("connectionId")), "conversationId": text_or_empty(target.at("conversationId")), "ok": false, "reason": "invalid_target"});
        };
        let conn_id = js::string(clean.at("connectionId"));
        let (conn, approved) = {
            let state = ws.read();
            (self.by_id(&state, &conn_id), self.is_approved_destination(&state, &clean))
        };
        let Some(conn) = conn else { return outcome(&clean, false, Some("missing_connection")) };
        let (conversation, thread) = (js::string(clean.at("conversationId")), text_or_empty(clean.at("threadId")));
        let record = |decision: &str, reason: &str, parts: Option<f64>| {
            self.audit.record(Record {
                connection_id: &conn_id,
                kind: conn.text("kind").unwrap_or_default(),
                conversation_id: &conversation,
                thread_id: &thread,
                decision,
                reason,
                turn_id: source_id,
                reply_parts: parts,
                ..Record::default()
            });
        };
        if !conn.yes("enabled") || conn.yes("paused") {
            record("notify_skipped", "paused", None);
            return outcome(&clean, false, Some("paused"));
        }
        if !approved {
            record("denied", "not_approved", None);
            return outcome(&clean, false, Some("not_approved"));
        }
        let Some(adapter) = self.live(&conn_id) else {
            record("error", "not_connected", None);
            return outcome(&clean, false, Some("not_connected"));
        };
        let head = clean_text(title, 200);
        let text = js::head(&[head, js::trim(body).to_owned()].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n"), MAX_NOTIFY_TEXT)
            .to_owned();
        let safe = scrub_secrets(&text, &self.all_secret_values());
        let chunks = adapter.capabilities().prepare(&safe);
        if chunks.is_empty() {
            record("notify_skipped", "empty", None);
            return outcome(&clean, false, Some("empty"));
        }
        let sent = async {
            for chunk in &chunks {
                adapter
                    .send(&Outgoing { conversation_id: conversation.clone(), thread_id: clean.text("threadId").map(str::to_owned), text: chunk.clone() })
                    .await?;
            }
            Ok::<(), Error>(())
        };
        match sent.await {
            Ok(()) => {
                record("notify_sent", "", Some(chunks.len() as f64));
                outcome(&clean, true, None)
            }
            Err(error) => {
                let reason =
                    js::head(&scrub_secrets(if error.message().is_empty() { "notify_send_failed" } else { error.message() }, &self.all_secret_values()), 160)
                        .to_owned();
                record("error", &reason, None);
                outcome(&clean, false, Some(&reason))
            }
        }
    }

    /// Sends to each destination in turn (one failure never stops the rest).
    pub async fn notify_many(&self, ws: &Arc<Workspace>, targets: &[Value], title: &str, body: &str, source_id: &str) -> Vec<Value> {
        let mut out = Vec::new();
        for target in targets {
            out.push(self.notify(ws, target, title, body, source_id).await);
        }
        out
    }

    /// Quiet hours and the notification filter of Settings › Notifications apply to channel notifications too.
    fn notify_allowed(&self, state: &State, bot: &str) -> bool {
        let mut prefs = default_notifications();
        if let (Some(merged), Some(own)) = (prefs.as_object_mut(), state.settings().at("notifications").as_object()) {
            merged.extend(own.clone());
        }
        if in_quiet_hours(prefs.at("quietHours"), now_ms()) {
            return false;
        }
        allows_bot(&prefs, bot)
    }

    /// A finished routine run notifies the channel destinations its owner chose for it.
    pub async fn notify_routine_finished(&self, ws: &Arc<Workspace>, chat_id: &str, run_id: &str) -> Vec<Value> {
        let plan = {
            let mut state = ws.write();
            let Some(plan) = self.plan_routine_notice(&state, chat_id, run_id) else { return Vec::new() };
            if let Some(run) = state.run_mut(run_id) {
                run.extra.put("channelNotifications", Value::Array(plan.marker.clone()));
            }
            plan
        };
        let Some((title, body, targets)) = plan.send else { return Vec::new() };
        let results = self.notify_many(ws, &targets, &title, &body, run_id).await;
        if let Some(run) = ws.write().run_mut(run_id) {
            run.extra.put("channelNotifications", Value::Array(results.clone()));
        }
        results
    }

    /// Decides whether a finished run notifies, and what it says.
    fn plan_routine_notice(&self, state: &State, chat_id: &str, run_id: &str) -> Option<RoutineNotice> {
        let chat = state.chat(chat_id)?;
        let run = state.run(run_id)?;
        if run.extra.at("scheduleId").is_null() || run.panel_id.as_deref().is_some_and(|panel| !panel.is_empty()) || json::truthy(run.extra.at("proactive")) {
            return None;
        }
        let entry = chat.schedules.iter().flatten().find(|entry| entry.at("id") == run.extra.at("scheduleId") && json::truthy(entry.at("routine")))?;
        let targets = entry.at("notifyChannels").as_array().filter(|list| !list.is_empty())?;
        if json::truthy(entry.at("proactive")) {
            return None;
        }
        if matches!(run.status.as_str(), "Working" | "Stopped") {
            return None;
        }
        // Quiet is quiet everywhere: a routine set not to notify sends nothing to a channel either.
        if entry.at("deliver").text("to") == Some("none") || entry.at("notify") == &Value::Bool(false) {
            return None;
        }
        let failed = run.status != "Completed";
        if !failed && (json::truthy(run.extra.at("silent")) || run.extra.at("noOutput") == &Value::Bool(true)) {
            return None;
        }
        // The bot may mute this one run's alerts (routine_notify); it can never add a destination.
        if run.extra.at("notifyTargets").text("mode") == Some("none") {
            return None;
        }
        if run.extra.at("channelNotifications").is_array() {
            return None;
        }
        let at = chat
            .messages
            .rposition_filed(run_id, |message| message.run_id.as_deref() == Some(run_id) && message.role != "user" && message.interim != Some(true));
        let reply = at.and_then(|index| chat.messages.get(index));
        let bot = reply.and_then(|message| message.bot_id.clone()).unwrap_or_else(|| chat.bot_id.clone());
        if !self.notify_allowed(state, &bot) {
            return Some(RoutineNotice { marker: targets.iter().map(|target| skipped(target, "quiet")).collect(), send: None });
        }
        let bot_name = state.bots().iter().find(|candidate| candidate.id == bot).map(|candidate| candidate.name.clone()).filter(|name| !name.is_empty());
        let name = run
            .title
            .clone()
            .filter(|title| !title.is_empty())
            .or_else(|| json::truthy(entry.at("name")).then(|| js::string(entry.at("name"))))
            .unwrap_or_else(|| "Routine".to_owned());
        let title = format!("{}{name}", bot_name.map(|name| format!("{name} · ")).unwrap_or_default());
        let body = if failed {
            let detail = first_line(run.detail.as_deref().unwrap_or_default(), 400);
            format!(
                "{}{}",
                if run.status == "Needs you" { "Failed: ".to_owned() } else { format!("{}: ", run.status) },
                if detail.is_empty() { "Open Botkins for details.".to_owned() } else { detail }
            )
        } else {
            let text = at.and_then(|index| bk_core::rules::answer_at(chat, index)).map(|answer| answer.text).unwrap_or_default();
            let said = js::trim(&text).to_owned();
            if said.is_empty() { "Finished.".to_owned() } else { said }
        };
        Some(RoutineNotice { marker: Vec::new(), send: Some((title, body, targets.clone())) })
    }

    /// A workflow Notification step's channel destinations. One result for each destination.
    pub async fn notify_workflow_step(&self, ws: &Arc<Workspace>, targets: &[Value], title: &str, body: &str, run_id: &str) -> Vec<Value> {
        if targets.is_empty() {
            return Vec::new();
        }
        if !self.notify_allowed(&ws.read(), "") {
            return targets.iter().map(|target| skipped(target, "quiet")).collect();
        }
        self.notify_many(ws, targets, title, body, run_id).await
    }
}

/// What a finished routine run is to tell, decided under one hold of the state.
struct RoutineNotice {
    /// What the run keeps at once, so a second finish of the same run can't send again.
    marker: Vec<Value>,
    /// The title, the body and the destinations; nothing when the run is only marked.
    send: Option<(String, String, Vec<Value>)>,
}
