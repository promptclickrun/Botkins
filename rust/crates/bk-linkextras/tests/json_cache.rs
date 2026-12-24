//! The JSON of records that did not change: `tests/golden/jsoncache.json` from `json-cache.mjs`, and
//! the rules of what is remembered.

mod common;

use std::sync::Arc;

use bk_base::{Json, json};
use bk_linkextras::{Interner, json_fragments, json_of, node_of, same_fragments};
use common::{check, golden};

#[test]
fn fragments_come_out_as_the_javascript_wrote_them() {
    for (number, case) in golden("jsoncache").iter().enumerate() {
        let interner = Interner::default();
        let label = format!("tree #{number} {}", case.at("tree"));
        let node = node_of(case.at("tree"), &interner, "");
        let fragments = json_fragments(&node);
        check(&label, &json!(fragments), case.at("expect").at("fragments"));
        assert_eq!(json_of(&node), case.at("expect").text("text").unwrap_or_default(), "{label}");
        // Written again, a tree whose copies are unchanged comes out as the same fragments.
        let again = json_fragments(&node_of(case.at("tree"), &interner, ""));
        assert_eq!(same_fragments(&fragments, &again), case.at("expect").yes("same"), "{label}");
    }
}

#[test]
fn a_record_is_copied_again_only_when_its_values_changed() {
    let interner: Interner<u32> = Interner::default();
    let make = |record: &bk_base::Value| {
        let mut copy = record.clone();
        copy["copied"] = true.into();
        copy
    };
    let step = json!({"id": "s1", "status": "Running", "n": 1});
    let first = interner.interned(1, &step, make);
    assert!(Arc::ptr_eq(&first, &interner.interned(1, &step, make)), "the very same copy while nothing changed");
    assert_eq!(first.text(), r#"{"id":"s1","status":"Running","n":1,"copied":true}"#);
    let changed = json!({"id": "s1", "status": "Done", "n": 1});
    let second = interner.interned(1, &changed, make);
    assert!(!Arc::ptr_eq(&first, &second));
    assert!(second.text().contains("Done"));
    // The same values in another order are another record.
    assert!(!Arc::ptr_eq(&second, &interner.interned(1, &json!({"status": "Done", "id": "s1", "n": 1}), make)));
    // A key added or taken away is a change too.
    assert!(!Arc::ptr_eq(&second, &interner.interned(1, &json!({"id": "s1", "status": "Done"}), make)));
    // Another identity has a copy of its own.
    assert!(!Arc::ptr_eq(&second, &interner.interned(2, &changed, make)));
}

#[test]
fn a_record_with_a_nested_value_is_never_remembered() {
    let interner: Interner<u32> = Interner::default();
    let record = json!({"id": "a", "list": [1]});
    let first = interner.interned(1, &record, bk_base::Value::clone);
    assert!(!Arc::ptr_eq(&first, &interner.interned(1, &record, bk_base::Value::clone)));
    assert_eq!(interner.len(), 0);
    // Not even a plain record that once had no nesting stays remembered after it gains one.
    let flat = json!({"id": "a"});
    let kept = interner.interned(2, &flat, bk_base::Value::clone);
    assert_eq!(interner.len(), 1);
    interner.interned(2, &json!({"id": "a", "x": {}}), bk_base::Value::clone);
    assert_eq!(interner.len(), 0);
    assert!(!Arc::ptr_eq(&kept, &interner.interned(2, &flat, bk_base::Value::clone)));
    // Something that is no record at all is copied and left alone.
    interner.interned(3, &json!([1, 2]), bk_base::Value::clone);
    assert_eq!(interner.len(), 1);
    interner.forget(&2);
    assert!(interner.is_empty());
}
