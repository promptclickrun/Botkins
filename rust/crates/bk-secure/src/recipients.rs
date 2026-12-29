//! Whether a send of Botkins' own mail or message tool may go (`desktop/desktop/interactions.mjs`:
//! the send branch of `permission`, and the facts `evaluateRecipientSendApproval` asks of the
//! workspace).
//!
//! The rules (standing grants, the chat's mode, the question to the person) are in
//! `bk-credentials`; this puts them on the real turn. A send that was allowed is remembered on the
//! turn by its tool and arguments, so the tool that runs it can tell it was decided.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Json, JsonMut, Map, Result, Value, json};
use bk_core::{
    BoxFuture, Instruction, Recipients, SendConsent, Turn, Workspace,
    approval_mode::approves,
    people::{agent_origin, is_routine_chat},
};
use bk_credentials::recipients::{
    Approval, MailReview, People, RecipientGrants, SendRequest, SendWorkspace, can_use_recipient_grants, canonical_recipient_approval_key,
    evaluate_recipient_send_approval, extract_email_send_targets, extract_imessage_send_targets, mode_allows_recipient_send, normalize_recipient_account,
};
use bk_state::Run;
use parking_lot::Mutex;

use crate::{
    seams::ScopeTool,
    tools::{Ctx, Facts, Hub},
};

/// The tools that send to someone.
pub const SENDS: [&str; 3] = ["mail_send", "imessage_send", "imessage_send_rich"];
/// How many chats are looked at to find the one a send names by number.
pub const MAC_CHATS_MAX: u32 = 50;

/// The sends of a turn that were allowed, by tool and arguments (`task._recipientApproved`).
#[derive(Default)]
pub struct Approved(Mutex<HashMap<String, SendConsent>>);

impl Approved {
    /// The decision made for this exact send, if one was.
    pub fn of(&self, tool: &str, args: &Value) -> Option<Value> {
        let consent = self.0.lock().get(&canonical_recipient_approval_key(&Value::from(tool), args)).cloned()?;
        (consent.current)().then_some(consent.decision)
    }

    /// The decision made for this exact send, taken: it is given once, so the same send again finds none.
    pub fn take(&self, tool: &str, args: &Value) -> Option<Value> {
        self.take_consent(tool, args).map(|c| c.decision)
    }

    pub fn take_consent(&self, tool: &str, args: &Value) -> Option<SendConsent> {
        let consent = self.0.lock().remove(&canonical_recipient_approval_key(&Value::from(tool), args))?;
        (consent.current)().then_some(consent)
    }

    fn keep(&self, tool: &str, args: &Value, decision: SendConsent) {
        self.0.lock().insert(canonical_recipient_approval_key(&Value::from(tool), args), decision);
    }
}

/// The decision as the JavaScript hands it on.
pub fn decision_value(approval: &Approval) -> Value {
    let mut out = Map::new();
    out.put("allow", approval.allow);
    if approval.by_mode {
        out.put("byMode", true);
    }
    if approval.standing {
        out.put("standing", true);
    }
    if approval.interactive {
        out.put("interactive", true);
    }
    if approval.granted {
        out.put("granted", true);
    }
    Value::Object(out)
}

/// The turn as the grants see it.
pub struct TurnSend {
    instruction: Instruction,
    ctx: Ctx,
    run_from_agent: bool,
    background: bool,
    owner_only: bool,
    member: bool,
    invited: usize,
    approves_all: bool,
}

impl TurnSend {
    fn new(ctx: Ctx) -> Option<Self> {
        let state = ctx.ws.read();
        let chat = state.chat(&ctx.turn.chat_id)?;
        let people = ctx.ws.people(&state);
        let run_from_agent = ctx.turn.run(&state, |run| agent_origin(&run.extra).is_some()).unwrap_or(false);
        let approves_all = approves(&ctx.ws, &state, chat, ctx.turn.run(&state, Run::clone).as_ref(), &ctx.turn.sender);
        Some(Self {
            instruction: Instruction::active().unwrap_or_else(|| ctx.turn.instructions().snapshot()),
            run_from_agent,
            background: ctx.f.schedule || ctx.f.proactive || ctx.f.upkeep || ctx.f.reaction || is_routine_chat(chat),
            owner_only: people.is_owner_only(chat),
            member: people.access(chat, &ctx.turn.sender).member,
            invited: people.of(chat).invited.len(),
            approves_all,
            ctx: ctx.clone(),
        })
    }
}

impl SendWorkspace for TurnSend {
    fn run_from_agent(&self) -> bool {
        self.run_from_agent
    }

    fn task_from_agent(&self) -> bool {
        self.ctx.turn.sender.agent().is_some()
    }

    fn background_or_routine(&self) -> bool {
        self.background
    }

    fn run_is_automated(&self) -> bool {
        let f = &self.ctx.f;
        f.task || !f.workflow_run_id.is_empty() || f.reaction || f.proactive
    }

    fn chat_is_special(&self) -> bool {
        let f = &self.ctx.f;
        f.helper || f.subagent || f.channel || f.temporary || f.host_dispatch
    }

    fn caller_is_member(&self, with_task: bool) -> bool {
        self.member || (with_task && self.ctx.turn.sender.member().is_some())
    }

    fn owner_only_chat(&self) -> bool {
        self.owner_only
    }

    fn people(&self) -> People {
        People::Invited(self.invited)
    }

    fn task_unattended(&self) -> bool {
        self.ctx.f.unattended
    }

    fn task_over(&self) -> bool {
        let state = self.ctx.turn.state();
        state.stopped || state.ended || self.ctx.turn.cancel.is_cancelled() || self.instruction.changed()
    }

    fn closing(&self) -> bool {
        self.ctx.ws.closing().is_cancelled()
    }

    fn approves_all(&self) -> bool {
        self.approves_all
    }

    async fn ask(&self, card: Value) -> String {
        self.ctx.ask(card, None).await.text("action").unwrap_or("cancel").to_owned()
    }
}

/// The rules for a send, over the host.
pub struct Gate {
    pub hub: Arc<Hub>,
    pub grants: Arc<std::sync::Mutex<RecipientGrants>>,
}

impl Recipients for Gate {
    fn decide(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, request: &Value) -> Option<BoxFuture<Result<Value>>> {
        let tool = request.text("toolName").filter(|tool| SENDS.contains(tool))?.to_owned();
        let (hub, grants, ws, turn, request) = (self.hub.clone(), self.grants.clone(), ws.clone(), turn.clone(), request.clone());
        // Stamp at proposal time, including when the caller polls this
        // future only after a newer user message has already been accepted.
        let instruction = Instruction::active().unwrap_or_else(|| turn.instructions().snapshot());
        let stopped = turn.cancel.clone();
        Some(Box::pin(async move {
            tokio::select! {
                biased;
                () = instruction.withdrawn()=> Ok(json!({"allow":false})),
                () = stopped.cancelled()=> Ok(json!({"allow":false})),
                result=instruction.clone().scope(decide_send(hub, grants, ws, turn, request, tool))=>Ok(result),
            }
        }))
    }

    fn decide_connector(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, send: &Value) -> Option<BoxFuture<Result<Value>>> {
        let (hub, grants, ws, turn, send) = (self.hub.clone(), self.grants.clone(), ws.clone(), turn.clone(), send.clone());
        Some(Box::pin(async move { decide_connector_send(hub, grants, ws, turn, send).await }))
    }

    fn connector_refusal(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, send: &Value, decision: &Value) -> Option<String> {
        let now = turn_send(self.hub.clone(), ws.clone(), turn.clone());
        if decision.truthy("byMode") && !now.as_ref().is_some_and(mode_allows_recipient_send) {
            return Some("Approve all no longer applies to this send. Ask again.".to_owned());
        }
        if !send.truthy("recheckGrants") || !(decision.truthy("standing") || decision.truthy("granted")) {
            return None;
        }
        let targets = extract_email_send_targets(send.at("args"), send.truthy("allowAngleBracket"));
        let query = json!({"botId": turn.speaking(), "channel": "email", "connector": send.at("connector"), "recipients": targets.recipients,
            "account": normalize_recipient_account(send.at("account"))});
        let stands = targets.valid
            && now.as_ref().is_some_and(can_use_recipient_grants)
            && self.grants.lock().unwrap_or_else(std::sync::PoisonError::into_inner).check_all(&query).is_some();
        (!stands).then(|| "The recipient approval no longer applies to this send. Ask again.".to_owned())
    }
}

/// The turn as the grants see it, while its chat is there.
fn turn_send(hub: Arc<Hub>, ws: Arc<Workspace>, turn: Arc<Turn>) -> Option<TurnSend> {
    let facts = Facts::of(&ws, &turn)?;
    TurnSend::new(Ctx { hub, ws, turn, f: Arc::new(facts) })
}

/// An email a connected service sends, by the same rules as Botkins' own mail.
async fn decide_connector_send(
    hub: Arc<Hub>,
    grants: Arc<std::sync::Mutex<RecipientGrants>>,
    ws: Arc<Workspace>,
    turn: Arc<Turn>,
    send: Value,
) -> Result<Value> {
    let Some(workspace) = turn_send(hub, ws, turn.clone()) else { return Ok(json!({"allow": false})) };
    let bot = json!({"id": turn.speaking(), "name": workspace.ctx.f.bot_name});
    // What the person reads of the message. Whether it may still go is asked again right before it does.
    let review = send.filled("detail").map(|detail| MailReview { detail: Value::from(detail), check: Box::new(|| {}) });
    let none = Value::Null;
    let wire = SendRequest {
        bot: &bot,
        channel: "email",
        connector: send.at("connector"),
        args: send.at("args"),
        title: send.has("title").then(|| send.at("title")),
        label: send.has("label").then(|| send.at("label")),
        preview: send.has("preview").then(|| send.at("preview")),
        resolved_chat: &none,
        allow_angle_bracket: send.truthy("allowAngleBracket"),
        account_override: send.at("account"),
        mail_review: review.as_ref(),
    };
    Ok(decision_value(&evaluate_recipient_send_approval(&workspace, Some(&*grants), &wire).await?))
}

async fn decide_send(
    hub: Arc<Hub>,
    grants: Arc<std::sync::Mutex<RecipientGrants>>,
    ws: Arc<Workspace>,
    turn: Arc<Turn>,
    request: Value,
    tool: String,
) -> Value {
    let denied = || json!({"allow": false});
    // A turn that has ended approves nothing.
    {
        let state = turn.state();
        if state.stopped || state.ended || ws.closing().is_cancelled() {
            return denied();
        }
    }
    let Some(facts) = Facts::of(&ws, &turn) else { return denied() };
    let ctx = Ctx { hub: hub.clone(), ws: ws.clone(), turn: turn.clone(), f: Arc::new(facts) };
    let is_mail = tool == "mail_send";
    let connector = if is_mail { "mac_mail" } else { "mac_imessage" };
    let scope = ScopeTool { name: tool.clone(), family: "mac", read_only: false, connector: Some(connector.to_owned()) };
    if !hub.seams.scope.as_ref().is_some_and(|scope_check| scope_check.allowed(&ws, &turn, &scope)) {
        return denied();
    }
    let args = request.object("toolArgs").map_or_else(|| Value::Object(Map::new()), |args| Value::Object(args.clone()));
    let mut resolved_chat = Value::Null;
    if !is_mail
        && !args.at("chat_id").is_null()
        && !json::truthy(args.at("to"))
        && let Some(mac) = &hub.seams.mac
        && let Ok(list) = mac.chats(MAC_CHATS_MAX).await
    {
        let wanted = bk_base::js::string(args.at("chat_id"));
        resolved_chat = list
            .list("chats")
            .iter()
            .find(|chat| {
                ["id", "chat_id"].iter().find_map(|key| (!chat.at(key).is_null()).then(|| bk_base::js::string(chat.at(key)))).unwrap_or_default() == wanted
            })
            .cloned()
            .unwrap_or(Value::Null);
    }
    let Some(send) = TurnSend::new(ctx.clone()) else { return denied() };
    let bot = json!({"id": ctx.f.bot_id, "name": ctx.f.bot_name});
    let title = request.filled("title").map_or_else(|| Value::from(if is_mail { "Send email via Mail?" } else { "Send iMessage?" }), Value::from);
    let label =
        request.filled("label").map_or_else(|| Value::from(if is_mail { "Mail / mail_send".to_owned() } else { format!("iMessage / {tool}") }), Value::from);
    let connector_value = Value::from(connector);
    let none = Value::Null;
    let wire = SendRequest {
        bot: &bot,
        channel: if is_mail { "email" } else { "imessage" },
        connector: &connector_value,
        args: &args,
        title: Some(&title),
        label: Some(&label),
        preview: request.has("preview").then(|| request.at("preview")),
        resolved_chat: &resolved_chat,
        allow_angle_bracket: false,
        account_override: &none,
        mail_review: None,
    };
    match evaluate_recipient_send_approval(&send, Some(&*grants), &wire).await {
        Ok(approval) => {
            let decision = decision_value(&approval);
            if approval.allow {
                let instruction = send.instruction.clone();
                let identity = ctx.f.bot_id.clone();
                let owner = Arc::downgrade(&turn);
                let by_mode = approval.by_mode;
                let query = (approval.standing || approval.granted).then(|| {
                    let targets = if is_mail { extract_email_send_targets(&args, false) } else { extract_imessage_send_targets(&args, &resolved_chat) };
                    json!({"botId": identity, "channel":wire.channel,"connector":connector,"recipients":targets.recipients,"account":targets.account})
                });
                // A standing grant can disappear while the operation is
                // queued or saved. Look up only these exact recipients and
                // this account, without prompting or marking a second use.
                let current = Arc::new(move || {
                    let Some(turn) = owner.upgrade() else { return false };
                    if instruction.changed() || turn.cancel.is_cancelled() || !turn.is_live() || turn.speaking() != identity {
                        return false;
                    }
                    let Some(ws) = turn.workspace().filter(|ws| !ws.is_closing()) else { return false };
                    let Some(now) = turn_send(hub.clone(), ws, turn) else { return false };
                    if by_mode && !mode_allows_recipient_send(&now) {
                        return false;
                    }
                    query.as_ref().is_none_or(|query| {
                        can_use_recipient_grants(&now) && grants.lock().unwrap_or_else(std::sync::PoisonError::into_inner).check_all(query).is_some()
                    })
                });
                if !current() {
                    return denied();
                }
                turn.parts.get_or_put(Approved::default).keep(&tool, &args, SendConsent { decision: decision.clone(), current });
            }
            decision
        }
        Err(error) => {
            tracing::warn!(%error, "a send could not be decided");
            denied()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_decision_is_taken_once_for_the_same_arguments_in_any_key_order() {
        let approved = Approved::default();
        approved.keep("mail_send", &json!({"to": "a@b.c", "subject": "Hi"}), SendConsent { decision: json!({"allow": true}), current: Arc::new(|| true) });
        assert!(approved.take("mail_send", &json!({"to": "a@b.c", "subject": "Other"})).is_none(), "other arguments");
        assert!(approved.take("imessage_send", &json!({"to": "a@b.c", "subject": "Hi"})).is_none(), "another tool");
        assert_eq!(approved.take("mail_send", &json!({"subject": "Hi", "to": "a@b.c"})), Some(json!({"allow": true})));
        assert!(approved.take("mail_send", &json!({"to": "a@b.c", "subject": "Hi"})).is_none(), "taken");
        assert!(approved.of("mail_send", &json!({"to": "a@b.c", "subject": "Hi"})).is_none(), "gone for `of` too");
    }
}
