//! Replays what the counters and form shapes of the drivers answered to the same calls.

mod common;

use bk_base::{Json, Value, json};
use bk_proactive::automation::AutomationMetrics;
use common::{arg, replay};

/// The same view without the times of calls, which differ from run to run.
fn calm(mut view: Value) -> Value {
    for key in ["totalMs", "maxMs", "meanMs"] {
        view[key] = json!(0);
    }
    if let Some(rows) = view["byTool"].as_object_mut() {
        for row in rows.values_mut() {
            row["totalMs"] = json!(0);
        }
    }
    view
}

async fn scenario(steps: &[Value]) -> Value {
    let metrics = AutomationMetrics::new();
    let mut out = Vec::new();
    for step in steps {
        let context = if step.has("context") { step.at("context").clone() } else { json!({"botId": "bot-1", "chatId": "chat-1"}) };
        let args = step.at("args");
        out.push(match step.text("op").unwrap_or_default() {
            "wrap" => {
                let result = step.at("result").clone();
                let throws = step.truthy("throws");
                let outcome = metrics
                    .wrap(
                        step.text("driver").unwrap_or_default(),
                        step.text("name").unwrap_or_default(),
                        args,
                        async move { if throws { Err("boom") } else { Ok(result) } },
                        &context,
                    )
                    .await;
                match outcome {
                    Ok(_) if !step.has("result") => json!({}),
                    Ok(result) => json!({"ok": result}),
                    Err(message) => json!({"threw": message}),
                }
            }
            "takeover" => {
                metrics.record_takeover(step.text("reason").unwrap_or_default(), &context);
                Value::Null
            }
            "goal" => {
                // A goal without a flag, a time that is no number, or no time is no goal.
                if let (Some(met), Some(elapsed)) = (step.flag("met"), step.number("elapsedMs")) {
                    metrics.record_goal(met, step.yes("claimed"), elapsed, &context);
                }
                Value::Null
            }
            "remember" => json!(metrics.remember_form(step.at("steps"), step.at("elements"), step.at("result"), &context)),
            "resolve" => {
                let snapshot = step.at("snapshot").clone();
                metrics.resolve_form(|| async move { snapshot }, &context).await.unwrap_or(Value::Null)
            }
            "observe" => {
                let mut result = step.at("result").clone();
                metrics.observe_form(step.text("name").unwrap_or_default(), step.at("input"), &mut result, &context).await;
                result
            }
            "snapshot" => calm(if step.yes("scoped") { metrics.snapshot(Some(&context)) } else { metrics.snapshot(None) }),
            _ => Value::Null,
        });
    }
    Value::Array(out)
}

#[test]
fn counters_do_what_javascript_did() {
    let runtime = tokio::runtime::Builder::new_current_thread().build().expect("a runtime");
    let count = replay("automation", |case| match case.f.as_str() {
        "scenario" | "call" => Some(Ok(runtime.block_on(scenario(arg(&case.a, 0).as_array().map_or(&[][..], Vec::as_slice))))),
        _ => None,
    });
    assert!(count > 50, "{count} cases");
}
