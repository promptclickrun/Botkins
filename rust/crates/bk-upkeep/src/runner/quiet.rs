//! The quiet moment: a chat that had enough of the owner's own words and then went quiet is read
//! once (`analyzeChatActivity`, `onTurn`, `flushQuietChat`, `scheduleDebounced`).

use std::sync::{Arc, LazyLock};

use bk_base::{Json, Result, Value, json};
use bk_core::Workspace;
use bk_memory::{
    guard::{OWNER_SCOPE, is_owner_only_chat},
    live::Live,
};
use bk_models::usage::day_key;
use bk_state::{Message, Run};
use fancy_regex::Regex;

use super::{Debounced, QUIET_MAX_RUNS_PER_DAY, QUIET_OWNER_CHARS, QUIET_OWNER_MESSAGES, Upkeep, run::RunOptions, state::pass_key};
use crate::{
    jsre::{re, test},
    memory::owner_typed,
    passes::Cadence,
};

static CORRECTION_HINT: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(no[,!.\s]+(?:don'?t|do not|stop|never|that'?s|it'?s|i said|i meant|actually|not)|that'?s wrong|you got .* wrong|i already told you|i didn'?t ask|wrong (?:file|person|recipient|channel|bot|time)|undo that|don'?t do that|stop doing that)\b",
        "i",
    )
});
static PREFERENCE_HINT: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(from now on|in the future|going forward|always (?:use|give|show|put|write|keep|send|reply)|never (?:use|give|show|put|write|keep|send|reply|mention)|i prefer|please (?:always|never)|keep replies|remember (?:that|to))\b",
        "i",
    )
});
/// What a bad turn cost the person (`COSTLY` of the hill climber).
static COSTLY: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(wrong (person|recipient|address|account|email|number|channel|calendar)|(sent|emailed|messaged|texted) (it |that |this )?to the wrong|(lost|deleted|overwrote|wiped|erased) (my|all|the) (work|files?|changes|data|notes|emails?|draft)|wasted (an|another|the|my|\d+) (hour|hours|day|afternoon|morning)|double[- ]?(charged|booked|paid))\b",
        "",
    )
});

/// What a chat holds since it was last read.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Activity {
    pub eligible: bool,
    pub substantial: bool,
    pub owner_messages: usize,
    pub owner_chars: usize,
    pub has_signal: bool,
    pub last_message_time: i64,
    pub last_message_index: usize,
}

fn set(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// Why a message is not the owner's own words (`botWritten` of the hill climber): nothing when it is.
pub(crate) fn bot_written(chat: &bk_state::Chat, run: &Run, message: &Message, proactive_check: bool) -> Option<&'static str> {
    if set(&run.field("hillClimber")) || set(&run.field("upkeep")) {
        return Some("own");
    }
    if set(&chat.field("temporary")) {
        return Some("temporary");
    }
    if ["helper", "subagent", "hostDispatch"].iter().any(|key| set(&chat.field(key))) {
        return Some("helper");
    }
    if !run.field("panelId").is_null() || set(&chat.field("panelId")) {
        return Some("panel");
    }
    if set(&run.field("proactive")) || proactive_check || run.extra.at("recovery").truthy("proactiveCheck") {
        return Some("proactive");
    }
    if set(&run.field("reaction")) {
        return Some("reaction");
    }
    if !run.field("scheduleId").is_null() || bk_core::people::is_routine_chat(chat) {
        return Some("routine");
    }
    if set(&run.field("taskId")) || set(&run.field("taskReviewId")) {
        return Some("task");
    }
    if set(&run.field("workflowRunId")) || set(&chat.field("workflowId")) {
        return Some("workflow");
    }
    if set(&chat.field("channel")) {
        return Some("channel");
    }
    if set(&message.field("from")) {
        return Some("bot");
    }
    if message.extra.at("author").filled("memberId").is_some_and(|member| member != "owner") {
        return Some("member");
    }
    if chat.field("createdBy").as_str().is_some_and(|by| !by.is_empty() && by != "owner") {
        return Some("member");
    }
    None
}

impl Upkeep {
    /// Whether the chat holds enough of the owner's words since its cursor. The state is held only to
    /// copy what is needed; the messages are read from a clone of the rows.
    pub fn analyze_chat(&self, ws: &Workspace, chat_id: &str) -> Option<(Activity, String)> {
        self.analyze(ws, chat_id, false)
    }

    fn analyze(&self, ws: &Workspace, chat_id: &str, decision: bool) -> Option<(Activity, String)> {
        let cursor = self.cursor(chat_id);
        let since_time = cursor.number("lastConsolidatedTime").unwrap_or(0.0) as i64;
        let since_index = cursor.number("lastConsolidatedIndex").unwrap_or(0.0) as usize;
        let signal_cutoff = since_time.max(cursor.number("consolidatedAt").unwrap_or(0.0) as i64);
        let (chat, eligible) = {
            let state = ws.read();
            let chat = state.chat(chat_id)?.clone();
            let live = Live::new(ws, &state);
            let eligible = is_owner_only_chat(&live, &chat) && (!self.links.policy.enabled() || self.enabled_in(&state, Some(&chat.bot_id), None));
            (chat, eligible)
        };
        let bot = chat.bot_id.clone();
        if !eligible {
            return Some((Activity::default(), bot));
        }
        let rows = &chat.messages;
        let total = rows.len();
        let mut last_time = rows.last().and_then(|m| m.time).unwrap_or(0);
        let (mut owner_messages, mut owner_chars, mut has_signal) = (0usize, 0usize, false);
        let mut end = total;
        let floor = if since_time > 0 { 0 } else { since_index.min(total) };
        // A timer only needs the decision. A caller asking for counts gets exact totals.
        // Read a page outside the state and keep only the eligible references for this page.
        let empty = Run::default();
        'pages: while end > floor {
            let start = end.saturating_sub(64).max(floor);
            let page = rows.read_window(start, end);
            let stop = if since_time > 0 { page.iter().rposition(|m| m.time.unwrap_or(0) <= since_time).map(|at| at + 1) } else { None };
            let fresh = &page[stop.unwrap_or(0)..];
            last_time = last_time.max(fresh.iter().filter_map(|m| m.time).max().unwrap_or(0));
            let candidates: Vec<_> = {
                let state = ws.read();
                let reviewable = self.links.hill.memory_filter(&state, &bot);
                fresh
                    .iter()
                    .rev()
                    .filter(|m| {
                        if m.role != "user" || !owner_typed(m) || !reviewable(&chat, m) {
                            return false;
                        }
                        let run = m.run_id.as_deref().and_then(|id| state.run(id)).unwrap_or(&empty);
                        bot_written(&chat, run, m, false).is_none()
                    })
                    .collect()
            };
            for message in candidates {
                let text = message.text.as_deref().or_else(|| message.extra.text("content")).unwrap_or_default();
                owner_messages += 1;
                owner_chars += bk_base::js::len(text);
                if decision && (owner_messages >= QUIET_OWNER_MESSAGES || owner_chars >= QUIET_OWNER_CHARS) {
                    break 'pages;
                }
                if !has_signal && (test(&COSTLY, text) || test(&CORRECTION_HINT, text) || test(&PREFERENCE_HINT, text)) {
                    has_signal = true;
                    if decision {
                        break 'pages;
                    }
                }
            }
            if stop.is_some() {
                break;
            }
            end = start;
        }
        if owner_messages > 0 && !has_signal && !bot.is_empty() {
            let epoch = self.links.policy.epoch();
            has_signal = self.links.hill.signals(&bot).iter().any(|signal| {
                signal.text("chat") == Some(chat_id)
                    && (!self.links.policy.enabled() || signal.number("epoch") == Some(epoch as f64))
                    && signal.number("t").unwrap_or(0.0) as i64 > signal_cutoff
                    && (matches!(signal.text("kind"), Some("correction" | "preference" | "costly")) || signal.at("costly") == &Value::Bool(true))
            });
        }
        let substantial = owner_messages >= QUIET_OWNER_MESSAGES || owner_chars >= QUIET_OWNER_CHARS || has_signal;
        Some((Activity { eligible: true, substantial, owner_messages, owner_chars, has_signal, last_message_time: last_time, last_message_index: total }, bot))
    }

    /// A turn is over. Turns upkeep or Proactive ran themselves never count.
    pub(crate) fn turn_over(&self, ws: &Arc<Workspace>, chat: &str, run: &str) {
        if self.is_closed() {
            return;
        }
        let own = {
            let state = ws.read();
            state.runs().iter().find(|held| held.id == run).is_some_and(|run| {
                ["upkeep", "hillClimber", "proactive"].iter().any(|key| set(&run.field(key))) || run.extra.at("recovery").truthy("proactiveCheck")
            })
        };
        if !own {
            self.on_turn(chat);
        }
    }

    /// Notes a finished turn of a chat, and sets the time when it will have been quiet long enough.
    pub fn on_turn(&self, chat_id: &str) -> bool {
        let Ok(ws) = self.workspace() else { return false };
        let now = self.now();
        if self.is_closed() || !self.global_enabled(&ws.read()) {
            return false;
        }
        let Some((activity, bot)) = self.analyze(&ws, chat_id, true) else { return false };
        if !activity.eligible || !activity.substantial {
            return false;
        }
        if !bot.is_empty() && !self.enabled_for(Some(&bot), None) {
            return false;
        }
        let last = if activity.last_message_time > 0 { activity.last_message_time } else { now };
        let due = now.max(last + self.options.quiet_debounce_ms);
        self.timers.lock().quiet.insert(chat_id.to_owned(), due);
        self.poke();
        true
    }

    fn requeue(&self, chat_id: &str, at: i64) {
        self.timers.lock().quiet.insert(chat_id.to_owned(), at);
        self.poke();
    }

    /// Runs the quiet-moment passes for a chat that stayed quiet, at most 6 times a day and 20 minutes apart.
    pub async fn flush_quiet_chat(self: &Arc<Self>, chat_id: &str) -> Result<Value> {
        let ws = self.workspace()?;
        let now = self.now();
        let (bot, zone) = {
            let state = ws.read();
            let Some(chat) = state.chat(chat_id) else { return Ok(json!({"ok": false, "skipped": "chat-not-found"})) };
            (chat.bot_id.clone(), self.time_zone(&state))
        };
        if bot.is_empty() || !self.enabled_for(Some(&bot), None) {
            return Ok(json!({"ok": false, "skipped": "disabled"}));
        }
        if self.is_on_battery() {
            return Ok(json!({"ok": false, "skipped": "on-battery"}));
        }
        let Some((activity, _)) = self.analyze(&ws, chat_id, true) else { return Ok(json!({"ok": false, "skipped": "chat-not-found"})) };
        if !activity.eligible || !activity.substantial {
            return Ok(json!({"ok": false, "skipped": "not-substantial"}));
        }
        let debounce = self.options.quiet_debounce_ms;
        if activity.last_message_time > 0 && now - activity.last_message_time < debounce {
            self.requeue(chat_id, activity.last_message_time + debounce);
            return Ok(json!({"ok": false, "skipped": "rescheduled-active"}));
        }
        let today = day_key(now, Some(&zone));
        let held = self.saved.lock().quiet_runs.get(&bot).filter(|record| record.text("day") == Some(today.as_str())).cloned();
        let count = held.as_ref().and_then(|record| record.number("count")).unwrap_or(0.0) as i64;
        let last_at = held.as_ref().and_then(|record| record.number("lastAt")).unwrap_or(0.0) as i64;
        if count >= QUIET_MAX_RUNS_PER_DAY {
            return Ok(json!({"ok": false, "skipped": "quiet-daily-limit"}));
        }
        let spacing = self.options.quiet_min_spacing_ms;
        if last_at > 0 && now - last_at < spacing {
            self.requeue(chat_id, last_at + spacing);
            return Ok(json!({"ok": false, "skipped": "quiet-spacing"}));
        }
        let quiet: Vec<_> = self.passes().into_iter().filter(|pass| pass.cadence() == Cadence::QuietMoment).collect();
        if quiet.is_empty() {
            return Ok(json!({"ok": true, "skipped": "no-quiet-passes"}));
        }
        let window = format!("quiet:{chat_id}:{}", if activity.last_message_time > 0 { activity.last_message_time } else { now });
        let epoch = self.links.policy.epoch();
        let (mut results, mut ran_any, mut blocked) = (Vec::new(), false, false);
        for pass in quiet {
            if epoch != self.links.policy.epoch() {
                return Ok(json!({"ok": false, "skipped": "disabled"}));
            }
            let answer = self
                .run_pass(
                    pass.id(),
                    RunOptions {
                        bot_id: Some(bot.clone()),
                        chat_id: Some(chat_id.to_owned()),
                        window: Some(window.clone()),
                        trigger: Some("quiet-moment".into()),
                        force: false,
                    },
                )
                .await?;
            let mut row = json!({"passId": pass.id()});
            for (key, value) in answer.as_object().into_iter().flatten() {
                bk_base::JsonMut::put(&mut row, key, value.clone());
            }
            results.push(row);
            let skipped = answer.text("skipped");
            if matches!(skipped, Some("on-battery" | "disabled" | "bot-busy")) || answer.text("status") == Some("stopped") {
                blocked = true;
                break;
            }
            if answer.at("ok") == &Value::Bool(true) && skipped.is_none() {
                ran_any = true;
            }
        }
        if ran_any && !blocked && epoch == self.links.policy.epoch() {
            let at = self.now();
            self.remember(|saved| {
                saved.chat_cursors.insert(
                    chat_id.to_owned(),
                    json!({
                        "lastConsolidatedTime": if activity.last_message_time > 0 { activity.last_message_time } else { now },
                        "lastConsolidatedIndex": activity.last_message_index,
                        "consolidatedAt": at,
                        "botId": bot.as_str(),
                    }),
                );
                saved.quiet_runs.insert(bot.clone(), json!({"day": today.as_str(), "count": count + 1, "lastAt": at}));
            })?;
        }
        Ok(json!({"ok": ran_any && !blocked, "results": results}))
    }

    /// A caller can check this before reading source files to build a debounce key.
    pub fn can_debounce(&self, pass_id: &str, bot_id: Option<&str>) -> bool {
        !self.is_closed() && self.pass(pass_id).is_some() && (!self.links.policy.enabled() || self.enabled_for(bot_id, Some(pass_id)))
    }

    /// Runs a pass after a delay, once however often it is asked for (the voice digest).
    pub fn schedule_debounced(&self, pass_id: &str, bot_id: Option<&str>, delay_ms: i64, window: Option<String>) -> bool {
        if !self.can_debounce(pass_id, bot_id) {
            return false;
        }
        let scope = bot_id.filter(|id| !id.is_empty()).unwrap_or(OWNER_SCOPE);
        self.timers.lock().debounced.insert(
            pass_key(pass_id, scope),
            Debounced { due: self.now() + delay_ms.max(0), pass_id: pass_id.to_owned(), bot_id: bot_id.map(str::to_owned), window },
        );
        self.poke();
        true
    }
}
