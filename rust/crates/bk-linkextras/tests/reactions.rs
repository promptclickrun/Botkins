//! A reaction on a message: the cases `tests/generate.mjs` ran through `message-reactions.mjs`.

mod common;

use bk_base::{Json, Value, json};
use bk_linkextras::set_reaction;
use common::{check, golden};

#[test]
fn reactions_end_where_the_javascript_ended() {
    let cases = golden("reactions");
    assert!(cases.len() > 100);
    for (number, case) in cases.iter().enumerate() {
        let label = format!("reaction #{number} {} {} {}", case.at("emoji"), case.at("actor"), case.at("writeId"));
        let mut message = case.at("start").clone();
        let write_id = case.get("writeId").filter(|id| id.as_str() != Some("$undefined"));
        let got = set_reaction(&mut message, case.at("emoji"), case.text("actor").unwrap_or_default(), write_id);
        match (got, case.get("error")) {
            (Ok(done), None) => {
                check(&label, &json!(done.word()), case.at("expect").at("result"));
                check(&label, &message, case.at("expect").at("message"));
            }
            (Err(got), Some(want)) => check(&label, &json!(got.message()), want),
            (got, _) => panic!("{label}: got {got:?}, the JavaScript gave {:?} {:?}", case.get("expect"), case.get("error")),
        }
        if let Some(want) = case.get("error") {
            // A refused call leaves the message as it was, except for a cursor that was moved before.
            assert!(want.is_string(), "{label}");
        }
        let _: &Value = &message;
    }
}
