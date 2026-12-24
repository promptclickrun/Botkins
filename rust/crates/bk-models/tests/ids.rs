//! Ids, names, details and engine names against the JavaScript's own answers.

mod common;

use bk_base::{Json, Value};
use bk_models::{
    Known, alias_family, canonical_model_id, claude_model_id, claude_published, clear_model_aliases, friendly_model, friendly_name, is_family_alias,
    meter_limit, model_details, model_family, normalize_harness_engine, note_model_alias, resolve_alias,
};
use common::{Answer, Ctx, Step, replay, text};

fn some(value: impl Into<Value>) -> Answer {
    Ok(Some(value.into()))
}

/// A function that says null when there is nothing.
fn nullable(value: Option<impl Into<Value>>) -> Answer {
    Ok(Some(value.map_or(Value::Null, Into::into)))
}

/// A function that says nothing (`undefined`) when there is nothing.
fn opt(value: Option<impl Into<Value>>) -> Answer {
    Ok(value.map(Into::into))
}

#[test]
fn the_javascript_answers_are_ours() {
    let mut ctx = Ctx::default();
    clear_model_aliases();
    let steps = replay("ids", |step: &Step| {
        let arg = |at: usize| ctx_free(step, at);
        match step.call {
            "clear" => {
                clear_model_aliases();
                Ok(None)
            }
            "table" => {
                ctx.keep_table(step.id.unwrap_or_default(), arg(0));
                Ok(None)
            }
            "const" => {
                ctx.keep(step.id.unwrap_or_default(), arg(0).clone());
                Ok(None)
            }
            "isFamilyAlias" => some(is_family_alias(&text(arg(0)))),
            "aliasFamily" => nullable(alias_family(&text(arg(0)))),
            "modelFamily" => nullable(model_family(&text(arg(0)))),
            "canonicalModelId" | "resolveAlias" => {
                let options = step.args.get(1).unwrap_or(&Value::Null);
                let table = ctx.table(options.at("table"));
                if step.call == "resolveAlias" {
                    return nullable(resolve_alias(&text(arg(0)), table));
                }
                let catalog = ctx.value(options.at("catalog"));
                some(canonical_model_id(&text(arg(0)), Known { resolved: options.text("resolved"), catalog: catalog.as_array().map(Vec::as_slice), table }))
            }
            "noteModelAlias" => {
                note_model_alias(&text(arg(0)), &text(arg(1)));
                Ok(None)
            }
            "friendlyModel" => some(friendly_model(&text(arg(0)))),
            "friendlyName" => some(friendly_name(arg(0).as_str(), &text(arg(1)))),
            "modelDetails" => some(Value::Object(model_details(arg(0)))),
            "meterLimit" => opt(meter_limit(arg(0)).map(bk_base::json::number)),
            "claudeModelId" => some(claude_model_id(&text(arg(0)))),
            "claudePublished" => some(Value::Object(claude_published(&text(arg(0))))),
            "normalizeHarnessEngine" => opt(arg(0).as_str().and_then(normalize_harness_engine)),
            other => panic!("no step {other}"),
        }
    });
    clear_model_aliases();
    assert!(steps > 500);
}

fn ctx_free<'a>(step: &'a Step, at: usize) -> &'a Value {
    step.args.get(at).unwrap_or(&Value::Null)
}
