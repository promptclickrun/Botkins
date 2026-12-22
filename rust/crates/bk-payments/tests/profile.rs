//! The wallet profile (`wallet-profile.mjs`): what the JavaScript answered, and its own tests.

mod common;

use bk_base::{Json, Value, json};
use bk_core::Vault;
use bk_payments::profile::{ProfileError, wallet_profile, wallet_profile_summary, wallet_save_profile};
use common::{Safe, golden, replay};

/// Ids are made up on each save, so a case keeps only whether there was one.
fn without_ids(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, inner)| {
                    (
                        key.clone(),
                        if (key == "id" || key == "defaultAddressId") && inner.as_str().is_some_and(|text| !text.is_empty()) {
                            Value::from("<id>")
                        } else {
                            without_ids(inner)
                        },
                    )
                })
                .collect(),
        ),
        Value::Array(list) => Value::Array(list.iter().map(without_ids).collect()),
        other => other.clone(),
    }
}

fn shown(result: Result<Value, ProfileError>) -> bk_base::Result<Value> {
    result.map(|value| without_ids(&value)).map_err(Into::into)
}

#[test]
fn a_profile_is_checked_and_saved_as_the_javascript_does() {
    let cases = golden("profile");
    replay(cases.at("saves"), "saves", |case| {
        let safe = Safe::default();
        shown(wallet_save_profile(Some(&safe), case.at("input")))
    });
}

#[test]
fn a_saved_entry_is_read_tolerantly_and_never_replaced_when_unreadable() {
    let cases = golden("profile");
    for case in cases.at("stored").as_array().expect("a list") {
        let safe = Safe::default();
        safe.put("wallet-profile", case.text("text").unwrap_or(""), bk_base::Map::new()).expect("kept");
        let name = case.text("name").unwrap_or("");
        let one = |what: &str, got: bk_base::Result<Value>| {
            let got = common::outcome(got);
            let want = case.at(what);
            assert!(common::same(&got, want), "{name} {what}\n got  {}\n want {}", bk_base::js::stringify(&got), bk_base::js::stringify(want));
        };
        one("read", wallet_profile(Some(&safe)).map_err(Into::into));
        one("summary", wallet_profile_summary(Some(&safe)).map_err(Into::into));
        one(
            "save",
            shown(wallet_save_profile(
                Some(&safe),
                &json!({"revision": 0, "contact": {"name": "Avery Example", "email": "avery@example.test", "phone": "+1 (555) 010-0199"}, "addresses": [], "defaultAddressId": null}),
            )),
        );
    }
}

fn contact() -> Value {
    json!({"name": "Avery Example", "email": "avery@example.test", "phone": "+1 (555) 010-0199"})
}

fn address(label: &str) -> Value {
    json!({"id": "", "label": label, "name": "Avery Example", "line1": "100 Fixture Lane", "line2": "", "city": "Testville", "region": "TX", "postalCode": "75001", "country": "US"})
}

#[test]
fn a_stale_save_is_refused_and_changes_nothing() {
    let safe = Safe::default();
    let first = wallet_save_profile(Some(&safe), &json!({"revision": 0, "contact": contact(), "addresses": [address("Home")], "defaultAddressId": null}))
        .expect("saved");
    let mut a = first.clone();
    a["contact"]["name"] = json!("Window A");
    wallet_save_profile(Some(&safe), &a).expect("saved");
    let mut b = first;
    b["contact"]["name"] = json!("Window B");
    let error = wallet_save_profile(Some(&safe), &b).expect_err("refused");
    assert_eq!((error.code, error.revision), ("revision_conflict", Some(2)));
    assert_eq!(wallet_profile(Some(&safe)).expect("read").at("contact").at("name"), "Window A");
}

#[test]
fn the_default_names_one_in_the_book_and_a_new_one_by_its_empty_id() {
    let safe = Safe::default();
    let one = wallet_save_profile(Some(&safe), &json!({"revision": 0, "contact": contact(), "addresses": [address("Home")], "defaultAddressId": null}))
        .expect("saved");
    let home = one.at("addresses")[0].at("id").as_str().expect("an id").to_owned();
    assert_eq!(one.at("defaultAddressId"), &json!(home), "a sole address is the default");
    let mut two = one.clone();
    two["addresses"].as_array_mut().expect("a list").push(address("Office"));
    let mut named = two.clone();
    named["defaultAddressId"] = json!("not-an-id");
    assert!(wallet_save_profile(Some(&safe), &named).expect_err("refused").message.contains("isn't in the address book"));
    assert_eq!(wallet_profile(Some(&safe)).expect("read").at("revision"), 1, "a refused save leaves the profile alone");
    let kept = wallet_save_profile(Some(&safe), &{
        let mut keep = two.clone();
        keep["defaultAddressId"] = json!(home);
        keep
    })
    .expect("saved");
    let mut more = kept.clone();
    more["addresses"].as_array_mut().expect("a list").push(address("Cabin"));
    more["defaultAddressId"] = json!("");
    let moved = wallet_save_profile(Some(&safe), &more).expect("saved");
    assert_eq!(moved.at("defaultAddressId"), moved.at("addresses")[2].at("id"));
    let mut gone = moved.clone();
    gone["addresses"] = json!(moved.at("addresses").as_array().expect("a list")[..2]);
    assert!(wallet_save_profile(Some(&safe), &gone).is_err(), "removing the default leaves a choice to make");
    let mut sole = moved.clone();
    sole["addresses"] = json!([moved.at("addresses")[1].clone()]);
    sole["defaultAddressId"] = Value::Null;
    let office = moved.at("addresses")[1].at("id").clone();
    assert_eq!(wallet_save_profile(Some(&safe), &sole).expect("saved").at("defaultAddressId"), &office);
}

#[test]
fn the_summary_names_what_is_on_file_and_never_a_value() {
    let safe = Safe::default();
    assert_eq!(
        wallet_profile_summary(Some(&safe)).expect("read"),
        json!({"contact": {"hasName": false, "hasEmail": false, "hasPhone": false}, "addressCount": 0, "addresses": [], "defaultAddressId": null})
    );
    let mut mine = contact();
    mine["phone"] = json!("");
    let one =
        wallet_save_profile(Some(&safe), &json!({"revision": 0, "contact": mine, "addresses": [address("Home"), address("Office")], "defaultAddressId": null}))
            .expect("saved");
    let summary = wallet_profile_summary(Some(&safe)).expect("read");
    assert_eq!(summary.at("contact"), &json!({"hasName": true, "hasEmail": true, "hasPhone": false}));
    assert_eq!(summary.at("addressCount"), 2);
    assert_eq!(summary.at("defaultAddressId"), one.at("defaultAddressId"));
    let text = bk_base::js::stringify(&summary);
    for value in ["Avery", "example.test", "Fixture", "Testville", "75001", "\"US\"", "\"TX\""] {
        assert!(!text.contains(value), "{value} is in the summary");
    }
}

#[test]
fn a_locked_or_missing_vault_is_refused() {
    let locked = Safe { locked: true, ..Safe::default() };
    assert_eq!(wallet_profile_summary(Some(&locked)).expect_err("refused").code, "vault_locked");
    assert_eq!(wallet_profile(None).expect_err("refused").code, "vault_unavailable");
}

#[test]
fn the_profile_lives_only_in_the_vault_and_no_error_repeats_it() {
    let safe = Safe::default();
    let mut bad = json!({"revision": 0, "contact": contact(), "addresses": [address("Home")], "defaultAddressId": null});
    bad["contact"]["email"] = json!("leaky-value@nowhere");
    let error = wallet_save_profile(Some(&safe), &bad).expect_err("refused");
    assert!(!error.message.contains("leaky-value"));
    assert!(safe.entries.lock().expect("a lock").is_empty(), "a refused save keeps nothing");
    wallet_save_profile(Some(&safe), &json!({"revision": 0, "contact": contact(), "addresses": [address("Home")], "defaultAddressId": null})).expect("saved");
    let entries = safe.entries.lock().expect("a lock");
    let (secret, about) = entries.get("wallet-profile").expect("kept in the vault");
    assert!(secret.contains("Fixture Lane"));
    assert_eq!((about.text("owner"), about.text("kind"), about.text("label")), (Some("wallet-profile"), Some("wallet-profile"), Some("Wallet profile")));
    assert_eq!(entries.len(), 1);
}
