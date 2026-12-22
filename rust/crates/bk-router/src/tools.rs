//! The tools a private owner chat has to read and change the rules for delegated work, and the review
//! of an owner's exception.
//!
//! Follows orchestration-tools.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Answer, Asking, Tool, ToolSource, Turn, Use, Workspace, people::agent_origin};
use bk_state::{Chat, Run, State};

use crate::orchestration::{Author, Delegation, ROLES, Resolution, orchestration_rules, resolve_delegation, work_type_field};

/// The text parameters of a rule, as the tools' schemas have them.
fn text() -> Value {
    json!({"type": "string", "maxLength": 160})
}

fn role() -> Value {
    json!({"type": "string", "enum": ROLES})
}

/// The work-type parameter every delegating tool has.
pub fn work_type_parameter() -> Value {
    json!({"type": "string", "maxLength": 160, "description": "Delegation rule category, e.g. code or audit."})
}

/// `confirm_override`: asked of an owner once, for one model.
pub fn override_parameter() -> Value {
    json!({"type": "boolean", "description": "Only on owner request, ask approval once for this model (required) and effort. Not a grant."})
}

fn rule_schema() -> Value {
    let mut model = text();
    model.put("description", "Exact catalog model ID, without the provider.");
    let mut family = text();
    family.put("description", "Model ID prefix at a separator boundary, instead of model.");
    let mut provider = text();
    provider.put("description", "Provider instance ID.");
    let mut preferred = text();
    preferred.put("description", "provider/model");
    json!({
        "type": "object", "required": ["id"], "additionalProperties": false,
        "properties": {
            "id": text(), "enabled": {"type": "boolean"}, "provider": provider, "model": model, "family": family,
            "role": role(), "botId": text(), "workType": work_type_parameter(), "preferredModel": preferred,
            "defaultEffort": text(), "allowedEfforts": {"type": "array", "minItems": 1, "maxItems": 32, "items": text()},
        },
    })
}

/// Whether a turn has no one but the owner in it: an owner-only chat, no member, no outside agent.
pub fn private_turn(ws: &Workspace, state: &State, chat: &Chat, run: Option<&Run>, turn: &Turn) -> bool {
    let people = ws.people(state);
    people.is_owner_only(chat)
        && turn.sender.member().is_none()
        && turn.sender.also.is_empty()
        && !run.is_some_and(|run| run.extra.truthy("inbox"))
        && turn.sender.agent().is_none()
        && run.is_none_or(|run| agent_origin(&run.extra).is_none())
        && !people.access(chat, &turn.sender).member
}

fn background(run: &Run) -> bool {
    run.extra.truthy("proactive")
        || !run.extra.at("scheduleId").is_null()
        || run.panel_id.is_some()
        || run.extra.truthy("upkeep")
        || run.extra.at("inbox").truthy("unattended")
}

/// Whether the turn is a private owner turn that may change what is saved: no background work, no job.
pub fn writable(ws: &Workspace, state: &State, chat: &Chat, run: Option<&Run>, turn: &Turn) -> bool {
    private_turn(ws, state, chat, run, turn)
        && !run.is_some_and(|run| {
            background(run)
                || run.task_id.is_some()
                || run.extra.truthy("taskReviewId")
                || run.workflow_run_id.is_some()
                || run.extra.truthy("widgetId")
                || run.extra.truthy("reaction")
                || run.extra.at("recovery").truthy("proactiveCheck")
                || run.extra.truthy("recipeEvent")
        })
        && chat.task_id.is_none()
        && chat.workflow_id.is_none()
        && !turn.state().more.truthy("unattended")
        && turn.sender.from.is_none()
        && !turn.see(state, |view| view.extra.truthy("readOnlyWorker"))
        && !turn.recovering
}

/// Whether the turn is one that is still going on.
pub fn turn_live(ws: &Workspace, turn: &Arc<Turn>) -> bool {
    ws.active.get(&turn.chat_id).is_some_and(|active| Arc::ptr_eq(&active, turn)) || (turn.child_id.is_some() && turn.is_live())
}

/// A normal tool call is never proof of intent, even in Approve all. Binds the reviewed payload to this
/// active private turn and rejects a stale confirmation.
pub async fn review(ws: &Arc<Workspace>, turn: &Arc<Turn>, title: &str, detail: &str) -> Result<()> {
    let live = || {
        let state = ws.read();
        let run = turn.run(&state, Run::clone);
        let writable = turn.see(&state, |chat| writable(ws, &state, chat, run.as_ref(), turn));
        // Let go of at once: a helper's turn is asked for the same below.
        let over = {
            let held = turn.state();
            held.ended || held.stopped
        };
        writable && !over && turn_live(ws, turn) && !ws.is_closing()
    };
    if !live() {
        return Err(Error::new("Only an active, private owner chat can request this change."));
    }
    let mut view = Map::new();
    view.put("kind", "permission");
    view.put("review", true);
    view.put("ownerOnly", true);
    view.put("orchestration", true);
    view.put("title", title);
    view.put("detail", detail);
    let asking = Asking {
        chat: turn.chat_id.clone(),
        bot: turn.speaking(),
        turn: Some(turn.clone()),
        view,
        detach: false,
        timeout: None,
        cancel: turn.cancel.child_token(),
        validate: None,
        device: None,
    };
    let answer = ws.asks.request(ws, asking).await;
    if !live() || answer.text("action") != Some("approve") {
        return Err(Error::new("The owner declined or the request expired."));
    }
    Ok(())
}

/// The tools of the delegation rules.
pub struct OrchestrationTools;

impl ToolSource for OrchestrationTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let (private, can_write) = {
            let state = ws.read();
            let run = turn.run(&state, Run::clone);
            turn.see(&state, |chat| (private_turn(ws, &state, chat, run.as_ref(), turn), writable(ws, &state, chat, run.as_ref(), turn)))
        };
        let mut tools = Vec::new();
        if !private {
            return tools;
        }
        tools.push(
            Tool::new(
                "orchestration_rules",
                "Read this computer’s delegation rules. Include a provider/model to preview the effective choice, or search catalog IDs and efforts with query.",
                json!({"type": "object", "properties": {"model": text(), "role": role(), "botId": text(), "workType": text(), "query": text()}, "additionalProperties": false}),
                |used| async move { read_rules(used).await },
            )
            .family("profile")
            .reads(),
        );
        if can_write {
            tools.push(
                Tool::new(
                    "orchestration_rule_set",
                    "When the owner asks for a lasting delegation preference in ordinary language, propose one complete rule (replace by id), or remove one by removeId. The owner reviews it before saving. Does not change the main chat.",
                    json!({"type": "object", "properties": {"rule": rule_schema(), "removeId": text()}, "additionalProperties": false}),
                    |used| async move { set_rule(used).await },
                )
                .family("profile"),
            );
        }
        tools
    }
}

async fn read_rules(used: Use) -> Result<Answer> {
    let Use { ws, turn, args, .. } = used;
    let live = || {
        let state = ws.read();
        let run = turn.run(&state, Run::clone);
        let private = turn.see(&state, |chat| private_turn(&ws, &state, chat, run.as_ref(), &turn));
        private && turn_live(&ws, &turn) && turn.is_live()
    };
    if !live() {
        return Err(Error::new("Open a private owner chat to inspect delegation rules."));
    }
    let mut result = Map::new();
    if args.has("query") {
        let search = js::string(args.at("query")).to_lowercase();
        let catalog = ws.engine().models(&ws, Map::new()).await?;
        let rows: Vec<Value> = catalog
            .iter()
            .filter(|m| {
                !m.no("available")
                    && m.truthy("available")
                    && m.text("provider") != Some(crate::pool::ROUTER_PROVIDER)
                    && m.text("api") != Some("decisions")
                    && format!(
                        "{}/{} {}",
                        js::string(m.at("provider")),
                        js::string(m.at("id")),
                        if m.truthy("resolvedModel") { js::string(m.at("resolvedModel")) } else { String::new() }
                    )
                    .to_lowercase()
                    .contains(&search)
            })
            .take(50)
            .map(|m| json!({"provider": m.at("provider"), "id": m.at("id"), "resolvedModel": m.at("resolvedModel"), "efforts": m.at("efforts")}))
            .collect();
        result.put("models", rows);
    }
    if args.truthy("model") {
        let role = args.filled("role").unwrap_or("subagent");
        let model = js::string(args.at("model"));
        let mut parts = model.split('/');
        let provider = parts.next().unwrap_or_default().to_owned();
        let id: Vec<&str> = parts.collect();
        if !ROLES.contains(&role) || id.is_empty() {
            return Err(Error::new("Use a delegated role and provider/model."));
        }
        let bot = args.filled("botId").map(str::to_owned).or_else(|| ws.read().chat(&turn.chat_id).map(|chat| chat.bot_id.clone()));
        let delegation = Delegation {
            role: Some(role.to_owned()),
            bot_id: bot,
            work_type: work_type_field(args.get("workType"))?,
            selection: json!({"provider": provider, "model": id.join("/")}),
            check: true,
            ..Delegation::default()
        };
        let Resolution { trace, .. } = resolve_delegation(&ws, delegation).await?;
        result.put("preview", trace.unwrap_or(Value::Null));
    }
    if !live() {
        return Err(Error::new("This turn ended."));
    }
    let mut out = Map::new();
    out.put("rules", ws.read().settings().at("orchestrationRules").clone());
    for (key, value) in result {
        out.put(&key, value);
    }
    Ok(Answer::Text(js::stringify(&Value::Object(out))))
}

async fn set_rule(used: Use) -> Result<Answer> {
    let Use { ws, turn, args, .. } = used;
    let (rule, remove) = (args.get("rule").filter(|rule| bk_base::json::truthy(rule)), args.filled("removeId"));
    if rule.is_some() == remove.is_some() {
        return Err(Error::new("Supply one rule or removeId."));
    }
    let before = ws.read().settings().at("orchestrationRules").clone();
    let list = before.as_array().cloned().unwrap_or_default();
    let key = remove.map(str::to_owned).or_else(|| rule.and_then(|rule| rule.text("id").map(str::to_owned)));
    let at = list.iter().position(|each| each.text("id") == key.as_deref());
    if remove.is_some() && at.is_none() {
        return Err(Error::new("Unknown rule."));
    }
    let mut next = list.clone();
    match (remove, at, rule) {
        (Some(_), Some(at), _) => {
            next.remove(at);
        }
        (None, Some(at), Some(rule)) => next[at] = rule.clone(),
        (None, None, Some(rule)) => next.push(rule.clone()),
        _ => {}
    }
    let checked = orchestration_rules(&Value::Array(next.clone()), &Value::Null, false, None)?;
    let after = if remove.is_some() {
        Value::Null
    } else {
        checked.as_array().and_then(|rules| rules.get(at.unwrap_or(next.len().saturating_sub(1)))).cloned().unwrap_or_default()
    };
    let detail = js::stringify_indented(&json!({"before": at.and_then(|at| list.get(at)).cloned().unwrap_or(Value::Null), "after": after}), 2);
    review(&ws, &turn, "Change delegation rules for all bots on this computer?", &detail).await?;
    if ws.read().settings().at("orchestrationRules") != &before {
        return Err(Error::new("Rules changed during review. Read them again."));
    }
    {
        // The rule that changed is kept as the bot's own, with its name and the time.
        let mut state = ws.write();
        let bot = turn.see(&state, |chat| chat.bot_id.clone());
        let author = state.bot(&bot).map(|bot| Author { id: bot.id.clone(), name: bot.name.clone() });
        let kept = orchestration_rules(&checked, &before, false, author.as_ref())?;
        state.settings_mut().put("orchestrationRules", kept);
    }
    let saved = ws.read().settings().at("orchestrationRules").clone();
    Ok(Answer::Text(js::stringify(&json!({"saved": true, "rules": saved}))))
}
