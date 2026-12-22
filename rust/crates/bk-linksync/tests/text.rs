//! The text of a reply on its way, against what the JavaScript link gives (`generate.mjs`).

use bk_base::{Json, Value, json};
use bk_linksync::{
    parts::Text,
    text::{Cursor, News, chunk_delta, reasoning_delta, reply_pace_ms, text_delta},
};

fn golden() -> Value {
    serde_json::from_str(include_str!("golden/text.json")).unwrap()
}

fn said(news: &News) -> Value {
    match news {
        News::Nothing => json!("nothing"),
        News::Clear => Value::Null,
        News::More(delta) => delta.value(),
    }
}

#[test]
fn a_reply_is_cut_where_the_javascript_link_cuts_it() {
    let golden = golden();
    for (at, case) in golden.list("deltas").iter().enumerate() {
        let of = |value: &Value| Text {
            id: value.text("id").unwrap().into(),
            stream: value.text("stream").unwrap().into(),
            thinking: value.text("thinking").unwrap().into(),
            ..Text::default()
        };
        let text = Some(case.at("text")).filter(|text| text.is_object()).map(of);
        let place = |value: &Value, key: &str| usize::try_from(value.whole(key).unwrap()).unwrap();
        let cursor = Some(case.at("cursor")).filter(|cursor| cursor.is_object());
        let cursor =
            cursor.map(|cursor| Cursor { id: cursor.text("id").unwrap().into(), stream: place(cursor, "stream"), thinking: place(cursor, "thinking") });
        let delta = text_delta(text.as_ref(), cursor.as_ref());
        assert_eq!(said(&delta), *case.at("delta"), "{at}: {case}");
        let Some(text) = text else { continue };
        let (cut, held) = chunk_delta(&text, delta, cursor.as_ref(), case.yes("loose"));
        assert_eq!((said(&cut), held), (case.at("cut").clone(), case.yes("held")), "{at}: {case}");
    }
    assert!(golden.list("deltas").len() > 250);
}

#[test]
fn a_reply_slows_down_as_its_way_fills() {
    for case in golden().list("paces") {
        assert_eq!(reply_pace_ms(case[0] == "relay", case[1].as_f64().unwrap()), case[2].as_i64().unwrap(), "{case}");
    }
}

#[test]
fn thoughts_are_told_from_where_the_device_is() {
    for case in golden().list("thoughts") {
        let delta = reasoning_delta(&case[0], Some(&case[1]).filter(|before| !before.is_null()));
        assert_eq!(delta.unwrap_or_else(|| json!("nothing")), case[2], "{case}");
    }
}
