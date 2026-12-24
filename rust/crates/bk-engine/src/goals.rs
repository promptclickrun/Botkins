//! A goal of a chat: one objective the bot works on by itself, turn after turn, until it is reached.
//!
//! The harness keeps the loop and its reviewer. The chat keeps what the goal is and how it stands,
//! with a revision that every change moves on, so nothing is done to a goal that isn't the one the
//! person saw.
//!
//! Follows desktop/desktop/chat-goals.mjs.

use std::sync::{Arc, LazyLock};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse, uuid};
use bk_core::{Sent, Turn, Workspace, rules};
use bk_proto::session::call;
use bk_state::State;
use regex::Regex;
use tokio_util::sync::CancellationToken;

use crate::{Inside, TurnEngine, holder::HARNESS, options, plans::supports_goal, turn::command_line};

const STALE: &str = "This goal changed. Reopen it to see the latest version.";

/// What the bot works on, as one text.
pub(crate) fn objective(goal: &impl Json) -> String {
    let links = goal.texts("links");
    let links = if links.is_empty() { String::new() } else { format!("Links:\n{}", links.join("\n")) };
    [goal.text("title").unwrap_or_default(), goal.text("description").unwrap_or_default(), &links]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Ends the goal's own turn's hold on it: it is paused, or complete.
pub(crate) fn settle(state: &mut State, chat: &str, run: &str, status: &str, reason: &str) -> bool {
    let revision = state.run(run).map(|run| run.extra.at("goalRevision").clone()).unwrap_or_default();
    let Some(chat) =
        state.chat(chat).filter(|chat| chat.extra.at("chatGoal").text("status") == Some("active") && chat.extra.at("chatGoal").at("revision") == &revision)
    else {
        return false;
    };
    let id = chat.id.clone();
    if let Some(chat) = state.chat_mut(&id) {
        let goal = chat.extra.object_mut("chatGoal");
        goal.put("status", status);
        goal.put("revision", uuid());
        if !reason.is_empty() {
            goal.put("reason", js::head(reason, 1000));
        }
    }
    true
}

impl TurnEngine {
    /// `/goal`: shows how it stands, or starts, pauses, resumes and stops it.
    pub(crate) fn goal_command(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, text: &str, given: &Map) -> Result<Sent> {
        static GOAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)^/goal(?:\s+(.+))?$").expect("a fixed pattern"));
        static QUOTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?s)^(?:"(.*)"|'(.*)')$"#).expect("a fixed pattern"));
        let others = ["from", "taskId", "panelId", "reaction", "proactiveCheck", "workflowRunId", "recipeEvent"];
        let interactive =
            given.yes("allowScript") && given.at("author").filled("memberId").is_none() && given.list("also").is_empty() && given.at("scheduleId").is_null();
        if !interactive || others.iter().any(|key| given.truthy(key)) {
            refuse!("Only the owner can run /goal in an interactive chat.");
        }
        if !given.list("attachments").is_empty() || !given.list("mentions").is_empty() || given.truthy("quote") {
            refuse!("Send attachments separately. Add reference links in the goal editor.");
        }
        let arg = GOAL.captures(js::trim(text)).and_then(|found| found.get(1)).map(|arg| js::trim(arg.as_str()).to_owned()).unwrap_or_default();
        let current = {
            let state = ws.read();
            rules::chat(&state, id)?.extra.at("chatGoal").clone()
        };
        if arg.is_empty() {
            let mut state = ws.write();
            if !supports_goal(rules::chat(&state, id)?) {
                refuse!("Choose a Botkins chat to use /goal.");
            }
            let line = if current.is_object() {
                format!("Goal {}: {}", current.text("status").unwrap_or_default(), objective(&current))
            } else {
                "Use /goal followed by an objective, or choose Start goal in the chat menu.".into()
            };
            if let Some(chat) = state.chat_mut(id) {
                chat.messages.push(command_line(None, None, &line));
            }
            return Ok(Sent::default());
        }
        let action = arg.to_lowercase();
        let mut change = Map::new();
        if ["pause", "resume", "stop", "clear"].contains(&action.as_str()) {
            if !current.is_object() {
                refuse!("This chat has no goal.");
            }
            change.put("action", if action == "clear" { "stop" } else { &action });
        } else {
            let words = QUOTED.captures(&arg).and_then(|found| found.get(1).or(found.get(2))).map_or(arg.as_str(), |words| words.as_str());
            let mut lines = words.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line));
            change.put("action", "start");
            change.put("title", lines.next().unwrap_or_default());
            change.put("description", lines.collect::<Vec<_>>().join("\n"));
            change.put("links", Vec::<Value>::new());
        }
        change.set("expected", current.text("revision"));
        let (engine, ws, id, given) = (self.clone(), ws.clone(), id.to_owned(), given.clone());
        Ok(self.later(async move { engine.change_goal(&ws, &id, change, &given).await }))
    }

    /// Changes a chat's goal: `{ action, expected?, title?, description?, links?, agent? }`, already
    /// checked. One change at a time.
    pub async fn change_goal(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, change: Map, given: &Map) -> Result<()> {
        {
            let state = ws.read();
            let chat = rules::chat(&state, id)?;
            rules::assert_access(&state, chat, rules::bots_of(&state, chat)?)?;
        }
        if !self.changing_goals.lock().insert(id.to_owned()) {
            refuse!("A goal change is already in progress.");
        }
        let changed = self.change_goal_now(ws, id, change, given).await;
        self.changing_goals.lock().remove(id);
        changed
    }

    async fn change_goal_now(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, change: Map, given: &Map) -> Result<()> {
        let action = change.text("action").unwrap_or_default().to_owned();
        let goal_of = |state: &State| state.chat(id).map(|chat| chat.extra.at("chatGoal").clone()).unwrap_or_default();
        let mut previous = goal_of(&ws.read());
        let status = previous.text("status").unwrap_or_default().to_owned();
        if change.text("expected") != previous.text("revision") {
            refuse!("{STALE}");
        }
        if !ws.read().chat(id).is_some_and(supports_goal) {
            refuse!("Choose a Botkins chat to use /goal.");
        }
        match action.as_str() {
            "start" if previous.is_object() && status != "complete" => refuse!("Edit or stop this chat’s goal before starting another."),
            "resume" if status != "paused" => refuse!("Only a paused goal can resume."),
            "pause" if status != "active" => refuse!("Only an active goal can pause."),
            "edit" if status == "complete" => refuse!("Start a new goal after completion."),
            _ => {}
        }
        let edits_active = action == "edit" && status == "active";
        let own = |turn: &Arc<Turn>| turn.run(&ws.read(), |run| run.extra.at("goalRevision") == previous.at("revision")).unwrap_or(false);
        if status == "active"
            && let Some(turn) = ws.active.get(id).filter(own)
        {
            // The loop at the harness ends first, so nothing of the old goal runs on.
            if !ws.active.is(&turn) || !settle(&mut ws.write(), id, &turn.run_id, "paused", "") {
                refuse!("{STALE}");
            }
            previous = goal_of(&ws.read());
            self.stop_chat(ws, id, &Map::new()).await?;
            // Its turn has to be out of the chat.
            let _ = self.lock_of(id).lock().await;
            if goal_of(&ws.read()) != previous {
                refuse!("{STALE}");
            }
        }
        if action == "stop" {
            let session = {
                let state = ws.read();
                let chat = rules::chat(&state, id)?;
                match previous.at("agent").text("botId") {
                    Some(bot) => {
                        let member = chat.extra.at("members").at(bot).at("sessions").at(HARNESS).filled("ref").map(str::to_owned);
                        member.unwrap_or_else(|| rules::member_session(chat, bot))
                    }
                    None => {
                        let own = chat.extra.at("sessions").at(HARNESS).filled("ref").map(str::to_owned);
                        own.or_else(|| chat.session_id.clone()).unwrap_or_else(|| id.to_owned())
                    }
                }
            };
            let _ = self.harness.call(call::CLEAR_GOAL, json!({"sessionId": session}), CancellationToken::new()).await;
            let mut state = ws.write();
            if goal_of(&state) != previous {
                refuse!("{STALE}");
            }
            if let Some(chat) = state.chat_mut(id) {
                chat.extra.shift_remove("chatGoal");
            }
            return Ok(());
        }
        let paused = action == "pause" || (action == "edit" && !edits_active);
        let mut next = if action == "start" { Map::new() } else { previous.as_object().cloned().unwrap_or_default() };
        for key in ["title", "description", "links"] {
            if change.has(key) {
                next.put(key, change.at(key).clone());
            }
        }
        next.put("id", if action == "start" { json!(uuid()) } else { previous.at("id").clone() });
        next.put("revision", uuid());
        next.put("status", if paused { "paused" } else { "active" });
        next.shift_remove("reason");
        let project = {
            let mut state = ws.write();
            let chat = rules::chat(&state, id)?;
            if !paused {
                if ws.active.has(id) || self.is_compacting(id) {
                    refuse!("Wait for the current reply to finish before starting a goal.");
                }
                if chat.mode.as_deref() == Some("plan") || chat.extra.truthy("planning") {
                    refuse!("Leave Plan mode before starting a goal.");
                }
            }
            let project = chat.extra.yes("projectChat");
            if let Some(chat) = state.chat_mut(id) {
                chat.extra.put("chatGoal", Value::Object(next.clone()));
            }
            project
        };
        if paused {
            return Ok(());
        }
        let agent = if action == "start" {
            [change.at("agent"), given.at("agent")].into_iter().find(|agent| agent.is_object()).cloned()
        } else {
            options::present(previous.at("agent"))
        };
        let mut send = Map::new();
        send.put("goalRevision", next.at("revision").clone());
        send.put("goalResume", action == "resume");
        send.set("agent", agent.filter(|_| project));
        for key in ["clientMessageId", "tz", "notify"] {
            send.set(key, options::present(given.at(key)));
        }
        let sent = self.send_with(ws, id, &format!("/goal {}", objective(&next)), send, Inside::default());
        let mut state = ws.write();
        let run = match sent {
            Ok(sent) => sent.run,
            Err(error) => {
                if let Some(chat) = state.chat_mut(id) {
                    chat.extra.set("chatGoal", Some(previous).filter(Value::is_object));
                }
                return Err(error);
            }
        };
        if project {
            let picked = run.and_then(|run| state.run(&run)).map(|run| run.extra.at("agent").clone()).filter(Value::is_object);
            if let Some(chat) = state.chat_mut(id) {
                let agent = picked.unwrap_or_else(|| json!({"botId": chat.extra.text("lastAgent").unwrap_or(&chat.bot_id)}));
                chat.extra.object_mut("chatGoal").put("agent", agent);
            }
        }
        Ok(())
    }

    /// The goal this turn works on, as the harness takes it.
    pub(crate) fn goal_for(&self, ws: &Workspace, turn: &Turn) -> Result<Option<Value>> {
        let state = ws.read();
        let Some(run) = state.run(&turn.run_id).filter(|run| run.extra.truthy("goalRevision")) else { return Ok(None) };
        let goal = state.chat(&turn.chat_id).map(|chat| chat.extra.at("chatGoal").clone()).unwrap_or_default();
        if goal.at("revision") != run.extra.at("goalRevision") || goal.text("status") != Some("active") {
            return Err(Error::new(STALE));
        }
        Ok(Some(json!({"objective": objective(&goal), "resume": run.extra.truthy("goalResume")})))
    }

    /// The harness's reviewer says how the goal stands.
    pub(crate) fn goal_moved(&self, ws: &Workspace, turn: &Turn, data: &Value) {
        if turn.is_live()
            && let Some(status) = data.text("status").filter(|status| matches!(*status, "paused" | "complete"))
        {
            settle(&mut ws.write(), &turn.chat_id, &turn.run_id, status, data.text("reason").unwrap_or_default());
        }
    }

    /// A goal's turn is over without a verdict: the goal waits for the person.
    pub(crate) fn pause_goal(&self, state: &mut State, chat: &str, run: &str) {
        let Some(reason) = state.run(run).filter(|run| run.extra.truthy("goalRevision")).map(|run| run.detail.clone().unwrap_or_default()) else { return };
        settle(state, chat, run, "paused", &reason);
    }
}
