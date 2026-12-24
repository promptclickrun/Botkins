//! Replays what the profile rules of a review answered to many files, lines and changes.

mod common;

use bk_base::{Value, json::json};
use bk_learning::{
    profile::{
        added_profile_line, cross_file_duplicate, display_change, entry_lines, net_addition, proactive_rule, profile_delta, profile_line_hash, profile_lines,
        profile_undo_line, profile_undo_result, unattended_write, without_bullet,
    },
    retro::retro_usage,
    scoring::{learned_target, target_key},
    tools::{public_change, skill_hash},
};
use common::{ok, replay, text};

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

fn files(value: &Value) -> Option<Vec<(String, String)>> {
    match value {
        Value::Object(map) => Some(map.iter().map(|(file, text)| (file.clone(), text.as_str().unwrap_or_default().to_owned())).collect()),
        Value::Array(rows) => Some(
            rows.iter()
                .map(|row| {
                    (text(row.as_array().map_or(&[][..], Vec::as_slice), 0).to_owned(), text(row.as_array().map_or(&[][..], Vec::as_slice), 1).to_owned())
                })
                .collect(),
        ),
        _ => None,
    }
}

fn nullable(value: Option<String>) -> Value {
    value.map_or(Value::Null, Value::from)
}

#[test]
fn profile_rules_do_what_javascript_did() {
    replay("profile", |case| {
        let a = &case.a;
        match case.f.as_str() {
            "profileLines" => ok(profile_lines(text(a, 0))),
            "entryLines" => ok(entry_lines(text(a, 0))),
            "withoutBullet" => ok(without_bullet(text(a, 0))),
            "displayChange" => ok(a[0].as_str().map_or(Value::Null, |text| display_change(text).into())),
            "proactiveRule" => ok(proactive_rule(text(a, 0))),
            "profileUndoResult" => ok(nullable(profile_undo_result(text(a, 0), text(a, 1)))),
            "netAddition" => ok(net_addition(a[0].as_str(), a[1].as_str(), text(a, 2))),
            "profileDelta" => {
                let delta = profile_delta(text(a, 0), text(a, 1));
                ok(json!({"current": delta.current, "proposed": delta.proposed, "added": delta.added, "removed": delta.removed}))
            }
            "unattendedWrite" => {
                let existing = files(&a[4]);
                ok(nullable(unattended_write(text(a, 0), text(a, 1), text(a, 2), &strings(&a[3]), existing.as_deref())))
            }
            "crossFileDuplicate" => {
                let joined = match &a[1] {
                    Value::Array(lines) => lines.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n"),
                    other => other.as_str().unwrap_or_default().to_owned(),
                };
                let existing = files(&a[2]).unwrap_or_default();
                ok(cross_file_duplicate(text(a, 0), &joined, &existing).map_or(Value::Null, |found| json!({"file": found.file, "line": found.line})))
            }
            "profileUndoLine" => {
                let ledger: Vec<Value> = a[2].as_array().cloned().unwrap_or_default();
                Some(profile_undo_line(&a[0], &strings(&a[1]), &ledger, None).map(nullable).map_err(str::to_owned))
            }
            "profileLineHash" => ok(profile_line_hash(&a[0], text(a, 1))),
            "addedProfileLine" => ok(match a[1].as_str() {
                Some(change) => nullable(added_profile_line(a[0].as_array().map(|_| strings(&a[0])).as_deref(), change)),
                None => Value::Null,
            }),
            "learnedTarget" => ok(learned_target(&a[0])),
            "targetKey" => ok(target_key(&a[0])),
            "skillHash" => ok(skill_hash(&a[0])),
            "retroUsage" => ok(retro_usage(std::slice::from_ref(&a[0])).unwrap_or(Value::Null)),
            "publicChange" => ok(public_change(&a[0])),
            _ => None,
        }
    });
}
