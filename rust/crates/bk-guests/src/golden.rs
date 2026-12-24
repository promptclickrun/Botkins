//! The pure parts, against what desktop/desktop/guests.mjs answers (tests/generate.mjs writes the answers).

use bk_base::{Json, Value, json, time};
use jiff::tz::TimeZone;
use sha2::{Digest as _, Sha256};

use crate::{
    owner::{access_of, expiry, guest_name},
    reply::{owner_line, reply_instructions, reply_prompt},
    store::secret_hash,
    tools::when_in,
    view::{fold, handle, tidy},
};

static GOLDEN: &str = include_str!("../tests/golden/pure.json");

fn golden() -> Value {
    serde_json::from_str(GOLDEN).unwrap()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

/// A long text is written as what repeats.
fn whole(value: &Value) -> Value {
    if let Some(many) = value.get("$rep") {
        return text(&many[0]).repeat(many[1].as_u64().unwrap() as usize).into();
    }
    match value {
        Value::Array(items) => items.iter().map(whole).collect(),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, value)| (key.clone(), whole(value))).collect()),
        other => other.clone(),
    }
}

fn answer<T: Into<Value>>(result: bk_base::Result<T>) -> (&'static str, Value) {
    match result {
        Ok(value) => ("ok", value.into()),
        Err(error) => ("error", error.to_string().into()),
    }
}

#[test]
fn names_hashes_and_handles() {
    let golden = golden();
    for case in golden.list("secretHash") {
        assert_eq!(secret_hash(text(&case[0])), text(&case[1]), "{case}");
    }
    for case in golden.list("handle") {
        assert_eq!(handle(text(&case[0]), text(&case[1]), text(&case[2])), text(&case[3]), "{case}");
    }
    for case in golden.list("guestName") {
        assert_eq!(guest_name(&case[0]), text(&case[1]), "{case}");
    }
    for case in golden.list("fold") {
        assert_eq!(fold(text(&case[0])), text(&case[1]), "{case}");
    }
}

#[test]
fn what_a_guest_reads_is_tidied_the_same() {
    for case in golden().list("clean") {
        assert_eq!(tidy(text(&case[0]), case[1].as_u64().unwrap() as usize), text(&case[2]), "{case}");
    }
}

#[test]
fn what_a_reply_hands_on_and_what_the_owner_may_say() {
    let golden = golden();
    for case in golden.list("ownerLine") {
        let (said, ask) = owner_line(text(&case[0]));
        let mut expected = json!({ "text": said });
        if let Some(ask) = ask {
            expected["ask"] = ask.into();
        }
        assert_eq!(expected, case[1], "{case}");
    }
    for case in golden.list("access") {
        let (how, value) = answer(access_of(case.get("value")));
        assert_eq!(case.get(how), Some(&value), "{case}");
    }
    let now = golden.at("now").as_i64().unwrap();
    for case in golden.list("expiry") {
        let (how, value) = answer(expiry(case.get("value"), now));
        assert_eq!(case.get(how), Some(&value), "{case}");
    }
    for case in golden.list("when") {
        let zone = TimeZone::get(text(&case[0])).unwrap();
        assert_eq!(when_in(case[1].as_i64().unwrap(), zone), text(&case[2]), "{case}");
    }
    assert_eq!(time::iso(0), "1970-01-01T00:00:00.000Z");
}

#[test]
fn a_bot_is_told_the_same_about_a_guest() {
    for case in golden().list("replies") {
        let view = whole(case.at("view"));
        let bot = text(case.at("bot"));
        assert_eq!(reply_instructions(bot, &view), text(case.at("system")));
        let pages = whole(case.at("pages"));
        let page = |id: &Value| Ok(pages[text(id)].clone());
        let prompt = reply_prompt(bot, &view, case.at("guest"), &page).unwrap();
        match case.at("prompt").as_str() {
            Some(expected) => assert_eq!(prompt, expected),
            None => {
                let hex: String = Sha256::digest(prompt.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
                let length = bk_base::js::len(&prompt);
                assert_eq!((length as u64, hex.as_str()), (case.at("prompt").at("length").as_u64().unwrap(), text(case.at("prompt").at("sha256"))));
            }
        }
    }
}
