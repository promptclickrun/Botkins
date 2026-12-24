//! A recipe button that asks for a workflow (`recipe-workflow.mjs`). A tap can only ask: the answer
//! carries an opaque ticket, and the second call takes that ticket, never a target or inputs. The
//! owner's link between a button and a workflow is checked again at both steps.

use std::sync::Arc;

use base64::Engine as _;
use bk_a2ui::consts::A2UI_LIMITS;
use bk_base::{Json, Map, Result, Value, refuse};
use bk_cards::surfaces::{self, Found};
use bk_core::{Sender, Workspace};
use bk_state::{Chat, State};
use parking_lot::Mutex;
use serde_json::json;

use crate::{
    agent::{can_run_workflow, can_use_recipe_library, private_chat, require_recipe_event},
    drafts::{ManualWorkflow, manual_recipe_workflow, recipe_buttons},
    library::{Ask, Library},
    recipe::is_local_recipe_id,
};

const TICKET_MS: i64 = 120_000;
const MAX_TICKETS: usize = 64;

/// The workflows of this computer, as far as recipes need them.
pub trait RecipeWorkflows: Send + Sync {
    /// A workflow by id, as the workflows list gives it.
    fn get<'a>(&self, _state: &'a State, _id: &str) -> Option<&'a Value> {
        None
    }
    /// Every workflow.
    fn list(&self, _ws: &Arc<Workspace>) -> Vec<Value> {
        Vec::new()
    }
    /// Starts a workflow at its manual trigger with no inputs, for the owner. Never given context,
    /// a model, a message or event fields of the card.
    fn run_manual(&self, _ws: &Arc<Workspace>, _workflow: &ManualWorkflow) -> Result<()> {
        Err(bk_base::Error::new("Workflows are not available."))
    }
}

struct Ticket {
    chat_id: String,
    surface: Value,
    action_id: Value,
    id: String,
    revision: String,
    expires: i64,
}

/// The requests waiting for the owner's answer: at most 64, each good for two minutes.
pub struct Tickets {
    held: Mutex<Vec<(String, Ticket)>>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl Tickets {
    pub fn new(now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self { held: Mutex::new(Vec::new()), now }
    }
}

/// What a card gets pinned when it is drawn from a local recipe whose button the owner linked: a
/// marker that authorises nothing, so a revoked button never falls through to a turn of the bot.
/// Neither workflow metadata nor a ticket goes into the chat or the model's result.
pub fn recipe_request_marker(
    ws: &Arc<Workspace>,
    state: &State,
    record_id: &str,
    record_sha256: &str,
    chat: &Chat,
    sender: &Sender,
    helper: bool,
) -> Result<Option<Value>> {
    if !is_local_recipe_id(record_id) {
        return Ok(None);
    }
    let settings = Library::new(ws.dir()).read_recipe_settings(record_id)?;
    let Some(binding) = settings.binding.filter(|binding| binding.text("sha256") == Some(record_sha256)) else { return Ok(None) };
    let mut marker = json!({ "source": binding.get("source"), "event": binding.get("event"), "grant": binding.get("grant") });
    if !private_chat(ws, state, chat, sender, helper)
        && let Some(fields) = marker.as_object_mut()
    {
        fields.insert("blocked".into(), Value::Bool(true));
    }
    Ok(Some(marker))
}

fn changed() -> bk_base::Error {
    bk_base::Error::new("This workflow link changed or was removed. Review the recipe again.")
}

/// The workflow a card's button is linked to, after everything the owner reviewed is checked again.
fn target(ws: &Arc<Workspace>, workflows: &dyn RecipeWorkflows, state: &State, chat: &Chat, surface: &Value, actor: &str) -> Result<ManualWorkflow> {
    let marker = surface.at("recipeRequest");
    let bot = state.bot(surface.text("ownerBotId").unwrap_or_default());
    let allowed = actor == "owner"
        && !ws.is_closing()
        && !marker.is_null()
        && marker.truthy("grant")
        && !marker.truthy("blocked")
        && !surface.truthy("deleted")
        && bot.is_some_and(|bot| {
            private_chat(ws, state, chat, &Sender::default(), false)
                && can_use_recipe_library(ws, state, chat, None, &bot.id)
                && can_run_workflow(ws, state, chat, &bot.id)
        });
    let Some(bot) = bot.filter(|_| allowed) else { refuse!("Only the owner can request this workflow in a permitted private chat.") };
    let pin = surface.at("recipe");
    let (recipe_id, sha256) = (pin.text("recipeId").unwrap_or_default(), pin.text("sha256").unwrap_or_default());
    let library = Library::new(ws.dir());
    let record = library.get_recipe(&Value::String(recipe_id.to_owned()), &Ask::bot(&bot.id))?;
    let binding = library.read_recipe_settings(recipe_id)?.binding;
    let (source, event) = (marker.text("source").unwrap_or_default(), marker.text("event").unwrap_or_default());
    let linked = binding.as_ref().is_some_and(|binding| {
        binding.text("sha256") == Some(sha256)
            && binding.get("grant") == marker.get("grant")
            && binding.text("event") == Some(event)
            && binding.text("source") == Some(source)
    });
    let button = surface
        .list("components")
        .iter()
        .any(|c| c.text("component") == Some("Button") && c.text("id") == Some(source) && c.at("action").at("event").text("name") == Some(event));
    let Some(record) = record.filter(|record| {
        is_local_recipe_id(recipe_id) && record.text("source") == Some("local") && !record.truthy("readOnly") && record.text("sha256") == Some(sha256)
    }) else {
        return Err(changed());
    };
    let reachable = || {
        recipe_buttons(record.at("envelope"), surface.at("dataModel"), pin.get("stateId"))
            .is_ok_and(|buttons| buttons.iter().any(|b| b.source == source && b.event == event))
    };
    if !button || !linked || !reachable() {
        return Err(changed());
    }
    let workflow_id = binding.as_ref().and_then(|binding| binding.text("workflowId")).unwrap_or_default();
    let workflow = workflows.get(state, workflow_id).and_then(manual_recipe_workflow);
    match workflow {
        Some(workflow) if workflow.id == workflow_id && Some(workflow.revision.as_str()) == binding.as_ref().and_then(|binding| binding.text("revision")) => {
            Ok(workflow)
        }
        _ => refuse!("The workflow changed or is paused. Review the recipe again."),
    }
}

/// The first call: a tap on a linked button. Gives the answer of the card's action, with a ticket
/// and the name of the workflow for the owner to confirm.
pub fn request_recipe_workflow(
    ws: &Arc<Workspace>,
    workflows: &dyn RecipeWorkflows,
    tickets: &Tickets,
    chat_id: &str,
    surface: &Value,
    action: &Value,
    actor: &str,
) -> Result<Value> {
    let marker = surface.at("recipeRequest");
    if marker.is_null() || marker.text("source") != action.text("sourceComponentId") || marker.text("event") != action.text("name") {
        refuse!("Use the original workflow button.");
    }
    let workflow = {
        let state = ws.read();
        let Some(chat) = state.chat(chat_id) else { refuse!("Only the owner can request this workflow in a permitted private chat.") };
        target(ws, workflows, &state, chat, surface, actor)?
    };
    let mut result = json!({ "ok": true, "actionId": action.get("actionId"), "surface": surface });
    let fields = result.as_object_mut().expect("an object");
    if marker.truthy("completed") {
        fields.insert("idempotent".into(), Value::Bool(true));
        fields.insert("route".into(), "builtin".into());
        return Ok(result);
    }
    let now = (tickets.now)();
    let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bk_base::random_bytes::<24>());
    {
        let mut held = tickets.held.lock();
        held.retain(|(_, ticket)| ticket.expires > now && ticket.surface != *surface);
        if held.len() >= MAX_TICKETS {
            held.remove(0);
        }
        held.push((
            token.clone(),
            Ticket {
                chat_id: chat_id.to_owned(),
                surface: surface.clone(),
                action_id: action.get("actionId").cloned().unwrap_or(Value::Null),
                id: workflow.id.clone(),
                revision: workflow.revision.clone(),
                expires: now + TICKET_MS,
            },
        ));
    }
    fields.insert("idempotent".into(), Value::Bool(false));
    fields.insert("route".into(), "recipeWorkflow".into());
    fields.insert("request".into(), json!({ "token": token, "name": workflow.name, "id": workflow.id }));
    Ok(result)
}

/// The second call: the owner's answer to a ticket. Starts the workflow if they approved and nothing
/// the ticket was for has changed, and marks the card as done.
pub fn confirm_recipe_workflow(
    ws: &Arc<Workspace>,
    workflows: &dyn RecipeWorkflows,
    tickets: &Tickets,
    chat_id: &str,
    token: &str,
    approved: &Value,
    actor: &str,
) -> Result<Value> {
    if actor != "owner" {
        refuse!("Only the owner can confirm workflow requests.");
    }
    let ticket = {
        let mut held = tickets.held.lock();
        held.iter().position(|(key, _)| key == token).map(|at| held.remove(at).1)
    };
    let (Some(ticket), Value::Bool(approved)) = (ticket.filter(|ticket| ticket.chat_id == chat_id && ticket.expires > (tickets.now)()), approved) else {
        refuse!("This request expired. Tap the workflow button again.")
    };
    if !approved {
        return Ok(json!({ "started": false }));
    }
    // Checked and claimed in one hold of the state, so two confirmations can't both start it.
    let (claim, before, workflow, place) = {
        let mut state = ws.write();
        let Some(chat) = state.chat(chat_id).cloned() else { refuse!("The card changed. Tap the workflow button again.") };
        let id = ticket.surface.text("surfaceId").unwrap_or_default();
        let found = surfaces::find(&state, &chat, id).filter(|found| found.surface == ticket.surface && !found.surface.at("recipeRequest").truthy("completed"));
        let Some(Found { surface, place }) = found else { refuse!("The card changed. Tap the workflow button again.") };
        let request = surface.at("recipeRequest");
        let (source, event) = (request.text("source").unwrap_or_default().to_owned(), request.text("event").unwrap_or_default().to_owned());
        require_recipe_event(ws, &state, chat_id, &surface, &json!({ "sourceComponentId": source, "name": event }))?;
        let workflow = target(ws, workflows, &state, &chat, &surface, actor)?;
        if workflow.id != ticket.id || workflow.revision != ticket.revision {
            refuse!("The workflow changed. Review the recipe again.");
        }
        let now = (tickets.now)();
        let mut acted = surface.at("acted").as_object().cloned().unwrap_or_default();
        let action_key = bk_base::js::string(&ticket.action_id);
        acted.insert(action_key, json!({ "route": "builtin", "actedBy": actor, "actedAt": now }));
        let skip = acted.len().saturating_sub(A2UI_LIMITS.max_acted_records);
        let acted: Map = acted.into_iter().skip(skip).collect();
        let mut claimed = surface.clone();
        if let Some(fields) = claimed.as_object_mut() {
            fields.insert("updatedAt".into(), json!(now));
            let mut request = request.as_object().cloned().unwrap_or_default();
            request.insert("completed".into(), Value::Bool(true));
            fields.insert("recipeRequest".into(), Value::Object(request));
            fields.insert("acted".into(), Value::Object(acted));
        }
        surfaces::replace(&mut state, chat_id, &place, claimed.clone());
        (claimed, surface, workflow, place)
    };
    // The start is not told anything of the card: no context, model, message or event fields.
    if let Err(error) = workflows.run_manual(ws, &workflow) {
        let mut state = ws.write();
        if surfaces::find(&state, &state.chat(chat_id).cloned().unwrap_or_default(), claim.text("surfaceId").unwrap_or_default())
            .is_some_and(|found| found.surface == claim)
        {
            surfaces::replace(&mut state, chat_id, &place, before);
        }
        return Err(error);
    }
    Ok(json!({ "started": true }))
}
