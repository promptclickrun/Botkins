//! What teamwork offers the rest of the host: the features it answers for, the calls it takes, the
//! field it shows, the tools it gives and the parts of a prompt it says.
//!
//! The JavaScript host reached all of this through `ws.teamwork`, `ws.subagents`, `ws.childWork` and
//! `ws.hostDispatch`; here the host asks the registry and the features of the workspace.

use std::sync::{Arc, Weak};

use bk_base::{Json, Map, Result, Value, js, json, now_ms};
use bk_core::{BoxFuture, Children, Dispatches, Feature, Registry, Responder, Teammates, Turn, Workspace};
use bk_state::{Chat, Run, State};

use crate::{Hub, active_work::ActiveWorkTools, subagents::SubagentTools, teamwork::TeamworkTools};

/// The feature the workspace holds for teamwork. It answers for the children of turns, the outside
/// agents of teammates and the requests from other computers.
pub struct Teamwork(pub Arc<Hub>);

impl Feature for Teamwork {
    fn migrate(&self, state: &mut State) {
        crate::remote::Outgoing::migrate(state);
        Hub::migrate_dispatches(state);
    }

    /// Looks again at what a restart cut off: children that had no turn behind them, messages that
    /// waited for a worker, and requests the other computers were never told were cancelled.
    fn start(&self, ws: &Arc<Workspace>) {
        self.0.recover_children(ws);
        self.0.recover_subagents(ws);
        let (hub, ws) = (self.0.clone(), ws.clone());
        tokio::spawn(async move { hub.outgoing.reconcile(&ws).await });
    }

    /// Stops the children that run, and the requests from other computers.
    fn stop(&self, ws: &Arc<Workspace>) -> BoxFuture<()> {
        for (id, live) in self.0.children.all() {
            self.0.stop_child(ws, &live.chat, &id);
        }
        self.0.close_dispatches(ws);
        Box::pin(async {})
    }
}

/// A background turn that goes on until this goes (`close` of `backgroundTurn`).
struct Background {
    hub: Arc<Hub>,
    ws: Weak<Workspace>,
    id: String,
}

impl Drop for Background {
    fn drop(&mut self) {
        let (Some(ws), Some(live)) = (self.ws.upgrade(), self.hub.children.take(&self.id)) else { return };
        live.turn.state().ended = true;
        // A question the person was left with stays theirs.
        for view in ws.asks.of_turn(&live.turn).iter().filter(|view| !view.yes("detached")) {
            if let Some(request) = view.text("id") {
                let _ = ws.asks.respond(&ws, request, json!({"action": "cancel"}), &Responder::host());
            }
        }
    }
}

impl Children for Teamwork {
    fn deliver(&self, ws: &Arc<Workspace>, chat: &str) {
        self.0.deliver_child(ws, chat);
    }

    fn yield_waits(&self, turn: &Arc<Turn>) {
        crate::children::yield_child_waits(turn);
    }

    fn stop(&self, ws: &Arc<Workspace>, chat: &str, id: &str) -> bool {
        self.0.stop_child(ws, chat, id)
    }

    fn is_live(&self, id: &str) -> bool {
        self.0.children.has(id)
    }

    fn background(&self, ws: &Arc<Workspace>, chat: &str, turn: &Arc<Turn>) -> Option<Box<dyn Send + Sync>> {
        self.0.children.add_background(chat, turn.clone());
        let id = turn.child_id.clone().unwrap_or_default();
        Some(Box::new(Background { hub: self.0.clone(), ws: Arc::downgrade(ws), id }))
    }

    fn has_pending(&self, state: &State, chat: &str, run: &str) -> bool {
        self.0.has_pending_subagent(state, chat, run)
    }

    /// What the turn waited for goes on without it: the waits end, and the child that answers later
    /// reaches the chat through `deliver`. What only the turn could use, the records of its
    /// subagents, is let go.
    fn turn_over(&self, _ws: &Arc<Workspace>, turn: &Arc<Turn>) {
        crate::children::yield_child_waits(turn);
        self.0.release_run(&turn.run_id);
    }

    /// The person stopped the turn. Its waits end; a request from another computer that the turn
    /// answers goes with it. Teammates and subagents the turn started go on until they are stopped
    /// one by one (`stop`), as in the JavaScript host.
    fn stop_all(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) {
        crate::children::yield_child_waits(turn);
        self.0.stop_dispatch_chat(ws, &turn.chat_id);
    }
}

impl Teammates for Teamwork {
    fn request_worker(&self, ws: &Workspace, state: &State, turn: &Arc<Turn>) -> Result<Option<Value>> {
        self.0.request_worker(ws, state, turn)
    }

    fn allows_delegated_result(&self, ws: &Workspace, state: &State, turn: &Arc<Turn>, run: &Run) -> bool {
        self.0.allows_delegated_result(ws, state, turn, run)
    }

    fn is_external_address(&self, ws: &Workspace, state: &State, chat: &Chat, text: &str, options: &Map) -> bool {
        self.0.external_address(ws, state, chat, text, &Value::Object(options.clone()))
    }

    fn send_external(&self, _ws: &Arc<Workspace>, state: &mut State, chat: &str, bots: &[String], text: &str) -> Result<Run> {
        let found = bk_core::rules::chat(state, chat)?.clone();
        let bots: Vec<_> = bots.iter().filter_map(|id| state.bot(id).cloned()).collect();
        self.0.mention(state, &found, &bots, text)
    }
}

impl Dispatches for Teamwork {
    fn stop(&self, ws: &Arc<Workspace>, chat: &str) {
        self.0.stop_dispatch_chat(ws, chat);
    }
}

impl Hub {
    /// Puts teamwork in the workspace and the registry. Once, when the host starts, before the
    /// registry is fixed.
    ///
    /// Calls: `childWorkDetail(chatId, id)` and `messageWorker(chatId, id, text, person = "owner")`.
    /// Field: `childWork`. Tools: teamwork (`delegate_teammate`, synchronous `ask_teammate`, the node tools), subagents
    /// and active work. Prompt parts: `team` and `subagents`.
    pub fn install(self: &Arc<Self>, ws: &Arc<Workspace>, registry: &mut Registry) {
        let feature = Arc::new(Teamwork(self.clone()));
        ws.add_feature(feature.clone());
        ws.put_children(feature.clone());
        ws.put_teammates(feature.clone());
        ws.put_dispatches(feature);

        let hub = self.clone();
        registry.answer("childWorkDetail", move |call| {
            let (chat, id) = (js::string(call.args.at(0)), js::string(call.args.at(1)));
            // A task of an MCP server is read with the state free: what it still may show is asked of the rules.
            if let Some(detail) = hub.ports.board.mcp_detail(&call.ws, &chat, &id) {
                return Ok(detail);
            }
            let state = call.ws.read();
            Ok(hub.child_work_detail(&call.ws, &state, &chat, &id))
        });
        let hub = self.clone();
        registry.call("messageWorker", move |call| {
            let hub = hub.clone();
            async move {
                // `person = "owner"`: a call without one, or for the owner, writes as the owner.
                let author = match call.args.at(3) {
                    Value::String(person) if person != "owner" && !person.is_empty() => Some(call.ws.people(&call.ws.read()).author(person)),
                    _ => None,
                };
                let text = call.args.at(2).as_str().unwrap_or_default();
                let (chat, id) = (js::string(call.args.at(0)), js::string(call.args.at(1)));
                if let Some(sent) = hub.message_delegation(&call.ws, &chat, &id, text, author.clone()).await? {
                    return Ok(sent);
                }
                hub.message(&call.ws, &chat, &id, text, author)
            }
        });
        let hub = self.clone();
        registry.show(
            "childWork",
            &["runs", "chats", "bots", "tasks", "childWork", "team", "settings", "projects", "hostToolPolicy", "toolPolicies", "asks"],
            move |ws, state| Value::Array(hub.child_work_list(ws, state, now_ms())),
        );
        let hub = self.clone();
        registry.ready("childWork", move |ws| hub.child_work_ready(ws, now_ms()));
        let hub = self.clone();
        registry.asked("childWork", move |ws| Value::Array(hub.child_work_now(ws, now_ms())));

        registry.tools(Arc::new(TeamworkTools(self.clone())));
        registry.tools(Arc::new(SubagentTools(self.clone())));
        registry.tools(Arc::new(ActiveWorkTools(self.clone())));

        let hub = self.clone();
        registry.says("team", move |prompting| hub.brief(prompting.ws, prompting.state, prompting.bot, prompting.chat));
        // Activity changes all the time, so it stays out of the roster and the tools that a session keeps.
        let hub = self.clone();
        registry.adds("teamHint", move |sending| {
            let mut hint = hub.active_hint(sending.ws, sending.turn);
            if !hint.is_empty() {
                hint.insert_str(0, "\n\n");
            }
            if hub.waiting_for_person(sending.ws, sending.turn) {
                hint.push_str("\n\n[Botkins: A specialist is waiting for the person. Direct them to the pending request in this chat or the specialist thread. Never answer, approve, or request secrets on their behalf.]");
            }
            hint
        });
        let hub = self.clone();
        registry.says("subagents", move |prompting| {
            let run = prompting.turn.and_then(|turn| turn.run(prompting.state, Run::clone));
            hub.subagent_brief(prompting.state, Some(prompting.chat), run.as_ref())
        });
    }
}
