//! The golden cases of ask.mjs, approval-fields.mjs, display.mjs, silent-reply.mjs and reasoning-preview.mjs.

use bk_base::{Json, Value};
use bk_talk::{
    approval::{action_of, approval_fields, risk_of},
    ask::*,
    display::display_value,
    reasoning_preview::{reasoning_preview, thoughts},
    silent_reply::{is_silent, may_be_silent, visible_stream},
};

use crate::common::*;

#[test]
fn ask() {
    replay("ask", |f, a| match f {
        "question_view" => ok(question_view(&a[0])),
        "restored_question" => ok(restored_question(&a[0])),
        "private_question" => ok(private_question(&a[0])),
        "check_question_answer" => result(check_question_answer(&a[0], &a[1])),
        "answers_text" => ok(answers_text(&a[0], &a[1])),
        "answers_receipt" => ok(answers_receipt(&a[0], &a[1])),
        "clean_options" => ok(Value::Array(clean_options(&a[0]).into_iter().map(Value::Object).collect())),
        "ask_person_description" => ok(ASK_PERSON_DESCRIPTION),
        "approval_fields" => ok(Value::Object(approval_fields(&a[0]))),
        "action_of" => maybe(action_of(&a[0])),
        "risk_of" => ok(risk_of(a.first().unwrap_or(&Value::Null))),
        "display_value" => ok(display_value(Some(&a[0]), a[1].as_u64().unwrap_or(16000) as usize)),
        "is_silent" => ok(a[0].as_str().is_some_and(is_silent)),
        "may_be_silent" => ok(a[0].as_str().is_some_and(may_be_silent)),
        "visible_stream" => match a[0].as_str() {
            Some(text) => ok(visible_stream(text)),
            None => Out::None,
        },
        "reasoning_preview" => {
            let items = a[0].as_array().cloned().unwrap_or_default();
            ok(reasoning_preview(&thoughts(&items), a[1].as_str()))
        }
        other => panic!("unknown case {other}"),
    });
    let _ = Value::Null.at("x");
}
