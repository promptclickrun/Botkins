//! What workers and judges are told, and the trace of a routed turn, checked against what the JavaScript says
//! (tests/golden/prompts.json).

mod common;

use bk_base::{Json, Value, json};
use bk_models::pricing::pricer;
use bk_router::{prompts, trace};
use common::{Answer, brief, replay, value};

fn some(value: Value) -> Answer {
    Ok(Some(value))
}

fn words(value: &Value) -> Vec<String> {
    value.as_array().unwrap_or(&Vec::new()).iter().map(bk_base::js::string).collect()
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.text(key).unwrap_or_default()
}

#[test]
fn prompts_and_traces_match_the_javascript() {
    let steps = replay("prompts", |step| {
        let arg = |at: usize| value(step.args.get(at).unwrap_or(&Value::Null));
        let (a, b, c, d) = (arg(0), arg(1), arg(2), arg(3));
        let writable = |options: &Value| options.yes("writable");
        let said = match step.call {
            "context" => prompts::worker_context(text(&a, "message"), a.list("recent"), a.list("attachments")).into(),
            "draft" => prompts::draft_task(a.as_str().unwrap_or_default(), writable(&b)).into(),
            "escalate" => prompts::escalate_task(a.as_str().unwrap_or_default(), b.as_str().unwrap_or_default(), writable(&c)).into(),
            "review" => prompts::review_task(a.as_str().unwrap_or_default(), b.as_str().unwrap_or_default()).into(),
            "revise" => {
                prompts::revise_task(a.as_str().unwrap_or_default(), b.as_str().unwrap_or_default(), c.as_str().unwrap_or_default(), writable(&d)).into()
            }
            "note" => prompts::parent_note(text(&a, "pattern"), text(&a, "result"), &words(a.at("models")), a.yes("applied")).into(),
            "critic" => prompts::critic_prompt(text(&a, "request"), text(&a, "reply"), text(&a, "diff"), text(&a, "checks")).into(),
            "judge" => prompts::judge_prompt(text(&a, "request"), text(&a, "reply"), text(&a, "diff"), text(&a, "checks")).into(),
            "parse" => return some(prompts::parse_judge(&a).map_or(Value::Null, |(score, notes)| json!({"score": score, "notes": notes}))),
            "found" => return some(prompts::critic_found(&a).into()),
            "revisePrompt" => prompts::revise_prompt(&words(&a)).into(),
            "repair" => {
                prompts::repair_task(a.as_str().unwrap_or_default(), text(&b, "reply"), text(&b, "diff"), text(&b, "notes"), b.whole("score"), writable(&b))
                    .into()
            }
            "check" => prompts::last_check_output(a.list("steps"), b.as_i64().unwrap_or(0)).into(),
            "guidance" => prompts::router_guidance(a.as_str().unwrap_or_default(), b.as_array().map_or(&[][..], Vec::as_slice)).into(),
            "trace" => return some(trace::router_trace(&a)),
            "counters" => return some(trace::router_counters(&a)),
            "label" => return some(trace::router_label(&a, &|model| format!("<{model}>")).into()),
            "saving" => {
                // An unknown price is null in the arguments: not a number, so the saving is unknown too.
                let cost = if c.has("decisionCost") { c.number("decisionCost").unwrap_or(f64::NAN) } else { 0.0 };
                return some(trace::router_saving(a.as_array().map_or(&[][..], Vec::as_slice), &b, cost, &pricer()));
            }
            other => panic!("no call {other}"),
        };
        some(brief(&said))
    });
    assert!(steps > 150, "{steps} steps");
}
