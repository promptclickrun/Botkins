//! The tools a bot has for the Inbox: answering an outside agent's request, and asking an outside
//! agent. Follows `external-inbox/tools.mjs`.
//!
//! Which tools a turn has depends on whose turn it is: the turn of an agent's request has the ones
//! that read and answer it, a turn of the person's chat has the ones that ask agents. Every call
//! checks again that its turn is still there and, for a request, that the request is.

use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace, rules};
use bk_state::{Doc, Docs};

use crate::{
    contract::Origin,
    delivery::Delivery,
    service::{InboxRef, mentioned},
};

const GONE: &str = "This Inbox turn is no longer available.";
const CHUNK: usize = 12 * 1024;

/// The reference of the request a run works on.
fn reference_of(run: &bk_state::Run) -> Option<InboxRef> {
    InboxRef::from_value(run.extra.at("inbox"))
}

/// Where a request a bot makes from this turn is answered. Unattended when no person is there.
pub fn inbox_origin(chat: &str, run: &bk_state::Run) -> Origin {
    let background = run.extra.truthy("proactive")
        || !run.extra.at("scheduleId").is_null()
        || run.panel_id.is_some()
        || run.extra.truthy("upkeep")
        || run.extra.at("inbox").truthy("unattended");
    Origin { chat_id: chat.to_owned(), turn_id: run.id.clone(), unattended: background || run.extra.truthy("taskId") || run.extra.truthy("workflowRunId") }
}

fn string() -> Value {
    json!({"type": "string"})
}

fn key() -> Value {
    json!({"type": "string", "description": "Unique operation ID. Reuse it only for an identical retry."})
}

fn attachments_schema() -> Value {
    json!({"type": "array", "maxItems": 8, "items": {
        "type": "object", "properties": {"name": string(), "mediaType": string(), "base64": string()},
        "required": ["name", "mediaType", "base64"], "additionalProperties": false,
    }})
}

fn schema(properties: Value, required: &[&str]) -> Value {
    json!({"type": "object", "properties": properties, "required": required, "additionalProperties": false})
}

/// The files of an agent's reply or request, uploaded to its Inbox.
fn files(delivery: &Delivery, principal: &str, bot: &str, input: &Value) -> Result<Vec<Value>> {
    let list = match input {
        Value::Null => Vec::new(),
        Value::Array(list) if list.len() <= 8 => list.clone(),
        _ => return Err(Error::new("Attach up to eight Inbox files.")),
    };
    let service = delivery.service()?;
    list.iter()
        .map(|file| {
            let encoded = js::string(file.at("base64"));
            let bytes =
                STANDARD.decode(&encoded).ok().filter(|bytes| STANDARD.encode(bytes) == encoded).ok_or_else(|| Error::new("Supply the file as base64."))?;
            let (sha256, size) = service.host.upload(principal, bot, &bytes)?;
            Ok(json!({"name": file.at("name"), "mediaType": file.at("mediaType"), "sha256": sha256, "sizeBytes": size}))
        })
        .collect()
}

/// What a turn knows when its tools are made, and checks again each time one is used.
struct Scene {
    chat: String,
    bot: String,
    reference: Option<InboxRef>,
}

impl Scene {
    /// The turn is still the chat's, and its request is still there.
    fn check(&self, delivery: &Delivery, used: &Use) -> Result<()> {
        let ws = &used.ws;
        let owner_only = {
            let state = ws.read();
            state.chat(&self.chat).is_some_and(|chat| ws.people(&state).is_owner_only(chat))
        };
        let turn_state = used.turn.state();
        let live = ws.active.is(&used.turn) && !turn_state.stopped && !turn_state.ended;
        let provenance = turn_state.more.get("inboxProvenance").and_then(Value::as_str).map(str::to_owned);
        drop(turn_state);
        if !live || ws.is_closing() || !owner_only {
            return Err(Error::new(GONE));
        }
        if let Some(reference) = &self.reference {
            delivery.validate(reference, provenance.as_deref())?;
        }
        Ok(())
    }
}

/// The Inbox tools of every turn.
pub struct InboxTools(pub Arc<Delivery>);

impl ToolSource for InboxTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let delivery = &self.0;
        // Read first: the turn's lock isn't held while the state is asked for.
        let catalog = turn.state().more.yes("catalog");
        if catalog {
            return self.catalog();
        }
        if !delivery.enabled() {
            return Vec::new();
        }
        let (scene, run) = {
            let state = ws.read();
            let (Some(bot), Some(run)) = (state.bot(&turn.speaking()), turn.run(&state, Clone::clone)) else {
                return Vec::new();
            };
            let origin = bk_teamwork::children::origin_of(&turn.sender, Some(&Value::Object(run.to_map())));
            // The chat as the turn has it: in a group it is the chat of the bot that speaks.
            let blocked = state.chat(&turn.chat_id).is_none()
                || turn.see(&state, |chat| bot.id != chat.bot_id || !ws.people(&state).is_owner_only(chat))
                || turn.sender.member().is_some()
                || turn.child_id.is_some()
                || (origin.is_some() && !run.extra.truthy("inbox"));
            if blocked {
                return Vec::new();
            }
            (Scene { chat: turn.chat_id.clone(), bot: bot.id.clone(), reference: reference_of(&run) }, run)
        };
        let mut tools = Vec::new();
        if let Some(reference) = scene.reference.clone() {
            tools.extend(self.answering(&scene, reference));
            return tools;
        }
        tools.extend(self.asking(&scene, &run));
        tools
    }
}

impl InboxTools {
    fn tool(
        &self,
        scene: &Arc<Scene>,
        name: &str,
        description: String,
        parameters: Value,
        call: impl Fn(&Arc<Delivery>, &Scene, &Use) -> Result<Value> + Send + Sync + 'static,
    ) -> Tool {
        let (delivery, scene) = (self.0.clone(), scene.clone());
        let call = Arc::new(call);
        Tool::new(name, description, parameters, move |used: Use| {
            let (delivery, scene, call) = (delivery.clone(), scene.clone(), call.clone());
            async move {
                scene.check(&delivery, &used)?;
                Ok(Answer::Text(js::stringify(&call(&delivery, &scene, &used)?)))
            }
        })
        .family("teamwork")
    }

    /// Every Inbox tool there could be, for the list of what exists. None of them can be used from it.
    fn catalog(&self) -> Vec<Tool> {
        let scene = Arc::new(Scene { chat: String::new(), bot: String::new(), reference: None });
        let gone = |_: &Arc<Delivery>, _: &Scene, _: &Use| Err(Error::new(GONE));
        let reference = json!({"agent": {"type": "string", "description": "External agent's @name."}, "requestId": string()});
        let mut cancelling = reference.clone();
        cancelling.put("idempotencyKey", key());
        vec![
            self.tool(&scene, "inbox_project", "Read a shared project's name and description by ID.".into(), schema(json!({"id": string()}), &["id"]), gone),
            self.tool(
                &scene,
                "inbox_attachment",
                "Read up to 12 KiB from a file on this Inbox message. Offset is in bytes.".into(),
                schema(json!({"attachmentId": string(), "offset": {"type": "integer", "minimum": 0}}), &["attachmentId"]),
                gone,
            ),
            self.tool(
                &scene,
                "inbox_reply",
                "Send progress or a reply on this request. Start with @ and the agent's name. Your final answer completes it. To ask for input or reject this task, send input-required or rejected once, then finish with [SILENT].".into(),
                schema(
                    json!({"type": {"enum": ["progress", "reply", "input-required", "rejected"], "type": "string"}, "text": string(), "idempotencyKey": key(), "attachments": attachments_schema()}),
                    &["type", "text", "idempotencyKey"],
                ),
                gone,
            ),
            self.tool(
                &scene,
                "inbox_send",
                "Send a request to an external agent. Start the text with @name. Results resume this chat automatically. Do not wait or poll.".into(),
                schema(
                    json!({"text": string(), "idempotencyKey": key(), "threadId": string(), "conversationId": string(), "attachments": attachments_schema()}),
                    &["text", "idempotencyKey"],
                ),
                gone,
            ),
            self.tool(&scene, "inbox_status", "Check a request sent from this chat.".into(), schema(reference, &["agent", "requestId"]), gone),
            self.tool(
                &scene,
                "inbox_cancel",
                "Cancel a request sent from this chat and discard its pending results.".into(),
                schema(cancelling, &["agent", "requestId", "idempotencyKey"]),
                gone,
            ),
        ]
    }

    /// The tools of a turn that answers an agent's request.
    fn answering(&self, scene: &Scene, reference: InboxRef) -> Vec<Tool> {
        let scene = Arc::new(Scene { chat: scene.chat.clone(), bot: scene.bot.clone(), reference: Some(reference.clone()) });
        let delivery = &self.0;
        let mut tools = Vec::new();
        tools.push(self.tool(
            &scene,
            "inbox_project",
            "Read a shared project's name and description by ID.".into(),
            schema(json!({"id": string()}), &["id"]),
            |delivery, scene, used| {
                let id = used.text("id").unwrap_or_default();
                let reference = scene.reference.as_ref().ok_or_else(|| Error::new(GONE))?;
                let provenance = used.turn.state().more.get("inboxProvenance").and_then(Value::as_str).map(str::to_owned);
                if !delivery.allows(reference, provenance.as_deref(), "project.read", id)? {
                    return Err(Error::new("This project isn't shared with this agent."));
                }
                let state = used.ws.read();
                let project = state.doc(Docs::Projects, id);
                let bot = rules::bot(&state, &scene.bot)?;
                if let Some(refusal) = rules::project_refusal(&state, bot, project) {
                    return Err(Error::new(refusal));
                }
                let project = project.unwrap_or(&Value::Null);
                Ok(json!({"id": project.at("id"), "name": project.at("name"), "description": project.at("description")}))
            },
        ));
        tools.push(self.tool(
            &scene,
            "inbox_attachment",
            "Read up to 12 KiB from a file on this Inbox message. Offset is in bytes.".into(),
            schema(json!({"attachmentId": string(), "offset": {"type": "integer", "minimum": 0}}), &["attachmentId"]),
            |delivery, scene, used| {
                let reference = scene.reference.as_ref().ok_or_else(|| Error::new(GONE))?;
                let file = delivery.service()?.host.attachment(reference, used.text("attachmentId").unwrap_or_default())?;
                let offset = match used.args.at("offset") {
                    Value::Null => 0,
                    value => js::integer(value)
                        .filter(|offset| *offset >= 0 && *offset as usize <= file.bytes.len())
                        .ok_or_else(|| Error::new("Invalid attachment offset."))? as usize,
                };
                let end = (offset + CHUNK).min(file.bytes.len());
                Ok(json!({"name": file.name, "mediaType": file.media_type, "sizeBytes": file.bytes.len(), "base64": STANDARD.encode(&file.bytes[offset..end])}))
            },
        ));
        let service = delivery.service();
        let can_reply = service.as_ref().ok().and_then(|service| service.host.validate(&reference).ok()).is_some_and(|validated| validated.can_reply);
        if can_reply {
            let a2a = service.as_ref().ok().and_then(|service| service.host.is_a2a(&reference).ok()).unwrap_or(false);
            let types: &[&str] = if a2a { &["progress", "reply", "input-required", "rejected"] } else { &["progress", "reply"] };
            let extra = if a2a { " To ask for input or reject this task, send input-required or rejected once, then finish with [SILENT]." } else { "" };
            let parameters = schema(
                json!({"type": {"enum": types, "type": "string"}, "text": string(), "idempotencyKey": key(), "attachments": attachments_schema()}),
                &["type", "text", "idempotencyKey"],
            );
            tools.push(self.tool(
                &scene,
                "inbox_reply",
                format!("Send progress or a reply on this request. Start with @ and the agent's name. Your final answer completes it.{extra}"),
                parameters,
                move |delivery, scene, used| {
                    let reference = scene.reference.as_ref().ok_or_else(|| Error::new(GONE))?;
                    let kind = used.text("type").unwrap_or_default();
                    if !types.contains(&kind) {
                        return Err(Error::new("Choose a supported Inbox reply type."));
                    }
                    let outcome = matches!(kind, "input-required" | "rejected").then_some(kind);
                    let key = js::string(used.args.at("idempotencyKey"));
                    let service = delivery.service()?;
                    let mut input = json!({
                        "version": 1, "type": if outcome.is_some() { "reply" } else { kind }, "requestId": reference.request_id,
                        "leaseId": service.host.validate(reference)?.lease_id, "text": used.args.at("text"),
                        "idempotencyKey": outcome.map_or(key.clone(), |outcome| format!("{outcome}:{key}")),
                    });
                    if input.at("leaseId").is_null() {
                        input.drop_field("leaseId");
                    }
                    if !used.args.at("attachments").is_null() {
                        input.put("attachments", Value::Array(files(delivery, &reference.principal_id, &scene.bot, used.args.at("attachments"))?));
                    }
                    Ok(service.host.respond(reference, &input, outcome)?)
                },
            ));
        }
        tools
    }

    /// The tools of the person's chat that ask agents.
    fn asking(&self, scene: &Scene, run: &bk_state::Run) -> Vec<Tool> {
        let delivery = &self.0;
        let (Ok(principals), Ok(service)) = (delivery.principals(), delivery.service()) else { return Vec::new() };
        let recipients: Vec<Value> = principals
            .list_principals()
            .unwrap_or_default()
            .into_iter()
            .filter(|record| principals.may_receive(record.text("id").unwrap_or_default(), &scene.bot).is_ok_and(|decision| decision.ok))
            .collect();
        if recipients.is_empty() {
            return Vec::new();
        }
        let origin = Arc::new(inbox_origin(&scene.chat, run));
        let targets: Vec<&Value> = recipients
            .iter()
            .filter(|record| service.host.can_request(record.text("id").unwrap_or_default(), &scene.bot, Some(&scene.chat)).unwrap_or(false))
            .collect();
        let scene = Arc::new(Scene { chat: scene.chat.clone(), bot: scene.bot.clone(), reference: None });
        let mut tools = Vec::new();
        if !targets.is_empty() {
            let available = targets.iter().map(|record| format!("@{}", js::string(record.at("profile").at("name")))).collect::<Vec<_>>().join(", ");
            let parameters = schema(
                json!({"text": string(), "idempotencyKey": key(), "threadId": string(), "conversationId": string(), "attachments": attachments_schema()}),
                &["text", "idempotencyKey"],
            );
            tools.push(self.tool(
                &scene,
                "inbox_send",
                format!("Send a request to an external agent. Start the text with @name. Results resume this chat automatically. Do not wait or poll. Available: {available}"),
                parameters,
                move |delivery, scene, used| {
                    let text = used.text("text").unwrap_or_default();
                    let service = delivery.service()?;
                    let principals = delivery.principals()?;
                    let matches: Vec<String> = principals
                        .list_principals()?
                        .iter()
                        .filter(|record| principals.may_receive(record.text("id").unwrap_or_default(), &scene.bot).is_ok_and(|decision| decision.ok))
                        .filter(|record| mentioned(text, &js::string(record.at("profile").at("name"))))
                        .filter(|record| service.host.can_request(record.text("id").unwrap_or_default(), &scene.bot, Some(&scene.chat)).unwrap_or(false))
                        .map(|record| js::string(record.at("id")))
                        .collect();
                    let [principal] = matches.as_slice() else { return Err(Error::new("Start with one available agent's @name.")) };
                    let mut input = json!({"version": 1, "type": "request", "text": text, "idempotencyKey": used.args.at("idempotencyKey")});
                    for name in ["threadId", "conversationId"] {
                        if let Some(value) = used.args.filled(name) {
                            input.put(name, value);
                        }
                    }
                    input.put("attachments", Value::Array(files(delivery, principal, &scene.bot, used.args.at("attachments"))?));
                    Ok(service.host.send(principal, &scene.bot, Some(&origin), &input)?)
                },
            ));
        }
        let reference = json!({"agent": {"type": "string", "description": "External agent's @name."}, "requestId": string()});
        tools.push(self.tool(
            &scene,
            "inbox_status",
            "Check a request sent from this chat.".into(),
            schema(reference.clone(), &["agent", "requestId"]),
            |delivery, scene, used| {
                let principal = target(delivery, scene, used.text("agent"))?;
                let mut status = delivery.service()?.host.wait(&principal, &scene.bot, used.text("requestId").unwrap_or_default())?;
                let origin = status.at("origin").clone();
                if origin.text("chatId") != Some(scene.chat.as_str()) {
                    return Err(Error::new("No such request in this chat."));
                }
                status.drop_field("origin");
                Ok(status)
            },
        ));
        let mut cancelling = reference;
        cancelling.put("idempotencyKey", key());
        tools.push(self.tool(
            &scene,
            "inbox_cancel",
            "Cancel a request sent from this chat and discard its pending results.".into(),
            schema(cancelling, &["agent", "requestId", "idempotencyKey"]),
            |delivery, scene, used| {
                let principal = target(delivery, scene, used.text("agent"))?;
                let input = json!({"version": 1, "type": "cancel", "requestId": used.args.at("requestId"), "idempotencyKey": used.args.at("idempotencyKey")});
                Ok(delivery.service()?.host.cancel(&principal, &scene.bot, &scene.chat, &input)?)
            },
        ));
        tools
    }
}

/// The one agent a name stands for among those the bot may write to.
fn target(delivery: &Delivery, scene: &Scene, name: Option<&str>) -> Result<String> {
    let principals = delivery.principals()?;
    let wanted = name.map(str::to_lowercase);
    let matches: Vec<String> = principals
        .list_principals()?
        .iter()
        .filter(|record| principals.may_receive(record.text("id").unwrap_or_default(), &scene.bot).is_ok_and(|decision| decision.ok))
        .filter(|record| wanted.as_deref() == Some(format!("@{}", js::string(record.at("profile").at("name")).to_lowercase()).as_str()))
        .map(|record| js::string(record.at("id")))
        .collect();
    match matches.as_slice() {
        [one] => Ok(one.clone()),
        _ => Err(Error::new("Choose one available external agent by @name.")),
    }
}
