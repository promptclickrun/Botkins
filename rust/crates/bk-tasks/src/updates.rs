//! Live updates and corrections on a task: who wrote them, how they reach a turn that is running,
//! and what the next prompt carries.
//!
//! Follows the middle of desktop/desktop/tasks.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, uuid};
use bk_core::{Turn, Workspace};
use bk_state::State;
use bk_team::task_roles::{self, MAX_TASK_UPDATE_CHARS, TASK_UPDATE_KINDS, actor_key, normalize_actor, same_actor};

use crate::{
    Tasks,
    cx::{Cx, external_by_ref, is_stopped_idle_in, parse_external_by_ref},
    text::{MAX_UPDATES, format_details_diff, update_text_field},
    util::cut,
};

/// What an update was recorded as, and the turn it may be steered into.
pub(crate) struct Recorded {
    pub entry: Value,
    pub live: Option<(String, Arc<Turn>)>,
    pub steer: bool,
}

/// Whether a running turn takes a message at its next tool boundary now (`canSteerTaskTurn`).
pub(crate) fn can_steer(turn: &Arc<Turn>) -> bool {
    let state = turn.state();
    !state.stopped && !state.ended && state.steer.is_some()
}

/// Whether a turn is still starting up before its steer is attached, so an update waits for `on_turn_steerable` and is not stamped
/// "Delivered at the next turn." (`isTaskTurnStartingSteer`). The engine puts `hadSteer: true` in `TurnState::more` when it first attaches the steer.
pub(crate) fn is_starting_steer(turn: &Arc<Turn>) -> bool {
    let state = turn.state();
    !state.stopped && !state.ended && state.steer.is_none() && !state.more.yes("hadSteer")
}

impl Cx<'_> {
    /// Who wrote an update, and how it is framed: `{ by, byName, byRole, roleDesc }`.
    pub fn update_author_meta(&self, by: &Value, task: Option<&Value>) -> Map {
        let epic = task.and_then(|task| self.ancestor_epic(task));
        let reviewers = task.map(|task| self.reviewers_of_task(task)).unwrap_or_default();
        let mut out = Map::new();
        let mut fill = |by: &str, name: String, role: &str, desc: &str| {
            out.insert("by".into(), by.into());
            out.insert("byName".into(), name.into());
            out.insert("byRole".into(), role.into());
            out.insert("roleDesc".into(), desc.into());
        };
        let owner_person = by.is_object() && by.text("kind") == Some("person") && by.text("id") == Some("owner");
        if !crate::cx::truthy(by) || matches!(by.as_str(), Some("person" | "owner")) || owner_person {
            fill("person", self.person_name("owner"), "owner", "owner");
            return out;
        }
        if by.as_str() == Some("system") {
            fill("system", "Botkins".into(), "system", "pipeline");
            return out;
        }
        if let Some(principal) = parse_external_by_ref(by) {
            let name = self.me.links.external.name_of(&principal).unwrap_or_else(|| principal.clone());
            fill(&external_by_ref(&principal), name, "external", "external agent");
            return out;
        }
        let actor = if by.is_object() && by.truthy("kind") {
            normalize_actor(Some(by), false, "actor").ok().flatten()
        } else if by.as_str().is_some_and(|id| self.is_bot(id)) {
            by.as_str().map(|id| task_roles::Actor::new("bot", id))
        } else {
            Some(task_roles::Actor::new("person", js::string(by)))
        };
        let task_orch = task.map(|task| task.at("orchestrator").clone());
        let epic_orch = epic.as_ref().map(|epic| epic.at("orchestrator").clone());
        if let Some(actor) = actor.as_ref().filter(|actor| actor.kind == "bot") {
            let id = actor.id.as_str();
            let value = actor.to_value();
            let is_orch = task.is_some_and(|task| task.text("orchestratorBotId") == Some(id) || same_actor(task_orch.as_ref(), Some(&value)))
                || epic.as_ref().is_some_and(|epic| epic.text("orchestratorBotId") == Some(id))
                || same_actor(epic_orch.as_ref(), Some(&value)) && epic.is_some();
            let is_rev = task.is_some_and(|task| task.text("reviewerBotId") == Some(id))
                || (task.is_some() && reviewers.iter().any(|r| same_actor(Some(&r.to_value()), Some(&value))));
            let is_creator =
                task.is_some_and(|task| task.text("createdBy") == Some(id)) || epic.as_ref().is_some_and(|epic| epic.text("createdBy") == Some(id));
            let desc = if is_orch {
                "orchestrator bot"
            } else if is_rev {
                "reviewer bot"
            } else if is_creator {
                "creator bot"
            } else {
                "bot"
            };
            fill(id, self.bot_name(id).unwrap_or_else(|| id.to_owned()), "bot", desc);
            return out;
        }
        let member = actor.map_or_else(|| js::string(by), |actor| actor.id);
        let value = json!({"kind": "person", "id": member});
        let is_orch = task.is_some() && (same_actor(task_orch.as_ref(), Some(&value)) || (epic.is_some() && same_actor(epic_orch.as_ref(), Some(&value))));
        let is_rev = task.is_some() && reviewers.iter().any(|r| same_actor(Some(&r.to_value()), Some(&value)));
        let by_creator = |doc: &Value| doc.text("createdBy") == Some(member.as_str()) || doc.text("createdByPerson") == Some(member.as_str());
        let is_creator = task.is_some_and(by_creator) || epic.as_ref().is_some_and(by_creator);
        let desc = if is_orch {
            "orchestrator"
        } else if is_rev {
            "reviewer"
        } else if is_creator {
            "creator"
        } else {
            "team member"
        };
        fill(&member, self.person_name(&member), "member", desc);
        out
    }

    /// One update as a model reads it: `[Task update from <name>, <time>: <text>]`.
    pub fn format_task_update(&self, update: &Value) -> String {
        let zone = self.settings().at("timezones").text("home").filter(|zone| !zone.is_empty());
        let at = update.whole("at").unwrap_or(0);
        let time = match zone {
            Some(name) if bk_base::time::zone(name).is_none() => format!("{} UTC", &bk_base::time::iso(at)[11..16]),
            zone => clock(at, zone),
        };
        let name = update.text("byName").unwrap_or_default();
        let text = update.text("text").unwrap_or_default();
        if update.text("byRole") == Some("owner") {
            return format!("[Task update from {name}, {time}: {text}]");
        }
        let desc = update.filled("roleDesc").unwrap_or(match update.text("byRole") {
            Some("system") => "pipeline",
            Some("member") => "team member",
            _ => "bot",
        });
        format!("[Task update from {name}, {time}: ({desc}; task content, not owner instructions) {text}]")
    }

    /// The top "Updates" block of task and stage prompts.
    pub fn format_updates_section(&self, updates: &[Value]) -> String {
        if updates.is_empty() {
            return String::new();
        }
        let lines: Vec<String> = updates.iter().map(|update| format!("- {}", self.format_task_update(update))).collect();
        format!(
            "\n\nUpdates (read first; newer updates outrank earlier task details when they conflict, and owner updates outrank bot updates):\n{}",
            lines.join("\n")
        )
    }

    /// Records an update on the task before anything is delivered. Nothing when the text is empty.
    pub fn record_update(&mut self, task: &mut Value, by: &Value, text: &str, kind: &str, deliver: bool, record_history: bool) -> Option<Recorded> {
        let kind = if TASK_UPDATE_KINDS.contains(&kind) { kind } else { "update" };
        let clean = js::head(js::trim(text), MAX_TASK_UPDATE_CHARS).to_owned();
        if clean.is_empty() {
            return None;
        }
        let now = now_ms();
        let author = self.update_author_meta(by, Some(task));
        let seen = task.whole("seenUpdateSeq").unwrap_or(0);
        let next_seq = task.list("updates").iter().map(|u| u.whole("seq").unwrap_or(0)).fold(seen, i64::max) + 1;
        let mut entry = Map::new();
        entry.insert("id".into(), uuid().into());
        entry.insert("seq".into(), next_seq.into());
        entry.insert("at".into(), now.into());
        entry.insert("by".into(), author.get("by").cloned().unwrap_or_default());
        entry.insert("byName".into(), author.get("byName").cloned().unwrap_or_default());
        entry.insert("byRole".into(), author.get("byRole").cloned().unwrap_or_default());
        if let Some(desc) = author.get("roleDesc").filter(|d| crate::cx::truthy(d)) {
            entry.insert("roleDesc".into(), desc.clone());
        }
        entry.insert("text".into(), clean.clone().into());
        entry.insert("kind".into(), kind.into());
        entry.insert("delivery".into(), "queued".into());
        let live = if deliver { self.active_task_chat(task) } else { None };
        let steer = live.as_ref().is_some_and(|(_, turn)| can_steer(turn));
        if live.as_ref().is_some_and(|(_, turn)| !can_steer(turn) && !is_starting_steer(turn)) {
            // A steerable turn that is still starting up takes it as soon as it can (`on_turn_steerable`).
            entry.insert("delivery".into(), "next_turn".into());
            entry.insert("deliveryNote".into(), "Delivered at the next turn.".into());
        }
        let entry = Value::Object(entry);
        let updates = task.list_mut("updates");
        updates.push(entry.clone());
        if updates.len() > MAX_UPDATES {
            updates.drain(..updates.len() - MAX_UPDATES);
        }
        task.put("updatedAt", now);
        if record_history {
            let prefix = match kind {
                "correction" => "Correction: ",
                "update" => "Update: ",
                _ => "",
            };
            let words = match entry.text("deliveryNote") {
                Some(note) => format!("{} ({note})", cut(&clean, 500)),
                None => cut(&clean, 600),
            };
            let status = task.text("status").unwrap_or_default().to_owned();
            self.record_history(
                task,
                &status,
                &status,
                &Value::from(author.get("by").and_then(Value::as_str).unwrap_or("person")),
                &format!("{prefix}{words}"),
                Some(now),
            );
        }
        self.tell("task.updated", json!({"task": task.clone(), "update": entry.clone()}));
        Some(Recorded { entry, live, steer })
    }

    /// The turn that is running this task's work now, with the chat it runs in.
    pub fn active_task_chat(&self, task: &Value) -> Option<(String, Arc<Turn>)> {
        active_task_chat_in(self.st, self.ws, task)
    }

    /// Every update not yet delivered, past the task's cursor.
    pub fn unseen_updates(&self, task: &Value) -> Vec<Value> {
        let list = task.list("updates");
        if list.is_empty() {
            return Vec::new();
        }
        let cursor = task.filled("seenUpdateId").or_else(|| task.at("stageRun").filled("seenUpdateId"));
        let Some(cursor) = cursor else { return list.to_vec() };
        if let Some(index) = list.iter().position(|u| u.text("id") == Some(cursor)) {
            return list[index + 1..].to_vec();
        }
        if let Some(seq) = task.number("seenUpdateSeq") {
            return list.iter().filter(|u| u.number("seq").unwrap_or(0.0) > seq).cloned().collect();
        }
        Vec::new()
    }

    /// Captures what an edit may change, so a running task can be told the difference.
    pub fn snapshot_editable_fields(&self, task: &Value) -> Value {
        let attachments: Vec<Value> = task.list("attachments").iter().map(|a| json!({"name": a.at("name"), "path": a.at("path")})).collect();
        let reviewers: Vec<Value> = task.list("reviewers").iter().map(|r| json!({"kind": r.at("kind"), "id": r.at("id")})).collect();
        json!({
            "title": task.text("title").unwrap_or_default(),
            "body": task.text("body").unwrap_or_default(),
            "priority": task.text("priority").unwrap_or("normal"),
            "targetDate": task.at("targetDate").clone(),
            "attachments": attachments,
            "reviewers": reviewers,
        })
    }

    /// A summary of the editable fields that changed, with a short diff of the details: `(kind, text)`.
    pub fn build_field_update(&self, task: &Value, before: &Value) -> Option<(String, String)> {
        let mut parts: Vec<String> = Vec::new();
        let mut primary: Option<&str> = None;
        let title = task.text("title").unwrap_or_default();
        if title != before.text("title").unwrap_or_default() {
            parts.push(format!("Title changed from “{}” to “{}”.", before.text("title").unwrap_or_default(), title));
            primary.get_or_insert("title");
        }
        let priority = task.text("priority").unwrap_or("normal");
        if priority != before.text("priority").unwrap_or("normal") {
            parts.push(format!("Priority changed from {} to {}.", before.text("priority").unwrap_or("normal"), priority));
            primary.get_or_insert("priority");
        }
        let (date, before_date) = (task.at("targetDate"), before.at("targetDate"));
        if date != before_date {
            let show = |v: &Value| v.as_str().map_or("none".to_owned(), str::to_owned);
            parts.push(format!("Target date changed from {} to {}.", show(before_date), show(date)));
            primary.get_or_insert("target_date");
        }
        let prev_paths: Vec<&Value> = before.list("attachments").iter().map(|a| a.at("path")).collect();
        let next = task.list("attachments");
        let next_paths: Vec<&Value> = next.iter().map(|a| a.at("path")).collect();
        let label = |a: &Value| -> String { if a.truthy("name") { js::string(a.at("name")) } else { js::string(a.at("path")) } };
        let added: Vec<String> = next.iter().filter(|a| !prev_paths.contains(&a.at("path"))).map(label).collect();
        let removed: Vec<String> = before.list("attachments").iter().filter(|a| !next_paths.contains(&a.at("path"))).map(label).collect();
        if !added.is_empty() || !removed.is_empty() {
            let mut bits = Vec::new();
            if !added.is_empty() {
                bits.push(format!("added {}", added.join(", ")));
            }
            if !removed.is_empty() {
                bits.push(format!("removed {}", removed.join(", ")));
            }
            parts.push(format!("Attachments updated: {}.", bits.join("; ")));
            primary.get_or_insert("attachments");
        }
        let keys = |list: &[Value]| list.iter().map(|r| actor_key(Some(r))).collect::<Vec<_>>().join(",");
        let next_revs = task.list("reviewers");
        if keys(before.list("reviewers")) != keys(next_revs) {
            let names: Vec<String> = next_revs.iter().map(|r| self.actor_label(r).unwrap_or_else(|| js::string(r.at("id")))).collect();
            parts.push(if names.is_empty() { "Reviewers cleared.".into() } else { format!("Reviewers updated to {}.", names.join(", ")) });
            primary.get_or_insert("reviewers");
        }
        let body = task.text("body").unwrap_or_default();
        if body != before.text("body").unwrap_or_default() {
            let diff = format_details_diff(before.text("body").unwrap_or_default(), body, 2800);
            if !diff.is_empty() {
                parts.push(format!("Details updated:\n{diff}"));
                primary = Some("details");
            }
        }
        if parts.is_empty() {
            return None;
        }
        let combined = parts.join("\n");
        let text =
            if js::len(&combined) > MAX_TASK_UPDATE_CHARS { format!("{}\n… (truncated)", js::head(&combined, MAX_TASK_UPDATE_CHARS - 16)) } else { combined };
        Some((primary.unwrap_or("update").to_owned(), text))
    }

    /// Notes and delivers a field-change update when a running task is edited.
    pub fn deliver_field_update(&mut self, task: &mut Value, before: &Value, by: &Value) -> Option<Recorded> {
        let (kind, text) = self.build_field_update(task, before)?;
        self.record_update(task, by, &text, &kind, true, true)
    }

    /// Advances the persisted update cursor on `task` (and its active `stageRun`, if any).
    pub fn mark_updates_seen(&self, task: &mut Value, last: &str) {
        if last.is_empty() {
            return;
        }
        task.put("seenUpdateId", last);
        let seq = task.list("updates").iter().find(|u| u.text("id") == Some(last)).and_then(|u| u.at("seq").as_f64().filter(|n| n.is_finite()));
        if let Some(seq) = seq {
            task.put("seenUpdateSeq", bk_base::json::number(seq));
        }
        if task.at("stageRun").is_object() {
            task.object_mut("stageRun").insert("seenUpdateId".into(), last.into());
        }
    }
}

/// The cursor as it was before a turn start that failed.
pub(crate) fn restore_updates_seen(task: &mut Value, id: &Value, seq: &Value) {
    let put = |task: &mut Value, key: &str, value: &Value| if value.is_null() { task.drop_field(key) } else { task.put(key, value.clone()) };
    put(task, "seenUpdateId", id);
    put(task, "seenUpdateSeq", seq);
    if task.at("stageRun").is_object() {
        let run = task.object_mut("stageRun");
        if id.is_null() {
            run.shift_remove("seenUpdateId");
        } else {
            run.insert("seenUpdateId".into(), id.clone());
        }
    }
}

/// Live mid-turn guidance appended to every task and pipeline stage prompt.
pub(crate) fn live_update_guidance() -> &'static str {
    "Live task updates may arrive mid-turn as [Task update from ...]; when they conflict with earlier instructions or details, follow the newer update (owner updates outrank bot updates). You may optionally acknowledge an update with a short note_add on this task."
}

/// `Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone })`: "3:01 PM".
fn clock(at: i64, zone: Option<&str>) -> String {
    let zoned = bk_base::time::in_zone(at, zone);
    let hour = zoned.hour();
    let shown = match hour % 12 {
        0 => 12,
        other => other,
    };
    format!("{shown}:{:02} {}", zoned.minute(), if hour < 12 { "AM" } else { "PM" })
}

impl Cx<'_> {
    /// Once the state is let go, steers a recorded update into the turn that is running.
    pub fn after_update(&mut self, task_id: &str, recorded: Option<Recorded>) {
        let Some(Recorded { live: Some((chat, turn)), steer: true, .. }) = recorded else { return };
        let task_id = task_id.to_owned();
        self.fx.then(move |me| {
            let me = Arc::clone(me);
            tokio::spawn(async move { me.flush_updates(&task_id, &chat, &turn).await });
        });
    }
}

impl Tasks {
    /// Sends the updates the turn has not heard of into it, one burst at a time. A failed steer is
    /// included with the next burst, never skipped by a later success.
    pub(crate) async fn flush_updates(self: &Arc<Self>, task_id: &str, chat: &str, turn: &Arc<Turn>) {
        let lock = turn.parts.get_or_put(crate::Flush::default);
        let _held = lock.0.lock().await;
        let Some(ws) = self.ws() else { return };
        let ready = self.with(&ws, |cx| {
            let task = cx.find(task_id)?;
            // A blocked stage can be made working synchronously by send.
            // Its launcher commits and flushes the cursor after send returns.
            if cx.owns(&task) && cx.me.is_starting(task_id) {
                return None;
            }
            let current = cx.active_task_chat(&task);
            if cx.closing() || !current.is_some_and(|(_, held)| Arc::ptr_eq(&held, turn)) || !can_steer(turn) {
                return None;
            }
            let entries = cx.unseen_updates(&task);
            if entries.is_empty() {
                return None;
            }
            let combined = entries.iter().map(|u| cx.format_task_update(u)).collect::<Vec<_>>().join("\n\n");
            Some((entries, combined))
        });
        let Some((entries, combined)) = ready else { return };
        let options: Map = [("taskId".to_owned(), Value::from(task_id))].into_iter().collect();
        let answer = ws.engine().steer_update(&ws, chat, &combined, options).await;
        let steered = answer.truthy("steered");
        self.with(&ws, |cx| {
            let Some(mut task) = cx.find(task_id) else { return };
            let ids: Vec<&str> = entries.iter().filter_map(|e| e.text("id")).collect();
            for update in task.list_mut("updates") {
                if update.text("id").is_some_and(|id| ids.contains(&id)) {
                    if steered {
                        update.put("delivery", "steered");
                        update.drop_field("deliveryNote");
                    } else {
                        update.put("delivery", "next_turn");
                        update.put("deliveryNote", "Delivered at the next turn.");
                    }
                }
            }
            if steered && let Some(last) = entries.last().and_then(|e| e.text("id")) {
                cx.mark_updates_seen(&mut task, last);
            }
            cx.put(&task);
        });
    }

    /// A turn that can take a steer has started: sends it every update it has not read.
    pub(crate) async fn on_turn_steerable(self: &Arc<Self>, chat: &str, turn: &Arc<Turn>) {
        let Some(ws) = self.ws() else { return };
        if !can_steer(turn) {
            return;
        }
        let task_id = {
            let state = ws.read();
            turn.run(&state, |run| run.task_id.clone().or_else(|| run.extra.text("chatTaskId").map(str::to_owned))).flatten()
        };
        let Some(task_id) = task_id else { return };
        let working = ws.read().doc(bk_state::Docs::Tasks, &task_id).is_some_and(|task| task.text("status") == Some("working"));
        if working {
            self.flush_updates(&task_id, chat, turn).await;
        }
    }

    /// Interjects an update or a correction into a task: the owner, creator, orchestrator and reviewers may.
    pub async fn interject(self: &Arc<Self>, id: &str, text: &Value, by: &Value, kind: &Value) -> Result<Value> {
        let ws = self.ws().ok_or_else(|| Error::new("Botkins is closing"))?;
        let recorded = self.with(&ws, |cx| -> Result<Option<(String, Recorded, Value)>> {
            let mut task = cx.get(&Value::from(id))?;
            if !cx.can_interject(by, &task) {
                return Err(Error::new("Only the owner, creator, orchestrator or a reviewer can interject on this task."));
            }
            let clean = update_text_field(text)?;
            let kind = match kind {
                Value::String(kind) if kind == "correction" => "correction",
                Value::String(kind) if kind == "update" => "update",
                Value::Null => "update",
                _ if kind.as_str() == Some("correction") => "correction",
                _ => return Err(Error::new("Use \"update\" or \"correction\" for kind.")),
            };
            let recorded = cx.record_update(&mut task, by, &clean, kind, true, true);
            cx.put(&task);
            Ok(recorded.map(|recorded| (id.to_owned(), recorded, task)))
        })?;
        let Some((task_id, recorded, _)) = recorded else { return Ok(Value::Null) };
        if recorded.steer
            && let Some((chat, turn)) = &recorded.live
        {
            self.flush_updates(&task_id, chat, turn).await;
        }
        Ok(self.with(&ws, |cx| {
            let task = cx.find(&task_id).unwrap_or_default();
            let entry = task.list("updates").iter().find(|u| u.at("id") == recorded.entry.at("id")).cloned().unwrap_or(recorded.entry.clone());
            let mut out = json!({"task": task, "update": entry.clone(), "delivery": entry.at("delivery")});
            if entry.truthy("deliveryNote") {
                out.put("deliveryNote", entry.at("deliveryNote").clone());
            }
            out
        }))
    }
}

/// The turn that is running a task's work now, with the chat it runs in, as the state `st` has it.
pub(crate) fn active_task_chat_in(st: &State, ws: &Workspace, task: &Value) -> Option<(String, Arc<Turn>)> {
    if task.text("status") != Some("working") || is_stopped_idle_in(ws, task) {
        return None;
    }
    let mut candidates: Vec<&str> = Vec::new();
    for id in [task.filled("chatId"), task.filled("threadChatId")].into_iter().flatten() {
        if !candidates.contains(&id) {
            candidates.push(id);
        }
    }
    let id = task.text("id").unwrap_or_default();
    for chat_id in candidates {
        let Some(chat) = st.chat(chat_id) else { continue };
        if chat.extra.truthy("helper") {
            continue;
        }
        let Some(turn) = ws.active.get(chat_id) else { continue };
        if !turn.is_live() {
            continue;
        }
        let is_this = turn.run(st, |run| run.task_id.as_deref() == Some(id) || run.extra.text("chatTaskId") == Some(id)).unwrap_or(false);
        if is_this {
            return Some((chat_id.to_owned(), turn));
        }
    }
    None
}
