//! The owner's delegation rules, checked against what the JavaScript says (tests/golden/rules.json).

mod common;

use std::sync::Arc;

use bk_base::{Json, JsonMut, Value, js, json};
use bk_models::failover::Needs;
use bk_router::orchestration::{self, Author, Delegation};
use common::{Answer, host::Host, replay, value_with};

fn some(value: Value) -> Answer {
    Ok(Some(value))
}

fn refused<T>(done: bk_base::Result<T>, show: impl FnOnce(T) -> Value) -> Answer {
    done.map(|ok| Some(show(ok))).map_err(|error| error.message().to_owned())
}

/// What a stamp of "now" is: the clock differs between runs.
fn unstamp(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(unstamp),
        Value::Object(fields) => {
            if let Some(stamp) = fields.get("updatedAt").and_then(Value::as_i64)
                && (stamp - bk_base::now_ms()).abs() < 60_000
            {
                fields.insert("updatedAt".into(), "now".into());
            }
            fields.values_mut().for_each(unstamp);
        }
        _ => {}
    }
}

/// Makes the workspace the world describes: settings, bots, the catalog, providers, holds and health.
fn arrange(host: &Host, world: &Value) {
    *host.script.catalog.lock() = world.list("catalog").to_vec();
    *host.fixed.0.lock() = world.get("routed").filter(|routed| !routed.is_null()).cloned();
    {
        let mut state = host.ws.write();
        let settings = state.settings_mut();
        for key in ["orchestrationRules", "model", "subagentModel"] {
            let from = if key == "orchestrationRules" { "rules" } else { key };
            match world.get(from) {
                Some(value) => settings.put(key, value.clone()),
                None => settings.drop_field(key),
            }
        }
        state.bots_mut().retain(|bot| bot.id == "pip");
        for bot in world.list("bots") {
            let mut fields = bot.as_object().cloned().unwrap_or_default();
            fields.put("name", fields.get("id").cloned().unwrap_or_default());
            fields.put("role", "Helper");
            fields.put("instructions", "Help.");
            if let Some(found) = state.bots_mut().iter_mut().find(|found| Some(found.id.as_str()) == bot.text("id")) {
                found.model = fields.get("model").and_then(Value::as_object).cloned();
            } else if let Ok(bot) = serde_json::from_value(Value::Object(fields)) {
                state.bots_mut().push(bot);
            }
        }
    }
    host.described(world);
}

fn needs_of(value: &Value) -> Needs {
    Needs::from_json(value)
}

fn delegation(ctx: &Value) -> Delegation {
    Delegation {
        role: ctx.text("role").map(str::to_owned),
        work_type: ctx.text("workType").map(str::to_owned),
        bot_id: ctx.text("botId").map(str::to_owned),
        selection: ctx.at("selection").clone(),
        human: ctx.yes("human"),
        requested_effort: ctx.text("requestedEffort").map(str::to_owned),
        draft: ctx.get("draft").filter(|draft| !draft.is_null()).cloned(),
        catalog: ctx.get("catalog").map(|catalog| catalog.as_array().cloned().unwrap_or_default()),
        needs: ctx.get("needs").map(needs_of),
        attachments: ctx.at("attachments").clone(),
        check: ctx.yes("check"),
        retry: ctx.yes("retry"),
        source: ctx.text("source").map(str::to_owned),
        accept: ctx.text("acceptOnly").map(|only| {
            let only = only.to_owned();
            Arc::new(move |row: &Value| format!("{}/{}", js::string(row.at("provider")), js::string(row.at("id"))) == only) as orchestration::Accept
        }),
    }
}

/// Waits for a future from a step of the replay, which is not async itself.
fn wait<T>(handle: &tokio::runtime::Handle, future: impl std::future::Future<Output = T>) -> T {
    tokio::task::block_in_place(|| handle.block_on(future))
}

#[tokio::test(flavor = "multi_thread")]
async fn rules_match_the_javascript() {
    let host = Host::new();
    let handle = tokio::runtime::Handle::current();
    let mut world = Value::Null;
    let steps = replay("rules", |step| {
        let arg = |at: usize| value_with(step.args.get(at).unwrap_or(&Value::Null), &world);
        let (a, b, c, d) = (arg(0), arg(1), arg(2), arg(3));
        let given = |at: usize| step.args.get(at).is_some_and(|given| !common::undefined(given));
        if step.call == "world" {
            world = a;
            return Ok(None);
        }
        if a.is_object() && step.call != "rules" && step.call != "workType" {
            arrange(&host, &a);
        }
        let ws = &host.ws;
        match step.call {
            "rules" => {
                let author = b.at("author");
                let author = author.is_object().then(|| Author { id: js::string(author.at("id")), name: js::string(author.at("name")) });
                let previous = b.get("previous").cloned().unwrap_or_else(|| json!([]));
                refused(orchestration::orchestration_rules(&a, &previous, b.yes("restore"), author.as_ref()), |mut rules| {
                    unstamp(&mut rules);
                    rules
                })
            }
            "workType" => refused(orchestration::work_type_field(given(0).then_some(&a)), |field| field.map_or(Value::Null, Value::from)),
            "active" => some(Value::Array(orchestration::active_rules(&ws.read()))),
            "scoped" => {
                let rules = orchestration::scoped_rules(
                    &ws.read(),
                    b.text("role"),
                    b.text("botId"),
                    b.text("workType"),
                    b.get("draft").filter(|draft| !draft.is_null()),
                );
                some(Value::Array(rules))
            }
            "brief" => some(common::brief(&orchestration::orchestration_brief(&ws.read()).into())),
            "check" => refused(orchestration::check_rules(&ws.read(), &b), |()| Value::Null),
            "dispatch" => refused(wait(&handle, orchestration::check_dispatch(ws, &b, &c, &needs_of(&d))), |()| Value::Null),
            "resolve" => refused(
                wait(&handle, orchestration::resolve_delegation(ws, delegation(&b))),
                |out| json!({"selection": out.selection, "trace": out.trace.unwrap_or(Value::Null)}),
            ),
            // No input is an empty preview (`input = {}`).
            "preview" => refused(wait(&handle, orchestration::preview_orchestration(ws, &if given(1) { b } else { json!({}) })), |out| out),
            other => panic!("no call {other}"),
        }
    });
    assert!(steps > 200, "{steps} steps");
}
