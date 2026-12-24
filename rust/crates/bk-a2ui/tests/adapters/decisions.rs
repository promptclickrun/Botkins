//! What a card still asks of a person, and the small functions under it.

use bk_a2ui::decisions::{
    AnswerField, a2ui_action_receipt, a2ui_answer_field, is_a2ui_acknowledgement, pending_a2ui_decisions, resolve_decision_status, resolve_question_card_state,
};
use bk_a2ui::dynamic::Ctx;
use bk_a2ui::exec::{evaluate_checks, resolve_action_event};
use bk_a2ui::summary::summarize_a2ui_surface;
use bk_a2ui::surface::resolve_accessible_space;
use serde_json::{Map, Value, json};

use super::{Args, Out, ok};

fn answer_value(field: AnswerField) -> Value {
    let mut out = Map::new();
    out.insert("path".into(), field.path.into());
    if let Some(value) = field.value {
        out.insert("value".into(), value);
    }
    Value::Object(out)
}

fn decisions(surface: &Value, data: Option<&Value>) -> Value {
    Value::Array(pending_a2ui_decisions(surface, data).iter().map(|decision| decision.to_value()).collect())
}

fn bundle(surface: &Value) -> Value {
    let data = surface.get("dataModel").unwrap_or(&Value::Null);
    let mut out = Map::new();
    for comp in surface.get("components").and_then(Value::as_array).into_iter().flatten() {
        if !comp.is_object() {
            continue;
        }
        let key = comp.get("id").map_or_else(|| "undefined".to_owned(), bk_base::js::string);
        for ctx in [Ctx::root(), Ctx::item("/items/1", 1)] {
            let question = comp.get("component").and_then(Value::as_str) == Some("QuestionCard");
            out.insert(
                format!("{key}{}", ctx.scope()),
                json!([
                    resolve_decision_status(surface, comp, data, &ctx),
                    if question { resolve_question_card_state(surface, comp, data, &ctx).to_value() } else { Value::Null },
                    if question { Value::Bool(is_a2ui_acknowledgement(surface, comp, data, &ctx)) } else { Value::Null },
                    answer_value(a2ui_answer_field(comp, "selected", data, &ctx)),
                ]),
            );
        }
    }
    Value::Object(out)
}

pub fn dispatch(f: &str, args: &Args) -> Option<Out> {
    let out = match f {
        "surfacePending" => ok(decisions(args.val(0), None)),
        "pendingData" => ok(decisions(args.val(0), Some(args.val(1)))),
        "bundle" => ok(bundle(args.val(0))),
        "summary" => ok(summarize_a2ui_surface(args.val(0), None).to_value()),
        "answerField" => ok(answer_value(a2ui_answer_field(args.val(0), args.text(1), args.val(2), &Ctx::from_value(args.val(3))))),
        "receipt" => ok(a2ui_action_receipt(args.val(0), args.text(1), args.opt(2), &Ctx::from_value(args.val(3))).cloned().unwrap_or(Value::Null)),
        "space" => {
            let spaces = args.val(0).as_array().cloned().unwrap_or_default();
            ok(resolve_accessible_space(&spaces, args.val(1)).cloned().unwrap_or(Value::Null))
        }
        "evaluateChecks" => ok(evaluate_checks(args.val(0), args.val(1), &Ctx::from_value(args.val(2)))),
        "actionEvent" => ok(resolve_action_event(args.val(0), args.val(1), &Ctx::from_value(args.val(2))).unwrap_or(Value::Null)),
        _ => return None,
    };
    Some(out)
}
