//! Replays what the JavaScript answered for the pure rules of computer use: conversions of a model's answer into actions, the checks of
//! an action and a sequence, the tree of a window, the requests to the models, the driver program's names and the prompts word for word
//! (tests/generate.mjs writes tests/golden/pure.json).

use std::path::PathBuf;

use bk_base::{Json, Map, Value, js, json};
use bk_computer::{
    act::{build_driver_act_args, summarize_action, validate_act_args},
    driver::{asset_for, compare_cua_driver_versions, cua_driver_tag, normalize_target, parse_cua_driver_version},
    failure::live_failure,
    inference::{InlineImage, answer_part, request_body},
    neighbours::Target,
    sequence::{SEQUENCE_DESCRIPTION, sequence_parameters_v1, validate_step, verify_outcome},
    standard::{STANDARD_LIMITS, STANDARD_SYSTEM, clean, conform, model_schema, parse_result, parse_standard_command},
    stream::{LIVE_SYSTEM, computer_command},
    tree::{
        Node, collect_nodes, driver_window_id, filter_computer_apps, format_visible_text, is_secure_node, normalize_apps_args, normalize_role,
        parse_mcp_result, parse_tree_markdown, redact_secure_fields, strip_image_fields,
    },
};
use indexmap::IndexMap;

struct Golden {
    cases: Vec<Value>,
    prompts: Value,
}

fn golden() -> Golden {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/pure.json");
    let mut file: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON");
    Golden { cases: file["cases"].take().as_array().cloned().unwrap_or_default(), prompts: file["prompts"].take() }
}

/// A value the way the JavaScript writes it: a number that is whole is whole, and nothing else changes.
fn canon(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9e15 => Value::from(float as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(canon).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, value)| (key.clone(), canon(value))).collect()),
        other => other.clone(),
    }
}

/// The same, with the fields of every object in the order of their names: the order of a node's fields is not a contract.
fn sorted(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
        Value::Object(fields) => {
            let mut pairs: Vec<_> = fields.iter().map(|(key, value)| (key.clone(), sorted(value))).collect();
            pairs.sort_by(|a, b| a.0.cmp(&b.0));
            Value::Object(pairs.into_iter().collect())
        }
        other => other.clone(),
    }
}

/// A value as written out, field by field in its order.
fn written(value: &Value) -> String {
    value.to_string()
}

/// The same, with a null field taken out: the JavaScript leaves out what is `undefined`.
fn bare(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(bare).collect()),
        Value::Object(fields) => Value::Object(fields.iter().filter(|(_, value)| !value.is_null()).map(|(key, value)| (key.clone(), bare(value))).collect()),
        other => other.clone(),
    }
}

fn nodes(value: &Value) -> Vec<Node> {
    value.as_array().map(|items| items.iter().map(Node::from_value).collect()).unwrap_or_default()
}

fn command_json(tool: &str, args: Option<&Value>, reason: &str) -> Value {
    let mut out = Map::new();
    out.insert("tool".into(), tool.into());
    if let Some(args) = args {
        out.insert("args".into(), args.clone());
    }
    out.insert("reason".into(), reason.into());
    Value::Object(out)
}

fn images(value: &Value) -> Vec<InlineImage> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(|item| InlineImage {
                    data: item.text("data").unwrap_or_default().to_owned(),
                    mime_type: item.text("mimeType").unwrap_or_default().to_owned(),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// What Rust answers for one recorded call: a value or an error's message.
fn answer(name: &str, args: &[Value]) -> Result<Value, String> {
    let null = Value::Null;
    let arg = |index: usize| args.get(index).unwrap_or(&null);
    let refused = |error: bk_base::Error| error.message().to_owned();
    let said = |index: usize| arg(index).as_str().map(str::to_owned);
    match name {
        "normalizeAppsArgs" => normalize_apps_args(Some(arg(0))).map_err(refused),
        "filterComputerApps" => filter_computer_apps(arg(0), args.get(1)).map_err(refused),
        "formatVisibleText" => Ok(format_visible_text(arg(0), args.get(1).map_or(200, |max| max.as_u64().unwrap_or(0) as usize)).into()),
        "parseTreeMarkdown" => Ok(Value::Array(parse_tree_markdown(arg(0), arg(1)).iter().map(Node::to_value).collect())),
        "collectNodes" => Ok(Value::Array(collect_nodes(arg(0)).iter().map(Node::to_value).collect())),
        "isSecureNode" => Ok(is_secure_node(arg(0)).into()),
        "driverWindowId" => Ok(driver_window_id(Some(arg(0))).unwrap_or(Value::Null)),
        "normalizeRole" => Ok(normalize_role(arg(0).as_str()).into()),
        "parseMcpResult" => parse_mcp_result(arg(0)).map_err(refused).map(|reply| {
            let image = reply.image.map_or(Value::Null, |image| {
                let mut out = Map::new();
                out.insert("data".into(), image.data.into());
                out.insert("mimeType".into(), image.mime_type.into());
                for (key, value) in [("width", image.width), ("height", image.height)] {
                    if !value.is_null() {
                        out.insert(key.into(), value);
                    }
                }
                Value::Object(out)
            });
            json!({"data": reply.data, "image": image})
        }),
        "redactSecureFields" => Ok(redact_secure_fields(arg(0))),
        "stripImageFields" => Ok(strip_image_fields(arg(0))),
        "summarizeAction" => Ok(summarize_action(arg(0)).into()),
        "validateActArgs" => validate_act_args(arg(0)).map_err(refused),
        "buildDriverActArgs" => {
            let valid = validate_act_args(arg(0)).map_err(refused)?;
            let window = arg(1).at("wid");
            Ok(build_driver_act_args(&valid, arg(1).text("effectiveToken"), if window.is_null() { None } else { Some(window) }))
        }
        "validateStep" => validate_step(arg(0)).map_err(refused),
        // The Rust host's steps do more (named controls, drags, "delivered"); what an older paired computer takes is the recorded one.
        "sequenceParameters" => Ok(sequence_parameters_v1(arg(0).as_bool().unwrap_or(false))),
        "verifyOutcome" => {
            let current = (!arg(4).is_null()).then(|| Node::from_value(arg(4)));
            Ok(verify_outcome(arg(0), &nodes(arg(1).at("nodes")), &nodes(arg(2).at("nodes")), &Node::from_value(arg(3)), current.as_ref()))
        }
        "parseStandardCommand" => {
            let available: IndexMap<String, Value> = arg(1)
                .as_array()
                .map(|tools| tools.iter().filter_map(|tool| Some((tool.get(0)?.as_str()?.to_owned(), tool.get(1)?.clone()))).collect())
                .unwrap_or_default();
            parse_standard_command(arg(0).as_str(), &available)
                .map(|command| command_json(&command.tool, command.args.as_ref(), &command.reason))
                .map_err(|invalid| invalid.0)
        }
        "conform" => Ok(conform(arg(0), arg(1), 0).into()),
        "modelSchema" => Ok(model_schema(arg(0), arg(1).as_bool().unwrap_or(false))),
        "clean" => {
            let text = if arg(0).is_null() { String::new() } else { js::string(arg(0)) };
            Ok(clean(&text, args.get(1).map_or(300, |max| max.as_u64().unwrap_or(0) as usize)).into())
        }
        "parseResult" => Ok(Value::Object(parse_result(arg(0)))),
        "computerCommand" => computer_command(arg(0)).map_err(refused).map(|command| {
            let mut out = Map::new();
            out.insert("frame".into(), command.frame.into());
            out.insert("action".into(), command.action.into());
            out.insert("reason".into(), command.reason.into());
            if let Some(event) = command.event {
                out.insert("event".into(), event);
            }
            Value::Object(out)
        }),
        "requestBody" => {
            let target =
                Target { choice: arg(0).at("choice").clone(), entry: arg(0).at("entry").clone(), api: arg(0).text("api").unwrap_or_default().to_owned() };
            Ok(request_body(&target, said(1).as_deref(), &said(2).unwrap_or_default(), &images(arg(3))))
        }
        "liveFailure" => Ok(json!({"message": live_failure(arg(0).as_str().unwrap_or("")).message()})),
        "parseCuaDriverVersion" => Ok(parse_cua_driver_version(arg(0)).map_or(Value::Null, Value::from)),
        "compareCuaDriverVersions" => Ok(compare_cua_driver_versions(&said(0).unwrap_or_default(), &said(1).unwrap_or_default()).into()),
        "cuaDriverTag" => Ok(cua_driver_tag(&said(0).unwrap_or_default()).into()),
        "normalizeTarget" => Ok(normalize_target(&said(0).unwrap_or_default(), &said(1).unwrap_or_default()).into()),
        "assetFor" => asset_for(&said(0).unwrap_or_default(), &said(1).unwrap_or_default(), arg(2).as_str()).map_err(refused),
        other if other.starts_with("answerPart:") => {
            let api = &other["answerPart:".len()..];
            answer_part(api, arg(0)).map_err(refused).map(|part| {
                let mut out = Map::new();
                let has_text = part.text.is_some();
                if let Some(text) = part.text {
                    out.insert("text".into(), text.into());
                }
                if api == "completions" {
                    if part.done {
                        out.insert("done".into(), true.into());
                    } else {
                        out.insert("finished".into(), part.finished.into());
                    }
                } else if !has_text || part.done {
                    out.insert("done".into(), part.done.into());
                }
                Value::Object(out)
            })
        }
        other => panic!("a recorded call this test does not know: {other}"),
    }
}

#[test]
fn every_recorded_answer_is_the_same() {
    let golden = golden();
    assert!(golden.cases.len() > 1000);
    let mut wrong = Vec::new();
    for case in &golden.cases {
        let name = case["fn"].as_str().expect("a name");
        let args = case["args"].as_array().cloned().unwrap_or_default();
        let mut got = answer(name, &args);
        let mut case = case.clone();
        if matches!(name, "parseTreeMarkdown" | "collectNodes") {
            got = got.map(|value| sorted(&value));
            if let Some(ok) = case.get("ok").map(sorted) {
                case["ok"] = ok;
            }
        }
        let case = &case;
        let same = match (case.get("ok"), case.get("error"), &got) {
            (Some(ok), _, Ok(got)) => {
                // An answer that is only partly the same shape (the JavaScript leaves out what is `undefined`) is compared without nulls.
                {
                    let (want, have) = (canon(ok), canon(got));
                    written(&want) == written(&have) || written(&bare(&want)) == written(&bare(&have))
                }
            }
            (None, Some(error), Err(got)) => error.as_str() == Some(got.as_str()),
            (None, None, Ok(got)) => got.is_null() || got.as_object().is_some_and(Map::is_empty),
            _ => false,
        };
        if !same {
            wrong.push(format!(
                "{name}({}) → expected {}, got {got:?}",
                Value::Array(args.clone()),
                case.get("ok").or(case.get("error")).map_or("nothing".into(), Value::to_string)
            ));
        }
    }
    let total = golden.cases.len();
    assert!(
        wrong.is_empty(),
        "{} of {total} differ:\n{}",
        wrong.len(),
        wrong.iter().take(25).map(|line| line.chars().take(700).collect::<String>()).collect::<Vec<_>>().join("\n")
    );
}

#[test]
fn the_prompts_are_word_for_word() {
    let golden = golden();
    assert_eq!(golden.prompts.text("LIVE_SYSTEM"), Some(LIVE_SYSTEM));
    // The Rust host also tells the model of named controls, drags and longer sequences, which the JavaScript doesn't have.
    let added = "Prefer one sequence to several acts where you can tell the steps ahead. Where the sequence arguments include them, a step can name a control by its exact role and label (so one sequence goes on into a dialog that opens on the way), drag, and expect \"delivered\".\n";
    assert!(STANDARD_SYSTEM.contains(added));
    assert_eq!(golden.prompts.text("STANDARD_SYSTEM"), Some(STANDARD_SYSTEM.replace(added, "").as_str()));
    // Its sequence description is its own; what the recorded one promises stays promised.
    for promise in [
        "Run 1 to 8 background accessibility actions in one observed window.",
        "Each step needs its own permission and fresh verification.",
        "Stops at the first failed check",
        "Returns typed outcomes and changed controls only, without field values or images.",
    ] {
        assert!(golden.prompts.text("SEQUENCE_DESCRIPTION").is_some_and(|said| said.contains(promise)), "{promise}");
        assert!(SEQUENCE_DESCRIPTION.contains(promise), "{promise}");
    }
    let limits = golden.prompts.at("STANDARD_LIMITS");
    for (key, value) in [
        ("turns", STANDARD_LIMITS.turns),
        ("actions", STANDARD_LIMITS.actions),
        ("reply", STANDARD_LIMITS.reply),
        ("result", STANDARD_LIMITS.result),
        ("older", STANDARD_LIMITS.older),
        ("history", STANDARD_LIMITS.history),
        ("invalid", STANDARD_LIMITS.invalid),
        ("readErrors", STANDARD_LIMITS.read_errors),
        ("stale", STANDARD_LIMITS.stale),
    ] {
        assert_eq!(limits.at(key).as_u64(), Some(value as u64), "{key}");
    }
}
