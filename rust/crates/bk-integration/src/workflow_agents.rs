//! Work a workflow hands to an outside agent through the Inbox (`external-work.mjs` as `workflows.mjs` calls it):
//! the checks of its grants, the request, the answers, and what an outside agent's own turn may read.
use std::sync::{Arc, Weak};

use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_core::{Turn, Workspace};
use bk_inbox::{
    contract::Origin,
    delivery::Delivery,
    service::InboxRef,
    work::{Access, Resource, check_access, resolve_relay},
};
use bk_state::State;
use bk_tasks::links::ExternalWork as Inbox;
use bk_workflows::collab::{ExternalAccess, ExternalWork, Outgoing, Receipt, RelayRequest, Updates};

const NOT_CONFIGURED: &str = "External agents are not configured on this computer.";

/// What a step of a workflow needs of the workflow itself for the agent to be given it.
const ON_WORKFLOW: &[&str] = &["read", "run"];

pub struct WorkflowAgents {
    delivery: Weak<Delivery>,
}

impl WorkflowAgents {
    pub fn new(delivery: &Arc<Delivery>) -> Arc<Self> {
        Arc::new(Self { delivery: Arc::downgrade(delivery) })
    }

    /// The Inbox, while outside agents are set up here.
    fn inbox(&self) -> Option<Arc<Delivery>> {
        self.delivery.upgrade().filter(|delivery| delivery.enabled())
    }

    fn set_up(&self) -> Result<Arc<Delivery>> {
        self.inbox().ok_or_else(|| Error::new(NOT_CONFIGURED))
    }
}

fn granted(access: Access) -> std::result::Result<ExternalAccess, String> {
    match access {
        Access::Granted { principal, bot_id, bot_name, attribution } => Ok(ExternalAccess {
            bot_id,
            bot_name,
            principal_name: principal.at("profile").text("name").unwrap_or_default().to_owned(),
            attribution: attribution.unwrap_or_default(),
        }),
        Access::Refused { reason, .. } => Err(reason),
    }
}

impl ExternalWork for WorkflowAgents {
    fn enabled(&self) -> bool {
        self.inbox().is_some()
    }

    fn find_principal(&self, _state: &State, id: &str) -> Result<()> {
        Inbox::find_principal(self.set_up()?.as_ref(), &json!({"kind": "external", "id": id}), false).map(drop)
    }

    fn find_by_ref(&self, reference: &str, allow_name: bool) -> Result<Option<Value>> {
        let Some(inbox) = self.inbox() else { return Ok(None) };
        let found = Inbox::find_principal(inbox.as_ref(), &Value::from(reference), allow_name)?;
        Ok(Some(found).filter(|actor| !actor.is_null()))
    }

    fn actor_name(&self, _state: &State, id: &str) -> Option<String> {
        Inbox::name_of(self.inbox()?.as_ref(), id)
    }

    fn resolve_relay(&self, ws: &Arc<Workspace>, request: &RelayRequest) -> std::result::Result<ExternalAccess, String> {
        let principals = self.set_up().ok().and_then(|delivery| delivery.principals().ok()).ok_or(NOT_CONFIGURED)?;
        let resource = Resource { kind: "workflow", id: &request.workflow_id, actions: ON_WORKFLOW };
        let state = ws.read();
        let project = request.project_id.as_deref();
        // A bot the step names is the only one asked: it is never swapped for another.
        granted(match &request.explicit_bot_id {
            Some(bot) => check_access(&principals, &state, &request.principal_id, bot, project, Some(&resource)),
            None => resolve_relay(&principals, &state, &request.principal_id, &request.preferred_bot_ids, project, Some(&resource)),
        })
    }

    fn check_access(
        &self,
        ws: &Arc<Workspace>,
        principal_id: &str,
        bot_id: &str,
        project_id: Option<&str>,
        workflow_id: &str,
    ) -> std::result::Result<ExternalAccess, String> {
        let principals = self.set_up().ok().and_then(|delivery| delivery.principals().ok()).ok_or(NOT_CONFIGURED)?;
        let resource = Resource { kind: "workflow", id: workflow_id, actions: ON_WORKFLOW };
        granted(check_access(&principals, &ws.read(), principal_id, bot_id, project_id, Some(&resource)))
    }

    fn ensure_chat(&self, ws: &Arc<Workspace>, bot_id: &str, title: &str, project_id: Option<&str>, workflow_id: &str) -> Result<String> {
        let inbox = self.set_up()?;
        let mut state = ws.write();
        let chat = Inbox::ensure_chat(inbox.as_ref(), &mut state, None, bot_id, title, project_id);
        let Some(found) = state.chat_mut(&chat) else { return Err(Error::new("Unknown bot")) };
        if found.workflow_id.is_none() {
            found.workflow_id = Some(workflow_id.to_owned());
        }
        Ok(chat)
    }

    fn send(&self, _ws: &Arc<Workspace>, outgoing: Outgoing) -> Result<Receipt> {
        let origin = Origin { chat_id: outgoing.chat_id, turn_id: outgoing.turn_id, unattended: true };
        let mut input = json!({"version": 1, "type": "request", "text": outgoing.text, "idempotencyKey": outgoing.idempotency_key});
        for (key, value) in [("conversationId", outgoing.conversation_id), ("threadId", outgoing.thread_id)] {
            if let Some(value) = value.filter(bk_base::json::truthy) {
                input.put(key, value);
            }
        }
        let receipt = self.set_up()?.service()?.host.send(&outgoing.principal_id, &outgoing.bot_id, Some(&origin), &input)?;
        Ok(Receipt {
            request_id: receipt.text("requestId").unwrap_or_default().to_owned(),
            conversation_id: receipt.at("conversationId").clone(),
            thread_id: receipt.at("threadId").clone(),
        })
    }

    fn append_message(&self, ws: &Arc<Workspace>, chat_id: &str, message: Value) {
        let Some(inbox) = self.inbox() else { return };
        let (role, text) = (message.text("role").unwrap_or("assistant"), message.text("text").unwrap_or_default());
        let from = Some(message.at("from")).filter(|from| from.is_object());
        Inbox::append_message(inbox.as_ref(), &mut ws.write(), chat_id, role, text, from, message.at("meta").clone());
    }

    fn cancel(&self, _ws: &Arc<Workspace>, dispatch: &Value) {
        if let Some(inbox) = self.inbox() {
            Inbox::cancel(inbox.as_ref(), dispatch);
        }
    }

    fn watch(&self, changed: Arc<dyn Fn(bool) + Send + Sync>) -> Option<Box<dyn Send + Sync>> {
        Inbox::watch(self.inbox()?.as_ref(), changed)
    }

    fn collect_updates(&self, ws: &Arc<Workspace>, dispatch: &Value) -> Updates {
        let Some(inbox) = self.inbox() else { return Updates::default() };
        let found = Inbox::collect(inbox.as_ref(), &ws.read(), dispatch);
        Updates {
            pending_items: found.list("pending").to_vec(),
            events: found.list("events").to_vec(),
            revoked_error: found.text("revoked").map(str::to_owned),
        }
    }

    fn ack_pending(&self, ws: &Arc<Workspace>, items: &[Value]) {
        if let Some(inbox) = self.inbox() {
            Inbox::ack_pending(inbox.as_ref(), &ws.read(), items);
        }
    }

    fn ack_settled(&self, ws: &Arc<Workspace>, request_ids: &[String]) {
        if let Some(inbox) = self.inbox() {
            Inbox::ack_settled(inbox.as_ref(), &ws.read(), request_ids);
        }
    }

    fn allows(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, action: &str, resource: &str) -> bool {
        let Some(inbox) = self.inbox() else { return false };
        let reference = turn.run(&ws.read(), |run| InboxRef::from_value(run.extra.at("inbox"))).flatten();
        let Some(reference) = reference else { return false };
        let provenance = turn.state().more.get("inboxProvenance").and_then(Value::as_str).map(str::to_owned);
        inbox.allows(&reference, provenance.as_deref(), action, resource).unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use bk_base::{Map, now_ms, uuid};
    use bk_core::{Args, Call, Caller, Headless, Opening, Registry, Sent};
    use bk_inbox::{
        delivery::Admission,
        install::{Hub, Options},
        principals::Actor,
        todos::TaskMaker,
    };
    use bk_state::{Bot, Run};
    use tokio_util::sync::CancellationToken;

    use super::*;

    /// Nothing here starts a turn or makes a task.
    struct Nothing;

    impl Admission for Nothing {
        fn send(&self, ws: &Arc<Workspace>, chat: &str, _text: &str, _options: Map, _inbox: Value) -> Result<Sent> {
            let run = uuid();
            ws.write().add_run(Run { id: run.clone(), chat_id: chat.to_owned(), status: "Working".into(), time: now_ms(), ..Run::default() });
            Ok(Sent { run: Some(run), ..Sent::default() })
        }
    }

    impl TaskMaker for Nothing {
        fn make(&self, _state: &mut State, _title: &str, _bot: &str) -> Result<String> {
            Ok("task".into())
        }
    }

    async fn call(ws: &Arc<Workspace>, method: &str, args: Vec<Value>) -> Result<Value> {
        ws.call(Call { ws: ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() }).await
    }

    fn run_of(ws: &Arc<Workspace>, id: &str) -> Value {
        ws.read().docs(bk_state::Docs::WorkflowRuns).iter().find(|run| run.text("id") == Some(id)).cloned().unwrap_or_default()
    }

    /// A workflow waiting at its one step on an outside agent that may work with the bot and read and run workflows.
    struct Waiting {
        ws: Arc<Workspace>,
        inbox: Arc<Hub>,
        principals: Arc<bk_inbox::principals::Principals>,
        issued: bk_inbox::principals::Issued,
        grants: Value,
        id: String,
        request: String,
        chat: String,
        workflow: Value,
        _dir: tempfile::TempDir,
    }

    impl Waiting {
        /// The run, once it is no longer running or a few seconds have passed: less than the engine waits between looks.
        async fn ended(&self) -> Value {
            for _ in 0..120 {
                let run = run_of(&self.ws, &self.id);
                if run.text("status") != Some("running") {
                    return run;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            run_of(&self.ws, &self.id)
        }

        /// The agent claims the request and answers it.
        fn answer(&self, text: &str) {
            let service = self.inbox.delivery.service().expect("the inbox");
            let caller = self.principals.authenticate(Some(&self.issued.token)).expect("a call").expect("a caller");
            let act = |input: Value| service.external.mutate(&caller, "pip", &input).expect("the agent's call");
            let request = &self.request;
            let claimed = act(json!({"version": 1, "type": "claim", "requestId": request, "idempotencyKey": "c1"}));
            let lease = claimed.text("leaseId").expect("a lease").to_owned();
            act(json!({"version": 1, "type": "acknowledge", "requestId": request, "leaseId": lease, "idempotencyKey": "a1"}));
            act(json!({"version": 1, "type": "complete", "requestId": request, "leaseId": lease, "text": text, "idempotencyKey": "d1"}));
        }
    }

    async fn waiting() -> Waiting {
        let dir = tempfile::tempdir().expect("a folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().to_path_buf(),
            version: "1".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        ws.write().bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        let mut registry = Registry::default();
        let options = Options { admission: Arc::new(Nothing), tasks: Arc::new(Nothing), purchases: None, runtime: tokio::runtime::Handle::current() };
        let inbox = Hub::install(&ws, &mut registry, options);
        let workflows = bk_workflows::install(&ws, &mut registry);
        ws.set_registry(registry);
        workflows.set_external(WorkflowAgents::new(&inbox.delivery));

        // An agent that may work with the bot and read and run workflows.
        let principals = inbox.delivery.principals().expect("principals");
        let pip = json!({"mode": "selected", "ids": ["pip"]});
        let grants = json!({"bots": {"view": pip, "send": pip, "receive": pip}, "resources": {"workflows": {"mode": "all", "actions": ["read", "run"]}}});
        let (_, code) = principals.create_invitation(&json!({"overrides": grants}), &Actor::owner()).expect("an invitation");
        let issued = principals.enroll(&json!(code), &json!({"name": "Scout"})).expect("a call").expect("enrolled");

        let step = json!({"id": "ask", "kind": "agent", "label": "Ask Scout", "config": {"prompt": "Total it up.", "actor": {"kind": "external", "id": issued.principal_id}}});
        let nodes = json!([{"id": "start", "kind": "trigger", "triggerKind": "manual"}, step]);
        let edges = json!([{"from": "start", "to": "ask"}]);
        let workflow = call(&ws, "workflowCreate", vec![json!({"name": "Totals", "nodes": nodes, "edges": edges})]).await.expect("a workflow");
        let saved = workflow.list("nodes").iter().find(|node| node.text("id") == Some("ask")).expect("the step").clone();
        assert_eq!(saved.at("config").text("externalAgentName"), Some("Scout"), "{saved}");
        let started = call(&ws, "workflowRun", vec![workflow.at("id").clone()]).await.expect("a run");
        let id = started.text("id").expect("an id").to_owned();

        // The step waits with a request the agent can see.
        let mut dispatch = Value::Null;
        for _ in 0..200 {
            dispatch = run_of(&ws, &id).at("steps").at("ask").at("externalDispatch").clone();
            if dispatch.text("requestId").is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let request = dispatch.text("requestId").unwrap_or_else(|| panic!("no request: {}", run_of(&ws, &id))).to_owned();
        let chat = dispatch.text("chatId").expect("a chat").to_owned();
        Waiting { ws, inbox, principals, issued, grants, id, request, chat, workflow, _dir: dir }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_workflow_hands_a_step_to_an_outside_agent_and_takes_its_answer() {
        let held = waiting().await;
        let Waiting { ws, chat, workflow, .. } = &held;
        assert_eq!(ws.read().chat(chat).and_then(|chat| chat.workflow_id.clone()), workflow.text("id").map(str::to_owned));
        // The Inbox says that it heard from the agent: nothing else asks the engine to look.
        held.answer("@Pip It is 42.");
        let run = held.ended().await;
        assert_eq!(run.text("status"), Some("completed"), "{run}");
        assert_eq!(run.at("context").text("agent_reply"), Some("It is 42."), "{run}");
        let state = ws.read();
        let texts: Vec<_> = state.chat(chat).expect("the chat").messages.iter().filter_map(|message| message.text.clone()).collect();
        assert!(texts.iter().any(|text| text.contains("It is 42.")), "{texts:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_step_fails_as_soon_as_the_agent_loses_what_it_was_given() {
        let held = waiting().await;
        let mut less = held.grants.clone();
        less["resources"]["workflows"] = json!({"mode": "none", "actions": []});
        held.principals.set_principal_overrides(&held.issued.principal_id, &less, &Actor::owner()).expect("a change");
        let run = held.ended().await;
        assert_eq!(run.text("status"), Some("failed"), "{run}");
        let why = run.at("steps").at("ask").text("error").unwrap_or_default();
        assert!(why.starts_with("External agent access revoked: "), "{run}");
    }
}
