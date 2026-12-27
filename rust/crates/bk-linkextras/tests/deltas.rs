//! What a part is sent as: the random changes `tests/generate.mjs` made and the JavaScript sent as
//! patches (the phone's own code applied each of them there), the light steps, and the pages a
//! session remembers.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_linkextras::{ChatRow, ChatRows, Delivered, Part, Snapshot, chat_page_for, chat_rows_for, light_part, remember_chat_page_base, run_rows_for};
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

/// The rows of chats are kept as texts. What is told of them is what was told when each part was read back from its text.
#[test]
fn rows_that_are_kept_as_text_are_told_like_the_ones_that_are_read_back() {
    let mut seed = 7_u64;
    let mut dice = move |below: usize| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (seed >> 33) as usize % below
    };
    let row =
        |n: usize, title: usize| json!({"id": format!("row{n}"), "title": format!("Title “{title}”"), "context": {"used": title}, "last": "words ".repeat(12)});
    let kept = |rows: &[Value]| Arc::new(ChatRows::new(rows.iter().map(|row| (row.text("id").unwrap().to_owned(), ChatRow::of(row)))).unwrap());
    let mut rows: Vec<Value> = (0..12).map(|n| row(n, 0)).collect();
    let mut before: Option<(Arc<Snapshot>, Arc<Snapshot>)> = None;
    let mut made = 100;
    for step in 1..400 {
        for _ in 0..dice(3) {
            let at = dice(rows.len());
            match dice(6) {
                0 => {
                    made += 1;
                    rows.insert(at, row(made, 0));
                }
                1 if rows.len() > 3 => drop(rows.remove(at)),
                2 => {
                    let moved = rows.remove(at);
                    rows.push(moved);
                }
                3 => rows[at]["context"] = json!({"used": step}),
                _ => rows[at]["title"] = json!(format!("Title “{step}”")),
            }
        }
        let rows_kept = kept(&rows);
        let text = rows_kept.whole();
        assert_eq!(text, json!(rows).to_string());
        let (one, other) = (Part::of_chats(step as i64, text.clone(), rows_kept), Part::new(step as i64, text));
        let known = (dice(9) > 0).then_some(step as i64 - 1);
        let (told, read) = match &before {
            Some((of_kept, of_read)) => (chat_rows_for(&one, Some(of_kept), known).unwrap(), chat_rows_for(&other, Some(of_read), known).unwrap()),
            None => (chat_rows_for(&one, None, None).unwrap(), chat_rows_for(&other, None, None).unwrap()),
        };
        assert_eq!(told.json, read.json, "step {step}");
        before = Some((told.snapshot.unwrap(), read.snapshot.unwrap()));
    }
}

#[test]
fn task_changes_need_an_acknowledged_array_and_preserve_dependencies_and_order() {
    use bk_linkextras::task_rows_for;

    let same = json!({"id": "a", "result": "x".repeat(1000), "history": [{"from":"blocked","to":"done"}]});
    let old = Part::new(11, json!([same, {"id":"b","title":"Old"}, {"id":"c"}]).to_string());
    let base = task_rows_for(&old, None, None).snapshot.unwrap();
    let edit = json!({"id":"b","title":"New","dependsOn":["a"],"status":"review","stageResults":{"build":"ok"}});
    let new = Part::new(12, json!([edit, same]).to_string());
    let send = |version| task_rows_for(&new, Some(&base), version).json.unwrap();
    assert_eq!(send(None), new.json);
    assert_eq!(send(Some(10)), new.json);
    let patch: Value = serde_json::from_str(&send(Some(11))).unwrap();
    assert_eq!(patch, json!({"patch":"tasks","base":11,"remove":["c"],"set":[edit],"order":["b","a"]}));
    let duplicates = Part::new(13, json!([same, same]).to_string());
    let sent = task_rows_for(&duplicates, Some(&base), Some(11));
    assert_eq!(sent.json.unwrap(), duplicates.json);
    assert!(sent.snapshot.is_none());

    let nested = Part::new(14, format!(r#"[{{"id":"b","result":{}1{}}}]"#, "[".repeat(200), "]".repeat(200)));
    let sent = task_rows_for(&nested, Some(&base), Some(11));
    assert_eq!(sent.json.unwrap(), nested.json);
    assert!(sent.snapshot.is_none());
}
