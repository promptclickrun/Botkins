//! What a part is sent as: the random changes `tests/generate.mjs` made and the JavaScript sent as
//! patches (the phone's own code applied each of them there), the light steps, and the pages a
//! session remembers.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_linkextras::{Delivered, Part, Snapshot, chat_page_for, chat_rows_for, light_part, remember_chat_page_base, run_rows_for};
use common::{check, golden};
use indexmap::IndexMap;
use sha2::{Digest, Sha256};

fn sha(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().take(8).map(|byte| format!("{byte:02x}")).collect()
}

fn deliver(kind: &str, light: bool, part: &Part, previous: Option<&Arc<Snapshot>>, acknowledged: Option<i64>) -> Delivered {
    match kind {
        "chats" => chat_rows_for(part, previous, acknowledged),
        "summaries" => run_rows_for(part, true, previous, acknowledged),
        "steps" => run_rows_for(part, false, previous, acknowledged),
        _ => chat_page_for(part, previous, acknowledged, light),
    }
    .expect("a delivery")
}

/// What `describe` of the generator says about a delivery.
fn described(delivered: &Delivered, whole: &str) -> Value {
    let mut out = json!({});
    match &delivered.json {
        None => out["none"] = true.into(),
        Some(text) if &**text == whole => out["whole"] = true.into(),
        Some(text) => out["patch"] = text.to_string().into(),
    }
    out["snapshot"] = delivered.snapshot.is_some().into();
    out
}

#[test]
fn parts_are_sent_as_the_javascript_sent_them() {
    let cases = golden("deltas");
    assert!(cases.len() > 100);
    for (number, case) in cases.iter().enumerate() {
        let kind = case.text("kind").unwrap_or_default();
        let light = case.yes("light");
        let label = format!("delta #{number} {kind} light={light}");
        let expect = case.at("expect");
        let (before, after) = (Part::new(1, case.at("prev").to_string()), Part::new(2, case.at("next").to_string()));
        let first = deliver(kind, light, &before, None, None);
        let text = first.json.clone().expect("the first is whole");
        check(&label, &json!(sha(&text)), expect.at("first").at("sha"));
        assert_eq!(text.len() as i64, expect.at("first").whole("len").unwrap_or(-1), "{label}: the first one's size");
        assert_eq!(first.snapshot.is_some(), expect.at("first").yes("snapshot"), "{label}: a baseline");
        let whole = deliver(kind, light, &Part::new(4, case.at("next").to_string()), None, None).json.expect("whole");
        check(&label, &json!(sha(&whole)), expect.at("whole"));
        let second = deliver(kind, light, &after, first.snapshot.as_ref(), Some(1));
        let mut want = expect.at("second").clone();
        // The summaries' progress flag is only told for runs.
        let progress = want.as_object_mut().and_then(|map| map.remove("progress")).and_then(|value| value.as_bool());
        check(&format!("{label}: what follows"), &described(&second, &whole), &want);
        if kind == "summaries" && first.snapshot.is_some() {
            assert_eq!(second.progress, progress.unwrap_or(false), "{label}: progress");
        }
        // A session that says it holds another version is sent the whole.
        let stale = deliver(kind, light, &Part::new(3, case.at("next").to_string()), first.snapshot.as_ref(), Some(9));
        let mut want = expect.at("stale").clone();
        want.as_object_mut().map(|map| map.remove("progress"));
        check(&format!("{label}: a version that is not held"), &described(&stale, &whole), &want);
        // The same patch for a second phone with the same base: made once.
        let again = deliver(kind, light, &after, first.snapshot.as_ref(), Some(1));
        assert_eq!(again.json.as_deref(), second.json.as_deref(), "{label}: shared");
    }
}

#[test]
fn light_steps_come_out_as_the_javascript_made_them() {
    for (number, case) in golden("deltas-light").iter().enumerate() {
        let value = if case.at("value").as_str() == Some("$undefined") { Value::Null } else { case.at("value").clone() };
        let got = light_part(&value);
        check(&format!("light #{number} {value}"), &got, case.at("expect"));
    }
}

#[test]
fn a_session_remembers_only_so_many_pages() {
    let mut bases: IndexMap<String, Arc<Snapshot>> = IndexMap::new();
    for (number, case) in golden("deltas-lru").iter().enumerate() {
        let name = case.text("name").unwrap_or_default();
        let snapshot = (!case.yes("none")).then(|| {
            Part::new(
                1,
                json!({"id": "c", "from": 0, "total": 0, "messages": [], "runs": [], "pad": "x".repeat(case.whole("bytes").unwrap_or(0) as usize)}).to_string(),
            )
        });
        let held = snapshot.as_ref().map(|part| chat_page_for(part, None, None, false).expect("a page").snapshot.expect("a baseline"));
        // The snapshot's size is that of its text: the cases are made to the same measure.
        let held = held.map(|snapshot| Arc::new(sized(&snapshot, case.whole("bytes").unwrap_or(0) as usize)));
        remember_chat_page_base(&mut bases, name, held.as_ref(), case.whole("entries").unwrap_or(12) as usize, case.whole("limit").unwrap_or(0) as usize);
        let got: Vec<Value> = bases.iter().map(|(key, snapshot)| json!([key, snapshot.bytes])).collect();
        check(&format!("remember #{number} {name}"), &Value::Array(got), case.at("expect"));
    }
}

fn sized(snapshot: &Snapshot, bytes: usize) -> Snapshot {
    Snapshot::with_bytes(snapshot, bytes)
}

#[test]
fn a_patch_is_made_once_and_forgotten_with_the_snapshot_it_was_made_against() {
    let rows = |count: usize| Value::Array((0..count).map(|n| json!({"id": format!("row{n}"), "text": "t".repeat(60)})).collect());
    let next = Part::new(2, rows(10).to_string());
    let first = chat_rows_for(&Part::new(1, rows(9).to_string()), None, None).unwrap();
    let held = first.snapshot.clone().unwrap();
    let delivered = chat_rows_for(&next, Some(&held), Some(1)).unwrap();
    let patch = delivered.json.clone().expect("a patch");
    assert!(patch.starts_with(r#"{"patch":"chats","base":1,"set":[{"id":"row9""#) && patch.len() < next.json.len(), "{patch}");
    assert!(Arc::ptr_eq(&delivered.json.unwrap(), &chat_rows_for(&next, Some(&held), Some(1)).unwrap().json.unwrap()), "the same text is shared");
    drop(held);
    drop(first);
    // Another session whose snapshot is a different one is never mistaken for the one that was let go.
    let other = chat_rows_for(&Part::new(1, rows(5).to_string()), None, None).unwrap().snapshot.unwrap();
    let again = chat_rows_for(&next, Some(&other), Some(1)).unwrap().json.unwrap();
    assert!(again.contains(r#""id":"row5""#) && again.contains(r#""id":"row9""#), "{again}");
}
