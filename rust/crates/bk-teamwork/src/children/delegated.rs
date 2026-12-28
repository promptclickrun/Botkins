//! Named delegates answer the original caller, not whoever happens to be
//! speaking when the worker ends. The activity entry is the durable result.
//! The childWork row is only the pending wake, claimed with its new turn.

use super::*;
use crate::{teamwork::async_teammate_eligible, text::sha256_hex};
use bk_core::{OWNER, ai_sharing, rules};
use bk_state::{Docs, Run};

pub(crate) fn delegation_report(entry: &Value) -> Value {
    let mut result = json!({
        "thread_id":entry.at("threadId"),
        "job_id":entry.at("id"),
        "teammate":entry.filled("teammate").or_else(|| entry.filled("botId")),
    });
    let status = match entry.text("status") {
        Some("waiting" | "queued") => "queued",
        Some("working" | "running") => "running",
        Some("answered" | "completed") if entry.filled("reply").is_some() => {
            result.put("reply", entry.at("reply").clone());
            "completed"
        }
        Some("stopped" | "cancelled") => {
            result.put("error", "The teammate was stopped.");
            "cancelled"
        }
        _ => {
            result.put("error", entry.filled("error").unwrap_or("The teammate could not answer."));
            "failed"
        }
    };
    result.put("status", status);
    result
}

pub(crate) fn terminal(entry: &Value) -> bool {
    matches!(entry.text("status"), Some("answered" | "completed" | "stopped" | "cancelled" | "failed"))
}

fn entry_of<'a>(run: &'a Run, id: &str) -> Option<&'a Value> {
    run.extra.list("teamwork").iter().find(|entry| entry.yes("delegated") && entry.text("id") == Some(id))
}

enum Target<'a> {
    Local { session: &'a str },
    Remote { host: &'a str },
}

impl Hub {
    // Never infer ownership from the current speaker, a job ID supplied by
    // a tool, or a bot name. Two requests to the same bot may overlap.
    pub(crate) fn request_worker(&self, ws: &Workspace, state: &State, turn: &Arc<Turn>) -> bk_base::Result<Option<Value>> {
        let Some(id) = turn.child_id.as_deref() else { return Ok(None) };
        let Some((run, entry)) = state.run(&turn.run_id).and_then(|run| entry_of(run, id).map(|entry| (run, entry))) else {
            // Removing a job cannot turn its next prompt into an unscoped
            // chat request. The ephemeral marker can only *deny* access.
            if turn.view().is_some_and(|view| view.extra.yes("delegatedWorker")) {
                return Err(bk_base::Error::new("That worker request is no longer available."));
            }
            return Ok(None);
        };
        if run.chat_id != turn.chat_id
            || terminal(entry)
            || turn.cancel.is_cancelled()
            || !self.children.get(id).is_some_and(|live| live.chat == turn.chat_id && Arc::ptr_eq(&live.turn, turn))
            || !entry.object("delegationSender").is_some_and(|sender| self.delegation_authorized(ws, state, run, &Sender::of(sender), entry))
        {
            return Err(bk_base::Error::new("That worker request is no longer available."));
        }
        Ok(Some(json!({
            "jobId": id, "threadId": entry.at("threadId"), "parentBotId": entry.at("fromBotId"),
            "name": entry.at("teammate"), "title": entry.at("title")
        })))
    }

    /// An ephemeral cue on the next turn, never the private question,
    /// choices, answer, or an extra persistent message that can go stale.
    pub fn waiting_for_person(&self, ws: &Workspace, turn: &Arc<Turn>) -> bool {
        if turn.child_id.is_some() || !ws.asks.has_chat(&turn.chat_id) {
            return false;
        }
        let state = ws.read();
        let (Some(chat), Some(run)) = (state.chat(&turn.chat_id), state.run(&turn.run_id)) else { return false };
        if !async_teammate_eligible(chat, run, turn) || turn.speaking() != chat.bot_id {
            return false;
        }
        ws.asks.views_in_chat(&turn.chat_id).into_iter().any(|(card, owner)| {
            card.has("worker")
                && card.at("askedBy").text("memberId") == turn.sender.member()
                && owner.is_some_and(|owner| owner.is_live() && self.request_worker(ws, &state, &owner).ok().flatten().as_ref() == Some(card.at("worker")))
        })
    }

    /// An approval card belongs to the live child. Don't persist "needs_input":
    /// once answered or cancelled that state is obsolete.
    pub(crate) fn delegation_status(&self, ws: &Workspace, entry: &Value) -> Value {
        let mut result = delegation_report(entry);
        if !terminal(entry)
            && let Some(child) = entry.filled("id").and_then(|id| self.children.get(id))
            && !ws.asks.of_turn(&child.turn).is_empty()
        {
            result.put("status", "needs_input");
        }
        result
    }

    pub(crate) fn delegation_scope(&self, ws: &Workspace, state: &State, turn: &Arc<Turn>, helper: &str, session: &str) -> Option<String> {
        let chat = state.chat(&turn.chat_id)?;
        let run = state.run(&turn.run_id)?;
        if !async_teammate_eligible(chat, run, turn) || turn.speaking() != chat.bot_id || turn.cancel.is_cancelled() {
            return None;
        }
        self.scope_for(ws, state, run, &turn.sender, helper, Target::Local { session })
    }

    pub(crate) fn delegation_remote_scope(&self, ws: &Workspace, state: &State, turn: &Arc<Turn>, helper: &str, host: &str) -> Option<String> {
        let chat = state.chat(&turn.chat_id)?;
        let run = state.run(&turn.run_id)?;
        if !async_teammate_eligible(chat, run, turn) || turn.speaking() != chat.bot_id || turn.cancel.is_cancelled() {
            return None;
        }
        self.scope_for(ws, state, run, &turn.sender, helper, Target::Remote { host })
    }

    // This must also work after the parent ended, when there is no active
    // turn and the user's next message may already have run.
    fn scope_for(&self, ws: &Workspace, state: &State, run: &Run, sender: &Sender, helper: &str, target: Target<'_>) -> Option<String> {
        let chat = state.chat(&run.chat_id)?;
        let leader = state.bot(&chat.bot_id)?;
        let people = ws.people(state);
        let grants = people.grants(chat, sender);
        if ai_sharing::denied(state.settings())
            || self.ports.hooks.family_off(state, &leader.id, "teamwork")
            || leader.hidden == Some(true)
            || rules::is_group(chat)
            || rules::is_channel_chat(chat)
            || chat.panel_id.is_some()
            || chat.workflow_id.is_some()
            || chat.bot_ids.as_ref().is_some_and(|ids| ids.iter().any(|id| id != &chat.bot_id))
            || ["hostDispatch", "temporary", "helper", "subagent", "group"].iter().any(|key| chat.extra.truthy(key))
            || run.bot_id.as_ref().is_some_and(|bot| bot != &chat.bot_id)
            || run.extra.truthy("inbox")
            || run.extra.truthy("agentOrigin")
            || (chat.is_main() && run.extra.at("forkId") != chat.extra.at("activeFork"))
            || !sender.is_person()
            || (sender.author.is_some() && sender.member().is_none())
            || sender.member().into_iter().chain(sender.also.iter().map(String::as_str)).any(|person| person != OWNER && !people.has(chat, person))
            || grants.is_isolated()
            || !grants.can("agents", "chat")
            || !grants.bot(&leader.id)
            || !grants.project(chat.project_id.as_deref())
            || (chat.project_id.is_some() && rules::project_of(state, chat).is_none())
        {
            return None;
        }
        let (session, item) = match target {
            Target::Local { session } => {
                if !self.teammates_for(ws, state, leader, chat, None, sender).iter().any(|bot| bot.id == helper) {
                    return None;
                }
                rules::assert_access(state, chat, [leader, state.bot(helper)?]).ok()?;
                let item = match session {
                    "chat" | "fresh" => None,
                    "project" | "task" | "epic" => Some(self.scope_item(state, chat, run, session).ok()?),
                    _ => return None,
                };
                (session, item)
            }
            Target::Remote { host } => {
                // No forwarding or external inbox can create or read a
                // remote mailbox. A peer's bot id is never a local grant.
                let peers = &*self.ports.peers;
                if host.trim().is_empty()
                    || host.starts_with("inbox:")
                    || helper.trim().is_empty()
                    || run.panel_id.is_some()
                    || sender.author.is_some()
                    || sender.channel_owner
                    || !people.is_owner_only(chat)
                    || !crate::remote::remote_sender_allowed(ws, state, peers, chat, &leader.id, sender)
                {
                    return None;
                }
                rules::assert_access(state, chat, [leader]).ok()?;
                let local = peers.self_id();
                if local.is_empty() || host == local {
                    return None;
                }
                ("remote", Some(json!([local, host]).to_string()))
            }
        };
        if let Some(id) = item.as_deref().filter(|_| matches!(session, "task" | "epic"))
            && !grants.task(state.doc(Docs::Tasks, id)?)
        {
            return None;
        }
        let profile = ws.channels().tool_profile(chat);
        let approval = rules::approval(state, chat, sender, |_| profile);
        let access = people.access(chat, sender);
        let host_policy = state.key("hostToolPolicy");
        let families = host_policy.get("families").unwrap_or(host_policy);
        let tools = state.key("toolPolicies").at(&leader.id).at("tools");
        if ["delegate_teammate", "ask_teammate"].iter().any(|name| tools.text(name) == Some("off")) {
            return None;
        }
        let scope = json!([
            "delegated-v1",
            chat.id,
            chat.bot_id,
            chat.bot_ids,
            chat.session_id,
            chat.extra.at("activeFork"),
            chat.project_id,
            chat.task_id,
            chat.mode,
            rules::folder_for(state, chat),
            chat.extra.at("channel"),
            chat.person(),
            people.audience(chat),
            sender.member(),
            sender.also,
            sender.channel_owner,
            [access.member, access.skills, access.mcp, access.plugins],
            families.at("teamwork"),
            approval,
            profile,
            helper,
            session,
            item,
            state.settings().at("orchestrationRules")
        ]);
        Some(sha256_hex(&scope.to_string()))
    }

    pub(crate) fn delegation_authorized(&self, ws: &Workspace, state: &State, run: &Run, sender: &Sender, entry: &Value) -> bool {
        let (Some(helper), Some(expected), Some(chat)) = (entry.filled("botId"), entry.filled("delegationScope"), state.chat(&run.chat_id)) else {
            return false;
        };
        let target = match entry.get("remote") {
            None => Target::Local { session: entry.text("session").unwrap_or("chat") },
            Some(remote) => {
                let Some(host) = remote.filled("hostId") else { return false };
                Target::Remote { host }
            }
        };
        entry.yes("delegated")
            && entry.filled("threadId").is_some()
            && entry.filled("id").is_some()
            && entry.text("fromBotId") == Some(&chat.bot_id)
            && self.scope_for(ws, state, run, sender, helper, target).as_deref() == Some(expected)
    }

    pub(crate) fn delegation_allowed(&self, ws: &Workspace, state: &State, turn: &Arc<Turn>, entry: &Value) -> bool {
        let (Some(run), Some(chat)) = (state.run(&turn.run_id), state.chat(&turn.chat_id)) else { return false };
        // The original parent's token also ends on success. The new child
        // owns its cancellation token independently of that parent's lifetime.
        async_teammate_eligible(chat, run, turn) && turn.speaking() == chat.bot_id && self.delegation_authorized(ws, state, run, &turn.sender, entry)
    }

    /// The activity entry and its mailbox are created in the same change.
    /// A crash before the worker starts therefore still leaves a terminal job.
    pub(crate) fn queue_delegation(&self, state: &mut State, turn: &Turn, entry: &Value) {
        let Some(id) = entry.filled("id").filter(|_| entry.yes("delegated")) else { return };
        let Some(chat) = state.chat_mut(&turn.chat_id) else { return };
        if item_at(chat, id).is_some() {
            return;
        }
        let mut item = json!({
            "id": id, "kind": "Teammate", "delegated": true, "label": entry.at("teammate"),
            "runId": turn.run_id, "botId": turn.bot_id, "threadId": entry.at("threadId"),
        });
        if let Some(author) = &turn.sender.author {
            item.put("author", Value::Object(author.clone()));
        }
        if !turn.sender.also.is_empty() {
            item.put("also", json!(turn.sender.also));
        }
        if turn.sender.channel_owner {
            item.put("channelOwner", true);
        }
        if chat.is_main()
            && let Some(fork) = chat.extra.filled("activeFork")
        {
            item.put("forkId", fork);
        }
        chat.extra.list_mut("childWork").push(item);
    }

    pub(super) fn delegated_result(&self, ws: &Workspace, state: &State, chat: &str, row: &Value) -> Option<Value> {
        let run = state.run(row.filled("runId")?)?;
        let entry = entry_of(run, row.filled("id")?)?;
        if run.chat_id != chat || !terminal(entry) || entry.at("threadId") != row.at("threadId") || entry.at("fromBotId") != row.at("botId") {
            return None;
        }
        self.delegation_authorized(ws, state, run, &Sender::of(row), entry).then(|| delegation_report(entry))
    }

    /// The completion and its readiness marker are a single state write. The
    /// row contains no copy of the result, which is read again on delivery.
    pub(crate) fn settle_delegation(&self, ws: &Workspace, state: &mut State, chat: &str, id: &str, private: bool) {
        let Some(row) = state.chat(chat).and_then(|held| item_at(held, id)).filter(|item| item.yes("delegated")) else { return };
        if private || self.delegated_result(ws, state, chat, row).is_none() {
            take_row(state, chat, id, true);
            return;
        }
        if result_of(row).is_none()
            && let Some(item) = state.chat_mut(chat).and_then(|held| held.extra.list_mut("childWork").iter_mut().find(|item| item.text("id") == Some(id)))
        {
            item.put("result", true);
        }
    }

    /// A callback may be restarted between admission and the next model
    /// request. Recheck the original job with the restored turn's authority.
    pub(crate) fn allows_delegated_result(&self, ws: &Workspace, state: &State, turn: &Arc<Turn>, run: &Run) -> bool {
        let (Some(parent), Some(job)) = (run.extra.filled("childOf").and_then(|id| state.run(id)), run.extra.filled("childJobId")) else {
            return false;
        };
        parent.chat_id == run.chat_id
            && run.id == turn.run_id
            && run.chat_id == turn.chat_id
            && run.extra.yes("reaction")
            // A helper called by this callback shares its run. Check the
            // original job's authority here. The live helper has a separate
            // grant and must also pass its own holder check.
            && entry_of(parent, job).is_some_and(|entry| {
                terminal(entry)
                    && (turn.child_id.is_some() || entry.text("fromBotId") == Some(turn.bot_id.as_str()))
                    && self.delegation_authorized(ws, state, parent, &turn.sender, entry)
            })
    }
}
