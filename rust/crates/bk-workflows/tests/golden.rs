//! Replays `tests/golden/pure.json.gz`: what the JavaScript workflow modules answered, case by case.
//! Regenerate it with `node tests/generate.mjs`. Answers are compared as text, so the field order must match too.

use std::{fs::File, io::Read, path::PathBuf};

use bk_base::{Json, Value, json};
use bk_state::Bot;
use bk_workflows::{credentials, fields, graph, port};

fn golden() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/pure.json.gz");
    let mut text = String::new();
    flate2::read::GzDecoder::new(File::open(&path).expect("the golden file")).read_to_string(&mut text).expect("gzip");
    serde_json::from_str(&text).expect("json")
}

fn bots(value: &Value) -> Vec<Bot> {
    value.as_array().map(|list| list.iter().map(|bot| serde_json::from_value(bot.clone()).expect("a bot")).collect()).unwrap_or_default()
}

fn reader(name: &Value) -> fields::Reader {
    match name.as_str() {
        Some("model") => fields::Reader::Model,
        Some("lines") => fields::Reader::Lines,
        _ => fields::Reader::Person,
    }
}

/// What the Rust function answers, in the shape the JavaScript did: `Ok(None)` is `undefined`.
type Answer = Result<Option<Value>, String>;

fn some(value: Value) -> Answer {
    Ok(Some(value))
}

fn refused<T>(result: bk_base::Result<T>, show: impl FnOnce(T) -> Value) -> Answer {
    result.map(|value| Some(show(value))).map_err(|error| error.message().to_owned())
}

fn text_or_error(result: Result<String, String>, key: &str) -> Answer {
    some(match result {
        Ok(value) => json!({ key: value }),
        Err(error) => json!({"error": error}),
    })
}

fn call(function: &str, args: &[Value]) -> Answer {
    let arg = |index: usize| args.get(index).unwrap_or(&Value::Null);
    let text = |index: usize| arg(index).as_str().unwrap_or_default();
    let option = |index: usize| Some(arg(index)).filter(|value| !value.is_null());
    match function {
        "isValidFieldName" => some(fields::is_valid_field_name(arg(0)).into()),
        "parseTemplateTokens" => some(Value::Array(
            fields::parse_template_tokens(text(0))
                .into_iter()
                .map(|t| json!({"raw": t.raw, "name": t.name, "optional": t.optional, "start": t.start, "end": t.end}))
                .collect(),
        )),
        "lookupField" => Ok(arg(1).as_str().and_then(|name| fields::lookup_field(arg(0), name)).map(|found| found.into_owned())),
        "formatFieldValue" => some(fields::format_field_value(Some(arg(0)), reader(arg(1))).into()),
        "parseNeedsYou" => some(fields::parse_needs_you(arg(0)).into()),
        "resolveTemplate" => {
            let options = arg(2);
            refused(fields::resolve_template(text(0), arg(1), options.truthy("strict"), reader(options.at("reader"))), Value::from)
        }
        "evaluateCondition" => {
            let c = fields::evaluate_condition(arg(0), arg(1));
            some(json!({"matched": c.matched, "detail": c.detail}))
        }
        "parseConditionExpression" => some(fields::parse_condition_expression(arg(0)).unwrap_or(Value::Null)),
        "normalizedConditionRules" => some(Value::Array(fields::normalized_condition_rules(arg(0)))),
        "nodeOutputFields" => some(Value::Array(fields::node_output_fields(arg(0)))),
        "defaultNodeLabel" => some(fields::default_node_label(arg(0)).into()),
        "nodeTemplateStrings" => {
            some(Value::Array(fields::node_template_strings(arg(0)).into_iter().map(|(prop, value)| json!({"prop": prop, "value": value})).collect()))
        }
        "frameExternalPrompt" => some(fields::frame_external_prompt(text(0), arg(1)).into()),
        "validateWorkflow" => some(fields::validate_workflow(arg(0), fields::Validation { strict_fields: arg(1).truthy("strictFields") }).to_json()),
        "analyzeWorkflowFields" => some(Value::Object(fields::analyze_workflow_fields(arg(0)))),
        "exportWorkflow" => {
            let version = arg(2).as_str().unwrap_or("0.17.17");
            refused(port::export_workflow(arg(0), &bots(arg(1)), version), |value| value)
        }
        "detectSecretsInWorkflow" => some(Value::Array(
            port::detect_secrets_in_workflow(arg(0)).into_iter().map(|f| json!({"nodeId": f.node_id, "label": f.label, "reasons": f.reasons})).collect(),
        )),
        "parseImportedWorkflow" => refused(
            port::parse_imported_workflow(arg(0), &bots(arg(1)), arg(2)),
            |imported| json!({"draft": imported.draft, "unresolvedAgents": imported.unresolved_agents}),
        ),
        "cleanCredentialDestination" => text_or_error(credentials::clean_credential_destination(arg(0)), "value"),
        "cleanCredentialDestinations" => some(match credentials::clean_credential_destinations(arg(0), arg(1).truthy("strict")) {
            Ok(list) => json!({"list": list}),
            Err(error) => json!({"error": error}),
        }),
        "credentialDestinationAllowed" => some(credentials::credential_destination_allowed(text(0), option(1)).into()),
        "cleanWorkflowCredentials" => some(Value::Array(credentials::clean_workflow_credentials(arg(0)))),
        "hasCredentialedSteps" => some(credentials::has_credentialed_steps(arg(0)).into()),
        "credentialChanges" => some(changes(option(0), arg(1))),
        "credentialReviewKey" => {
            let list = credentials::credential_changes(option(0), arg(1));
            some(credentials::credential_review_key(option(0), arg(1), &list).into())
        }
        "changedStepSettings" => some(credentials::changed_step_settings(option(0), option(1)).into()),
        "shownConfig" => some(Value::Object(credentials::shown_config(arg(0)))),
        "sanitizeWorkflow" => some(graph::sanitize_workflow(arg(0))),
        "autoLayoutNodes" => {
            let mut nodes = arg(0).as_array().cloned().unwrap_or_default();
            graph::auto_layout_nodes(&mut nodes, arg(1).as_array().map(Vec::as_slice).unwrap_or_default());
            some(Value::Array(nodes))
        }
        other => panic!("no adapter for {other}"),
    }
}

fn changes(before: Option<&Value>, after: &Value) -> Value {
    Value::Array(
        credentials::credential_changes(before, after)
            .into_iter()
            .map(|c| json!({"nodeId": c.node_id, "reasons": c.reasons, "before": c.before, "after": c.after}))
            .collect(),
    )
}

/// The export time is the one thing that differs between two runs.
fn without_time(mut value: Value) -> Value {
    if let Some(at) = value.as_object_mut().and_then(|map| map.get_mut("exportedAt")) {
        *at = "<t>".into();
    }
    value
}

#[test]
fn every_golden_case_matches_the_javascript() {
    let golden = golden();
    let mut failures = Vec::new();
    let mut count = 0;
    for (function, cases) in golden.as_object().expect("an object") {
        for case in cases.as_array().expect("a list") {
            count += 1;
            let name = case[0].as_str().unwrap_or_default();
            let args = case[1].as_array().cloned().unwrap_or_default();
            let expected = &case[2];
            let actual = call(function, &args);
            let normalise = |value: Value| if function == "exportWorkflow" { without_time(value) } else { value };
            let matches = match (&actual, expected.get("v"), expected.get("e")) {
                (Ok(Some(value)), Some(want), _) => normalise(value.clone()) == normalise(want.clone()),
                (Ok(None), None, None) => true,
                (Err(error), _, Some(want)) => want.as_str() == Some(error.as_str()),
                _ => false,
            };
            if !matches {
                failures.push(format!(
                    "{function} / {name}\n  args: {}\n  want: {expected}\n  got:  {actual:?}",
                    Value::Array(args).to_string().chars().take(300).collect::<String>()
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{} of {count} golden cases differ:\n{}", failures.len(), failures.iter().take(12).cloned().collect::<Vec<_>>().join("\n"));
    assert!(count > 800, "only {count} cases were replayed");
}
