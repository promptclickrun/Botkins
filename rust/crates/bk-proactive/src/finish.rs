//! What happens after a check: its entry in the log and the trace, what the person chose on an alert, what they learned it.
//!
//! Follows `finished`, `act`, `mark`, `feedback`, `learn` and the follow-through half of the `turn` listener of `proactive.mjs`.

use std::collections::HashSet;
use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Result, Value, json, time};
use bk_core::Workspace;
use bk_memory::live::Live;
use bk_memory::preferences::{NEVER, PREFERENCES_FILE, TELL, learn_rule};
use bk_memory::profile_files::read_profile;
use bk_state::State;

use crate::agent::{ACTIONS, ALERTS_KEPT, Agent, LOG_SIZE, OWNER, SNOOZE, config, gate_at, gate_mut, gates, held};
use crate::check::Check;
use crate::learning::{digest, rate_suggestion, remember_suggestion};
use crate::traces::{Store, append_trace};
use crate::util::first_line;

impl Agent {
    /// A run that is not a check was finished: an alert that sent the person to this chat has its result.
    pub fn follow_through(&self, state: &mut State, chat: &str, run_id: &str, status: &str) {
        if status == "Working" {
            return;
        }
        for (bot, person) in gates(state) {
            let mine = gate_at(state, &bot, &person).list("alerts").iter().any(|alert| alert.text("followThrough") == Some(chat) && !alert.truthy("result"));
            if !mine {
                continue;
            }
            let mut done = None;
            if let Some(alert) =
                gate_mut(state, &bot, &person).list_mut("alerts").iter_mut().find(|alert| alert.text("followThrough") == Some(chat) && !alert.truthy("result"))
            {
                alert.put("result", status);
                done = Some(alert.clone());
            }
            if let Some(alert) = done {
                self.reply_finished(state, &bot, &person, &alert, chat, run_id, status);
            }
        }
    }

    /// Under the learning policy, the first turn of a chat an alert opened counts for what it came to. Finishing a reply
    /// is not a verified outcome, so it is never a vote.
    #[allow(clippy::too_many_arguments)]
    fn reply_finished(&self, state: &mut State, bot: &str, person: &str, alert: &Value, chat: &str, run_id: &str, status: &str) {
        let Some(epoch) = self.around.learning_policy() else { return };
        if self.learning_off(state, bot, person) {
            return;
        }
        let Some(of_alert) = alert.filled("runId") else { return };
        let taught = gate_at(state, bot, person)
            .at("learning")
            .list("history")
            .iter()
            .any(|row| row.text("runId") == Some(of_alert) && row.whole("epoch") == Some(epoch));
        let opened = state.chat(chat).is_some_and(|chat| {
            chat.bot_id == bot
                && self.around.owner_only_chat(state, chat)
                && chat.bot_ids.is_none()
                && chat.messages.iter().find(|message| message.role == "user").and_then(|message| message.run_id.as_deref()) == Some(run_id)
        });
        if !taught || !opened || !self.private_delivery(state, bot, Some(alert)) {
            return;
        }
        let outcome = if status == "Completed" { "reply-completed" } else { "incomplete" };
        if let Some(row) = learnt_row(state, bot, person, of_alert) {
            row.put("outcome", outcome);
        }
        self.link_outcome(state, bot, of_alert);
    }

    /// The person wrote an answer to a delivery: what they made of its matter is looked up for the learner (`linkReply`).
    pub fn link_reply(&self, state: &mut State, bot: &str, delivery: &str) {
        if self.around.learning_policy().is_none() || self.learning_off(state, bot, OWNER) {
            return;
        }
        let gate = gate_at(state, bot, OWNER);
        let row = gate.at("learning").list("history").iter().find(|row| row.text("runId") == Some(delivery));
        if row.is_some_and(|row| self.eligible_example(state, bot, gate, row)) {
            self.link_outcome(state, bot, delivery);
        }
    }

    /// Joins an example of the owner's check to what became of its private matter, by the delivery and never by what a
    /// model called it. No summary, title or source id is kept (`linkOutcome`).
    pub fn link_outcome(&self, state: &mut State, bot: &str, run_id: &str) {
        let Some(epoch) = self.around.learning_policy() else { return };
        if self.learning_off(state, bot, OWNER) {
            return;
        }
        let of_epoch =
            gate_at(state, bot, OWNER).at("learning").list("history").iter().any(|row| row.text("runId") == Some(run_id) && row.whole("epoch") == Some(epoch));
        if !of_epoch {
            return;
        }
        let Some(found) = self.around.matter_delivery(run_id, bot) else { return };
        let Some(row) = learnt_row(state, bot, OWNER, run_id) else { return };
        row.drop_field("response");
        let Some((delivery, matter)) = found else { return };
        let same = |key: &str| matter.at(key) == delivery.at(key);
        if !same("hostId") || matter.text("person") != Some(OWNER) || matter.text("botId") != Some(bot) || !same("matterId") {
            return;
        }
        let matter_key = digest(&json!([delivery.at("hostId"), OWNER, bot, delivery.at("matterId")]).to_string());
        let source_key = digest(&json!([matter_key, delivery.at("sourceRevision")]).to_string());
        row.put("matterKey", matter_key);
        row.put("sourceKey", source_key.clone());
        let answer = matter.at("resolution");
        let answered = matter.text("lastDeliveryId") == Some(run_id)
            && answer.text("deliveryId") == Some(run_id)
            && answer.at("matterId") == delivery.at("matterId")
            && answer.at("sourceRevision") == delivery.at("sourceRevision")
            && answer.text("outcome").is_some_and(|outcome| ["intentional", "handled", "corrected", "dismissed", "remind"].contains(&outcome));
        if answered {
            row.put("response", answer.at("outcome").clone());
            row.put("responseKey", digest(&json!([source_key, answer.at("resolutionId"), answer.at("outcome")]).to_string()));
        } else {
            row.drop_field("responseKey");
        }
    }

    /// A check's run ended: what it did goes in the person's log, the owner's trace and the gate's memory of what was raised.
    pub fn finished(&self, ws: &Arc<Workspace>, state: &mut State, run_id: &str, check: Option<&Check>) {
        let Some(run) = state.run(run_id) else { return };
        if run.is_working() {
            return;
        }
        let (status, detail, time_of, finished_at, chat_id) = (run.status.clone(), run.detail.clone(), run.time, run.finished, run.chat_id.clone());
        let delivery = run.extra.at("delivery").clone();
        let silent_run = run.extra.truthy("noOutput") || run.extra.truthy("silent");
        let cost = self.around.run_api_cost(run);
        let Some(chat) = state.chat(&chat_id) else { return };
        let Some((bot, person)) = self.owns(state, chat) else { return };
        if check.is_some_and(|check| check.person() != person) {
            return;
        }
        if gate_at(state, &bot, &person).list("log").iter().any(|entry| entry.text("runId") == Some(run_id)) {
            return;
        }
        let v = check.map_or(&Value::Null, |check| &check.v);
        // Usage is cumulative. Older recovery checkpoints may have recorded a partial cost already.
        if v.truthy("extraCheck") {
            let spent = cost - v.number("charged").unwrap_or(0.0);
            if spent > 0.0 {
                self.around.record_spend(&bot, spent, finished_at.unwrap_or_else(time::now_ms));
            }
        }
        let failed = status != "Completed"
            || (v.truthy("choice") && !bk_base::json::truthy(&delivery))
            || detail.as_deref().is_some_and(|detail| detail.starts_with("Not delivered:"));
        let outcome = if failed {
            "failed"
        } else if v.truthy("silenced") {
            "silenced"
        } else if v.truthy("deferred") {
            "deferred"
        } else if silent_run {
            "silent"
        } else {
            "alerted"
        };
        let now = time::now_ms();
        let completed = check.is_some()
            && !v.truthy("deferred")
            && outcome != "failed"
            && state.chat(&chat_id).is_some_and(|chat| self.current(ws, state, chat, &person, now));
        let check_at = v.whole("at");
        let sweep = v.truthy("sweep");
        if completed && sweep {
            gate_mut(state, &bot, &person).put("lastSweepAt", check_at.unwrap_or(0));
        }
        if sweep && gate_at(state, &bot, &person).truthy("overflow") {
            // Retain the references until a decision. Do not force another full account sweep on every tick if the first attempt failed
            // or could not verify them.
            gate_mut(state, &bot, &person).object_mut("overflow").put("attemptedAt", check_at.unwrap_or(0));
        }
        let keys: Vec<String> = v.texts("keys").into_iter().map(str::to_owned).collect();
        if completed {
            gate_mut(state, &bot, &person).drop_field("overflow");
            // An empty local pass should not wake another bot, but a later sweep can add account context.
            let local_only = person == OWNER && !sweep && outcome == "silent" && v.at("trace").list("candidates").is_empty();
            if sweep && !keys.is_empty() {
                for (other_bot, who) in gates(state) {
                    if who == person
                        && let Some(local) = gate_mut(state, &other_bot, &who).get_mut("localSeen").and_then(Value::as_object_mut)
                    {
                        for key in &keys {
                            local.shift_remove(key);
                        }
                    }
                }
            }
            let at = check_at.unwrap_or(0);
            let gate = gate_mut(state, &bot, &person);
            let seen = if local_only { gate.object_mut("localSeen") } else { gate.object_mut("seen") };
            for key in &keys {
                seen.put(key, at);
            }
            let watches_context = config(state, &bot).is_some_and(|config| config.texts("watch").contains(&"context"));
            let gate = gate_mut(state, &bot, &person);
            if watches_context && let Some(key) = v.filled("contextKey") {
                gate.put("contextKey", key);
            }
            if v.truthy("review") {
                let key = v.at("review").text("key").unwrap_or_default();
                gate.object_mut("seen").put(key, at);
                gate.drop_field("review");
            }
            let next = v.at("nextReview");
            if bk_base::json::truthy(next) {
                let blocked = next.text("key").is_some_and(|key| gate.at("seen").has(key));
                let sooner = gate.at("review").number("at").is_none_or(|held| next.number("at").unwrap_or(f64::MAX) < held);
                if !blocked && (!gate.truthy("review") || sooner) {
                    gate.put("review", next.clone());
                }
            }
        }
        if outcome == "alerted" {
            let pings = self.alerts_today(state, &bot, &person, finished_at.unwrap_or(now)) + 1;
            gate_mut(state, &bot, &person).put("pings", pings);
            if v.truthy("choice") && bk_base::json::truthy(&delivery) {
                // What the person was told about, so a plain reminder for the same thing stays quiet, and what the apps may act on.
                let receipt: Vec<String> = if v.has("receiptKeys") { v.texts("receiptKeys") } else { v.texts("keys") }.into_iter().map(str::to_owned).collect();
                self.receipt(state, &bot, &person, &receipt, check_at.unwrap_or(0));
                let mut alert = json!({"runId": run_id, "at": check_at.unwrap_or(0), "keys": if v.has("alertKeys") { v.at("alertKeys").clone() } else { v.at("keys").clone() }});
                for key in ["fingerprint", "offer", "alternative"] {
                    if bk_base::json::truthy(v.at(key)) {
                        alert.put(key, v.at(key).clone());
                    }
                }
                match delivery.filled("chatId") {
                    Some(chat) => alert.put("chatId", chat),
                    None => alert.put("itemId", delivery.at("itemId").clone()),
                }
                let gate = gate_mut(state, &bot, &person);
                let mut alerts = vec![alert];
                alerts.extend(gate.list("alerts").iter().cloned());
                alerts.truncate(ALERTS_KEPT);
                gate.put("alerts", alerts);
                // Install (and expire) operational receipts before deriving eligible examples.
                let choice = v.at("choice").clone();
                match self.around.learning_policy() {
                    None => remember_suggestion(gate_mut(state, &bot, &person), run_id, &choice, None),
                    Some(epoch) => {
                        if self.training_allowed(state, &bot, v) && self.private_delivery(state, &bot, Some(&delivery)) {
                            let mut example = choice;
                            example.put("epoch", v.at("learningEpoch").clone());
                            let _ = epoch;
                            let eligible = self.eligible_rows(
                                state,
                                &bot,
                                &person,
                                Some(&json!({"runId": run_id, "chatId": delivery.at("chatId"), "itemId": delivery.at("itemId")})),
                            );
                            let rule = |row: &Value| row.text("runId").is_some_and(|id| eligible.contains(id));
                            remember_suggestion(gate_mut(state, &bot, &person), run_id, &example, Some(&rule));
                            self.link_outcome(state, &bot, run_id);
                        }
                    }
                }
            }
        }
        let reply = state.chat(&chat_id).and_then(|chat| {
            chat.messages
                .iter()
                .filter(|m| m.run_id.as_deref() == Some(run_id) && m.role == "assistant" && !m.interim.unwrap_or(false))
                .last()
                .and_then(|m| m.text.clone())
        });
        let silenced = (outcome == "silenced").then(|| {
            let mut out = json!({"stage": v.at("silenced").at("stage")});
            if bk_base::json::truthy(v.at("silenced").at("item")) {
                out.put("matched", v.at("silenced").at("item").clone());
            }
            if bk_base::json::truthy(v.at("silenced").at("error")) {
                out.put("error", v.at("silenced").at("error").clone());
            }
            out
        });
        let filters = v.at("trace").list("filters");
        let candidates = v.at("trace").list("candidates");
        let log_outcome = if outcome == "deferred" { "silent" } else { outcome };
        let decision = if outcome == "deferred" {
            Some(if filters.iter().any(|f| matches!(f.text("name"), Some("quiet_hours" | "active_hours"))) {
                "Waiting for the next allowed check."
            } else {
                "The context or access changed during the check."
            })
        } else if outcome == "silent" && candidates.iter().any(|c| c.text("status") == Some("deduped")) {
            Some("Already delivered.")
        } else if outcome == "silent" && bk_base::json::truthy(v.at("nextReview")) {
            Some("Saved for a follow-up.")
        } else if outcome == "silent" && filters.iter().any(|f| f.text("name") == Some("declined")) {
            Some("The bot decided this could wait.")
        } else {
            None
        };
        let mut entry = json!({"at": check_at.unwrap_or(time_of), "reason": v.text("reason").unwrap_or("check"), "signals": v.whole("signals").unwrap_or(0), "outcome": log_outcome, "runId": run_id});
        if let Some(reply) = reply.filter(|reply| outcome == "alerted" && !reply.is_empty()) {
            entry.put("said", first_line(&reply, 160));
        }
        if let Some(decision) = decision {
            entry.put("decision", decision);
        }
        if let Some(silenced) = silenced {
            for (key, value) in silenced.as_object().into_iter().flatten() {
                entry.put(key, value.clone());
            }
        }
        let gate = gate_mut(state, &bot, &person);
        let log = gate.list_mut("log");
        log.insert(0, entry);
        log.truncate(LOG_SIZE);
        if person == OWNER {
            self.write_trace(ws, state, run_id, &bot, &person, check, outcome, completed, &delivery, time_of);
        }
    }

    /// The owner's trace of a check: what it saw, what it weighed and why it came out as it did. Best-effort: a trace that cannot
    /// be written must not disrupt delivery or the save of the state.
    #[allow(clippy::too_many_arguments)]
    fn write_trace(
        &self,
        ws: &Workspace,
        state: &State,
        run_id: &str,
        bot: &str,
        person: &str,
        check: Option<&Check>,
        outcome: &str,
        completed: bool,
        delivery: &Value,
        time_of: i64,
    ) {
        let v = check.map_or(&Value::Null, |check| &check.v);
        let local = v.list("evidence").iter().map(|e| json!({"tool": format!("local:{}", e.text("kind").unwrap_or_default()), "evidenceId": e.at("id")}));
        let live = v.list("traceSources").iter().map(|s| {
            let mut out = json!({"tool": s.at("tool"), "evidenceId": s.at("evidenceId")});
            if let Some(url) = s.filled("url") {
                out.put("url", url);
            }
            out
        });
        let mut filters: Vec<Value> = v.at("trace").list("filters").to_vec();
        if outcome == "failed" {
            filters.push(json!({"name": "run", "result": "drop", "reason": "run_failed"}));
        }
        // Trace retention is bounded. Keep the cited rows even after a large discovery batch or a wake with a full personal evidence packet.
        let cited: HashSet<String> = v
            .at("trace")
            .list("candidates")
            .iter()
            .flat_map(|c| c.list("refs").iter().filter_map(|id| id.as_str().map(str::to_owned)).collect::<Vec<_>>())
            .collect();
        let mut sources: Vec<Value> = local.chain(live).collect();
        sources.sort_by_key(|source| !cited.contains(source.text("evidenceId").unwrap_or_default()));
        let candidates: Vec<Value> = if completed {
            v.at("trace").list("candidates").to_vec()
        } else {
            v.at("trace")
                .list("candidates")
                .iter()
                .map(|c| {
                    let mut c = c.clone();
                    c.drop_field("title");
                    c.drop_field("body");
                    c
                })
                .collect()
        };
        let mut input = json!({
            "runId": run_id, "at": v.whole("at").unwrap_or(time_of), "person": person, "wakeReason": v.text("reason").unwrap_or("check"), "sweep": v.truthy("sweep"),
            "sources": sources, "candidates": candidates, "filters": filters, "outcome": outcome,
        });
        if bk_base::json::truthy(delivery) {
            let mut to = json!({});
            if let Some(chat) = delivery.filled("chatId") {
                to.put("to", "chat");
                to.put("chatId", chat);
            }
            if let Some(item) = delivery.filled("itemId") {
                to.put("to", "feed");
                to.put("itemId", item);
            }
            input.put("delivery", to);
        }
        let known = |id: &str| state.bot(id).is_some();
        let store = Store { dir: ws.dir(), known: &known };
        if let Err(error) = append_trace(&store, bot, &input, time::now_ms()) {
            tracing::debug!("Proactive trace: {error}");
        }
    }

    /// The runs of what was learnt that may still teach, among those of this person's gate (and one more that is just being kept).
    fn eligible_rows(&self, state: &State, bot: &str, person: &str, extra: Option<&Value>) -> HashSet<String> {
        let gate = gate_at(state, bot, person);
        let mut gate_with = gate.clone();
        if let Some(extra) = extra {
            let alerts = gate_with.list_mut("alerts");
            alerts.push(extra.clone());
        }
        gate.at("learning")
            .list("history")
            .iter()
            .filter(|row| self.eligible_example(state, bot, &gate_with, row))
            .filter_map(|row| row.text("runId").map(str::to_owned))
            .collect()
    }

    /// Only the intended recipient can train their own check. Missing, unrelated and old deliveries have no training example. Votes
    /// replace the earlier vote on that run.
    pub fn feedback(&self, ws: &Workspace, state: &mut State, bot: &str, run_id: &str, person: &str, vote: Option<&str>) {
        if run_id.is_empty()
            || config(state, bot).is_none_or(|config| config.at("people").at(person).is_null())
            || !self.eligible(ws, person, bot)
            || self.learning_off(state, bot, person)
        {
            return;
        }
        let policy = self.around.learning_policy().is_some();
        let eligible = if policy {
            let rows = self.eligible_rows(state, bot, person, None);
            let row = gate_at(state, bot, person).at("learning").list("history").iter().find(|row| row.text("runId") == Some(run_id)).cloned();
            if row.as_ref().is_none_or(|row| !row.text("runId").is_some_and(|id| rows.contains(id))) {
                return;
            }
            Some(rows)
        } else {
            None
        };
        if policy {
            self.link_outcome(state, bot, run_id);
        }
        let gate = gate_mut(state, bot, person);
        if let Some(learning) = gate.get_mut("learning") {
            let rule = |row: &Value| eligible.as_ref().is_some_and(|rows| row.text("runId").is_some_and(|id| rows.contains(id)));
            rate_suggestion(learning, run_id, vote, eligible.is_some().then_some(&rule as &dyn Fn(&Value) -> bool));
        }
    }

    /// A standing rule the person stated in a conversation: "never" adds a topic to "Never tell me about", "always" to "Tell me
    /// about", and either takes it out of the other section. Only a person's own words call this (the memory tool
    /// `proactive_rule`); a one-time dismissal never does.
    pub fn learn(&self, ws: &Workspace, state: &State, bot: &str, rule: &str, topic: &str) -> Result<Value> {
        let ground = Live::new(ws, state);
        let before = read_profile(&ground, bot, PREFERENCES_FILE).map_err(Error::new)?;
        let learned = learn_rule(&before, rule, topic).map_err(Error::new)?;
        if learned.text != before {
            self.save_preferences(&ground, bot, &learned.text, &before).map_err(Error::new)?;
        }
        let mut out = json!({"file": PREFERENCES_FILE, "section": if rule == "never" { NEVER } else { TELL }, "added": learned.added});
        if !learned.removed.is_empty() {
            out.put("removed", learned.removed);
        }
        Ok(out)
    }

    /// Writes what the person chose on the alert where it was delivered, so every window and phone shows it.
    pub fn mark(&self, state: &mut State, alert: &Value, chosen: &str) {
        let mut receipt = json!({"runId": alert.at("runId"), "chosen": chosen});
        if bk_base::json::truthy(alert.at("selected")) {
            receipt.put("selected", alert.at("selected").clone());
        }
        let run_id = alert.text("runId").unwrap_or_default().to_owned();
        let merge = |message: &mut Value, receipt: &Value| {
            let mut held = message.at("alert").clone();
            for (key, value) in receipt.as_object().into_iter().flatten() {
                held.put(key, value.clone());
            }
            message.put("alert", held);
        };
        if let Some(chat) = alert.filled("chatId").and_then(|id| state.chat_mut(id)) {
            if let Some(message) = chat.messages.find_mut(|m| m.extra.text("proactiveRunId") == Some(run_id.as_str())) {
                let mut held = message.extra.get("alert").cloned().unwrap_or_else(|| json!({}));
                for (key, value) in receipt.as_object().into_iter().flatten() {
                    held.put(key, value.clone());
                }
                message.extra.insert("alert".into(), held);
            }
            if let Some(forks) = chat.extra.get_mut("savedForks").and_then(Value::as_object_mut) {
                for fork in forks.values_mut() {
                    if let Some(message) = fork
                        .get_mut("messages")
                        .and_then(Value::as_array_mut)
                        .and_then(|list| list.iter_mut().find(|m| m.text("proactiveRunId") == Some(run_id.as_str())))
                    {
                        merge(message, &receipt);
                    }
                }
            }
        }
        if let Some(id) = alert.filled("itemId") {
            let now = time::now_ms();
            if let Some(item) = state.key_mut("board").as_array_mut().and_then(|items| items.iter_mut().find(|item| item.text("id") == Some(id))) {
                merge(item, &receipt);
                item.put("updatedAt", now);
            }
        }
    }

    /// What a person does with an alert they were sent. Only the person it was for has it: anyone else is told it is gone.
    ///
    /// - "take" or "alternative": the chosen offer becomes a normal turn in a new private chat with the bot, written as that person's
    ///   message. It runs with the chat's usual tools and approvals: an alert never approves anything ahead of time. Gives `{chatId}`.
    /// - "later": what the alert was about is not raised for 24 hours, then may come back. Gives `{until}`.
    pub fn act(&self, ws: &Arc<Workspace>, bot: &str, run_id: &str, action: &str, by: &str) -> Result<Value> {
        if !ACTIONS.contains(&action) {
            return Err(Error::new("Choose take, alternative or later."));
        }
        let (alert, offer, chat_id, title) = {
            let mut guard = ws.write();
            let state: &mut State = &mut guard;
            if state.bot(bot).is_none() {
                return Err(Error::new("Unknown bot"));
            }
            let alert = held(state, bot, by).and_then(|gate| gate.list("alerts").iter().find(|alert| alert.text("runId") == Some(run_id)).cloned());
            let Some(alert) = alert.filter(|_| config(state, bot).is_some_and(|config| !config.at("people").at(by).is_null()) && self.eligible(ws, by, bot))
            else {
                return Err(Error::new("This alert is no longer available."));
            };
            if alert.truthy("chosen") {
                return Err(Error::new("You already chose what to do with this alert."));
            }
            let now = time::now_ms();
            if action == "later" {
                let until = now + SNOOZE;
                let keys: Vec<String> = alert.texts("keys").into_iter().map(str::to_owned).collect();
                if let Some(held) = gate_mut(state, bot, by).list_mut("alerts").iter_mut().find(|a| a.text("runId") == Some(run_id)) {
                    held.put("chosen", "later");
                    held.put("until", until);
                }
                for key in &keys {
                    let gate = gate_mut(state, bot, by);
                    gate.object_mut("seen").shift_remove(key);
                    if let Some(local) = gate.get_mut("localSeen").and_then(Value::as_object_mut) {
                        local.shift_remove(key);
                    }
                    if let Some(told) = gate.get_mut("told").and_then(Value::as_object_mut) {
                        told.shift_remove(key);
                    }
                    state.key_mut("proactive").object_mut("snoozed").object_mut(by).put(key, until);
                }
                let mut marked = alert.clone();
                marked.put("chosen", "later");
                self.mark(state, &marked, "later");
                return Ok(json!({"until": until}));
            }
            let offer = if action == "alternative" { alert.at("alternative") } else { alert.at("offer") }.clone();
            if offer.filled("prompt").is_none() {
                return Err(Error::new(if action == "alternative" { "This alert has no alternative." } else { "This alert has nothing to take care of." }));
            }
            // Taking it starts a turn with the bot, as sending a message does (the link checks the same).
            if !self.may_chat(ws, by) {
                return Err(Error::new("Your team role can't chat with this bot."));
            }
            let title = offer.text("label").unwrap_or_default().to_owned();
            let chat_id = self.around.create_chat(state, bot, &title, (by != OWNER).then_some(by))?;
            if let Some(chat) = state.chat_mut(&chat_id) {
                chat.extra.insert("titleSet".into(), true.into());
            }
            (alert, offer, chat_id, title)
        };
        // The person picked a suggestion. The model wrote the request, so it cannot be treated as a preference the person stated in
        // their own words.
        let mut options = bk_base::Map::new();
        options.put("delivery", "queue");
        options.put("suggestedAction", true);
        if by != OWNER {
            let name = bk_core::people::person_name(&ws.team(), by);
            options.put("author", json!({"memberId": by, "name": if name.is_empty() { "A member".to_owned() } else { name }}));
        }
        // Marked once the turn has started: a start that fails leaves the alert to try again.
        self.around.submit(ws, &chat_id, offer.text("prompt").unwrap_or_default(), options)?;
        let mut guard = ws.write();
        let state: &mut State = &mut guard;
        if let Some(chat) = state.chat_mut(&chat_id) {
            chat.title = Some(title);
        }
        if let Some(held) = gate_mut(state, bot, by).list_mut("alerts").iter_mut().find(|a| a.text("runId") == Some(run_id)) {
            held.put("chosen", "take");
            if action == "alternative" {
                held.put("selected", action);
            }
            held.put("followThrough", chat_id.clone());
        }
        let mut marked = alert;
        marked.put("chosen", "take");
        if action == "alternative" {
            marked.put("selected", action);
        }
        marked.put("followThrough", chat_id.clone());
        self.mark(state, &marked, "take");
        Ok(json!({"chatId": chat_id}))
    }
}

/// The learning example of one delivery, as it is kept in a person's gate.
fn learnt_row<'a>(state: &'a mut State, bot: &str, person: &str, run_id: &str) -> Option<&'a mut Value> {
    let learning = gate_mut(state, bot, person).get_mut("learning")?;
    learning.list_mut("history").iter_mut().find(|row| row.text("runId") == Some(run_id))
}
