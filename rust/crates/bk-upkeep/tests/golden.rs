//! Replays what the JavaScript answered (`tests/generate.mjs`) for the pure parts of upkeep.

use std::fs;

use bk_base::{Json, Value, json};
use bk_upkeep::{
    clock::on_battery,
    dreaming::validate::{
        DREAM_HEADINGS, SYNTHESIS_HEADINGS, is_volatile_synthesis_line, parse_fixed_sections, validate_dream_markdown, validate_synthesis_markdown,
    },
    failure::{failure_words, upkeep_failure},
    runner::normalize_run_model,
    staging::{
        codes::{controlled_status_summary, sanitize_rejection_code},
        paths::{Scopes, assert_pass_id, assert_safe_id, assert_valid_scope, classify_target, make_run_id},
    },
};

struct Case {
    f: String,
    a: Vec<Value>,
    r: Option<Value>,
    err: Option<String>,
}

fn cases(name: &str) -> Vec<Case> {
    let path = format!("{}/tests/golden/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let text = fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
    let list: Vec<Value> = serde_json::from_str(&text).expect("golden is JSON");
    list.into_iter()
        .map(|case| Case {
            f: case.text("f").unwrap_or_default().to_owned(),
            a: case.list("a").to_vec(),
            r: case.get("r").cloned(),
            err: case.text("err").map(str::to_owned),
        })
        .collect()
}

/// Replays every case and fails with the first mismatches. Gives how many there were.
fn replay(name: &str, run: impl Fn(&Case) -> Result<Value, String>) -> usize {
    let mut bad = Vec::new();
    let all = cases(name);
    for case in &all {
        let want = match (&case.err, &case.r) {
            (Some(err), _) => Err(err.clone()),
            (None, Some(r)) => Ok(r.clone()),
            (None, None) => Ok(Value::Null),
        };
        let got = run(case);
        if got != want {
            bad.push(format!(
                "{} {}\n   want {want:?}\n   got  {got:?}",
                case.f,
                serde_json::to_string(&case.a).unwrap_or_default().chars().take(200).collect::<String>()
            ));
        }
    }
    assert!(bad.is_empty(), "{} of {} differ in {name}:\n{}", bad.len(), all.len(), bad.iter().take(8).cloned().collect::<Vec<_>>().join("\n"));
    all.len()
}

#[test]
fn run_models_match() {
    let n = replay("run-model", |case| Ok(normalize_run_model(&case.a[0], case.a.get(1).and_then(Value::as_str).unwrap_or_default())));
    assert!(n > 40);
}

#[test]
fn failure_matches() {
    let n = replay("failure", |case| match case.f.as_str() {
        "upkeepFailure" => Ok(Value::from(upkeep_failure(&case.a[0], case.a[1] == Value::Bool(true)))),
        "failureWords" => Ok(failure_words(case.a[0].as_str().unwrap_or_default()).map_or(Value::Null, Value::from)),
        other => Err(format!("unknown {other}")),
    });
    assert!(n > 40);
}

#[test]
fn codes_match() {
    let n = replay("codes", |case| match case.f.as_str() {
        "sanitizeRejectionCode" => Ok(Value::from(case.a[0].as_str().map_or_else(|| "rejected".to_owned(), sanitize_rejection_code))),
        "buildControlledStatusSummary" => {
            let count = |at: usize| case.a[at].as_i64().filter(|n| *n >= 0).unwrap_or(0);
            Ok(Value::from(controlled_status_summary(case.a[0].as_str().unwrap_or_default(), case.a[1].as_str().unwrap_or_default(), count(2), count(3))))
        }
        other => Err(format!("unknown {other}")),
    });
    assert!(n > 3000);
}

fn strings(value: &Value) -> Vec<&str> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}

#[test]
fn paths_match() {
    let n = replay("paths", |case| {
        let ok = |result: bk_base::Result<&str>| result.map(Value::from).map_err(|error| error.message().to_owned());
        match case.f.as_str() {
            "assertPassId" => ok(assert_pass_id(&case.a[0])),
            "assertSafeId" => ok(assert_safe_id(&case.a[0], case.a[1].as_str().unwrap_or_default())),
            "assertValidScope" => ok(assert_valid_scope(&case.a[0])),
            "makeRunId" => {
                let scopes = strings(&case.a[1]);
                let window = if case.a[3].is_null() { String::new() } else { bk_base::js::string(&case.a[3]) };
                let pass = if case.a[0].is_null() { String::new() } else { bk_base::js::string(&case.a[0]) };
                Ok(Value::from(make_run_id(&pass, &scopes, case.a[2].as_str(), &window)))
            }
            other => Err(format!("unknown {other}")),
        }
    });
    assert!(n > 30);
}

#[test]
fn classification_matches() {
    let n = replay("classify", |case| {
        let scopes = strings(&case.a[1]);
        let class = classify_target(case.a[0].as_str().unwrap_or_default(), Scopes::of(&scopes, case.a[2].as_str()));
        Ok(match class {
            Ok(class) => class.to_value(),
            Err(reason) => json!({"ok": false, "reason": reason}),
        })
    });
    assert!(n > 200);
}

#[test]
fn dream_validators_match() {
    let n = replay("dreaming", |case| {
        let text = case.a[0].as_str();
        let verdict = |result: Result<Vec<(String, Vec<String>)>, String>| -> Value {
            match result {
                Ok(sections) => {
                    json!({"ok": true, "sections": sections.iter().map(|(heading, lines)| json!({"heading": heading, "lines": lines})).collect::<Vec<_>>()})
                }
                Err(reason) => json!({"ok": false, "reason": reason}),
            }
        };
        match case.f.as_str() {
            "parseFixedSections" => {
                let Some(text) = text else { return Ok(json!({"ok": false, "reason": "invalid-text"})) };
                let expected = strings(&case.a[1]);
                Ok(match parse_fixed_sections(text, &expected, case.a[2] == Value::Bool(true)) {
                    Ok(sections) => {
                        json!({"ok": true, "sections": sections.iter().map(|(heading, lines)| json!({"heading": heading, "lines": lines})).collect::<Vec<_>>()})
                    }
                    Err(reason) => json!({"ok": false, "reason": reason}),
                })
            }
            "validateDreamMarkdown" => Ok(verdict(validate_dream_markdown(text.unwrap_or_default(), None))),
            "validateSynthesisMarkdown" => Ok(verdict(validate_synthesis_markdown(text.unwrap_or_default(), None))),
            "isVolatileSynthesisLine" => Ok(Value::Bool(case.a[0].as_str().is_some_and(is_volatile_synthesis_line))),
            other => Err(format!("unknown {other}")),
        }
    });
    assert!(n > 80);
    assert_eq!(DREAM_HEADINGS.len(), 5);
    assert!(!SYNTHESIS_HEADINGS.is_empty());
}

#[test]
fn battery_matches() {
    let n = replay("battery", |case| {
        let base = tempfile::tempdir().expect("a folder");
        let result = match case.f.as_str() {
            "linux" => {
                for entry in case.a[0].as_array().into_iter().flatten() {
                    let name = entry.at("0").as_str().or_else(|| entry.as_array().and_then(|pair| pair[0].as_str())).unwrap_or_default();
                    let files = entry.as_array().and_then(|pair| pair.get(1)).and_then(Value::as_object).cloned().unwrap_or_default();
                    fs::create_dir_all(base.path().join(name)).expect("a folder");
                    for (file, text) in files {
                        fs::write(base.path().join(name).join(file), format!("{}\n", text.as_str().unwrap_or_default())).expect("a file");
                    }
                }
                on_battery("linux", base.path(), || None)
            }
            "pmset" => on_battery("darwin", base.path(), || Some(case.a[0].as_str().unwrap_or_default().to_owned())),
            "pmset-fails" => on_battery("darwin", base.path(), || None),
            "other" => on_battery("win32", base.path(), || None),
            other => return Err(format!("unknown {other}")),
        };
        Ok(Value::Bool(result))
    });
    assert!(n > 10);
}
